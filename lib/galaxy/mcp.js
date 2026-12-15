/**
 * Claude Code 适配：MCP stdio 服务（零依赖，逐行 JSON-RPC 2.0）。
 * 提供经验的召回、出处、提议、反馈，以及成熟流程的读取与执行结果回写。
 * 模型提议的内容永远只是候选——是否生效由人在 Obsidian 里决定，或由后续会话的印证决定。
 */
import { createInterface } from 'node:readline'
import { resolveRef } from './l0.js'
import { KINDS } from './vault.js'
import { createWorkflows } from './workflows.js'
import { createSopBridge } from './sop-bridge.js'

const EVO_INSTRUCTIONS = '用户说某个软件（包括星河大脑自己）有问题、希望交给 Evo 改进时，用 brain_evo_submit 登记，feedback 保留用户原话，project 填当前项目目录；如果返回 needs_adoption，把草稿原样给用户看，用户明确同意后才调用 brain_evo_adopt，然后再提交一次。问 Evo 进展时用 brain_evo_status。Evo 只登记和试验，合并永远由人决定，不要替用户承诺"已修好"。'
const WORKFLOW_INSTRUCTIONS = EVO_INSTRUCTIONS + '处理项目任务时，若已知项目的稳定标识（如 owner/repo）及当前运行环境（如 windows/node），在执行前调用 brain_workflow_start 检查成熟流程。匹配后按返回的版本执行，遇到对应异常信号调用 brain_workflow_step，处理后用 brain_workflow_report 记录现场可核对的验收证据。开工时可带 stage（当前阶段）和 facts（如 大项目），按返回的 route 走对应分支，pending_gateways 里的网关需要自己判断。整个任务做完用 brain_workflow_complete 提交一次整体验收。带 stage 开工时返回 delivery（本阶段该出的文档摘要），动手写某份文档前用 brain_delivery_card 取它的说明。同一任务重试复用 task_id，新任务使用新 task_id。无匹配时照常处理。流程建议须遵守当前用户要求及宿主的工具权限。'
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
    name: 'brain_index',
    description: '知识库目录：按关键词列出生效知识的一行摘要（不含正文）。简报不够或被截断时，先用它找到要的卡，再用 brain_note 取全文。',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: '关键词，空格分隔，全部命中才列出；留空列出全部' }, kind: { type: 'string', enum: ['principle', 'procedure', 'decision', 'experience', 'entity'] }, limit: { type: 'number' } } },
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
    description: '向星河大脑 Evo 提交一条软件进化请求。用户在对话里说"这个有问题，交给 Evo""让大脑改进一下 X"时使用。只登记，不会自动合并；登记后可在后台试验，由人审核。software 省略时，如果只登记了一个软件就用它；说的是大脑自己的问题时填 galaxy-memory-brain。',
    inputSchema: {
      type: 'object',
      properties: {
        software: { type: 'string', description: '已登记的软件标识，如 owner/repo；不填时按 project 目录识别' },
        project: { type: 'string', description: '当前项目目录（通常就是工作目录）。没登记过的项目会返回接入草稿' },
        feedback: { type: 'string', description: '问题描述，保留用户原话' },
        kind: { type: 'string', enum: ['code', 'business', 'flow'], description: '确定时填写：code=实现与预期不符，business=业务规则不合理，flow=操作流程不合理' },
        source: { type: 'string', enum: ['user', 'runtime'], description: '来自用户反馈还是运行异常，默认 user' },
        context: { type: 'object', description: '页面、接口、版本、报错等已脱敏上下文' },
      },
      required: ['feedback'],
    },
  },
  {
    name: 'brain_evo_adopt',
    description: '把一个还没接入的项目接入 Evo：在仓库根目录写入 brain_evo_submit 返回的进化契约草稿（evo.json），单独提交这一个文件，然后登记。只有在用户看过草稿并明确同意后才能调用。',
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: '项目目录' }, confirmed: { type: 'boolean', description: '用户已明确同意，必须为 true' } }, required: ['project', 'confirmed'] },
  },
  {
    name: 'brain_evo_status',
    description: '查看 Evo 的进展：不给 id 时列出已登记的软件和最近的请求（状态、尝试次数、最近原因）；给 id 时返回这条请求每次尝试的结果、指标对比和审计记录。用户问"Evo 在干什么""那个问题修好没有"时使用。',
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
        stage: { type: 'string', description: '可选，本次任务所处阶段（如 设计、验收）；只展开这一阶段的做法和检查点' },
        facts: { type: 'array', items: { type: 'string' }, description: '可选，本次任务的情境事实（如 大项目、示例行业），用来走流程图里的网关分支' },
        role: { type: 'string', description: '可选，执行这次任务的岗位（如 后端开发）；带 stage 时只返回与该岗位有关的文档' },
      },
      required: ['project', 'environment', 'query', 'task_id'],
    },
  },
  {
    name: 'brain_delivery_card',
    description: '要动手写某份交付文档时，取它的专门说明：谁写谁审、上下游、编制依据（标准条款）、必备内容、团队做法、裁剪、完成条件。文档名用总纲里的名字或常见别名（如 SRS、需规）。',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: '交付物名称或别名' } }, required: ['name'] },
  },
  {
    name: 'brain_workflow_complete',
    description: '整个任务做完后提交一次整体验收：passed 或 failed，附可回查的业务验收证据（交付文件、签字页、回执、测试报告编号）。一次任务只记一个结果，重复提交不重复计数。和异常分支的试用结果分开记录。',
    inputSchema: { type: 'object', properties: { run_id: WORKFLOW_STEP_FIELDS.run_id, outcome: { type: 'string', enum: ['passed', 'failed'] }, proof: { type: 'string', description: '可回查的验收证据' } }, required: ['run_id', 'outcome', 'proof'] },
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
  {
    name: 'brain_partner',
    description: '主助手协作：调用者身份由宿主启动时给出（GALAXY_PRINCIPAL），权限查本人授权表，参数里的岗位名不算授权。action：context 取按身份/岗位/项目/场景筛过的工作依据（带出处、来源类别、命中或未采用原因）；teach 从用户纠正提议约定（once=true 只对本次 task_id 生效）；confirm 本人确认候选；correct 停用或打回复核；feedback 照做有效/无效/该想起没想起；assign 派工；receipt 交回执（要有实物文件）；signoff 验收签收或打回；cancel；tasks 台账；promote 多个独立任务签收的做法提成候选流程；metrics/replay/report 成长评估。返回 signal 时按信号处理（permission_denied、already_assigned、duplicate_receipt、no_evidence、delivery_failed、evidence_incomplete 等），不要重复派工或重复回执。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['whoami', 'context', 'teach', 'confirm', 'correct', 'feedback', 'assign', 'receipt', 'signoff', 'cancel', 'tasks', 'promote', 'metrics', 'replay', 'report'] },
        query: { type: 'string', description: 'context：要办的事，用自然语言' },
        project: { type: 'string' }, scene: { type: 'string' }, environment: { type: 'string' }, task_id: { type: 'string' },
        id: { type: 'string', description: '知识 id（confirm/correct/feedback）' },
        kind: { type: 'string', enum: ['principle', 'decision'] }, statement: { type: 'string' }, quote: { type: 'string', description: '用户原话' },
        source: { type: 'string', enum: ['correction', 'local', 'external'] }, once: { type: 'boolean' }, confirm: { type: 'boolean' }, dry_run: { type: 'boolean' },
        project_only: { type: 'boolean' }, situation: { type: 'string' }, reason: { type: 'string' }, alternatives: { type: 'string' }, exceptions: { type: 'string' },
        strength: { type: 'string', enum: ['must', 'must_not', 'prefer'] }, aliases: { type: 'array', items: { type: 'string' } }, tags: { type: 'array', items: { type: 'string' } },
        audience: { type: 'array', items: { type: 'string' } }, supersedes: { type: 'string' },
        signal: { type: 'string', enum: ['confirmed', 'contradicted', 'missed'] }, why: { type: 'string' },
        role: { type: 'string' }, goal: { type: 'string' }, criteria: { type: 'array', items: { type: 'string' } }, verifier: { type: 'string' },
        practice: { type: 'object', description: '{key, steps[], scene}：本次采用的做法，用于经验转流程' },
        files: { type: 'array', items: { type: 'string' } }, evidence: { type: 'object', description: '{验收条件: [文件路径]}' }, summary: { type: 'string' }, error: { type: 'string' },
        decision: { type: 'string', enum: ['accept', 'return'] }, missing: { type: 'array', items: { type: 'string' } }, note: { type: 'string' },
        key: { type: 'string' }, status: { type: 'string' }, out: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'brain_delegate',
    description: '主助手委托（一次交代，跟到有结论）：action=delegate 按岗位、项目范围和过往签收结果选执行者，经本机配置的宿主适配器起执行者新会话，收回执后独立验收（逐份核对测试报告的范围、计数、退出码和工作区指纹；专项通过不算全量通过），不合格退回原执行者，最多自动返工两轮，签收后只报告一次；同一委托重复调用会接着原派工继续。testrun 执行测试并留下登记过的报告；verify 只验收不签收；candidates 看可派的人和被跳过的原因；status 看进展；growth 看真实与演练分开的成长指标。返回 stopped_at/signal 时如实转告停在哪一步，不要当作成功。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['delegate', 'testrun', 'verify', 'candidates', 'status', 'growth'] },
        title: { type: 'string' }, project: { type: 'string' }, role: { type: 'string' }, goal: { type: 'string' },
        criteria: { type: 'array', items: { type: 'string' } },
        checks: { type: 'array', items: { type: 'string', enum: ['full', 'no_shrink', 'zero_fail'] }, description: '本次检查项；已确认经验里带检查标签的会自动加上' },
        baseline_tests: { type: 'number', description: '全量基线用例数（no_shrink 用）' },
        workspace: { type: 'string' }, resume: { type: 'boolean' }, task_id: { type: 'string' },
        command: { type: 'string' }, scope: { type: 'string', enum: ['full', 'targeted', 'check'] }, label: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'brain_improve',
    description: '主动改进（第四阶段）：discover 从已授权的派工与判断流水发现重复问题（按任务去重、额度/工具故障/判断失误分开）；propose 为可改进的问题生成登记过的可逆开关提案（写清改哪里、预期、潜在损害、回退）；trial 在隔离回放里跑原方案与候选，用提案之后的新任务做留出检验，结论为 improved/no_improvement/regressed/insufficient；review 只有本人能 approve/reject/disable/rollback；list 列出可见问题、提案和开关。不接受自报分数。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['discover', 'propose', 'trial', 'review', 'list'] },
        problem_id: { type: 'string' }, proposal_id: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject', 'disable', 'rollback'] }, reason: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'brain_judgment',
    description: '个人判断（参考，不是用户选择或执行许可）：advise 按身份、项目、有效期和适用条件筛选同类决策，给首选、备选、证据、反例和反转条件；明确要求优先，证据弱、冲突或无权时保留判断（preferred=null 并说明 abstain）。record 记录一个独立决策（kind=stated 本人明确要求 / inferred 行为推测 / once 一次性例外，必须带 task_id）；outcome 记后续结果（按任务去重）；feedback 纠正（confirm/reject/once/revise/revoke）；list 列出可见决策。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['record', 'outcome', 'advise', 'feedback', 'list'] },
        question: { type: 'string' }, topic: { type: 'string' }, goal: { type: 'string' }, choice: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } }, constraints: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string', description: '本人说明的理由；推测的不会记成本人观点' }, kind: { type: 'string', enum: ['stated', 'inferred', 'once'] },
        project: { type: 'string' }, project_only: { type: 'boolean' }, scene: { type: 'string' }, environment: { type: 'string' },
        task_id: { type: 'string' }, valid_until: { type: 'string' }, strength: { type: 'string', enum: ['must'] }, confirm: { type: 'boolean' },
        id: { type: 'string' }, result: { type: 'string', enum: ['good', 'bad'] }, verdict: { type: 'string', enum: ['confirm', 'reject', 'once', 'revise', 'revoke'] },
        audience: { type: 'array', items: { type: 'string' } }, aliases: { type: 'array', items: { type: 'string' } },
      },
      required: ['action'],
    },
  },
]

