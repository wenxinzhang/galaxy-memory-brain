/**
 * SOP（流程）= vault 里 `流程/<标题>.md` 的一个文件，文件里是一张流程图（docs/procedure-knowledge.md §13）。
 *
 *   ## 流程图     Mermaid flowchart：任务 S*[..]、网关 G*{..}、异常处置 E*[..]；
 *                 `A --> B` 正常流转，`A -->|条件| B` 网关分支，`A -.->|异常:信号| E1` 异常路径
 *   ## 节点       每个节点一段 `### <id> <标题>`，下面是 `- 阶段：`、`- 类型：增量|通用`、`- 做法：`、`- 检查点：`、`- 规则：`
 *
 * 这里只做确定性的事：解析、校验、按情境选路径、渲染、写回新版本。不调用模型。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseNote, serializeNote } from './frontmatter.js'

const NODE = /([A-Za-z][\w-]*)\s*(\[\[?|\{\{?|\(\(?)\s*"?([^\]\}\)"]*?)"?\s*(\]\]?|\}\}?|\)\)?)/g
// 箭头（带可选的 |条件|）：用它切开一行，就能处理 `A --> B --> C` 这样的链式写法
const ARROW = /\s*(-->|-\.->|==>)\s*(?:\|([^|]*)\|\s*)?/
const LEAD_ID = /^\s*([A-Za-z][\w-]*)/

/** 从正文里取出 ```mermaid 块和 ## 节点 段。 */
export function parseSop(body) {
  const graphText = (/```mermaid\s*\n([\s\S]*?)```/.exec(body) || [])[1] || ''
  const nodes = new Map(); const edges = []
  for (const raw of graphText.split('\n')) {
    const line = raw.replace(/%%.*$/, '')
    if (/^\s*(flowchart|graph)\b/.test(line) || !line.trim()) continue
    for (const m of line.matchAll(NODE)) {
      const [, id, open, label] = m
      if (!nodes.has(id) || !nodes.get(id).label) nodes.set(id, { id, label: label.trim(), shape: open.startsWith('{') ? 'gateway' : 'task' })
    }
    // split 带两个捕获组：[节点段, 箭头, 条件, 节点段, 箭头, 条件, 节点段, …]
    const parts = line.split(new RegExp(ARROW.source))
    for (let i = 0; i + 3 < parts.length; i += 3) {
      const from = (LEAD_ID.exec(parts[i]) || [])[1]; const to = (LEAD_ID.exec(parts[i + 3]) || [])[1]
      if (!from || !to) continue
      const arrow = parts[i + 1]
      for (const id of [from, to]) if (!nodes.has(id)) nodes.set(id, { id, label: '', shape: 'task' })
      const c = String(parts[i + 2] || '').trim()
      const exception = arrow === '-.->' || /^异常[:：]/.test(c)
      edges.push({ from, to, cond: exception ? c.replace(/^异常[:：]\s*/, '') : c, exception })
    }
  }
  const details = new Map()
  const sec = /^### +([A-Za-z][\w-]*)\s*(.*)$/gm
  const marks = [...body.matchAll(sec)]
  marks.forEach((m, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].index : body.length
    const chunk = body.slice(m.index + m[0].length, end).split(/\n## /)[0]
    const field = (name) => (new RegExp(`^- *${name}[:：]\\s*(.*)$`, 'm').exec(chunk) || [])[1]?.trim() || ''
    details.set(m[1], { title: m[2].trim(), stage: field('阶段'), type: field('类型'), how: field('做法'), check: field('检查点'), rules: field('规则'), text: chunk.trim() })
  })
  for (const [id, n] of nodes) {
    const d = details.get(id) || {}
    Object.assign(n, { title: d.title || n.label, stage: d.stage || '', type: d.type || '', how: d.how || '', check: d.check || '', rules: d.rules || '', detail: d.text || '' })
    if (/^E/.test(id)) n.shape = 'exception'
  }
  const incoming = new Set(edges.filter((e) => !e.exception).map((e) => e.to))
  const exceptionTargets = new Set(edges.filter((e) => e.exception).map((e) => e.to))
  const start = [...nodes.keys()].find((id) => !incoming.has(id) && !exceptionTargets.has(id)) || null
  return { nodes, edges, start, hasGraph: !!graphText.trim(), detailIds: [...details.keys()] }
}

