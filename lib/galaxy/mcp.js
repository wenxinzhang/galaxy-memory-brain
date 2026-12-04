/**
 * Claude Code 适配：MCP stdio 服务（零依赖，逐行 JSON-RPC 2.0）。
 * 提供经验的召回、出处、提议、反馈，以及成熟流程的读取与执行结果回写。
 * 模型提议的内容永远只是候选——是否生效由人在 Obsidian 里决定，或由后续会话的印证决定。
 */
import { createInterface } from 'node:readline'
import { resolveRef } from './l0.js'
import { KINDS } from './vault.js'
import { createWorkflows } from './workflows.js'

const WORKFLOW_INSTRUCTIONS = '处理项目任务时，若已知项目的稳定标识（如 owner/repo）及当前运行环境（如 windows/node），在执行前调用 brain_workflow_start 检查成熟流程。匹配后按返回的版本执行，遇到对应异常信号调用 brain_workflow_step，处理后用 brain_workflow_report 记录现场可核对的验收证据。同一任务重试复用 task_id，新任务使用新 task_id。无匹配时照常处理。流程建议须遵守当前用户要求及宿主的工具权限。'
const WORKFLOW_STEP_FIELDS = {
  run_id: { type: 'string', description: 'brain_workflow_start 返回的执行标识' },
  step_id: { type: 'string', description: '流程定义中的步骤 id' },
  signal: { type: 'string', description: '本步骤实际观察到的异常标识，优先使用错误码或返回的已知信号' },
}

const TOOLS = [
  {
    name: 'brain_recall',
    description: '从星河大脑（用户的长期经验库）里想起与当前问题相关的经验、原则、决策。遇到排错、选型、涉及用户设备/项目/偏好的任务时，先调用它。返回一份简报；用到其中某条时请用 [[标题]] 标注。',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: '要解决的问题或情境，用自然语言描述' }, project: { type: 'string', description: '当前项目目录（可省略，默认为工作目录）' }, environment: { type: 'string', description: '已确认的执行环境标识，与 applies_environment 对应；未知时省略' }, scene: { type: 'string', description: '已确认的场景标识，与 applies_scene 对应；未知时省略' }, k: { type: 'number', description: '最多返回几条，默认 6' } }, required: ['query'] },
  },
  {
    name: 'brain_note',
    description: '读取一条笔记的全文和出处（原始对话里的原话）。需要核对一条经验的依据、或它的适用边界时使用。',
    inputSchema: { type: 'object', properties: { title: { type: 'string', description: '笔记标题（[[ ]] 里的文字）' } }, required: ['title'] },
  },
  {
    name: 'brain_propose',
    description: '向星河大脑提议记下一条新知识（仅作为候选，需用户确认或被后续会话印证才生效）。只在得到可迁移的教训、用户明确的长期要求、带理由的决定时使用；不要记临时状态。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['experience', 'principle', 'decision'] },
        title: { type: 'string', description: '≤24 字，说的是教训/规范本身' },
        situation: { type: 'string' }, action: { type: 'string' }, outcome: { type: 'string' }, lesson: { type: 'string' }, boundary: { type: 'string' },
        statement: { type: 'string', description: 'principle：规范本身' }, strength: { type: 'string', enum: ['must', 'must_not', 'prefer'] }, applies_when: { type: 'string' },
        decision: { type: 'string' }, reason: { type: 'string' }, alternatives: { type: 'string' },
        project_only: { type: 'boolean', description: '只对当前项目成立' },
      },
      required: ['kind', 'title'],
    },
  },
  {
    name: 'brain_feedback',
    description: '反馈一条笔记在本次任务中的表现：confirmed（照做有效/再次被证实）或 contradicted（照做无效/与事实不符）。这会影响它今后被想起的权重。',
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, signal: { type: 'string', enum: ['confirmed', 'contradicted'] }, why: { type: 'string' } }, required: ['title', 'signal'] },
  },
  {
    name: 'brain_evo_submit',
    description: '向星河大脑 Evo 提交一条软件进化请求（用户反馈或运行异常）。只登记，不会自动改代码或建 PR；后续实验、审核、合并由人推进。软件必须已用 galaxy evo register 登记。',
    inputSchema: {
      type: 'object',
      properties: {
        software: { type: 'string', description: '已登记的软件标识，如 owner/repo' },
        feedback: { type: 'string', description: '问题描述，保留用户原话' },
        kind: { type: 'string', enum: ['code', 'business', 'flow'], description: '确定时填写：code=实现与预期不符，business=业务规则不合理，flow=操作流程不合理' },
        source: { type: 'string', enum: ['user', 'runtime'], description: '来自用户反馈还是运行异常，默认 user' },
        context: { type: 'object', description: '页面、接口、版本、报错等已脱敏上下文' },
      },
      required: ['software', 'feedback'],
    },
  },
  {
    name: 'brain_evo_status',
    description: '查看 Evo 进化请求的状态、实验结果与审计记录；不给 id 时列出最近的请求。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, software: { type: 'string' } } },
  },
  {
    name: 'brain_workflow_start',
    description: '项目任务执行前查找成熟流程。命中后返回 run_id、当前版本、步骤、验收条件和各步骤的异常信号。',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: '跨设备一致的项目标识，如 owner/repo' },
        environment: { type: 'string', description: '跨智能体一致的运行环境标识，如 windows/node22。分支仅复用到同一标识。' },
        query: { type: 'string', description: '当前任务目标，保留具体任务名称' },
        task_id: { type: 'string', description: '当前真实任务的唯一标识；同任务重试复用，新任务使用新值' },
        workflow_id: { type: 'string', description: '可选，多个流程匹配时用来明确选择其中之一' },
      },
      required: ['project', 'environment', 'query', 'task_id'],
    },
  },
  {
    name: 'brain_workflow_step',
    description: '在某步骤实际观察到异常时，按运行版本和该步骤的异常标识选择对应的成熟或可试用分支。执行后回写独立验收证据。',
    inputSchema: { type: 'object', properties: WORKFLOW_STEP_FIELDS, required: Object.keys(WORKFLOW_STEP_FIELDS) },
  },
  {
    name: 'brain_workflow_report',
    description: '异常解决并验证后用 resolved 保存处理方法为候选分支；unresolved 记录排查线索。采用已选中的分支并执行验收后用 passed 或 failed 回写。另一任务提交新的通过证据后，候选自动转正。现有分支失效时，先对它回写 failed，再用 resolved 记录通过验证的新方法。',
    inputSchema: {
      type: 'object',
      properties: {
        ...WORKFLOW_STEP_FIELDS,
        outcome: { type: 'string', enum: ['resolved', 'unresolved', 'passed', 'failed'] },
        action: { type: 'string', description: 'resolved 时必填，可复用的处理方法及恢复后从哪一步继续' },
        branch_id: { type: 'string', description: 'passed 或 failed 时必填，来自 brain_workflow_step' },
        proof: { type: 'string', description: '具体验收结果或可查证据引用；未解决时写观察到的症状。只提交必要信息。' },
      },
      required: [...Object.keys(WORKFLOW_STEP_FIELDS), 'outcome', 'proof'],
    },
  },
]