const s = (v) => typeof v === 'string' ? v.trim() : ''

export function createMcpHandlers(g, { session = `mcp:${process.pid}`, cwd = process.cwd(), client = '', readOnly = false, principal = process.env.GALAXY_PRINCIPAL || '' } = {}) {
  // 笔记读取的可见性：调用者身份只取宿主给的 GALAXY_PRINCIPAL（或代码注入），工具参数里的身份不算；
  // 规则沿用 partner.js 的 visibleTo 和项目授权。库里还没有授权表（单人使用）时保持原来的单人行为：
  // 项目卡照常可读，私有和限定岗位的卡仍不给（与通用召回一致）。看不到的条目一律按「不存在」回答。
  const access = async () => {
    const { principalOf, projectKey, readGrants, visibleTo } = await import('./partner.js')
    const { associationCardVisible } = await import('./associate.js')
    const p = Object.keys(readGrants(g.config).principals).length
      ? principalOf(g.config, principal)
      : { id: 'local', anonymous: false, roles: [], projects: ['*'], can: [], owner: false }
    const key = (x) => String(projectKey(g.config, x) || x).normalize('NFKC').replace(/\s+/g, '').toLowerCase()
    return (n) => {
      if (!n) return false
      if (n.meta?.association && !associationCardVisible(g.store, n)) return false
      if (visibleTo(n, p)) return false
      const m = /^project:(.+)$/.exec(n.scope || '')
      if (m && !p.owner && !p.projects.includes('*') && !p.projects.some((x) => key(x) === key(m[1]))) return false
      return true
    }
  }
  const notFound = (title) => `没有找到标题为「${s(title)}」的笔记。`
  let workflows
  const getWorkflows = () => workflows ??= createWorkflows(g.store.state)
  let bridge
  const getBridge = () => bridge ??= createSopBridge(g, getWorkflows())
  let partner
  const getPartner = async () => partner ??= (await import('./partner.js')).createPartner({ config: g.config, vault: g.vault, store: g.store, llm: g.llm, session: process.env.GALAXY_SESSION || session })
  let delegator
  let judgment
  const getDelegate = async () => delegator ??= (await import('./delegate.js')).createDelegate({ config: g.config, vault: g.vault, store: g.store, llm: g.llm, session: process.env.GALAXY_SESSION || session })
  const handlers = {
    async brain_delegate(input) {
      const { action, ...args } = input || {}
      if (!['delegate', 'testrun', 'verify', 'candidates', 'status', 'growth'].includes(action)) throw new Error(`未知 action：${action}`)
      if (readOnly && !['candidates', 'status', 'growth'].includes(action)) throw new Error('只读模式不能写入')
      const d = await getDelegate()
      try { return await d[action](args) } catch (e) {
        if (e.signal) return { ok: false, signal: e.signal, message: e.message, ...e.extra }
        throw e
      }
    },
    async brain_improve(input) {
      const { action, score, scores, ...args } = input || {} // 自报分数不收
      if (!['discover', 'propose', 'trial', 'review', 'list'].includes(action)) throw new Error(`未知 action：${action}`)
      if (readOnly && action !== 'list') throw new Error('只读模式不能写入')
      const im = (await import('./improve.js')).createImprove({ config: g.config, vault: g.vault, store: g.store, llm: g.llm, session: process.env.GALAXY_SESSION || session })
      try { return await im[action](args) } catch (e) {
        if (e.signal) return { ok: false, signal: e.signal, message: e.message, ...e.extra }
        throw e
      }
    },
    async brain_judgment(input) {
      const { action, asRole, policy, ...args } = input || {} // 参数里的岗位名不算授权；打分开关只认状态库
      if (!['record', 'outcome', 'advise', 'feedback', 'list'].includes(action)) throw new Error(`未知 action：${action}`)
      if (readOnly && !['advise', 'list'].includes(action)) throw new Error('只读模式不能写入')
      const j = (judgment ??= (await import('./judgment.js')).createJudgment({ config: g.config, vault: g.vault, store: g.store, llm: g.llm, session: process.env.GALAXY_SESSION || session }))
      try { return await j[action](args) } catch (e) {
        if (e.signal) return { ok: false, signal: e.signal, message: e.message, ...e.extra }
        throw e
      }
    },
    async brain_partner(input) {
      const { action, ...args } = input || {}
      const p = await getPartner()
      const WRITES = ['teach', 'confirm', 'correct', 'feedback', 'assign', 'receipt', 'signoff', 'cancel', 'promote', 'report']
      if (readOnly && WRITES.includes(action)) throw new Error('只读模式不能写入')
      if (!['whoami', 'context', 'teach', 'confirm', 'correct', 'feedback', 'assign', 'receipt', 'signoff', 'cancel', 'tasks', 'promote', 'metrics', 'replay', 'report'].includes(action)) throw new Error(`未知 action：${action}`)
      try { return await p[action](args) } catch (e) {
        if (e.signal) return { ok: false, signal: e.signal, message: e.message, ...e.extra }
        throw e
      }
    },
    async brain_workflow_start(input) {
      // 流程/ 里的 SOP 文件是真相源：每次开工前同步一遍定义（没变化就不写）
      if (!readOnly) { try { await g.store.sync(g.vault, null); getBridge().syncDefinitions() } catch { /* 同步失败不挡开工，仍按已有定义匹配 */ } }
      const r = getWorkflows().start(input, client)
      // 交付体系：带了 stage 时，附上总纲里这个阶段该出的文档（渐进加载，只给摘要；要写某份文档时用 brain_delivery_card 取说明）
      if (input.stage) {
        try {
          const { createDelivery, findDeliverySystems } = await import('./delivery.js')
          const sys = findDeliverySystems(g)[0]
          if (sys) { const d = createDelivery(g, sys).forStage(String(input.stage), { role: input.role ? String(input.role) : '', facts: Array.isArray(input.facts) ? input.facts.map(String) : [] }); if (d.stage) r.delivery = { system: sys, ...d } }
        } catch { /* 交付体系是附加信息，出错不挡开工 */ }
      }
      return r
    },
    async brain_workflow_step(input) { return getWorkflows().step(input) },
    async brain_delivery_card({ name }) {
      const { createDelivery, findDeliverySystems } = await import('./delivery.js')
      const sys = findDeliverySystems(g)[0]
      if (!sys) throw new Error('还没有交付体系（流程/<体系>/词表.md + 知识点.md）')
      return createDelivery(g, sys).card(String(name || ''))
    },
    async brain_workflow_complete(input) {
      if (readOnly) throw new Error('只读模式不能提交验收结果')
      const r = getWorkflows().complete(input)
      if (!r.duplicate) { const sop = await getBridge().recordOutcome(r.workflow_id, { passed: input.outcome === 'passed', taskId: r.task_id }); if (sop) r.sop = sop }
      return r
    },
    async brain_workflow_report(input) {
      const r = getWorkflows().report(input)
      if (readOnly) return r
      try {
        const run = g.store.state.prepare('SELECT workflow_id, task_id FROM galaxy_workflow_runs WHERE id=?').get(String(input.run_id || ''))
        if (run && ['passed', 'failed'].includes(input.outcome)) {
          // 这里只是异常分支的试用结果；整体 SOP 验收走 brain_workflow_complete，分开记
          // 异常分支被另一任务验证转正 → 直接写进流程图（模型修订直接生效，版本 +1）
          if (r.status === 'active' && input.branch_id) {
            const b = g.store.state.prepare('SELECT step_id, signal, action FROM galaxy_workflow_branches WHERE id=?').get(String(input.branch_id))
            const ver = g.store.state.prepare('SELECT definition FROM galaxy_workflow_versions WHERE workflow_id=? AND version=(SELECT version FROM galaxy_workflow_runs WHERE id=?)').get(run.workflow_id, String(input.run_id))
            const rev = b ? await getBridge().writeBranch(run.workflow_id, { stepId: b.step_id, signal: b.signal, action: b.action, baseVersion: ver ? JSON.parse(ver.definition).sop_version : undefined }) : null
            if (rev) r.sop_revision = rev
          }
        }
      } catch (e) { r.sop_error = e.message }
      return r
    },
    async brain_evo_submit({ software, project, feedback, kind, source, context }) {
      if (readOnly) throw new Error('只读模式不能提交进化请求')
      const { openEvo } = await import('./evo.js')
      const evo = openEvo(g)
      let name = s(software)
      if (!name) {
        // 先按项目目录认：这是"在任何项目里说一句就交给 Evo"的入口
        const { detect, describeDraft } = await import('./evo-onboard.js')
        const info = detect(s(project) || cwd, { listSoftware: evo.listSoftware })
        if (info.ok && info.registered) name = info.software
        else if (info.ok) return { needs_adoption: true, project: info.root, software: info.software, proposals_only: !!info.proposals_only, draft: info.draft || null, message: describeDraft(info) }
        else {
          const all = evo.listSoftware()
          if (all.length !== 1) throw new Error(`${info.reason}${all.length ? `\n已登记的软件：${all.map((x) => x.software).join('、')}，可以用 software 指定` : ''}`)
          name = all[0].software
        }
      }
      const src = source === 'runtime' ? 'runtime' : 'user'
      const r = evo.submit({ software: name, feedback: s(feedback), kind: s(kind) || undefined, source: src, context: context && typeof context === 'object' ? context : {}, actor: client || session })
      const soft = evo.listSoftware().find((x) => x.software === name)
      const next = soft?.executor !== 'local' ? `已交给 ${soft?.executor} 处理`
        : r.status === 'triaged' ? `人确认后运行：galaxy evo ${r.kind === 'code' ? 'run' : 'propose'} ${r.id}` : `先分类：galaxy evo triage ${r.id}`
      return { id: r.id, software: name, status: r.status, kind: r.kind, next }
    },
    async brain_evo_adopt({ project, confirmed }) {
      if (readOnly) throw new Error('只读模式不能接入项目')
      if (confirmed !== true) throw new Error('需要用户明确同意（confirmed: true）才能接入')
      const { openEvo } = await import('./evo.js')
      const { adopt } = await import('./evo-onboard.js')
      const r = adopt(s(project) || cwd, { evo: openEvo(g) })
      return { software: r.software, project: r.root, adopted: r.adopted, proposals_only: !!r.proposals_only, next: '现在可以用 brain_evo_submit 提交问题了' }
    },
    async brain_evo_status({ id, software }) {
      const { openEvo } = await import('./evo.js')
      const evo = openEvo(g)
      if (s(id)) {
        const r = evo.show(s(id))
        return {
          id: r.id, software: r.software, kind: r.kind, status: r.status, attempts: r.attempts, reason: r.reason, branch: r.branch, pr_url: r.pr_url, note: r.note_path,
          baseline_metric: r.baseline_metric_json ? JSON.parse(r.baseline_metric_json) : null,
          experiments: r.experiments.map((e) => ({ attempt: e.attempt, outcome: e.outcome, reason: e.reason, metric: e.metric_json ? JSON.parse(e.metric_json).rows : null })),
          events: r.events.slice(-10),
        }
      }
      return { software: evo.listSoftware().map(({ software: n, executor }) => ({ software: n, executor })), requests: evo.list({ software: s(software) || undefined }).slice(0, 20) }
    },
    async brain_recall({ query, project, environment, scene, k }) {
      await g.store.sync(g.vault, null)
      // 环境、场景只认本体词表里的名字（别名会换成规范名）；没给或认不出环境时按本机推断，认不出场景就不按场景过滤
      const { currentEnvironment } = await import('./hooks.js')
      const { VOCABS, canonicalOf, environmentOf, readVocab, sceneOf } = await import('./ontology.js')
      const env = environmentOf(g.config, s(environment)) || currentEnvironment(g)
      const sc = canonicalOf(readVocab(g.config, VOCABS.scene), s(scene)) || sceneOf(g.config, { prompt: s(query), cwd: s(project) || cwd }) || ''
      const r = await g.recall.brief(s(query), { project: s(project) || cwd, environment: env, scene: sc, k: Math.max(1, Math.min(12, Number(k) || 6)), session, log: !readOnly })
      return r.text || '星河大脑里没有与此相关的经验。'
    },
    async brain_index({ query = '', kind = '', limit = 50 } = {}) {
      const { listIndex } = await import('./okf-index.js')
      await g.store.sync(g.vault, null)
      return listIndex(g, { query: String(query), kind: String(kind || ''), limit: Math.min(200, Number(limit) || 50), filter: await access() })
    },
    async brain_note({ title }) {
      await g.store.sync(g.vault, null)
      const n = g.store.getByTitle(s(title))
      if (!(await access())(n)) return notFound(title)
      const ev = (Array.isArray(n.meta.evidence) ? n.meta.evidence : []).slice(0, 3).map((ref) => resolveRef(String(ref), g.config)).filter(Boolean)
      const quotes = ev.map((e) => `> 〔${e.role === 'user' ? '用户' : e.role === 'signal' ? '纠错信号' : '助手'}${e.time ? ' ' + String(e.time).slice(0, 10) : ''}〕${e.content.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n\n')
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
      // 在用户主目录里提议的不是项目经验：按个人范围存（否则只有回到主目录才想得起来）
      const { projectName } = await import('./lifecycle.js')
      const name = projectName(cwd)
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
      if (!(await access())(n)) return notFound(title)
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
