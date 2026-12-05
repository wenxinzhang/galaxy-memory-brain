/**
 * 项目生命周期模型（总分结构 + 渐进加载）。
 *
 *   流程/<生命周期名>/总纲.md        kind: lifecycle  —— 阶段图（Mermaid）、阶段表、岗位表、裁剪规则。总是先加载这一个。
 *   流程/<生命周期名>/<NN 阶段名>.md  kind: phase      —— 一个阶段：准入/准出、交付物清单（含编制依据、模板、RACI）、
 *                                                      活动流程图（复用 sop.js 的图格式）。按需加载。
 *   _参考库/…                                          —— 原件仓库，不进索引；阶段卡用「出处：」指向它，查证时才读。
 *
 * 一个模型，多个视图：岗位视图从同一份模型里按 RACI 筛出来，不另存副本。
 * 冲突优先级：大脑里的做法（team）> 标准规范（standard）> 模型通识（model）。
 */
import { parseSop, routeSop } from './sop.js'

export const SOURCE_RANK = { team: 0, standard: 1, model: 2 }
const SOURCE_LABEL = { team: '团队做法', standard: '标准', model: '通识' }

/** 解析 Markdown 表格：返回对象数组，表头作键。 */
export function parseTable(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith('|'))
  if (lines.length < 2) return []
  const cells = (l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
  const head = cells(lines[0])
  return lines.slice(2).map((l) => Object.fromEntries(cells(l).map((c, i) => [head[i] || `c${i}`, c])))
}

const section = (body, name) => (new RegExp(`\\n## ${name}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`).exec(`\n${body}`) || [])[1] || ''

