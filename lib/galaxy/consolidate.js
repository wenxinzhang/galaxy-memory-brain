/**
 * 巩固：让知识库随使用而成形，而不是随写入而膨胀。
 *
 *   1. 回写计数：把"被引用/被印证/被反驳"的流水回写到笔记 frontmatter（人在 Obsidian 里看得见）。
 *   2. 升降级：候选被多次印证 → 生效；任何笔记被反驳多于印证 → 降回候选并压低置信度。
 *   3. 归纳原则：同一类经验出现在 ≥N 个不同会话里 → 让模型归纳成一条"原则"。
 *      归纳是模型的概括，所以先作候选、且只能是软规范（prefer）；被引用/印证后才生效。
 *      硬规范（must）只能来自用户亲口说的话。
 *   4. 遗忘：只出现过一次、很久没人用过的候选自动归档；过期的归档。
 */
import { dot, parseJsonObject } from './llm.js'
import { today } from './vault.js'
import { lifecyclePatch, values } from './lifecycle.js'
import { join } from 'node:path'
import { acquireLock } from './distill.js'
import { createAssociations } from './associate.js'

const INDUCE_PROMPT = `你是"星河大脑"的归纳器。下面是若干条来自**不同会话**的经验卡，它们被判断为同一类情境。
请判断它们是否真的指向同一条可迁移的规律：
- 是：归纳成一条原则，输出 {"principle":{"title":"≤24字","statement":"一句话规范，具体可执行","applies_when":"适用场合","boundary":"不适用的情况"}}
- 否（只是话题相近、教训并不相同）：输出 {"principle":null}
只输出 JSON。不要把个别案例的细节（具体型号、版本号）写进原则。`

