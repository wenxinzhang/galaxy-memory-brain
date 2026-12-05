/**
 * SOP 文件 ⇄ 执行流水（workflows.js）的桥：
 *   - syncDefinitions：把 `流程/*.md` 的流程图压成 workflows 的步骤定义（按情境的网关展开成步骤说明），
 *     定义变了就在 galaxy_workflow_versions 里生成新快照，执行记录绑定当时的版本。
 *   - recordOutcome：一次执行回报 passed/failed 时，把 runs/passed 写回 SOP 文件的 frontmatter；
 *     候选流程被 2 个不同任务验收通过 → 转正；最近 5 次失败 ≥ 3 → needs_review。
 *   - writeBranch：异常分支转正后，直接写进流程图（新异常节点 + 虚线边），版本 +1。模型的修订直接生效。
 */
import { parseSop, saveSopVersion, validateSop } from './sop.js'

const slug = (s) => String(s).replace(/[^\w.\/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'sop'

export function definitionFromSop(note) {
  const g = parseSop(note.body)
  const steps = [...g.nodes.values()].filter((n) => n.shape !== 'exception').map((n) => {
    if (n.shape === 'gateway') {
      const outs = g.edges.filter((e) => e.from === n.id && !e.exception).map((e) => `${e.cond} → ${g.nodes.get(e.to)?.title || e.to}`)
      return { id: n.id, instruction: `判断「${n.title}」：${outs.join('；')}` }
    }
    const ex = g.edges.filter((e) => e.from === n.id && e.exception).map((e) => `异常「${e.cond}」→ ${g.nodes.get(e.to)?.title || e.to}`)
    return { id: n.id, instruction: [n.title, n.how && `做法：${n.how}`, n.check && `检查点：${n.check}`, ...ex].filter(Boolean).join('；').slice(0, 2000) }
  })
  const acceptance = (/## 验收\s*\n([\s\S]*?)(\n## |$)/.exec(note.body) || [])[1]?.trim() || steps.at(-1)?.instruction || '按流程完成'
  return {
    id: slug(note.meta.workflow_id || note.id), project: note.meta.project ? String(note.meta.project) : '*',
    title: note.title.slice(0, 120), triggers: [].concat(note.meta.triggers || [note.title]).slice(0, 12),
    environments: [].concat(note.meta.environments || []), steps, acceptance: acceptance.slice(0, 2000), sop_version: Number(note.meta.version || 1),
    graph: (/```mermaid[\s\S]*?```/.exec(note.body) || [''])[0] + '\n\n## 节点\n' + ((/\n## 节点\s*\n([\s\S]*?)(\n## (?!节点)|$)/.exec(note.body) || [])[1] || ''),
  }
}

export function createSopBridge(g, workflows) {
  const { store, vault, config } = g
  const notes = () => store.allNotes("kind='procedure' AND status NOT IN ('archived','superseded')")

  function syncDefinitions() {
    const out = { synced: 0, changed: 0, errors: [] }
    for (const n of notes()) {
      const graph = parseSop(n.body)
      if (!graph.hasGraph) continue
      const problems = validateSop(graph)
      // 发布校验：结构合法、有验收标准；不合格的不发布，执行时继续用上一个合格版本
      if (!/## 验收\s*\n\s*\S/.test(n.body)) problems.push('缺少验收标准')
      if (problems.length) { out.errors.push({ title: n.title, error: problems.join('；') }); continue }
      try { const r = workflows.upsert(definitionFromSop(n)); out.synced++; if (r.changed) out.changed++ } catch (e) { out.errors.push({ title: n.title, error: e.message }) }
    }
    return out
  }

  const byWorkflow = (workflowId) => notes().find((n) => slug(n.meta.workflow_id || n.id) === workflowId)

  async function recordOutcome(workflowId, { passed, taskId }) {
    const n = byWorkflow(workflowId)
    if (!n) return null
    const recent = [].concat(n.meta.recent || []).slice(-4).concat(passed ? 'p' : 'f')
    const tasks = [...new Set([].concat(n.meta.passed_tasks || []).concat(passed && taskId ? [taskId] : []))].slice(-20)
    const patch = { runs: Number(n.meta.runs || 0) + 1, passed: Number(n.meta.passed || 0) + (passed ? 1 : 0), recent, passed_tasks: tasks }
    let status = n.status
    if (n.status === 'candidate' && tasks.length >= 2) status = 'active'
    if (recent.filter((x) => x === 'f').length >= 3) status = 'needs_review'
    if (status !== n.status) patch.status = status
    vault.updateMeta(n.path, patch)
    await store.sync(vault, null)
    return { title: n.title, status, ...patch }
  }

  /** 把一个转正的异常分支写进流程图：新增 E 节点 + 虚线边 + 节点细节，直接生效。 */
  async function writeBranch(workflowId, { stepId, signal, action, baseVersion }) {
    const n = byWorkflow(workflowId)
    if (!n) return null
    // 基准版本：分支是在哪个 SOP 版本上验证的；文件已被改到更新版本且该步骤不在了，就不盲写
    if (baseVersion && Number(n.meta.version || 1) !== baseVersion && !parseSop(n.body).nodes.has(stepId)) return { skipped: `基准 v${baseVersion} 的步骤 ${stepId} 在当前版本已不存在` }
    const g0 = parseSop(n.body)
    if (g0.edges.some((e) => e.exception && e.from === stepId && e.cond === signal)) return { skipped: '已在图里' }
    const ids = [...g0.nodes.keys()].filter((id) => /^E\d+$/.test(id)).map((id) => Number(id.slice(1)))
    const eid = `E${(ids.length ? Math.max(...ids) : 0) + 1}`
    const safe = (s) => String(s).replace(/[|\[\]{}"]/g, ' ').slice(0, 60)
    const back = g0.edges.find((e) => e.from === stepId && !e.exception)?.to
    const lines = [`  ${stepId} -.->|异常:${safe(signal)}| ${eid}[${safe(action.split(/[，。；;]/)[0])}]`, ...(back ? [`  ${eid} --> ${back}`] : [])]
    let body = n.body.replace(/(```mermaid[\s\S]*?)(\n```)/, (all, a, b) => `${a}\n${lines.join('\n')}${b}`)
    const detail = `### ${eid} ${safe(action.split(/[，。；;]/)[0])}\n- 做法：${action}\n- 来源：执行中解决、另一任务验证通过\n`
    body = /\n## 节点\s*\n/.test(body) ? body.replace(/(\n## 节点\s*\n[\s\S]*?)(\n## (?!节点)|$)/, (all, a, b) => `${a.trimEnd()}\n${detail}${b}`) : `${body.trimEnd()}\n\n## 节点\n${detail}`
    const problems = validateSop(parseSop(body))
    if (problems.length) return { skipped: `写回后结构不合法：${problems.slice(0, 2).join('；')}` }
    const r = saveSopVersion({ vault, config }, n, { body, actor: 'model', reason: `步骤 ${stepId} 新增异常分支「${signal}」` })
    await store.sync(vault, null)
    return { title: n.title, node: eid, ...r }
  }

  return { syncDefinitions, recordOutcome, writeBranch }
}
