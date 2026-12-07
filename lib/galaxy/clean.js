/**
 * 整库清洗：按入库准则（admission.js）找出没用的笔记，删掉文件，原因与出处写进 `_系统/入库记录/`。
 *
 * 顺序：
 *   1. 重复卡：同一出处（证据重叠）+ 同类型 + 向量相似 ≥ 0.9 → 只留最早一张，其余的证据与会话并入保留卡。
 *   2. 经验/决策：临时状态、空泛教训。
 *   3. 实体：文件名、文档版本、孤立、描述过短；剩下的让模型判"通用常识/个人背景"。
 *      实体判断在去重之后做，因为重复卡删掉后有些实体会变成孤立。
 *   4. 被删实体在其他笔记里的 [[链接]] 改成纯文本，不留悬空链接。
 *
 * plan() 只读不写，返回清单；apply(plan) 才动文件，动之前整库备份一次。
 * 原则卡（用户亲口说的规范）不在清洗范围：只有用户自己能撤销。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dot, parseJsonObject } from './llm.js'
import { EPHEMERAL, VAGUE } from './distill-rules.js'
import { judgeEntity, judgeGenericBatch, rejectLog } from './admission.js'

const DUP_SIM = 0.9

export function createCleaner(g, { useModel = true, logger = null } = {}) {
  const { store, vault, config } = g

  async function plan() {
    // 带向量同步：重复判定要用向量（已嵌入过的不会重算）
    await store.sync(vault, g.llm || null)
    const vec = store.vectors()
    const live = store.allNotes("status NOT IN ('archived','superseded')")
    const remove = new Map() // id → { note, reason, into? }
    const mergeInto = new Map() // 保留卡 id → { evidence:Set, sessions:Set }

    // 1. 重复卡
    const groups = new Map()
    for (const n of live.filter((x) => ['experience', 'decision'].includes(x.kind))) {
      const key = `${n.kind}|${(n.meta.sessions || [])[0] || ''}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(n)
    }
    for (const ns of groups.values()) {
      if (ns.length < 2) continue
      ns.sort((a, b) => String(a.meta.created || '').localeCompare(String(b.meta.created || '')) || a.id.localeCompare(b.id))
      const kept = []
      for (const n of ns) {
        const v = vec.get(n.id); const ev = new Set(n.meta.evidence || [])
        const twin = v && kept.find((k) => vec.get(k.id) && (k.meta.evidence || []).some((r) => ev.has(r)) && dot(v, vec.get(k.id)) >= DUP_SIM)
        if (!twin) { kept.push(n); continue }
        remove.set(n.id, { note: n, reason: `重复卡：与「${twin.title}」同一出处、内容相同`, into: twin.id })
        const m = mergeInto.get(twin.id) || { evidence: new Set(), sessions: new Set() }
        for (const r of n.meta.evidence || []) m.evidence.add(r)
        for (const s of n.meta.sessions || []) m.sessions.add(s)
        mergeInto.set(twin.id, m)
      }
    }

    // 2. 经验/决策的内容规则
    for (const n of live.filter((x) => ['experience', 'decision'].includes(x.kind) && !remove.has(x.id))) {
      const s = n.sections || {}
      const core = n.kind === 'experience' ? String(s['教训'] || '') : String(s['决定'] || '')
      if (EPHEMERAL.test(`${n.title} ${core}`)) remove.set(n.id, { note: n, reason: '临时状态' })
      else if (n.kind === 'experience' && VAGUE.test(core.trim())) remove.set(n.id, { note: n, reason: '教训过于空泛' })
    }

    // 3. 实体：入度只算还会留下来的笔记
    const inbound = new Map()
    for (const n of live) {
      if (n.kind === 'entity' || remove.has(n.id)) continue
      for (const t of new Set((n.body.match(/\[\[([^\]|#]+)/g) || []).map((x) => x.slice(2).trim()))) inbound.set(t, (inbound.get(t) || 0) + 1)
    }
    const ask = []
    for (const n of live.filter((x) => x.kind === 'entity')) {
      const j = judgeEntity(n, { inbound: inbound.get(n.title) || 0 })
      if (!j.keep) remove.set(n.id, { note: n, reason: j.reason })
      else if (j.needsModel) ask.push(n)
    }
    let modelChecked = 0
    if (useModel && g.llm && ask.length) {
      for (let i = 0; i < ask.length; i += 20) {
        const batch = ask.slice(i, i + 20)
        const verdicts = await judgeGenericBatch(g.llm, batch, parseJsonObject)
        verdicts.forEach((v, k) => { if (!v.keep) remove.set(batch[k].id, { note: batch[k], reason: v.reason }) })
        modelChecked += batch.length
        logger?.(`模型判定实体 ${Math.min(i + 20, ask.length)}/${ask.length}`)
      }
    }

    const rows = [...remove.values()].map(({ note, reason, into }) => ({ id: note.id, kind: note.kind, title: note.title, path: note.path, status: note.status, reason, into, sessions: (note.meta.sessions || []).slice(0, 3), evidence: (note.meta.evidence || []).slice(0, 3) }))
    const byReason = {}
    for (const r of rows) { const k = `${r.kind}:${r.reason.replace(/：.*$/, '')}`; byReason[k] = (byReason[k] || 0) + 1 }
    const count = (k) => live.filter((x) => x.kind === k).length
    return {
      at: new Date().toISOString(),
      before: { total: live.length, experience: count('experience'), decision: count('decision'), principle: count('principle'), entity: count('entity') },
      remove: rows.length, by_reason: byReason, model_checked: modelChecked, model_skipped: useModel ? 0 : ask.length,
      merge_into: [...mergeInto].map(([id, m]) => ({ id, evidence: [...m.evidence], sessions: [...m.sessions] })),
      rows,
    }
  }

  async function apply(p, { backup = true } = {}) {
    const stamp = p.at.replace(/[:.]/g, '-')
    let backupDir = null
    if (backup) {
      backupDir = join(config.stateDir, 'backups', `clean-${stamp}`)
      mkdirSync(backupDir, { recursive: true })
      for (const d of ['经验', '原则', '决策', '实体', '事实']) if (existsSync(join(config.vault, d))) cpSync(join(config.vault, d), join(backupDir, d), { recursive: true })
    }
    // 先合并证据，再删
    for (const m of p.merge_into) {
      const n = store.getNote(m.id)
      if (n && !p.rows.some((r) => r.id === m.id)) vault.addEvidence(n.path, { evidence: m.evidence, sessions: m.sessions })
    }
    const log = rejectLog(config.vault)
    const removedTitles = new Set()
    // 被删的重复卡：链接改指向它并入的那张保留卡（而不是留成断链）
    const redirect = new Map(p.rows.filter((r) => r.into).map((r) => [r.title, store.getNote(r.into)?.title]).filter(([, t]) => t))
    let deleted = 0
    for (const r of p.rows) {
      const abs = vault.abs(r.path)
      if (!existsSync(abs)) continue
      rmSync(abs)
      deleted++
      if (r.kind === 'entity') removedTitles.add(r.title)
      log({ source: 'clean', kind: r.kind, title: r.title, id: r.id, reason: r.reason, into: r.into, sessions: r.sessions, evidence: r.evidence })
    }
    // 被删实体的链接改成纯文本
    let unlinked = 0
    if (removedTitles.size || redirect.size) {
      for (const n of vault.scan()) {
        const abs = vault.abs(n.path)
        const text = readFileSync(abs, 'utf8')
        const next = text.replace(/\[\[([^\]|#]+)(\|[^\]]*)?\]\]/g, (all, t, alias) => (redirect.has(t.trim()) ? `[[${redirect.get(t.trim())}${alias || ''}]]` : removedTitles.has(t.trim()) ? (alias ? alias.slice(1) : t) : all))
          .replace(/\n## 相关\n[ \t]*\n/g, '\n')
        if (next !== text) { writeFileSync(abs, next); unlinked++ }
      }
    }
    await store.sync(vault, null)
    const live = store.allNotes("status NOT IN ('archived','superseded')")
    const count = (k) => live.filter((x) => x.kind === k).length
    return { deleted, unlinked, backup: backupDir, after: { total: live.length, experience: count('experience'), decision: count('decision'), principle: count('principle'), entity: count('entity') } }
  }

  return { plan, apply }
}