/** 结构校验：返回问题清单，空数组表示通过。 */
export function validateSop(g) {
  const problems = []
  if (!g.hasGraph) return ['缺少 ## 流程图（```mermaid 块）']
  if (!g.start) problems.push('找不到起点：每个节点都有入边')
  for (const [id, n] of g.nodes) {
    if (!n.title) problems.push(`节点 ${id} 没有标题`)
    if (n.shape === 'gateway' && g.edges.filter((e) => e.from === id && !e.exception).length < 2) problems.push(`网关 ${id} 至少要有两条出边`)
    if (n.shape === 'gateway' && g.edges.some((e) => e.from === id && !e.exception && !e.cond)) problems.push(`网关 ${id} 的出边要写条件`)
  }
  for (const id of g.detailIds) if (!g.nodes.has(id)) problems.push(`## 节点 里的 ${id} 不在流程图中`)
  // 可达性：从起点出发（含异常路径）都能走到
  if (g.start) {
    const seen = new Set([g.start]); const queue = [g.start]
    while (queue.length) { const at = queue.shift(); for (const e of g.edges) if (e.from === at && !seen.has(e.to)) { seen.add(e.to); queue.push(e.to) } }
    for (const id of g.nodes.keys()) if (!seen.has(id)) problems.push(`节点 ${id} 从起点走不到`)
  }
  // 异常处置要么连回主路径，要么就是终点：至少不能只指回自己
  for (const e of g.edges.filter((x) => x.exception)) if (e.from === e.to) problems.push(`异常路径 ${e.from} 指回自己`)
  return problems
}

const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '')

/**
 * 阶段名是否指同一阶段：完全相同，或一方包含另一方（「设计阶段」≈「设计」）。
 * 开工路由、渲染、交付体系都用这一套，避免传「设计阶段」时交付文档对上了、流程步骤却一个都不展开。
 */
export function sameStage(a, b) {
  const x = norm(a).replace(/阶段$/, ''); const y = norm(b).replace(/阶段$/, '')
  return !!x && !!y && (x === y || x.includes(y) || y.includes(x))
}

/**
 * 按情境选路径：从起点走主路径，遇到网关用 context 匹配出边条件。
 * context: { env, project, stage, facts: ['示例行业', ...] }
 * 返回 { steps: [{ id, title, … , branches? }], undecided: [网关 id] }
 */
export function routeSop(g, context = {}) {
  // 网关只看情境事实和环境：阶段名（如「设计」）常出现在分支条件里，拿它去匹配会让所有分支同时命中
  const words = [context.env, ...(context.facts || [])].filter(Boolean).map(norm).filter((w) => w.length >= 2)
  // 条件取冒号前的部分作为判断条件（「小项目：数据库放进详细设计」→「小项目」），没有冒号就用整句
  const key = (cond) => norm(String(cond).split(/[:：]/)[0])
  // 单字条件（「是」「否」）只认完全相等：拿整句任务描述去包含它，几乎总会误命中
  const hit = (cond) => { const c = key(cond); return c && words.some((w) => w === c || (c.length >= 2 && (c.includes(w) || w.includes(c)))) }
  const out = []; const undecided = []; const seen = new Set()
  const exceptionsOf = (id) => g.edges.filter((e) => e.from === id && e.exception).map((e) => ({ signal: e.cond, to: e.to, title: g.nodes.get(e.to)?.title || e.to, how: g.nodes.get(e.to)?.how || '' }))
  let queue = g.start ? [g.start] : []
  while (queue.length) {
    const id = queue.shift()
    if (seen.has(id)) continue
    seen.add(id)
    const n = g.nodes.get(id)
    if (!n) continue
    const next = g.edges.filter((e) => e.from === id && !e.exception)
    if (n.shape === 'gateway') {
      const chosen = next.filter((e) => hit(e.cond))
      if (chosen.length === 1) { out.push({ id, title: n.title, gateway: true, chosen: chosen[0].cond }); queue.push(chosen[0].to); continue }
      undecided.push(id)
      out.push({ id, title: n.title, gateway: true, options: next.map((e) => ({ cond: e.cond, to: e.to, title: g.nodes.get(e.to)?.title || e.to })) })
      queue.push(...next.map((e) => e.to))
      continue
    }
    out.push({ id, title: n.title, stage: n.stage, type: n.type, how: n.how, check: n.check, rules: n.rules, exceptions: exceptionsOf(id) })
    queue.push(...next.map((e) => e.to))
  }
  return { steps: out, undecided }
}

/** 渲染给智能体看的文字：当前阶段完整展开，其余阶段只列标题；通用步骤只留一句话。 */
export function renderRoute(sop, route, { stage = '' } = {}) {
  const lines = [`# 流程：${sop.title}（v${sop.meta.version || 1}${sop.status === 'candidate' ? '，试用中' : ''}）`]
  for (const s of route.steps) {
    if (s.gateway) {
      lines.push(s.chosen ? `- ◇ ${s.title} → ${s.chosen}` : `- ◇ ${s.title}（按实际情况选）：${s.options.map((o) => `${o.cond} → ${o.title}`).join('；')}`)
      continue
    }
    const folded = (stage && s.stage && !sameStage(s.stage, stage)) || /通用/.test(s.type)
    if (folded) { lines.push(`- ${s.id} ${s.title}${s.stage ? `〔${s.stage}〕` : ''}`); continue }
    lines.push(`- ${s.id} ${s.title}${s.stage ? `〔${s.stage}〕` : ''}${/增量/.test(s.type) ? '〔重点〕' : ''}`)
    if (s.how) lines.push(`  - 做法：${s.how}`)
    if (s.check) lines.push(`  - 检查点：${s.check}`)
    if (s.rules) lines.push(`  - 规则：${s.rules}`)
    for (const e of s.exceptions) lines.push(`  - 异常「${e.signal}」→ ${e.title}${e.how ? `：${e.how}` : ''}`)
  }
  return lines.join('\n')
}

