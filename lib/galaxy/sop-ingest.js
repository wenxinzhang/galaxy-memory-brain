/**
 * 流程入库（docs/procedure-knowledge.md §3–§5、§13.5）：
 *   提炼出的流程草稿 → 确定性门控 → 知识边界探测（模型全会的不入库）→ 找同一件事的已有流程
 *     → 没有：写成新的 SOP 文件（Mermaid 流程图 + 节点细节），状态 candidate
 *     → 有：让模型把新草稿并进已有流程图（新步骤、网关分支、异常路径），直接写回，版本 +1
 * 被拒的写进 `_系统/入库记录/拒收-*.jsonl`，探测结果写进 `探测-*.jsonl`。
 */
import { dot, parseJsonObject } from './llm.js'
import { embedText } from './store.js'
import { safeTitle } from './vault.js'
import { EPHEMERAL } from './distill-rules.js'
import { rejectLog } from './admission.js'
import { DELTA_REJECT, probeLog, probeProcedure } from './novelty.js'
import { parseSop, saveSopVersion, validateSop } from './sop.js'

const str = (v) => (typeof v === 'string' ? v.trim() : '')
const safe = (s) => String(s).replace(/[|\[\]{}"<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)

/** 去掉含临时状态（提交号、进程号、进度）的那一句，其余句子保留（§3.4）。 */
export function dropEphemeral(text) {
  const s = str(text)
  if (!s || !EPHEMERAL.test(s)) return s
  return (s.match(/[^。；;！!？?\n]+[。；;！!？?\n]?/g) || []).filter((x) => !EPHEMERAL.test(x)).join('').trim().replace(/^[，,；;。]+|[，,；;]+$/g, '')
}

/** 门控：返回 { ok, draft, reason }。临时状态只删那一句，不丢整个流程。 */
export function gateProcedure(p, resolve) {
  const title = str(p.title)
  const steps = (Array.isArray(p.steps) ? p.steps : []).map((s, i) => ({
    id: /^S\d+$/.test(str(s.id)) ? str(s.id) : `S${i + 1}`, title: str(s.title), stage: str(s.stage),
    how: dropEphemeral(s.how), check: dropEphemeral(s.check),
    rules: (Array.isArray(s.rules) ? s.rules : []).map(dropEphemeral).filter(Boolean).join('；'),
    exceptions: (Array.isArray(s.exceptions) ? s.exceptions : []).map((e) => ({ signal: str(e.signal), action: dropEphemeral(e.action), verified: e.verified === true })).filter((e) => e.signal && e.action),
    branch: s.branch && str(s.branch.question) ? { question: str(s.branch.question), options: (Array.isArray(s.branch.options) ? s.branch.options : []).map((o) => ({ when: str(o.when), goto: str(o.goto) })).filter((o) => o.when && o.goto) } : null,
    evidence: resolve(s.evidence).refs,
  })).filter((s) => s.title)
  if (!title) return { ok: false, reason: '流程缺少标题' }
  if (steps.length < 3) return { ok: false, reason: '少于 3 个步骤，不构成流程' }
  if (!str(p.acceptance)) return { ok: false, reason: '没有验收标准' }
  if (steps.some((s) => !s.evidence.length)) return { ok: false, reason: '有步骤找不到对话出处' }
  const ev = resolve(p.evidence)
  const evidence = [...new Set([...ev.refs, ...steps.flatMap((s) => s.evidence)])]
  return { ok: true, draft: { title: safeTitle(title), domain: str(p.domain), triggers: (Array.isArray(p.triggers) ? p.triggers : []).map(str).filter(Boolean).slice(0, 8), stages: (Array.isArray(p.stages) ? p.stages : []).map(str).filter(Boolean), steps, acceptance: str(p.acceptance), evidence, verified: ev.hasUser || steps.some((s) => s.exceptions.some((e) => e.verified)) } }
}

/** 草稿 → SOP 正文（Mermaid 流程图 + 节点细节）。步骤按顺序连成主路径；step.branch 生成网关；异常生成虚线边。 */
export function renderSopBody(d, labels = null) {
  const graph = ['```mermaid', 'flowchart TD']; const details = []
  let e = 0; let gw = 0
  const ids = new Set(d.steps.map((s) => s.id))
  d.steps.forEach((s, i) => {
    const next = d.steps[i + 1]
    graph.push(`  ${s.id}[${safe(s.title)}]`)
    if (s.branch && s.branch.options.length >= 2 && s.branch.options.every((o) => ids.has(o.goto))) {
      const g = `G${++gw}`
      graph.push(`  ${s.id} --> ${g}{${safe(s.branch.question)}}`)
      for (const o of s.branch.options) graph.push(`  ${g} -->|${safe(o.when)}| ${o.goto}`)
      details.push(`### ${g} ${safe(s.branch.question)}`)
    } else if (next) graph.push(`  ${s.id} --> ${next.id}`)
    for (const x of s.exceptions) {
      const eid = `E${++e}`
      graph.push(`  ${s.id} -.->|异常:${safe(x.signal)}| ${eid}[${safe(x.action.split(/[，。；;]/)[0])}]`)
      if (next) graph.push(`  ${eid} --> ${next.id}`)
      details.push(`### ${eid} ${safe(x.action.split(/[，。；;]/)[0])}\n- 做法：${x.action}${x.verified ? '\n- 来源：对话中已验证' : ''}`)
    }
    const lab = labels?.get(s.id)?.label
    details.push([`### ${s.id} ${safe(s.title)}`, s.stage && `- 阶段：${s.stage}`, lab && `- 类型：${lab === 'common' ? '通用' : '增量'}`,
      s.how && `- 做法：${lab === 'common' ? s.how.split(/[。；;]/)[0] : s.how}`, s.check && `- 检查点：${s.check}`, s.rules && `- 规则：${s.rules}`,
      lab && lab !== 'common' && labels.get(s.id).why && `- 与通用做法的差异：${labels.get(s.id).why}`].filter(Boolean).join('\n'))
  })
  graph.push('```')
  return `# ${d.title}\n\n## 适用\n${d.triggers.join('；') || d.title}\n\n## 流程图\n${graph.join('\n')}\n\n## 节点\n${details.join('\n')}\n\n## 验收\n${d.acceptance}\n`
}

const MERGE = `你在维护一张团队的业务流程图（Mermaid flowchart + 节点细节）。现在从新的工作记录里又整理出同一件事的一份流程。
把新流程里**已有流程没有的**内容并进去：新步骤、新的检查点、新的异常处置、适用条件不同的做法。
规则：
- 节点 id：任务 S*、网关 G*、异常处置 E*。已有节点 id 不要改。
- 同一步骤出现两种做法、适用情境不同 → 加一个网关 G*，两种做法各成一条分支，出边写清条件。
- 异常路径用 \`A -.->|异常:信号| E*\`，处置完连回主路径。
- 新流程里和已有流程一致的内容不要重复加。没有任何新内容时 changed=false。
- 保留文件原有的段落结构（## 适用 / ## 流程图 / ## 节点 / ## 验收）。
只输出 JSON：{"changed":true|false,"reason":"一句话说明改了什么","body":"完整的新正文（changed=false 时为空）"}`

export function createSopIngest(g) {
  const { store, vault, llm, config } = g
  const reject = rejectLog(config.vault)
  const logProbe = probeLog(config.vault)

  async function findSame(d) {
    const all = store.allNotes("kind='procedure' AND status NOT IN ('archived','superseded')")
    if (!all.length) return null
    const trig = new Set(d.triggers.map((t) => t.toLowerCase()))
    let best = null
    let qv = null
    try { qv = (await llm.embed([embedText({ title: d.title, body: d.triggers.join('\n') })]))[0] } catch { qv = null }
    const vecs = qv ? store.vectors() : new Map()
    for (const n of all) {
      const overlap = [].concat(n.meta.triggers || []).some((t) => trig.has(String(t).toLowerCase())) || n.title === d.title
      const sim = qv && vecs.get(n.id) ? dot(qv, vecs.get(n.id)) : 0
      if ((overlap || sim >= config.mergeSimilarity) && (!best || sim > best.sim)) best = { note: n, sim }
    }
    return best?.note || null
  }

  async function mergeInto(note, d, session) {
    let out
    try {
      out = parseJsonObject(await llm.chat([{ role: 'system', content: MERGE }, { role: 'user', content: `## 已有流程（v${note.meta.version || 1}）\n${note.body}\n\n## 新整理的流程\n${renderSopBody(d)}` }]))
    } catch (e) { return { action: 'merge_failed', error: e.message } }
    const sessions = [...new Set([...[].concat(note.meta.sessions || []), session].filter(Boolean))].slice(-50)
    const evidence = [...new Set([...[].concat(note.meta.evidence || []), ...d.evidence])].slice(-100)
    // 步骤一致：只追加出处，版本和 runs 都不变（复述不是印证，§5）
    if (!out.changed || !str(out.body)) { vault.updateMeta(note.path, { sessions, evidence }); return { action: 'unchanged', id: note.id } }
    const before = parseSop(note.body); const after = parseSop(out.body)
    const problems = validateSop(after)
    // 合并只能加不能丢：已有节点 id 不许消失，验收标准不许丢（丢了 sop-bridge 就不再发布这个流程）
    const lost = [...before.nodes.keys()].filter((id) => !after.nodes.has(id))
    if (lost.length) problems.push(`已有节点被删掉：${lost.slice(0, 5).join('、')}`)
    if (/## 验收\s*\n\s*\S/.test(note.body) && !/## 验收\s*\n\s*\S/.test(out.body)) problems.push('验收标准丢了')
    if (problems.length) { reject({ source: 'sop-merge', kind: 'procedure', title: note.title, reason: `合并结果结构不合法：${problems.slice(0, 3).join('；')}`, session }); return { action: 'merge_invalid', problems } }
    const r = saveSopVersion({ vault, config }, note, { body: out.body, actor: `model:${llm.lastModel || ''}`, reason: str(out.reason) || '并入新的工作记录', patch: { sessions, evidence } })
    return { action: 'revised', id: note.id, ...r }
  }

  /** 处理一份提炼出的流程。返回 { action: created|revised|unchanged|rejected, … } */
  async function ingest(raw, { resolve, session }) {
    const gated = gateProcedure(raw, resolve)
    if (!gated.ok) { reject({ source: 'distill', kind: 'procedure', title: str(raw?.title), reason: gated.reason, session }); return { action: 'rejected', reason: gated.reason } }
    const d = gated.draft
    const same = await findSame(d)
    if (same) return mergeInto(same, d, session)
    const probe = await probeProcedure(llm, d)
    if (probe) logProbe({ title: d.title, model: probe.model, models: probe.models, delta_score: probe.delta_score, labels: Object.fromEntries(probe.labels), only_in_a: probe.only_in_a, session })
    const hasException = d.steps.some((s) => s.exceptions.length)
    const keyPoints = d.steps.some((s) => (s.exceptions.length || s.rules || s.check) && s.evidence.length && probe?.labels.get(s.id)?.label !== 'common')
    if (probe && (probe.delta_score === 0 || (probe.delta_score < DELTA_REJECT && !hasException && !keyPoints))) {
      reject({ source: 'probe', kind: 'procedure', title: d.title, reason: `参数化知识：模型盲写已覆盖（增量占比 ${probe.delta_score}）`, model: probe.model, session, evidence: d.evidence.slice(0, 3) })
      return { action: 'rejected', reason: 'parametric', delta_score: probe.delta_score }
    }
    const body = renderSopBody(d, probe?.labels)
    const problems = validateSop(parseSop(body))
    if (problems.length) { reject({ source: 'distill', kind: 'procedure', title: d.title, reason: `流程图结构不合法：${problems.slice(0, 3).join('；')}`, session }); return { action: 'rejected', reason: 'invalid' } }
    const note = vault.create({ kind: 'procedure', title: d.title, meta: {
      status: 'candidate', version: 1, domain: d.domain, triggers: d.triggers, stages: d.stages, verified: d.verified,
      delta_score: probe?.delta_score ?? null, probe_model: probe?.model || '', probe_models: probe?.models ? `盲写 ${probe.models.blind}；对齐 ${probe.models.align}` : '', probe_at: probe ? new Date().toISOString().slice(0, 10) : '',
      sessions: [session], evidence: d.evidence, origin: 'distilled', generated: { by: `model:${llm.lastModel || config.llmModel}`, at: new Date().toISOString() },
    }, body })
    return { action: 'created', id: note.id, path: note.path, delta_score: probe?.delta_score ?? null }
  }

  return { ingest }
}