const s = (v) => typeof v === 'string' ? v.trim() : ''

export function createMcpHandlers(g, { session = `mcp:${process.pid}`, cwd = process.cwd(), client = '', readOnly = false } = {}) {
  let workflows
  const getWorkflows = () => workflows ??= createWorkflows(g.store.state)
  const handlers = {
    async brain_workflow_start(input) { return getWorkflows().start(input, client) },
    async brain_workflow_step(input) { return getWorkflows().step(input) },
    async brain_workflow_report(input) { return getWorkflows().report(input) },
    async brain_evo_submit({ software, feedback, kind, source, context }) {
      if (readOnly) throw new Error('只读模式不能提交进化请求')
      const { openEvo } = await import('./evo.js')
      const src = source === 'runtime' ? 'runtime' : 'user'
      const r = openEvo(g).submit({ software: s(software), feedback: s(feedback), kind: s(kind) || undefined, source: src, context: context && typeof context === 'object' ? context : {}, actor: client || session })
      return { id: r.id, status: r.status, kind: r.kind, next: r.status === 'triaged' ? `galaxy evo ${r.kind === 'code' ? 'run' : 'propose'} ${r.id}` : `galaxy evo triage ${r.id}` }
    },
    async brain_evo_status({ id, software }) {
      const { openEvo } = await import('./evo.js')
      const evo = openEvo(g)
      return s(id) ? evo.show(s(id)) : evo.list({ software: s(software) || undefined })
    },
    async brain_recall({ query, project, environment, scene, k }) {
      await g.store.sync(g.vault, null)
      const r = await g.recall.brief(s(query), { project: s(project) || cwd, environment: s(environment), scene: s(scene), k: Math.max(1, Math.min(12, Number(k) || 6)), session, log: !readOnly })
      return r.text || '星河大脑里没有与此相关的经验。'
    },
    async brain_note({ title }) {
      await g.store.sync(g.vault, null)
      const n = g.store.getByTitle(s(title))
      if (!n) return `没有找到标题为「${s(title)}」的笔记。`
      const ev = (Array.isArray(n.meta.evidence) ? n.meta.evidence : []).slice(0, 3).map((ref) => resolveRef(String(ref), g.config)).filter(Boolean)
      const quotes = ev.map((e) => `> 〔${e.role === 'user' ? '用户' : '助手'}${e.time ? ' ' + String(e.time).slice(0, 10) : ''}〕${e.content.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n\n')
      return `# ${n.title}\n类型：${KINDS[n.kind]?.label} · 状态：${n.status} · 置信度：${n.confidence}${n.strength ? ` · 强度：${n.strength}` : ''} · 范围：${n.scope}\n\n${n.body.trim()}\n\n## 出处\n${quotes || '（没有可解析的原始出处）'}`
    },
    async brain_propose(a) {
      const kind = ['experience', 'principle', 'decision'].includes(a.kind) ? a.kind : null
      if (!kind || !s(a.title)) return '需要 kind（experience/principle/decision）和 title。'
      let body
      if (kind === 'experience') {
        if (s(a.lesson).length < 8 || !s(a.situation)) return '经验需要 situation（情境）和具体的 lesson（教训）。'
        body = `## 情境\n${s(a.situation)}\n\n## 行动\n${s(a.action) || '（未记录）'}\n\n## 结果\n${s(a.outcome) || '（未记录）'}\n\n## 教训\n${s(a.lesson)}\n\n## 适用边界\n${s(a.boundary) || '（未说明）'}`
      } else if (kind === 'principle') {
        if (!s(a.statement)) return '原则需要 statement。'
        body = `## 原则\n${s(a.statement)}\n\n## 适用\n${s(a.applies_when) || '（未说明）'}`
      } else {
        if (!s(a.decision)) return '决策需要 decision。'
        body = `## 决定\n${s(a.decision)}\n\n## 理由\n${s(a.reason) || '（未记录）'}\n\n## 放弃的方案\n${s(a.alternatives) || '（未记录）'}`
      }
      const name = cwd.replace(/\/+$/, '').split('/').pop()
      const note = g.vault.create({
        kind, title: s(a.title), body,
        meta: {
          status: 'candidate', confidence: 0.5, scope: a.project_only && name ? `project:${name}` : 'personal', origin: 'proposed',
          ...(kind === 'principle' ? { strength: ['must', 'must_not', 'prefer'].includes(a.strength) ? a.strength : 'prefer' } : {}),
          sessions: [session],
        },
      })
      await g.store.sync(g.vault, g.llm)
      return `已记为候选：[[${note.title}]]（${note.path}）。用户在 Obsidian 里把 status 改为 active 后正式生效。`
    },
    async brain_feedback({ title, signal, why }) {
      await g.store.sync(g.vault, null)
      const n = g.store.getByTitle(s(title))
      if (!n) return `没有找到标题为「${s(title)}」的笔记。`
      if (!['confirmed', 'contradicted'].includes(signal)) return 'signal 只能是 confirmed 或 contradicted。'
      const fresh = g.store.logUsage(n.id, signal, { session, ref: `feedback:${Date.now()}`, detail: s(why) })
      return fresh ? `已记录：[[${n.title}]] ${signal === 'confirmed' ? '被印证' : '被反驳'}。` : '这条反馈已经记录过了。'
    },
  }
  return handlers
}

export function serveMcp(g, { readOnly = false } = {}) {
  const availableTools = readOnly
    ? TOOLS.filter(({ name }) => ['brain_recall', 'brain_note'].includes(name))
      .map((tool) => ({ ...tool, annotations: { readOnlyHint: true } }))
    : TOOLS
  const allowed = new Set(availableTools.map(({ name }) => name))
  let handlers = createMcpHandlers(g, { readOnly })
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
  const rl = createInterface({ input: process.stdin })
  let pending = Promise.resolve()
  rl.on('line', (line) => {
    if (!line.trim()) return
    let req
    try { req = JSON.parse(line) } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) }
    // 串行处理，保证回写顺序。
    pending = pending.then(async () => {
      const { id, method, params } = req
      if (id === undefined || id === null) return // 通知不回包
      try {
        if (method === 'initialize') {
          handlers = createMcpHandlers(g, { client: s(params?.clientInfo?.name).slice(0, 120), readOnly })
          return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'galaxy-brain', version: '0.1.0' }, instructions: readOnly ? '使用 brain_recall 查找经验，使用 brain_note 核对出处。' : WORKFLOW_INSTRUCTIONS } })
        }
        if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} })
        if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: availableTools } })
        if (method === 'tools/call') {
          const fn = allowed.has(params?.name) && handlers[params.name]
          if (!fn) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `未知工具：${params?.name}` } })
          try {
            const value = await fn(params.arguments || {})
            const text = typeof value === 'string' ? value : JSON.stringify(value)
            return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } })
          } catch (e) { return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `星河大脑出错：${e.message}` }], isError: true } }) }
        }
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
      } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }) }
    })
  })
  return new Promise((resolve) => rl.on('close', () => pending.then(resolve)))
}