/**
 * 写回新版本：旧文件快照到 <stateDir>/sop-history/<id>/v<N>.md，新正文写入，version+1，history 追加一条。
 * 模型的修订直接生效（不设人工复核），靠快照回退。
 */
export function saveSopVersion({ vault, config }, note, { body, actor, reason, patch = {} }) {
  const version = Number(note.meta.version || 1)
  const dir = join(config.stateDir, 'sop-history', note.id)
  mkdirSync(dir, { recursive: true })
  const old = join(dir, `v${version}.md`)
  if (!existsSync(old)) writeFileSync(old, serializeNote(note.meta, note.body))
  const history = (() => { try { return JSON.parse(note.meta.history_json || '[]') } catch { return [] } })()
  const meta = { ...note.meta, ...patch, version: version + 1, updated: new Date().toISOString().slice(0, 10),
    history_json: JSON.stringify([...history, { v: version + 1, at: new Date().toISOString(), actor, reason }].slice(-50)) }
  writeFileSync(vault.abs(note.path), serializeNote(meta, body))
  return { version: version + 1, snapshot: old }
}

/** 回退：把指定版本的正文恢复成一个新版本（版本号继续往上走，历史不丢）。 */
export function rollbackSop(ctx, note, toVersion) {
  const file = join(ctx.config.stateDir, 'sop-history', note.id, `v${toVersion}.md`)
  if (!existsSync(file)) throw new Error(`没有 ${note.title} 的 v${toVersion} 快照`)
  const { body } = parseNote(readFileSync(file, 'utf8'))
  return saveSopVersion(ctx, note, { body, actor: 'human', reason: `回退到 v${toVersion}` })
}

/** 注册中心：列出全部流程，并生成 `流程/_索引.md`（以 _ 开头，不进知识索引）。 */
export function createSopRegistry(g) {
  const { store, vault, config } = g
  const list = ({ domain } = {}) => store.allNotes("kind='procedure'")
    .filter((n) => !domain || String(n.meta.domain || '').startsWith(domain))
    .map((n) => {
      const graph = parseSop(n.body)
      return { id: n.id, title: n.title, status: n.status, domain: n.meta.domain || '', version: Number(n.meta.version || 1),
        triggers: [].concat(n.meta.triggers || []), runs: Number(n.meta.runs || 0), passed: Number(n.meta.passed || 0),
        delta_score: n.meta.delta_score ?? null, updated: n.meta.updated || '', nodes: graph.nodes.size, problems: validateSop(graph) }
    })
    .sort((a, b) => a.domain.localeCompare(b.domain) || a.title.localeCompare(b.title))

  function find(ref) {
    const all = store.allNotes("kind='procedure'")
    return all.find((n) => n.id === ref) || all.find((n) => n.title === ref) || all.find((n) => n.title.includes(ref)) || null
  }

  function show(ref, context = {}) {
    const n = find(ref)
    if (!n) throw new Error(`没有这个流程：${ref}`)
    const graph = parseSop(n.body)
    const route = routeSop(graph, context)
    return { id: n.id, title: n.title, version: Number(n.meta.version || 1), status: n.status, problems: validateSop(graph), route, text: renderRoute(n, route, context) }
  }

  function writeIndex() {
    const rows = list()
    const dir = join(config.vault, '流程')
    mkdirSync(dir, { recursive: true })
    const lines = ['# 流程索引', '', `自动生成于 ${new Date().toISOString().slice(0, 16).replace('T', ' ')}，请勿手改（改流程请直接改对应文件）。`, '',
      '| 流程 | 领域 | 状态 | 版本 | 执行/通过 | 增量占比 | 触发词 | 结构问题 |', '|---|---|---|---|---|---|---|---|',
      ...rows.map((r) => `| [[${r.title}]] | ${r.domain} | ${r.status} | v${r.version} | ${r.runs}/${r.passed} | ${r.delta_score ?? '—'} | ${r.triggers.slice(0, 4).join('、')} | ${r.problems.length ? r.problems.length + ' 处' : '—'} |`)]
    writeFileSync(join(dir, '_索引.md'), lines.join('\n') + '\n')
    return { total: rows.length, path: '流程/_索引.md' }
  }

  return { list, find, show, writeIndex, rollback: (ref, v) => { const n = find(ref); if (!n) throw new Error(`没有这个流程：${ref}`); return rollbackSop({ vault, config }, n, v) } }
}