export function createConsolidator({ vault, store, llm, config, logger = console }) {
  function writeBackCounts() {
    const usage = store.usageCounts()
    let touched = 0
    for (const n of store.allNotes()) {
      // 没有任何使用记录也要回写：印证被撤销后，笔记上的旧数字不能留着。
      const u = usage.get(n.id) || { cited: 0, confirmed: 0, contradicted: 0, last: '' }
      const patch = {}
      if ((n.meta.uses || 0) !== u.cited) patch.uses = u.cited
      if ((n.meta.confirmed || 0) !== u.confirmed) patch.confirmed = u.confirmed
      if ((n.meta.contradicted || 0) !== u.contradicted) patch.contradicted = u.contradicted
      const last = u.last.slice(0, 10)
      if (last && n.meta.last_used !== last && (u.cited || u.confirmed)) patch.last_used = last
      if (Object.keys(patch).length) { vault.updateMeta(n.path, patch); touched++ }
    }
    return touched
  }

  function adjustStanding() {
    const usage = store.usageCounts()
    const out = { promoted: 0, demoted: 0, demotedIds: [] }
    for (const n of store.allNotes("status IN ('candidate','active')")) {
      const u = usage.get(n.id) || { cited: 0, confirmed: 0, contradicted: 0 }
      // 人手写/人改过状态的笔记，机器不替人做决定。
      if (n.meta.origin === 'manual' || n.meta.locked === true) continue
      if (u.contradicted > u.confirmed && u.contradicted >= 1 && n.status === 'active' && n.meta.origin !== 'stated') {
        vault.updateMeta(n.path, { ...lifecyclePatch(n, 'needs_review', { actor: 'process:consolidate', reason: '反驳多于印证，等待新证据复核' }),
          confidence: Math.max(0.2, Number((n.confidence - 0.2).toFixed(2))) })
        out.demoted++; out.demotedIds.push(n.id)
      } else if (n.status === 'candidate' && n.meta.review_required !== true && (n.kind !== 'experience' || (n.meta.verified === true && values(n.meta.evidence).length > 0
        && !values(n.meta.review_baseline_evidence).length))
        && (n.kind !== 'principle' || n.meta.origin === 'induced') && u.confirmed + u.cited >= 2 && u.contradicted === 0) {
        vault.updateMeta(n.path, { status: 'active', confidence: Math.min(0.9, Number((n.confidence + 0.15).toFixed(2))), updated: today() })
        out.promoted++
      }
    }
    return out
  }

  /** 贪心聚类：相似度够高、且来自不同会话的经验归为一簇。 */
  function clusterExperiences() {
    const vectors = store.vectors()
    const exps = store.allNotes("kind='experience' AND status IN ('candidate','active')").filter((n) => vectors.has(n.id))
    const clusters = []
    const used = new Set()
    for (const seed of exps) {
      if (used.has(seed.id)) continue
      const members = [seed]
      for (const other of exps) {
        if (other.id === seed.id || used.has(other.id)) continue
        if (dot(vectors.get(seed.id), vectors.get(other.id)) >= config.clusterSimilarity) members.push(other)
      }
      const sessions = new Set(members.flatMap((m) => Array.isArray(m.meta.sessions) ? m.meta.sessions : []))
      if (sessions.size >= config.promoteMinSessions) {
        for (const m of members) used.add(m.id)
        clusters.push({ members, sessions: [...sessions] })
      }
    }
    return clusters
  }

  // 写前按磁盘再查一次（并发的整理可能刚归纳过同一簇）
  const sameCluster = (n, want) => values(n.meta.derived_from).filter((s) => want.has(String(s).replace(/^\[\[|\]\]$/g, ''))).length * 2 >= want.size

  async function inducePrinciples() {
    const out = { clusters: 0, induced: 0, rejected: 0 }
    const existing = store.allNotes("kind='principle'")
    for (const c of clusterExperiences()) {
      out.clusters++
      const titles = c.members.map((m) => m.title)
      // 已经从这批经验归纳过（重叠过半）就不再归纳。
      const already = existing.some((p) => {
        const from = (Array.isArray(p.meta.derived_from) ? p.meta.derived_from : []).map((s) => String(s).replace(/^\[\[|\]\]$/g, ''))
        return from.filter((t) => titles.includes(t)).length * 2 >= titles.length
      })
      if (already) continue
      const cards = c.members.slice(0, 8).map((m, i) => `【${i + 1}】${m.title}\n情境：${m.sections['情境'] || ''}\n教训：${m.sections['教训'] || ''}\n边界：${m.sections['适用边界'] || ''}`).join('\n\n')
      try {
        const obj = parseJsonObject(await llm.chat([{ role: 'system', content: INDUCE_PROMPT }, { role: 'user', content: cards }], { maxTokens: 6000 }))
        const p = obj.principle
        if (!p || !String(p.statement || '').trim()) { out.rejected++; continue }
        const want = new Set(titles)
        if (vault.scan().some((n) => n.kind === 'principle' && sameCluster(n, want))) { out.raced = (out.raced || 0) + 1; continue }
        vault.create({
          kind: 'principle', title: String(p.title || p.statement).slice(0, 24),
          meta: {
            status: 'candidate', strength: 'prefer', confidence: 0.6, scope: 'personal', origin: 'induced',
            sessions: c.sessions, derived_from: titles.map((t) => `[[${t}]]`),
          },
          body: `## 原则\n${String(p.statement).trim()}\n\n## 适用\n${String(p.applies_when || '（未说明）').trim()}\n\n## 不适用\n${String(p.boundary || '（未说明）').trim()}\n\n## 归纳自\n${titles.map((t) => `- [[${t}]]`).join('\n')}`,
        })
        out.induced++
      } catch (e) { logger?.warn?.(`[galaxy] 归纳失败：${e.message}`) }
    }
    return out
  }

  function forget({ staleDays = 60 } = {}) {
    const usage = store.usageCounts()
    const cutoff = new Date(Date.now() - staleDays * 86400_000).toISOString().slice(0, 10)
    const out = { expired: 0, forgotten: 0 }
    for (const n of store.allNotes("status IN ('candidate','active')")) {
      if (n.valid_until && n.valid_until < today()) { vault.updateMeta(n.path, { status: 'archived', archived_reason: '已过有效期', updated: today() }); out.expired++; continue }
      if (n.status !== 'candidate' || n.meta.origin === 'manual') continue
      const u = usage.get(n.id) || { cited: 0, confirmed: 0 }
      const sessions = Array.isArray(n.meta.sessions) ? n.meta.sessions.length : 0
      const born = String(n.meta.created || '')
      if (born && born < cutoff && sessions <= 1 && !u.cited && !u.confirmed) {
        vault.updateMeta(n.path, { status: 'archived', archived_reason: `${staleDays} 天内未被用到也未被印证`, updated: today() })
        out.forgotten++
      }
    }
    return out
  }

  // 每个会话结束都会起一个整理进程，并发跑会把同一簇归纳出多份原则（2026-12-05 一簇出了 24 份）
  async function run() {
    const release = acquireLock(join(config.stateDir, 'consolidate.lock'))
    if (!release) return { skipped: '另一个整理正在运行' }
    try { return await runLocked() } finally { release() }
  }

  async function runLocked() {
    await store.sync(vault, llm)
    const { demotedIds, ...standing } = adjustStanding()
    await store.sync(vault, null)
    // 勘误扫描：被降级的卡，其他卡里复述同一说法的也标待复核（历史与生成物不动）
    let restated = 0
    if (demotedIds.length) {
      const { createCorrector } = await import('./correct.js')
      const c = createCorrector({ store, vault, llm })
      for (const id of demotedIds) { try { restated += (await c.apply(await c.plan(id))).marked } catch { /* 单条失败不挡整理 */ } }
    }
    standing.restated = restated
    const induced = await inducePrinciples()
    const forgotten = forget()
    // 跨场景联想：给新登记的事件片段找另一场景里能组合的经历（需要向量，所以放在带模型的 sync 之后）
    let associated = null
    try { associated = await createAssociations({ store, vault, llm, config, logger }).buildLinks() } catch (e) { associated = { error: e.message } }
    await store.sync(vault, llm)
    const counts = writeBackCounts()
    await store.sync(vault, null)
    return { ...standing, ...induced, ...forgotten, associated, counts_written: counts }
  }

  return { run, writeBackCounts, adjustStanding, clusterExperiences, inducePrinciples, forget }
}