/** 总纲：阶段表（序号、阶段、阶段卡、准出条件）、岗位表、裁剪规则。 */
export function parseOverview(note) {
  const phases = parseTable(section(note.body, '阶段')).map((r) => ({
    no: r['序号'] || '', name: r['阶段'] || '', card: (/\[\[([^\]|#]+)/.exec(r['阶段卡'] || '') || [])[1] || '', exit: r['准出条件'] || '',
  })).filter((p) => p.name)
  const roles = parseTable(section(note.body, '岗位')).map((r) => ({ role: r['岗位'] || '', duty: r['职责'] || '', bot: r['Bot'] || '' })).filter((r) => r.role)
  const tailoring = parseTable(section(note.body, '裁剪')).map((r) => ({ when: r['情境'] || '', rule: r['裁剪'] || '', source: r['来源'] || '' })).filter((r) => r.when)
  return { phases, roles, tailoring, graph: parseSop(note.body) }
}

/** 阶段卡：准入/准出、交付物清单、活动流程图。 */
export function parsePhase(note) {
  const deliverables = parseTable(section(note.body, '交付物')).map((r) => ({
    id: r['编号'] || '', name: r['交付物'] || '', basis: r['编制依据'] || '', template: r['模板'] || '',
    R: r['R'] || '', A: r['A'] || '', C: r['C'] || '', I: r['I'] || '', done: r['准出条件'] || '',
    source: ['team', 'standard', 'model'].includes(r['来源']) ? r['来源'] : (r['来源'] || '').includes('标准') ? 'standard' : (r['来源'] || '').includes('通识') ? 'model' : 'team',
    when: r['适用'] || '',
  })).filter((d) => d.name)
  const list = (name) => section(note.body, name).split('\n').map((l) => l.replace(/^\s*-\s*/, '').trim()).filter(Boolean)
  return { entry: list('准入条件'), exit: list('准出条件'), deliverables, rules: list('规则'), activities: parseSop(note.body) }
}

const mentions = (cell, role) => String(cell || '').split(/[、,，/]/).map((s) => s.trim()).includes(role)

/** 裁剪：情境事实命中「适用」列的保留；「适用」为空的总是保留。 */
function applies(d, facts) {
  if (!d.when) return true
  const w = d.when.toLowerCase()
  return facts.some((f) => f && (w.includes(String(f).toLowerCase()) || String(f).toLowerCase().includes(w)))
}

/**
 * 渐进加载：先总纲，再只读当前阶段的卡；岗位视图从同一份模型筛出。
 * opts: { phase, role, facts, instance }  instance 为项目实例（各交付物状态与证据），可选。
 */
export function createLifecycle(g) {
  const { store } = g
  const overviews = () => store.allNotes("kind='lifecycle' AND status NOT IN ('archived','superseded')")
  const find = (ref) => overviews().find((n) => n.id === ref || n.title === ref || n.path.includes(`/${ref}/`)) || overviews()[0] || null
  const phaseCard = (overview, title) => store.allNotes("kind='phase'").find((n) => n.title === title && n.path.startsWith(overview.path.replace(/\/[^/]+$/, '/')))
    || store.getByTitle?.(title)

  function load(ref, { phase = '', role = '', facts = [], instance = null } = {}) {
    const ov = find(ref)
    if (!ov) throw new Error('还没有生命周期总纲（流程/<名称>/总纲.md）')
    const o = parseOverview(ov)
    const current = o.phases.find((p) => p.name === phase || p.no === phase) || null
    const out = {
      lifecycle: { id: ov.id, title: ov.meta.lifecycle || ov.title, version: Number(ov.meta.version || 1) },
      phases: o.phases.map((p) => ({ no: p.no, name: p.name, exit: p.exit, current: p === current })),
      roles: o.roles, tailoring: o.tailoring.filter((t) => applies({ when: t.when }, facts)),
      loaded: [ov.path],
    }
    if (!current) return out
    const card = phaseCard(ov, current.card || current.name)
    if (!card) { out.phase = { name: current.name, missing_card: true }; return out }
    out.loaded.push(card.path)
    const p = parsePhase(card)
    const ds = p.deliverables.filter((d) => applies(d, facts))
    const view = role ? {
      produce: ds.filter((d) => mentions(d.R, role)),
      approve: ds.filter((d) => mentions(d.A, role)),
      review: ds.filter((d) => mentions(d.C, role)),
      informed: ds.filter((d) => mentions(d.I, role)),
    } : null
    const status = instance ? ds.map((d) => ({ id: d.id, name: d.name, ...(instance[d.id] || { state: '待验', evidence: '' }) })) : null
    const route = routeSop(p.activities, { facts })
    out.phase = {
      name: current.name, card: card.title, version: Number(card.meta.version || 1),
      entry: p.entry, exit: p.exit, rules: p.rules,
      deliverables: ds.map((d) => ({ ...d, source_label: SOURCE_LABEL[d.source] })).sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source]),
      ...(view ? { view } : {}),
      ...(status ? { status, blocking: status.filter((s) => s.state !== '已确认').map((s) => s.name) } : {}),
      activities: route.steps.filter((s) => !s.gateway).map((s) => ({ id: s.id, title: s.title, how: s.how, check: s.check })),
      pending_gateways: route.undecided,
    }
    return out
  }

  return { load, list: () => overviews().map((n) => ({ id: n.id, title: n.meta.lifecycle || n.title, path: n.path })) }
}

/** 渲染给智能体：总纲一屏，当前阶段展开；岗位视图只列与该岗位有关的交付物。 */
export function renderLifecycle(r, { role = '' } = {}) {
  const L = [`# 生命周期：${r.lifecycle.title}（v${r.lifecycle.version}）`]
  L.push(`阶段：${r.phases.map((p) => (p.current ? `【${p.no} ${p.name}】` : `${p.no} ${p.name}`)).join(' → ')}`)
  if (r.tailoring.length) L.push(`裁剪：${r.tailoring.map((t) => `${t.when} → ${t.rule}`).join('；')}`)
  if (!r.phase) return L.join('\n')
  const p = r.phase
  if (p.missing_card) return [...L, `（${p.name} 阶段卡还没有）`].join('\n')
  L.push('', `## 当前阶段：${p.name}`)
  if (p.entry.length) L.push(`准入：${p.entry.join('；')}`)
  if (p.exit.length) L.push(`准出：${p.exit.join('；')}`)
  const row = (d) => `- ${d.id} ${d.name}〔${d.source_label}〕${d.basis ? ` 依据 ${d.basis}` : ''}${d.template ? ` 模板 ${d.template}` : ''}${d.done ? ` ｜完成：${d.done}` : ''}`
  if (p.view) {
    for (const [k, label] of [['produce', `${role} 负责编写`], ['approve', `${role} 批准`], ['review', `${role} 参与评审`], ['informed', `${role} 需知悉`]]) if (p.view[k].length) L.push(`### ${label}`, ...p.view[k].map(row))
  } else L.push('### 交付物', ...p.deliverables.map(row))
  if (p.status) L.push('### 本项目状态', ...p.status.map((s) => `- ${s.id} ${s.name}：${s.state}${s.evidence ? `（${s.evidence}）` : ''}`))
  if (p.rules.length) L.push('### 规则', ...p.rules.map((x) => `- ${x}`))
  if (p.activities.length) L.push('### 做法', ...p.activities.map((a) => `- ${a.id} ${a.title}${a.how ? `：${a.how}` : ''}`))
  return L.join('\n')
}
