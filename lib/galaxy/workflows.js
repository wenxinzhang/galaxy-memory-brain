import { randomUUID } from 'node:crypto'
import { redact } from '../execution-store.js'
import { parseSop, routeSop, sameStage } from './sop.js'

const normalize = (value) => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
const now = () => new Date().toISOString()

function text(value, field, max = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`${field} 必须是 1 至 ${max} 字的文本。`)
  }
  return redact(value.trim())
}

function key(value, field) {
  const id = text(value, field, 120)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(id)) throw new Error(`${field} 必须使用稳定的字母、数字或 . _ / - 标识。`)
  return id
}

function list(value, field, limit) {
  if (!Array.isArray(value) || !value.length || value.length > limit) throw new Error(`${field} 必须包含 1 至 ${limit} 项。`)
  return value
}

function containsTrigger(query, trigger) {
  const word = /[a-z0-9_]/
  for (let start = query.indexOf(trigger); start >= 0; start = query.indexOf(trigger, start + 1)) {
    const left = word.test(trigger[0]) && word.test(query[start - 1] || '')
    const right = word.test(trigger.at(-1)) && word.test(query[start + trigger.length] || '')
    if (!left && !right) return true
  }
  return false
}

export function createWorkflows(db) {
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS galaxy_workflow_versions (
      workflow_id TEXT NOT NULL, version INTEGER NOT NULL, project TEXT NOT NULL,
      definition TEXT NOT NULL, active_branches TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (workflow_id, version)
    );
    CREATE INDEX IF NOT EXISTS galaxy_workflow_versions_project ON galaxy_workflow_versions(project, workflow_id, version);
    CREATE TABLE IF NOT EXISTS galaxy_workflow_runs (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, version INTEGER NOT NULL,
      project TEXT NOT NULL, task_id TEXT NOT NULL, query TEXT NOT NULL,
      candidates TEXT NOT NULL, started_at TEXT NOT NULL, environment TEXT NOT NULL,
      client TEXT NOT NULL, UNIQUE (project, task_id)
    );
    CREATE TABLE IF NOT EXISTS galaxy_workflow_branches (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, step_id TEXT NOT NULL, signal TEXT NOT NULL,
      action TEXT NOT NULL, origin_run TEXT NOT NULL, origin_proof TEXT NOT NULL, status TEXT NOT NULL, environment TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS galaxy_workflow_selections (
      run_id TEXT NOT NULL, branch_id TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY (run_id, branch_id)
    );
    CREATE TABLE IF NOT EXISTS galaxy_workflow_reports (
      run_id TEXT NOT NULL, step_id TEXT NOT NULL, signal TEXT NOT NULL, kind TEXT NOT NULL,
      payload TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, step_id, signal, kind)
    );
  `)
  // 整体验收：一次任务对它实际用的版本只有一个结果；和异常分支的试用分开记
  db.exec(`CREATE TABLE IF NOT EXISTS galaxy_workflow_acceptance (
    run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, version INTEGER NOT NULL, outcome TEXT NOT NULL,
    proof TEXT NOT NULL, created_at TEXT NOT NULL
  )`)
  const runCols = new Set(db.prepare('PRAGMA table_info(galaxy_workflow_runs)').all().map((c) => c.name))
  if (!runCols.has('context')) db.exec("ALTER TABLE galaxy_workflow_runs ADD COLUMN context TEXT NOT NULL DEFAULT '{}'")
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS galaxy_workflow_branches_current
    ON galaxy_workflow_branches(workflow_id, environment, step_id, signal) WHERE status IN ('candidate', 'active');`)

  const latest = db.prepare('SELECT * FROM galaxy_workflow_versions WHERE workflow_id=? ORDER BY version DESC LIMIT 1')
  const version = db.prepare('SELECT * FROM galaxy_workflow_versions WHERE workflow_id=? AND version=?')
  const writeVersion = db.prepare('INSERT INTO galaxy_workflow_versions VALUES (?, ?, ?, ?, ?, ?)')
  const getRun = db.prepare('SELECT * FROM galaxy_workflow_runs WHERE id=?')
  const getBranch = db.prepare('SELECT * FROM galaxy_workflow_branches WHERE id=?')
  const getSelection = db.prepare('SELECT status FROM galaxy_workflow_selections WHERE run_id=? AND branch_id=?')

  function register(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('需要 JSON 对象格式的流程定义。')
    const definition = {
      id: key(input.id, 'id'), project: key(input.project, 'project').toLowerCase(),
      title: text(input.title, 'title', 120),
      triggers: list(input.triggers, 'triggers', 12).map((value) => normalize(text(value, 'trigger', 100))),
      ...(input.environments === undefined ? {} : {
        environments: list(input.environments, 'environments', 12).map((value) => key(value, 'environment').toLowerCase()),
      }),
      steps: list(input.steps, 'steps', 30).map((step) => ({
        id: key(step?.id, 'step.id'), instruction: text(step?.instruction, 'step.instruction'),
      })),
      acceptance: text(input.acceptance, 'acceptance'),
    }
    if (new Set(definition.steps.map((step) => step.id)).size !== definition.steps.length) throw new Error('步骤 id 不得重复。')
    return transaction(() => {
      if (latest.get(definition.id)) throw new Error('该流程 id 已登记。')
      writeVersion.run(definition.id, 1, definition.project, JSON.stringify(definition), '[]', now())
      return { ...definition, version: 1 }
    })
  }

  /**
   * 从 SOP 文件同步定义（lib/galaxy/sop-bridge.js 调用）：定义变了就写一个新版本，已转正的分支沿用。
   * project 为 '*' 表示不限项目（行业流程一般不绑项目）。
   */
  function upsert(input) {
    const definition = {
      id: key(input.id, 'id'), project: input.project === '*' ? '*' : key(input.project, 'project').toLowerCase(),
      title: text(input.title, 'title', 120),
      triggers: list(input.triggers, 'triggers', 12).map((value) => normalize(text(value, 'trigger', 100))),
      ...(input.environments?.length ? { environments: input.environments.map((value) => key(value, 'environment').toLowerCase()) } : {}),
      steps: list(input.steps, 'steps', 60).map((step) => ({ id: key(step?.id, 'step.id'), instruction: text(step?.instruction, 'step.instruction') })),
      acceptance: text(input.acceptance, 'acceptance'),
      ...(input.sop_version ? { sop_version: Number(input.sop_version) } : {}),
      ...(input.graph ? { graph: String(input.graph) } : {}),
    }
    return transaction(() => {
      const current = latest.get(definition.id)
      if (current && current.definition === JSON.stringify(definition)) return { ...definition, version: current.version, changed: false }
      const next = current ? current.version + 1 : 1
      writeVersion.run(definition.id, next, definition.project, JSON.stringify(definition), current?.active_branches || '[]', now())
      return { ...definition, version: next, changed: true }
    })
  }

  function match(project, query, environment, workflowId) {
    const rows = db.prepare(`SELECT * FROM galaxy_workflow_versions AS w WHERE project IN (?, '*') AND version=(
      SELECT MAX(version) FROM galaxy_workflow_versions WHERE workflow_id=w.workflow_id
    )`).all(project)
    const matches = rows.filter((row) => {
      const definition = JSON.parse(row.definition)
      return (!workflowId || row.workflow_id === workflowId)
        && (!definition.environments || definition.environments.includes(environment))
        && definition.triggers.some((trigger) => containsTrigger(query, trigger))
    })
    if (matches.length > 1) return { status: 'ambiguous', choices: matches.map((row) => row.workflow_id).sort() }
    return matches.length ? { status: 'matched', row: matches[0] } : { status: 'no_match' }
  }

  function start({ project, query, environment, task_id: taskId, workflow_id: workflowId, stage, facts }, client = '') {
    const context = { stage: typeof stage === 'string' ? stage.trim().slice(0, 40) : '', facts: (Array.isArray(facts) ? facts : []).map((f) => String(f).trim().slice(0, 60)).filter(Boolean).slice(0, 12) }
    project = key(project, 'project').toLowerCase()
    query = normalize(text(query, 'query'))
    environment = key(environment, 'environment').toLowerCase()
    taskId = key(taskId, 'task_id')
    if (workflowId !== undefined) workflowId = key(workflowId, 'workflow_id')
    return transaction(() => {
      const existing = db.prepare('SELECT * FROM galaxy_workflow_runs WHERE project=? AND task_id=?').get(project, taskId)
      if (existing) {
        if (query !== existing.query || environment !== existing.environment || (workflowId && workflowId !== existing.workflow_id)) {
          throw new Error('同一个 task_id 已用于不同目标、环境或流程。')
        }
        // 同一任务重来：沿用它开工时的版本和情境（老任务看到的始终是旧版）
        return describeRun(existing, version.get(existing.workflow_id, existing.version))
      }
      const matched = match(project, query, environment, workflowId)
      if (matched.status !== 'matched') return matched
      const row = matched.row
      const candidates = db.prepare("SELECT id FROM galaxy_workflow_branches WHERE workflow_id=? AND environment=? AND status='candidate'")
        .all(row.workflow_id, environment).map(({ id }) => id)
      const run = { id: randomUUID(), workflow_id: row.workflow_id, version: row.version, environment, candidates: JSON.stringify(candidates) }
      db.prepare('INSERT INTO galaxy_workflow_runs (id, workflow_id, version, project, task_id, query, candidates, started_at, environment, client, context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(run.id, row.workflow_id, row.version, project, taskId, query, run.candidates, now(), environment, client, JSON.stringify({ ...context, project, query }))
      return describeRun({ ...run, context: JSON.stringify({ ...context, project, query }) }, row)
    })
  }

  function availableBranches(run, active) {
    return [...active, ...JSON.parse(run.candidates)].map((id) => getBranch.get(id))
      .filter((branch) => branch?.environment === run.environment && branch.status !== 'paused')
  }

  function describeRun(run, row) {
    const active = JSON.parse(row.active_branches)
    const signals = availableBranches(run, active)
      .map(({ step_id, signal, id }) => ({ step_id, signal, status: active.includes(id) ? 'active' : 'candidate' }))
    const { graph, ...definition } = JSON.parse(row.definition)
    const out = { status: 'matched', run_id: run.id, workflow: { ...definition, version: row.version }, signals }
    if (graph) {
      // 按本次任务的情境走图：项目、环境、阶段、事实去匹配网关条件；匹配不上的网关交给智能体判断
      const ctx = JSON.parse(run.context || '{}')
      const route = routeSop(parseSop(graph), { env: run.environment, project: ctx.project, stage: ctx.stage, facts: [...(ctx.facts || []), ctx.query].filter(Boolean) })
      const inStage = (s) => !ctx.stage || !s.stage || sameStage(s.stage, ctx.stage)
      out.route = {
        stage: ctx.stage || '', facts: ctx.facts || [],
        path: route.steps.map((s) => (s.gateway ? { id: s.id, gateway: s.title, ...(s.chosen ? { chosen: s.chosen } : { pending: s.options.map((o) => o.cond) }) }
          : { id: s.id, title: s.title, stage: s.stage, ...(inStage(s) ? { how: s.how, check: s.check, rules: s.rules, exceptions: s.exceptions.map((e) => e.signal) } : {}) })),
        pending_gateways: route.undecided,
      }
    }
    const acc = db.prepare('SELECT outcome, proof, created_at FROM galaxy_workflow_acceptance WHERE run_id=?').get(run.id)
    if (acc) out.acceptance_result = acc
    return out
  }

  /** 整体验收：一次任务一个结果；同样的回报重复提交返回原结果、不重复计数；换了结论或证据就报错。 */
  function complete({ run_id: runId, outcome, proof: rawProof }) {
    if (!['passed', 'failed'].includes(outcome)) throw new Error('outcome 必须为 passed 或 failed。')
    const proof = text(rawProof, 'proof')
    if (proof.length < 8) throw new Error('proof 需要写可回查的业务验收证据（文件、签字、回执、测试报告编号等）。')
    return transaction(() => {
      const run = getRun.get(key(runId, 'run_id'))
      if (!run) throw new Error('没有找到这次流程执行。')
      const prev = db.prepare('SELECT * FROM galaxy_workflow_acceptance WHERE run_id=?').get(run.id)
      if (prev) {
        if (prev.outcome !== outcome || prev.proof !== proof) throw new Error('这次任务已经提交过不同的整体验收结果。')
        return { status: 'recorded', duplicate: true, workflow_id: run.workflow_id, version: prev.version, task_id: run.task_id }
      }
      db.prepare('INSERT INTO galaxy_workflow_acceptance VALUES (?, ?, ?, ?, ?, ?)').run(run.id, run.workflow_id, run.version, outcome, proof, now())
      return { status: 'recorded', duplicate: false, workflow_id: run.workflow_id, version: run.version, task_id: run.task_id }
    })
  }

  function locateStep(runId, stepId, signal) {
    const run = getRun.get(key(runId, 'run_id'))
    if (!run) throw new Error('没有找到这次流程执行。')
    const row = version.get(run.workflow_id, run.version)
    if (!JSON.parse(row.definition).steps.some((step) => step.id === stepId)) throw new Error('当前流程版本没有这个步骤。')
    return { run, row, signal: normalize(text(signal, 'signal', 160)) }
  }

  function step({ run_id: runId, step_id: stepId, signal: rawSignal }) {
    return transaction(() => {
      const { run, row, signal } = locateStep(runId, stepId, rawSignal)
      const active = JSON.parse(row.active_branches)
      const branch = availableBranches(run, active).find((item) => item.step_id === stepId && item.signal === signal)
      if (!branch) return { status: 'no_branch' }
      const status = active.includes(branch.id) ? 'active' : 'candidate'
      db.prepare('INSERT OR IGNORE INTO galaxy_workflow_selections VALUES (?, ?, ?)').run(run.id, branch.id, status)
      return { status, branch: { id: branch.id, step_id: branch.step_id, signal, action: branch.action } }
    })
  }

  function changeStatus(branch, status) {
    db.prepare('UPDATE galaxy_workflow_branches SET status=? WHERE id=?').run(status, branch.id)
    const current = latest.get(branch.workflow_id)
    if (status !== 'active' && branch.status !== 'active') return { status, version: current.version }
    const active = JSON.parse(current.active_branches)
    const branches = status === 'active' ? [...active, branch.id] : active.filter((id) => id !== branch.id)
    const next = current.version + 1
    writeVersion.run(current.workflow_id, next, current.project, current.definition, JSON.stringify(branches), now())
    return { status, version: next }
  }

  function report(input) {
    const { run_id: runId, step_id: stepId, signal: rawSignal, outcome } = input
    if (!['resolved', 'unresolved', 'passed', 'failed'].includes(outcome)) throw new Error('outcome 必须为 resolved、unresolved、passed 或 failed。')
    const isTrial = outcome === 'passed' || outcome === 'failed'
    const kind = isTrial ? 'trial' : outcome
    const proof = text(input.proof, 'proof')
    const action = outcome === 'resolved' ? text(input.action, 'action') : ''
    const branchId = isTrial ? key(input.branch_id, 'branch_id') : ''
    const payload = JSON.stringify({ outcome, proof, action, branch_id: branchId })
    return transaction(() => {
      const { run, signal } = locateStep(runId, stepId, rawSignal)
      const previous = db.prepare('SELECT payload, result FROM galaxy_workflow_reports WHERE run_id=? AND step_id=? AND signal=? AND kind=?')
        .get(run.id, stepId, signal, kind)
      if (previous) {
        if (payload !== previous.payload) throw new Error('本次执行已提交不同的同类结果。')
        return JSON.parse(previous.result)
      }
      let result = { status: 'recorded' }
      if (isTrial) {
        const branch = getBranch.get(branchId)
        if (!getSelection.get(run.id, branchId) || branch.step_id !== stepId || branch.signal !== signal) {
          throw new Error('请先调用 brain_workflow_step 选中这个步骤和信号的分支。')
        }
        if (outcome === 'passed' && (branch.origin_run === run.id || normalize(proof) === normalize(branch.origin_proof))) {
          throw new Error('试用通过需要来自另一任务的独立验收证据。')
        }
        if (branch.status === 'candidate' || (branch.status === 'active' && outcome === 'failed')) {
          result = { branch_id: branch.id, ...changeStatus(branch, outcome === 'passed' ? 'active' : 'paused') }
        } else {
          result = { status: branch.status, branch_id: branch.id, version: latest.get(run.workflow_id).version }
        }
      } else if (outcome === 'resolved') {
        const current = db.prepare("SELECT id, status, action FROM galaxy_workflow_branches WHERE workflow_id=? AND environment=? AND step_id=? AND signal=? AND status IN ('candidate', 'active')")
          .get(run.workflow_id, run.environment, stepId, signal)
        const id = current?.id || randomUUID()
        if (!current) db.prepare('INSERT INTO galaxy_workflow_branches VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, run.workflow_id, stepId, signal, action, run.id, proof, 'candidate', run.environment)
        result = current && current.action !== action
          ? { status: 'conflict', branch_id: id, existing_action: current.action }
          : { status: current?.status || 'candidate', branch_id: id, reused: Boolean(current) }
      }
      const reportKind = result.status === 'conflict' ? `conflict:${result.branch_id}` : kind
      db.prepare('INSERT OR IGNORE INTO galaxy_workflow_reports VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(run.id, stepId, signal, reportKind, payload, JSON.stringify(result), now())
      return result
    })
  }

  return { register, upsert, start, step, report, complete }
}
