/**
 * Evo · 软件进化闭环（规格见 docs/evo.md）。
 *
 * 一条进化请求的生命：
 *   received → triaged ─ code ──────→ experimenting → awaiting_review → merged → learned
 *                      └ business/flow → proposed → accepted|rejected → learned
 *   外部执行器（如 bug 修复看板）修复：received/triaged → delegated → merged|failed（由 report 回报）
 *   失败 → failed（可由人重新 triage 再跑）；任何未结束状态 → abandoned
 *
 * 状态只由这里的确定性代码推进，每一步都写进 evo_events。
 * 模型只做两件事：分类、写提案/教训；它的输出不决定任何状态。
 * 推送与建 PR 只在人显式执行 pr 时发生；合并永远由人完成。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { redact } from '../execution-store.js'
import { CONTRACT_FILE, fingerprint, readContract, validateContract } from './evo-contract.js'
import { git, removeWorktree, runAttempt, tail } from './evo-run.js'
import { compare as compareMetric, describe as describeMetric, prepareSnapshot, runDiagnose, runMetric } from './evo-metric.js'
import { parseJsonObject } from './llm.js'
import { createNotifier, EVENTS } from './notify.js'
import { goldQuestions, stripGold } from './admission.js'
import { readPersona } from './persona.js'

export const KINDS = ['code', 'business', 'flow']
export const SOURCES = ['user', 'runtime', 'replay']
export const OUTCOMES = ['passed', 'failed', 'progress']
export const TRANSITIONS = {
  received: ['triaged', 'delegated', 'abandoned'],
  triaged: ['triaged', 'experimenting', 'proposed', 'delegated', 'abandoned'],
  delegated: ['delegated', 'merged', 'failed', 'abandoned'],
  experimenting: ['awaiting_review', 'failed', 'triaged', 'abandoned'],
  awaiting_review: ['merged', 'triaged', 'abandoned'],
  merged: ['learned'],
  proposed: ['accepted', 'rejected', 'abandoned'],
  accepted: ['learned'],
  rejected: ['learned'],
  failed: ['triaged', 'delegated', 'abandoned'],
  learned: [],
  abandoned: [],
}
const DAY = 86_400_000
const HERE = dirname(fileURLToPath(import.meta.url))

/** Evo 自身源码的指纹：这些文件一变，回放基线就要重跑。 */
export function evoVersion(dir = HERE) {
  const h = createHash('sha256')
  for (const f of readdirSync(dir).filter((f) => /^evo(-[a-z]+)?\.js$/.test(f)).sort()) h.update(f).update('\0').update(readFileSync(join(dir, f))).update('\0')
  return h.digest('hex').slice(0, 16)
}
const now = () => Date.now()
const externalKey = (value) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(value)) throw new Error('external_key 必须是 1–120 位稳定标识')
}
const conflict = (message) => Object.assign(new Error(message), { status: 409 })
const text = (v, field, max = 8000) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new Error(`${field} 必须是 1 至 ${max} 字的文本。`)
  return redact(v.trim())
}

export function openEvo(g, { clock = now, observeDays = 7, workRoot, notifier } = {}) {
  const db = g.store.state
  const root = resolve(workRoot || process.env.GALAXY_EVO_DIR || join(g.config.stateDir, 'evo'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS evo_software (
      software TEXT PRIMARY KEY, repo TEXT NOT NULL, fingerprint TEXT NOT NULL,
      contract_json TEXT NOT NULL, registered INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS evo_requests (
      id TEXT PRIMARY KEY, software TEXT NOT NULL REFERENCES evo_software(software),
      kind TEXT CHECK(kind IS NULL OR kind IN ('code','business','flow')),
      source TEXT NOT NULL CHECK(source IN ('user','runtime','replay')),
      feedback TEXT NOT NULL, context_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL, base_commit TEXT, contract_fingerprint TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, branch TEXT, commit_sha TEXT, pr_url TEXT,
      proposal_json TEXT, triage_json TEXT, decision_note TEXT, regression_of TEXT,
      merged_at INTEGER, note_path TEXT, replay_case TEXT,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, reason TEXT
    );
    CREATE INDEX IF NOT EXISTS evo_requests_software ON evo_requests(software, status);
    CREATE TABLE IF NOT EXISTS evo_experiments (
      id TEXT PRIMARY KEY, request TEXT NOT NULL REFERENCES evo_requests(id), attempt INTEGER NOT NULL,
      branch TEXT NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('passed','failed')), reason TEXT NOT NULL,
      changed_json TEXT NOT NULL, violation_json TEXT, test_exit INTEGER, commit_sha TEXT,
      agent_log TEXT NOT NULL, test_log TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER NOT NULL,
      UNIQUE (request, attempt)
    );
    CREATE TABLE IF NOT EXISTS evo_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, request TEXT NOT NULL, at INTEGER NOT NULL,
      from_status TEXT, to_status TEXT NOT NULL, actor TEXT NOT NULL, note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS evo_events_request ON evo_events(request, seq);
    CREATE TABLE IF NOT EXISTS evo_replay_runs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, scope TEXT NOT NULL, evo_version TEXT NOT NULL,
      cases INTEGER NOT NULL, solved INTEGER NOT NULL, solve_rate REAL, avg_attempts REAL, avg_ms REAL, results_json TEXT NOT NULL
    );
  `)
  // 增量迁移：早期版本建的表没有这些列。
  const addColumns = (table, cols) => {
    const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name))
    for (const [name, decl] of cols) if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`)
  }
  addColumns('evo_software', [['executor', "TEXT NOT NULL DEFAULT 'local'"]])
  addColumns('evo_requests', [['external_key', 'TEXT'], ['executor_json', 'TEXT']])
  addColumns('evo_experiments', [['external_ref', 'TEXT'], ['detail_json', 'TEXT'], ['metric_json', 'TEXT']])
  addColumns('evo_requests', [['baseline_metric_json', 'TEXT']])
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS evo_requests_external ON evo_requests(software, external_key) WHERE external_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS evo_experiments_external ON evo_experiments(request, external_ref) WHERE external_ref IS NOT NULL;
  `)

  const getReq = db.prepare('SELECT * FROM evo_requests WHERE id=?')
  const getSoft = db.prepare('SELECT * FROM evo_software WHERE software=?')
  const insEvent = db.prepare('INSERT INTO evo_events(request, at, from_status, to_status, actor, note) VALUES (?,?,?,?,?,?)')

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
  }

  function request(id) {
    const r = getReq.get(String(id || ''))
    if (!r) throw new Error(`没有这条进化请求：${id}`)
    return r
  }

  function software(name) {
    const s = getSoft.get(String(name || ''))
    if (!s) throw new Error(`软件未登记：${name}。先运行 galaxy evo register <仓库目录>`)
    return { ...s, contract: JSON.parse(s.contract_json) }
  }

  /** 唯一的状态迁移入口：校验迁移合法、比对当前状态（防并发）、写审计。 */
  // 通知：迁移落库之后才发；回放请求不打扰人；发送失败不影响状态
  let notify = notifier
  const announce = (r) => {
    if (!EVENTS[r.status] || r.source === 'replay') return
    try {
      notify ??= createNotifier(g)
      if (notify.enabled) notify.evo(r.status, r, { name: readPersona(g.config)?.name })
    } catch { /* 通知是附加功能，出错也不挡 Evo */ }
  }

  function move(id, to, opts = {}) {
    const next = commitMove(id, to, opts)
    announce(next)
    return next
  }

  function commitMove(id, to, opts) {
    return tx(() => moveInTransaction(id, to, opts))
  }

  function moveInTransaction(id, to, { actor = 'evo', note = '', from, set = {} } = {}) {
    const r = request(id)
    if (from && !from.includes(r.status)) throw new Error(`请求 ${id} 当前是 ${r.status}，不能执行这一步（需要 ${from.join('/')}）。`)
    if (!TRANSITIONS[r.status]?.includes(to)) throw new Error(`非法状态迁移：${r.status} → ${to}`)
    const cols = Object.keys(set)
    const sql = `UPDATE evo_requests SET status=?, updated=?, reason=?${cols.map((c) => `, ${c}=?`).join('')} WHERE id=? AND status=?`
    const res = db.prepare(sql).run(to, clock(), note ? redact(note) : null, ...cols.map((c) => set[c]), id, r.status)
    if (res.changes !== 1) throw new Error(`请求 ${id} 状态已被其他进程改变。`)
    insEvent.run(id, clock(), r.status, to, actor, note ? redact(note) : '')
    return request(id)
  }

  function events(id) {
    return db.prepare('SELECT at, from_status, to_status, actor, note FROM evo_events WHERE request=? ORDER BY seq').all(id)
  }

  function experiments(id) {
    return db.prepare('SELECT * FROM evo_experiments WHERE request=? ORDER BY attempt').all(id)
      .map((e) => ({ ...e, changed: JSON.parse(e.changed_json), violation: e.violation_json ? JSON.parse(e.violation_json) : null }))
  }

  /** 契约以基线提交里的 evo.json 为准（不是工作区），并且必须和登记时的指纹一致。 */
  function contractAt(soft, commit, expected = soft.fingerprint) {
    const r = git(['show', `${commit}:${CONTRACT_FILE}`], soft.repo, { allowFail: true })
    if (r.status !== 0) throw new Error(`基线 ${commit.slice(0, 10)} 里没有 ${CONTRACT_FILE}`)
    if (fingerprint(r.stdout) !== expected) throw new Error(`基线里的 ${CONTRACT_FILE} 与登记时不一致，需要人重新执行 galaxy evo register`)
    return validateContract(JSON.parse(r.stdout))
  }

  // ---------- 登记与提交 ----------

  function register(repoPath, { actor = 'human' } = {}) {
    const { repo, contract, fingerprint: fp } = readContract(repoPath)
    git(['rev-parse', '--verify', `${contract.base_branch}^{commit}`], repo)
    const old = getSoft.get(contract.software)
    db.prepare(`INSERT INTO evo_software(software, repo, fingerprint, contract_json, registered) VALUES (?,?,?,?,?)
      ON CONFLICT(software) DO UPDATE SET repo=excluded.repo, fingerprint=excluded.fingerprint, contract_json=excluded.contract_json, registered=excluded.registered`)
      .run(contract.software, repo, fp, JSON.stringify(contract), clock())
    return { software: contract.software, repo, fingerprint: fp, updated: !!old, changed: old ? old.fingerprint !== fp : true, actor }
  }

  function submit({ software: name, feedback, kind, source = 'user', context = {}, regression_of: regressionOf, actor = 'human' }) {
    const soft = software(name)
    if (kind !== undefined && kind !== null && kind !== '' && !KINDS.includes(kind)) throw new Error(`kind 只能是 ${KINDS.join('/')}`)
    if (!SOURCES.includes(source)) throw new Error(`source 只能是 ${SOURCES.join('/')}`)
    if (context === null || typeof context !== 'object' || Array.isArray(context)) throw new Error('context 必须是对象')
    const ctx = JSON.stringify(redact(context))
    if (ctx.length > 20_000) throw new Error('context 过大（上限 20000 字符）')
    if (regressionOf) request(regressionOf)
    const id = `evo-${new Date(clock()).toISOString().slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 8)}`
    tx(() => {
      db.prepare(`INSERT INTO evo_requests(id, software, kind, source, feedback, context_json, status, regression_of, created, updated)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, soft.software, null, source, text(feedback, 'feedback'), ctx, 'received', regressionOf || null, clock(), clock())
      insEvent.run(id, clock(), null, 'received', actor, '')
    })
    return kind ? move(id, 'triaged', { actor, note: `提交时指定类型 ${kind}`, set: { kind } }) : request(id)
  }

  // ---------- 外部执行器：别的系统（如 bug 修复看板）负责修，Evo 只观察、判定、沉淀 ----------

  /**
   * 登记由外部执行器修复的软件。没有本地仓库和 evo.json：契约只记执行器名称，
   * 合并与验收证据全部来自执行器回报，Evo 不在本机调用 Bot。
   */
  function registerExternal({ software: name, executor, actor = 'human' }) {
    if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/.test(name)) throw new Error('software 必须是稳定标识，如 owner/repo')
    if (typeof executor !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(executor)) throw new Error('executor 必须是简单名称，如 bug-board')
    const old = getSoft.get(name)
    if (old && old.executor === 'local') {
      const open = db.prepare("SELECT COUNT(*) AS n FROM evo_requests WHERE software=? AND status NOT IN ('learned','abandoned','rejected')").get(name).n
      if (open) throw new Error(`${name} 已登记为本地执行，还有 ${open} 条未结请求，不能改成外部执行器`)
    }
    const contract = { software: name, executor }
    db.prepare(`INSERT INTO evo_software(software, repo, fingerprint, contract_json, registered, executor) VALUES (?,?,?,?,?,?)
      ON CONFLICT(software) DO UPDATE SET contract_json=excluded.contract_json, executor=excluded.executor, registered=excluded.registered`)
      .run(name, '', fingerprint(JSON.stringify(contract)), JSON.stringify(contract), clock(), executor)
    return { software: name, executor, updated: !!old, actor }
  }

  /**
   * 外部系统提交并直接认领：同一个 external_key（如看板任务 id）重复提交只返回已有请求。
   * 返回的请求已处于 delegated，表示"修复交给执行器，Evo 等回报"。
   */
  function intake({ software: name, external_key: key, feedback, kind = 'code', source = 'user', context = {}, actor }) {
    const soft = software(name)
    if (soft.executor === 'local') throw new Error(`${name} 由本地 Evo 执行，请用 submit`)
    externalKey(key)
    const existing = db.prepare('SELECT id FROM evo_requests WHERE software=? AND external_key=?').get(name, key)
    if (existing) return { ...request(existing.id), duplicate: true }
    const r = submit({ software: name, feedback, kind, source, context, actor: actor || soft.executor })
    db.prepare('UPDATE evo_requests SET external_key=? WHERE id=?').run(key, r.id)
    return move(r.id, 'delegated', { actor: actor || soft.executor, note: `交给 ${soft.executor} 修复（${key}）` })
  }

  /** 显式领取已分诊的代码请求，绑定和审计在同一事务内。 */
  function claim({ software: name, id, external_key: key, executor, actor }) {
    externalKey(key)
    if (typeof id !== 'string' || !/^evo-[0-9]{8}-[0-9a-f]{8}$/.test(id)) throw new Error('进化请求 ID 无效')
    const result = tx(() => {
      const soft = software(name)
      if (soft.executor === 'local' || soft.executor !== executor) {
        throw Object.assign(new Error('窗口无权领取该软件的请求'), { status: 403 })
      }
      const row = getReq.get(id)
      if (!row || row.software !== name) throw Object.assign(new Error('没有这条进化请求'), { status: 404 })
      if (row.external_key === key) return { ...row, duplicate: true }
      if (row.external_key !== null || row.status !== 'triaged' || row.kind !== 'code') {
        throw conflict('请求已绑定，或当前不是待领取的代码请求')
      }
      if (db.prepare('SELECT 1 FROM evo_requests WHERE software=? AND external_key=?').get(name, key)) {
        throw conflict('外部任务已绑定另一条进化请求')
      }
      return moveInTransaction(id, 'delegated', {
        actor, note: `交给 ${soft.executor} 修复（${key}）`, set: { external_key: key },
      })
    })
    if (!result.duplicate) announce(result)
    return result
  }

  /**
   * 执行器回报一次尝试的结果。只记录事实，不信任结论措辞：
   *   passed  需要 commit 且已合入（merged=true），才进入 merged 开始观察期；
   *   failed  记一次失败尝试；final=true 时请求进入 failed；
   *   progress 只记过程，不改状态。
   * 同一个 attempt_ref 重复回报是幂等的。
   */
  function report({ software: name, external_key: key, attempt_ref: ref, outcome, reason, changed_files: changed = [], commit, merged = false, tests, gate, final = false, actor }) {
    const soft = software(name)
    const row = db.prepare('SELECT id FROM evo_requests WHERE software=? AND external_key=?').get(name, String(key || ''))
    if (!row) throw new Error(`没有对应的进化请求：${name} ${key}`)
    if (!OUTCOMES.includes(outcome)) throw new Error(`outcome 只能是 ${OUTCOMES.join('/')}`)
    if (typeof ref !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(ref)) throw new Error('attempt_ref 必须是 1–120 位稳定标识')
    if (!Array.isArray(changed) || changed.length > 500 || changed.some((f) => typeof f !== 'string' || f.length > 400)) throw new Error('changed_files 必须是路径数组')
    if (commit !== undefined && commit !== null && (typeof commit !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commit))) throw new Error('commit 必须是提交哈希')
    if (outcome === 'passed' && merged && !commit) throw new Error('已合入的通过回报必须带 commit')
    const who = actor || soft.executor
    const reasonText = typeof reason === 'string' && reason.trim() ? redact(reason.trim().slice(0, 2000)) : outcome
    const result = tx(() => {
      const r = request(row.id)
      const dup = db.prepare('SELECT 1 FROM evo_experiments WHERE request=? AND external_ref=?').get(r.id, ref)
      if (dup) return { ...r, duplicate: true }
      if (!['delegated', 'failed'].includes(r.status)) throw new Error(`请求 ${r.id} 当前是 ${r.status}，不再接受回报`)
      if (outcome === 'progress') {
        const prefix = `[${ref}] 进度：`
        if (db.prepare('SELECT 1 FROM evo_events WHERE request=? AND substr(note, 1, length(?))=?').get(r.id, prefix, prefix)) {
          return { ...r, duplicate: true }
        }
        insEvent.run(r.id, clock(), r.status, r.status, who, prefix + reasonText)
        return r
      }
      if (r.status === 'failed') moveInTransaction(r.id, 'delegated', { actor: who, note: '执行器重新尝试' })
      const detail = redact({ tests: tests ?? null, gate: gate ?? null, merged: !!merged, final: !!final })
      const attempt = r.attempts + 1
      db.prepare(`INSERT INTO evo_experiments(id, request, attempt, branch, outcome, reason, changed_json, violation_json, test_exit, commit_sha, agent_log, test_log, started, finished, external_ref, detail_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), r.id, attempt, '', outcome, reasonText,
        JSON.stringify(changed), null, Number.isInteger(tests?.exit_code) ? tests.exit_code : null, commit || null, '', '', clock(), clock(), ref, JSON.stringify(detail))
      db.prepare('UPDATE evo_requests SET attempts=?, updated=?, executor_json=? WHERE id=?').run(attempt, clock(), JSON.stringify({ last: { ref, outcome, at: clock() } }), r.id)
      if (outcome === 'passed' && merged) {
        return moveInTransaction(r.id, 'merged', { actor: who, note: `执行器回报已合入 ${commit.slice(0, 10)}：${reasonText}`, set: { commit_sha: commit, merged_at: clock() } })
      }
      if (outcome === 'failed' && final) return moveInTransaction(r.id, 'failed', { actor: who, note: `执行器放弃：${reasonText}` })
      return request(r.id)
    })
    if (!result.duplicate && outcome !== 'progress' && ['merged', 'failed'].includes(result.status)) announce(result)
    return result
  }

  // ---------- 诊断分类 ----------

  async function askJson(system, user) {
    return parseJsonObject(await g.llm.chat([{ role: 'system', content: system }, { role: 'user', content: user }]))
  }

  async function recallFor(r) {
    try {
      const b = await g.recall.brief(`${r.software} ${r.feedback}`, { project: r.software, k: 4, log: false })
      return b.text || ''
    } catch { return '' } // 召回失败不挡进化，只是少了参考经验
  }

  /** 人给了 kind 就直接用；否则让模型分类。模型失败时状态不变，原样报错。 */
  async function triage(id, { kind, actor = 'human', note = '' } = {}) {
    const r = request(id)
    const from = ['received', 'triaged', 'failed', 'awaiting_review', 'experimenting']
    if (!from.includes(r.status)) throw new Error(`请求 ${id} 当前是 ${r.status}，不能重新分类。`)
    if (kind) {
      if (!KINDS.includes(kind)) throw new Error(`kind 只能是 ${KINDS.join('/')}`)
      // 审核被打回：作废旧分支，重新实验时从新基线开始。
      if (r.status === 'awaiting_review' && r.branch) removeWorktree(software(r.software).repo, null, r.branch, { deleteBranch: true })
      return move(id, 'triaged', { actor, from, note: note || `人工指定类型 ${kind}`, set: { kind, branch: null, commit_sha: null } })
    }
    if (r.status === 'experimenting') throw new Error('中断的实验只能由人指定 kind 恢复')
    const memory = await recallFor(r)
    const out = await askJson(
      '你是软件进化系统的诊断员。把一条软件反馈归为一类：code（实现与预期不符，修代码即可）、business（业务规则本身可能不合理）、flow（操作流程或交互步骤不合理）。只输出 JSON：{"kind":"code|business|flow","summary":"一句话复述问题","hypothesis":"最可能的原因","locations":["可能涉及的模块或文件"],"questions":["需要人确认的问题"]}',
      `软件：${r.software}\n反馈：${r.feedback}\n上下文：${r.context_json}\n\n相关历史经验（仅供参考）：\n${memory || '（无）'}`)
    if (!KINDS.includes(out.kind)) throw new Error(`模型返回的 kind 无效：${out.kind}`)
    const triageJson = JSON.stringify(redact({ summary: out.summary || '', hypothesis: out.hypothesis || '', locations: Array.isArray(out.locations) ? out.locations.slice(0, 20) : [], questions: Array.isArray(out.questions) ? out.questions.slice(0, 10) : [] }))
    return move(id, 'triaged', { actor: 'model', from, note: `模型分类为 ${out.kind}`, set: { kind: out.kind, triage_json: triageJson } })
  }

  // ---------- code 线：实验 ----------

  function botPrompt(r, contract, memory, previous, metric = null) {
    const t = r.triage_json ? JSON.parse(r.triage_json) : {}
    return [
      `# 进化任务 ${r.id}`, '', `软件：${r.software}`, '', '## 用户反馈', r.feedback, '',
      '## 上下文', r.context_json, '',
      ...(t.summary ? ['## 诊断', `问题：${t.summary}`, `可能原因：${t.hypothesis || '未知'}`, `可能位置：${(t.locations || []).join('，') || '未知'}`, ''] : []),
      '## 约束（由系统强制校验，违反即判失败）',
      `- 只能修改：${contract.editable.join('，')}`, `- 禁止修改：${contract.protected.join('，')}`,
      `- 完成标准：在仓库根目录执行 \`${contract.test.cmd.join(' ')}\` 退出码为 0`,
      ...(metric ? ['- 测试通过后还要过指标闸：同一组评测在改动前后各跑一次，下列指标都不许退步（基线值在括号里）：',
        ...metric.spec.checks.map((c) => {
          const t = metric.spec.targets?.[c.key]
          const line = typeof t === 'number' ? (metric.focus?.includes(c.key) ? `；**本次必须达到目标线 ${c.better === 'higher' ? '≥' : '≤'} ${t}**` : `；目标线 ${c.better === 'higher' ? '≥' : '≤'} ${t}，基线已达到的不许跌破`) : ''
          return `  - ${c.key}：${c.better === 'higher' ? '越高越好' : '越低越好'}，最多允许退步 ${c.max_regression}（基线 ${JSON.stringify(metricSummary(metric.spec, metric.baseline)[c.key])}）${line}`
        })] : []),
      '- 不要提交、不要推送、不要改 git 历史，直接修改工作区文件即可。', '',
      ...(metric?.diagnose && metric.diagnosis ? ['## 基线诊断（改动前，在指标快照上逐题列出召回明细）',
        metric.diagnosis.ok ? metric.diagnosis.text : `（诊断没跑成：${metric.diagnosis.reason}）`, '',
        `改完想复查时，在仓库根目录执行 \`${metric.diagnose.cmd.join(' ')}\`：数据目录已指向快照的私有副本，怎么跑都碰不到真实数据。`,
        ...(metric.spec.snapshot?.hide_from_agent?.length ? ['你的副本里只有公开评测题；指标闸还会用你看不到的留出题判分，照着公开题的问法硬改过不了关，要改通用的检索逻辑。'] : []), ''] : []),
      ...(memory ? ['## 相关历史经验（仅供参考）', memory, ''] : []),
      ...(previous.length ? ['## 之前失败的尝试', ...previous.map((p) => `- 第 ${p.attempt} 次：${p.reason}${p.testTail ? `\n  测试输出末尾：\n${p.testTail.split('\n').map((l) => `    ${l}`).join('\n')}` : ''}`), ''] : []),
    ].join('\n')
  }
  /**
   * 跑实验：最多 max_attempts 次，任一次通过即停在 awaiting_review，全部失败进 failed。
   * baseCommit 默认取基线分支当前提交；回放时传入历史提交。
   */
  async function run(id, { actor = 'human', baseCommit, expectedFingerprint } = {}) {
    let r = request(id)
    if (r.status !== 'triaged') throw new Error(`请求 ${id} 当前是 ${r.status}，只有 triaged 的请求能开始实验。`)
    if (r.kind !== 'code') throw new Error(`请求 ${id} 的类型是 ${r.kind}，业务/流程类第一版只生成提案（galaxy evo propose）。`)
    const soft = software(r.software)
    if (soft.executor !== 'local') throw new Error(`${r.software} 由 ${soft.executor} 修复，Evo 不在本机执行`)
    if (soft.contract.proposals_only) throw new Error(`${r.software} 没有自动测试，Evo 只能出修改提案：galaxy evo propose ${id}（或在 evo.json 里补上 test 后重新 register）`)
    const base = git(['rev-parse', '--verify', `${baseCommit || soft.contract.base_branch}^{commit}`], soft.repo)
    const fp = expectedFingerprint || soft.fingerprint
    const contract = contractAt(soft, base, fp)
    const memory = await recallFor(r)
    // 指标闸：Bot 动手之前拍快照、在基线提交上算一次分数。算不出基线就不开始实验。
    // 指标命令和 Bot 都从这份环境启动；大脑自己的 vault 路径没设时用当前配置补上，快照才知道拍哪里。
    const runEnv = { ...process.env, GALAXY_VAULT: process.env.GALAXY_VAULT || g.config.vault }
    const metric = contract.metric ? prepareBaseline(id, soft, contract, base, runEnv) : null
    r = move(id, 'experimenting', { actor, from: ['triaged'], note: `基线 ${base.slice(0, 10)}${metric ? `，基线指标 ${JSON.stringify(metricSummary(contract.metric, metric.baseline))}` : ''}`,
      set: { base_commit: base, contract_fingerprint: fp, baseline_metric_json: metric ? JSON.stringify(metric.baseline) : null } })
    try {
      return await attempts(id, r, soft, contract, base, memory, metric, runEnv)
    } finally {
      if (metric) rmSync(metric.scratch, { recursive: true, force: true })
    }
  }

  /** 只保留契约关心的那几个指标，免得把整份评测结果写进审计。 */
  function metricSummary(spec, value) {
    const out = {}
    for (const c of spec.checks) {
      let v = value
      for (const k of c.key.split('.')) v = v && typeof v === 'object' ? v[k] : undefined
      out[c.key] = v ?? null
    }
    return out
  }

  /**
   * 请求针对的指标：手动提交写在 context.metric，侦察提交写在 context.key（scout 为 metric:*）。
   * 只认契约里有目标线的指标；没有目标线的指标照旧只查不退步。
   */
  function focusMetrics(id, spec) {
    let ctx = {}
    try { ctx = JSON.parse(request(id).context_json) || {} } catch { /* 上下文坏了按无焦点处理 */ }
    const keys = [ctx.metric, String(ctx.scout || '').startsWith('metric:') ? ctx.key : null].flat().filter((k) => typeof k === 'string')
    return [...new Set(keys)].filter((k) => typeof spec.targets?.[k] === 'number')
  }

  function prepareBaseline(id, soft, contract, base, env) {
    const scratch = join(root, 'metric', id)
    rmSync(scratch, { recursive: true, force: true })
    mkdirSync(scratch, { recursive: true })
    const baseTree = join(scratch, 'baseline')
    try {
      const snapshot = prepareSnapshot(contract.metric, { scratch, env })
      git(['worktree', 'add', '--detach', baseTree, base], soft.repo)
      try {
        if (contract.setup) {
          const st = spawnSync(contract.setup.cmd[0], contract.setup.cmd.slice(1), { cwd: baseTree, env, stdio: 'ignore', timeout: contract.setup.timeout_s * 1000 })
          if (st.status !== 0) throw new Error(`基线准备命令失败（退出码 ${st.status}）`)
        }
        const m = runMetric(contract.metric, { cwd: baseTree, snapshot, scratch, env, logPath: join(root, 'logs', id, 'baseline-metric.log') })
        if (!m.ok) throw new Error(`基线指标未能计算：${m.reason}`)
        // E4：同一份快照、同一个基线 worktree 上跑一次逐题诊断，写进 Bot 提示词；诊断失败不挡实验
        const diagnosis = contract.diagnose ? runDiagnose(contract.diagnose, contract.metric, { cwd: baseTree, snapshot, scratch, env, logPath: join(root, 'logs', id, 'baseline-diagnose.log') }) : null
        return { spec: contract.metric, baseline: m.value, snapshot, scratch, focus: focusMetrics(id, contract.metric), diagnose: contract.diagnose || null, diagnosis }
      } finally {
        removeWorktree(soft.repo, baseTree, null, { deleteBranch: false })
      }
    } catch (e) {
      rmSync(scratch, { recursive: true, force: true })
      throw e
    }
  }

  async function attempts(id, r, soft, contract, base, memory, metric, env) {
    const previous = []
    for (let i = 0; i < contract.max_attempts; i++) {
      const attempt = r.attempts + 1
      const branch = `evo/${id}-${attempt}`
      const workDir = join(root, 'worktrees', `${id}-${attempt}`)
      const logDir = join(root, 'logs', id, String(attempt))
      removeWorktree(soft.repo, workDir, branch, { deleteBranch: true }) // 清掉上次崩溃留下的现场
      const started = clock()
      const res = runAttempt({ repo: soft.repo, contract, baseCommit: base, branch, workDir, logDir, prompt: botPrompt(r, contract, memory, previous, metric), metric, env })
      tx(() => {
        db.prepare(`INSERT INTO evo_experiments(id, request, attempt, branch, outcome, reason, changed_json, violation_json, test_exit, commit_sha, agent_log, test_log, started, finished, metric_json)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), id, attempt, branch, res.outcome, res.reason, JSON.stringify(res.changed),
          res.violation ? JSON.stringify(res.violation) : null, res.testExit, res.outcome === 'passed' ? res.commit : null, res.agentLog, res.testLog, started, clock(),
          res.metric ? JSON.stringify(res.metric) : null)
        db.prepare('UPDATE evo_requests SET attempts=?, updated=? WHERE id=?').run(attempt, clock(), id)
      })
      r = request(id)
      if (res.outcome === 'passed') {
        return move(id, 'awaiting_review', { note: `第 ${attempt} 次尝试通过：${res.reason}`, set: { branch, commit_sha: res.commit } })
      }
      previous.push({ attempt, reason: res.reason, testTail: res.testExit !== null ? tail(res.testLog, 1500) : '' })
    }
    return move(id, 'failed', { note: `${contract.max_attempts} 次尝试均未通过，最后一次：${previous.at(-1)?.reason}` })
  }

  // ---------- 审核、合并判定 ----------

  /** 推送分支并建 PR。只在人显式调用时执行；不合并。 */
  function pr(id, { remote = 'origin', actor = 'human' } = {}) {
    const r = request(id)
    if (r.status !== 'awaiting_review') throw new Error(`请求 ${id} 当前是 ${r.status}，只有 awaiting_review 的请求能建 PR。`)
    const soft = software(r.software)
    git(['push', remote, `${r.branch}:refs/heads/${r.branch}`], soft.repo)
    const exp = experiments(id).find((e) => e.outcome === 'passed')
    const metricRows = exp?.metric_json ? JSON.parse(exp.metric_json).rows : null
    const body = `由星河大脑 Evo 生成，请人工审核。\n\n请求：${r.id}\n\n## 反馈\n${r.feedback}\n\n## 验收\n- 改动文件：${exp?.changed.join(', ')}\n- 测试：\`${soft.contract.test.cmd.join(' ')}\` 退出码 0\n- 尝试次数：${r.attempts}\n${metricRows ? `\n## 指标（基线 → 候选）\n\`\`\`\n${describeMetric(metricRows)}\n\`\`\`\n` : ''}`
    const gh = spawnSync('gh', ['pr', 'create', '--head', r.branch, '--base', soft.contract.base_branch, '--title', `evo: ${r.feedback.slice(0, 60)}`, '--body', body], { cwd: soft.repo, encoding: 'utf8' })
    if (gh.error || gh.status !== 0) return { pushed: true, branch: r.branch, pr_url: null, hint: `分支已推送，gh 建 PR 失败：${(gh.stderr || gh.error?.message || '').trim().slice(0, 300)}` }
    const url = gh.stdout.trim().split('\n').pop()
    tx(() => {
      db.prepare('UPDATE evo_requests SET pr_url=?, updated=? WHERE id=?').run(url, clock(), id)
      insEvent.run(id, clock(), r.status, r.status, actor, `PR 已创建：${url}`)
    })
    return { pushed: true, branch: r.branch, pr_url: url }
  }

  /**
   * 判定是否已合并：通过的提交是基线分支的祖先（普通合并/快进）；
   * squash/rebase 合并时由人用 commit 指明基线分支上的对应提交，Evo 校验它确实在基线分支上。
   */
  function checkMerged(id, { commit, actor = 'evo' } = {}) {
    const r = request(id)
    if (r.status !== 'awaiting_review') return { id, status: r.status, merged: r.status === 'merged' || r.status === 'learned' }
    const soft = software(r.software)
    const branchRef = soft.contract.base_branch
    const onBase = (sha) => git(['merge-base', '--is-ancestor', sha, branchRef], soft.repo, { allowFail: true }).status === 0
    let evidence = null
    if (commit) {
      const sha = git(['rev-parse', '--verify', `${commit}^{commit}`], soft.repo)
      if (!onBase(sha)) throw new Error(`${commit} 不在 ${branchRef} 上，不能作为合并证据。`)
      const afterBase = sha !== r.base_commit && git(['merge-base', '--is-ancestor', r.base_commit, sha], soft.repo, { allowFail: true }).status === 0
      if (!afterBase) throw new Error(`${commit} 不晚于本次实验的基线，不能作为合并证据。`)
      evidence = `人工指明合并提交 ${sha.slice(0, 10)}`
      actor = 'human'
    } else if (r.commit_sha && onBase(r.commit_sha)) evidence = `实验提交 ${r.commit_sha.slice(0, 10)} 已在 ${branchRef} 上`
    if (!evidence) return { id, status: r.status, merged: false }
    const next = move(id, 'merged', { actor, from: ['awaiting_review'], note: evidence, set: { merged_at: clock() } })
    removeWorktree(soft.repo, null, r.branch, { deleteBranch: true })
    return { id, status: next.status, merged: true, evidence }
  }

  // ---------- business / flow 线：只出提案，人来决定 ----------

  async function propose(id, { actor = 'model' } = {}) {
    const r = request(id)
    if (r.status !== 'triaged') throw new Error(`请求 ${id} 当前是 ${r.status}，只有 triaged 的请求能生成提案。`)
    if (r.kind === 'code' && !software(r.software).contract.proposals_only) throw new Error(`请求 ${id} 是 code 类，请用 galaxy evo run。`)
    const memory = await recallFor(r)
    const out = await askJson(
      `你是软件进化系统的${r.kind === 'code' ? '代码分析员' : '业务分析员'}。针对一条${{ business: '业务规则', flow: '操作流程', code: '代码缺陷（这个项目没有自动测试，修改要由人来做）' }[r.kind]}类反馈写一份改进提案，供人决策，不要假设规则一定错了。只输出 JSON：{"current":"现在系统怎么做（标明哪些是从反馈推断的）","expected":"反馈者期望怎么做","gap":"差异及可能原因：实现错误/规则不合理/缺少约束/新需求","options":[{"change":"改什么","impact":"影响哪些对象、角色、流程","risk":"风险"}],"evidence_needed":["做决定前还需要核实的事实或数据"],"recommendation":"建议，或说明为什么现在无法建议"}`,
      `软件：${r.software}\n反馈：${r.feedback}\n上下文：${r.context_json}\n\n相关历史经验与规则（仅供参考）：\n${memory || '（无）'}`)
    for (const k of ['current', 'expected', 'gap']) if (typeof out[k] !== 'string' || !out[k].trim()) throw new Error(`模型提案缺少 ${k}`)
    const proposal = redact({ current: out.current, expected: out.expected, gap: out.gap, options: Array.isArray(out.options) ? out.options.slice(0, 5) : [], evidence_needed: Array.isArray(out.evidence_needed) ? out.evidence_needed.slice(0, 10) : [], recommendation: String(out.recommendation || '') })
    return move(id, 'proposed', { actor, from: ['triaged'], note: '已生成提案，等待人决定', set: { proposal_json: JSON.stringify(proposal) } })
  }

  function decide(id, decision, { note = '', actor = 'human' } = {}) {
    if (!['accept', 'reject'].includes(decision)) throw new Error('decision 只能是 accept 或 reject')
    return move(id, decision === 'accept' ? 'accepted' : 'rejected', { actor, from: ['proposed'], note: note || decision, set: { decision_note: note ? redact(note) : null } })
  }

  function abandon(id, { note = '', actor = 'human' } = {}) {
    const r = request(id)
    const next = move(id, 'abandoned', { actor, note: note || '人工放弃' })
    const soft = software(r.software)
    if (r.branch && soft.executor === 'local') removeWorktree(soft.repo, null, r.branch, { deleteBranch: true })
    return next
  }

  // ---------- 沉淀：经验卡 + 回放用例 ----------

  function openRegressions(id) {
    return db.prepare("SELECT id, status FROM evo_requests WHERE regression_of=? AND status NOT IN ('learned','abandoned','rejected')").all(id)
  }

  async function lessonFor(r, facts) {
    try {
      const out = await askJson('从一次软件进化的事实记录里提炼一条可迁移的教训。只输出 JSON：{"title":"≤24字，说教训本身","lesson":"具体教训，换一个软件也能用","boundary":"在什么条件下成立/不成立"}', facts)
      if (typeof out.title === 'string' && out.title.trim() && typeof out.lesson === 'string' && out.lesson.trim().length >= 8) return out
    } catch { /* 模型不可用时用确定性模板，不伪造教训 */ }
    return null
  }

  /**
   * 结案沉淀。code 线：合并后观察期满且没有未结的回归请求才行（force 由人跳过观察期）。
   * 产物都是候选：经验卡 status=candidate，转正走现有知识生命周期。
   */
  async function learn(id, { force = false, actor = 'evo' } = {}) {
    const r = request(id)
    if (!['merged', 'accepted', 'rejected'].includes(r.status)) throw new Error(`请求 ${id} 当前是 ${r.status}，还不能沉淀。`)
    if (r.status === 'merged') {
      const regressions = openRegressions(id)
      if (regressions.length) throw new Error(`还有未结的回归请求：${regressions.map((x) => x.id).join(', ')}`)
      const due = r.merged_at + observeDays * DAY
      if (!force && clock() < due) return { id, status: r.status, learned: false, waiting_until: new Date(due).toISOString() }
    }
    const exps = experiments(id)
    const passed = exps.find((e) => e.outcome === 'passed')
    const failures = exps.filter((e) => e.outcome === 'failed').map((e) => `第 ${e.attempt} 次失败：${e.reason}`)
    const proposal = r.proposal_json ? JSON.parse(r.proposal_json) : null
    const soft = software(r.software)
    const external = soft.executor !== 'local'
    const action = external
      ? `由 ${soft.executor} 修复，修改 ${passed?.changed.join('、') || '（未回报）'}，共 ${r.attempts} 次尝试${failures.length ? `（${failures.join('；')}）` : ''}。`
      : r.kind === 'code'
      ? `Bot 在隔离 worktree 中修改 ${passed?.changed.join('、') || '（未知）'}，共尝试 ${r.attempts} 次${failures.length ? `（${failures.join('；')}）` : ''}。`
      : `生成${r.kind === 'business' ? '业务规则' : '流程'}提案：${proposal?.gap || ''}`
    const passedDetail = passed?.detail_json ? JSON.parse(passed.detail_json) : null
    const passedMetric = passed?.metric_json ? JSON.parse(passed.metric_json).rows : null
    const outcome = external
      ? `执行器回报通过并已合入 ${String(r.commit_sha || '').slice(0, 10)}${passedDetail?.gate ? `（门禁：${typeof passedDetail.gate === 'string' ? passedDetail.gate : JSON.stringify(passedDetail.gate).slice(0, 200)}）` : ''}${!force ? `，观察 ${observeDays} 天无回归` : ''}。`
      : r.kind === 'code'
      ? `测试通过${passedMetric ? `、指标未退步（${passedMetric.map((m) => `${m.key} ${m.base}→${m.candidate}`).join('，')}）` : ''}并经人工审核合并${r.status === 'merged' && !force ? `，观察 ${observeDays} 天无回归` : ''}。`
      : `人${r.status === 'accepted' ? '采纳' : '否决'}了提案${r.decision_note ? `：${r.decision_note}` : ''}。`
    const facts = `软件：${r.software}\n类型：${r.kind}\n反馈：${r.feedback}\n行动：${action}\n结果：${outcome}`
    const l = await lessonFor(r, facts)
    const title = l?.title?.trim() || `${r.software} 进化 ${r.id}`
    // 评测题不能进知识库：反馈里常常引用评测原题，原样写进情境会让评测字面命中
    const gold = goldQuestions(g.config.vault)
    const clean = (t) => stripGold(t, gold).text
    const note = g.vault.create({
      kind: 'experience', title,
      meta: {
        generated: { by: 'process:evo', at: new Date(clock()).toISOString() },
        status: 'candidate', confidence: r.kind === 'code' ? 0.6 : 0.5, scope: 'personal', origin: 'evo',
        applies_scene: [`evo/${r.kind}`], evidence: [`evo:${r.id}`], software: r.software,
      },
      body: `## 情境\n${r.software} 收到${r.source === 'runtime' ? '运行异常' : '用户反馈'}：${clean(r.feedback)}\n\n## 行动\n${action}\n\n## 结果\n${outcome}\n\n## 教训\n${clean(l?.lesson?.trim() || '（模型未提炼，待人补充）')}\n\n## 适用边界\n${l?.boundary?.trim() || '（未说明）'}\n\n## 链接\n- [[${r.software}]]\n`,
    })
    let replayCase = null
    if (r.kind === 'code' && r.base_commit && r.contract_fingerprint) {
      const dir = join(g.config.vault, '_系统', '评测', 'evo-replay')
      mkdirSync(dir, { recursive: true })
      replayCase = join(dir, `${r.id}.json`)
      writeFileSync(replayCase, JSON.stringify({ id: r.id, software: r.software, feedback: r.feedback, context: JSON.parse(r.context_json), base_commit: r.base_commit, contract_fingerprint: r.contract_fingerprint, solved_by: r.commit_sha, attempts: r.attempts, reference_metric: referenceMetric(id) }, null, 2) + '\n')
    }
    await g.store.sync(g.vault, null)
    const next = move(id, 'learned', { actor: force ? 'human' : actor, note: `经验卡 ${note.path}`, set: { note_path: note.path, replay_case: replayCase } })
    return { id, status: next.status, learned: true, note: note.path, title: note.title, replay_case: replayCase }
  }

  /** 定时任务用：检查待审请求是否已合并，观察期满的自动沉淀。单条出错不影响其他条。 */
  async function tick() {
    const out = { merged: [], learned: [], errors: [] }
    for (const { id } of db.prepare("SELECT id FROM evo_requests WHERE status='awaiting_review'").all()) {
      try { if (checkMerged(id).merged) out.merged.push(id) } catch (e) { out.errors.push({ id, error: e.message }) }
    }
    for (const { id } of db.prepare("SELECT id FROM evo_requests WHERE status IN ('merged','accepted','rejected')").all()) {
      try { const r = await learn(id); if (r.learned) out.learned.push(id) } catch (e) { out.errors.push({ id, error: e.message }) }
    }
    const due = replayDue()
    if (due.due) out.replay_due = due
    return out
  }

  // ---------- 回放：判断 Evo 是否真的在变强 ----------

  /**
   * 从历史基线重跑已解决的问题。回放请求 source=replay，跑完即放弃并删分支，不进入审核、不产生经验。
   * 返回解决率、平均尝试次数、平均耗时——改动 Evo（提示词、Bot、策略）前后各跑一次比较。
   */
  /** 原版修复（通过的那次实验）的指标值和当时的检查项，回放时用它判定修复质量。没有指标闸时为 null。 */
  function referenceMetric(id) {
    const passed = experiments(id).filter((e) => e.outcome === 'passed' && e.metric_json).pop()
    if (!passed) return null
    const m = JSON.parse(passed.metric_json)
    return m.candidate && Array.isArray(m.rows) ? { value: m.candidate, checks: m.rows.map(({ key, better, max_regression }) => ({ key, better, max_regression })) } : null
  }

  /** 回放通过的实验和原版比：每项指标都不比原版差（容差同指标闸）才算达到原版质量。 */
  function qualityVsReference(reqId, ref) {
    if (!ref) return { quality: 'unknown', why: '用例没有原版指标' }
    const passed = experiments(reqId).filter((e) => e.outcome === 'passed' && e.metric_json).pop()
    if (!passed) return { quality: 'unknown', why: '回放没有指标' }
    const cmp = compareMetric(ref.value, JSON.parse(passed.metric_json).candidate, ref.checks)
    return { quality: cmp.ok ? 'match' : 'below', vs_reference: cmp.rows.map(({ key, base, candidate, delta, ok }) => ({ key, reference: base, replay: candidate, delta, ok })) }
  }

  const replayDir = () => join(g.config.vault, '_系统', '评测', 'evo-replay')
  const caseFiles = () => (existsSync(replayDir()) ? readdirSync(replayDir()).filter((f) => f.endsWith('.json')).sort() : [])
  const lastRun = (scope) => db.prepare('SELECT * FROM evo_replay_runs WHERE scope=? ORDER BY seq DESC LIMIT 1').get(scope)

  /** 有回放用例、但 Evo 源码在最近一次全量回放之后变过（或从没回放过）→ 该重跑基线了。 */
  function replayDue({ version = evoVersion() } = {}) {
    const cases = caseFiles().length
    if (!cases) return { due: false, cases, version }
    const last = db.prepare('SELECT * FROM evo_replay_runs ORDER BY seq DESC LIMIT 1').get()
    if (!last) return { due: true, cases, version, reason: '还没有回放基线' }
    if (last.evo_version !== version) return { due: true, cases, version, last_version: last.evo_version, reason: 'Evo 源码在上次回放后改过' }
    return { due: false, cases, version, last_version: last.evo_version }
  }

  /** 回放一个用例一次：新开回放请求、从原基线跑实验、跑完即放弃。 */
  async function replayOnce(c) {
    let reqId = null
    try {
      reqId = submit({ software: c.software, feedback: c.feedback, context: c.context || {}, kind: 'code', source: 'replay', actor: 'replay' }).id
      const done = await run(reqId, { actor: 'replay', baseCommit: c.base_commit, expectedFingerprint: c.contract_fingerprint })
      const solved = done.status === 'awaiting_review'
      // 早期用例没存原版指标：原请求还在库里就从它补
      const ref = c.reference_metric !== undefined ? c.reference_metric : (getReq.get(c.id) ? referenceMetric(c.id) : null)
      return { request: reqId, solved, attempts: done.attempts, reason: done.reason, ...(solved ? qualityVsReference(reqId, ref) : { quality: 'unsolved' }) }
    } catch (e) {
      return { request: reqId, solved: false, attempts: 0, reason: e.message, quality: 'unsolved' }
    } finally {
      if (reqId) { try { abandon(reqId, { actor: 'replay', note: '回放结束' }) } catch { /* 已结束 */ } }
    }
  }

  /**
   * E6：每个用例跑 runs 次，达标次数 ≥ minPass（默认过半）才算解决；达到原版质量也按次数判。
   * Bot 有随机性，跑一次的结果会把"碰巧成功/碰巧失败"当成进步或退步。
   */
  async function replay({ software: name, ids, readCase, version = evoVersion(), runs = 1, minPass } = {}) {
    if (!Number.isInteger(runs) || runs < 1 || runs > 10) throw new Error('回放次数 runs 必须是 1–10 的整数')
    const need = minPass === undefined ? Math.floor(runs / 2) + 1 : minPass
    if (!Number.isInteger(need) || need < 1 || need > runs) throw new Error(`达标次数 min_pass 必须是 1–${runs} 的整数`)
    const dir = replayDir()
    const load = readCase || ((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')))
    const cases = caseFiles().map(load).filter((c) => (!name || c.software === name) && (!ids || ids.includes(c.id)))
    const avg = (xs) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : null)
    const results = []
    for (const c of cases) {
      const started = clock()
      const tries = []
      for (let k = 0; k < runs; k++) tries.push(await replayOnce(c))
      const ok = tries.filter((x) => x.solved)
      const matches = tries.filter((x) => x.quality === 'match').length
      const solved = ok.length >= need
      const last = ok.at(-1) || tries.at(-1)
      const quality = !solved ? 'unsolved' : matches >= need ? 'match' : ok.every((x) => x.quality === 'unknown') ? 'unknown' : 'below'
      results.push({ case: c.id, request: last.request, solved, attempts: ok.length ? avg(ok.map((x) => x.attempts)) : avg(tries.map((x) => x.attempts)), ms: clock() - started, reason: last.reason,
        ...(last.vs_reference ? { vs_reference: last.vs_reference } : {}), ...(last.why ? { why: last.why } : {}), quality,
        ...(runs > 1 ? { runs, passes: ok.length, matches, requests: tries.map((x) => x.request) } : {}) })
    }
    const solved = results.filter((x) => x.solved)
    const comparable = results.filter((x) => x.quality !== 'unknown')
    const summary = {
      runs, min_pass: need,
      cases: results.length, solved: solved.length,
      solve_rate: results.length ? Math.round((solved.length / results.length) * 1000) / 1000 : null,
      avg_attempts_when_solved: avg(solved.map((x) => x.attempts)), avg_ms: avg(results.map((x) => x.ms)),
      // 达到原版质量的比例：只算有原版指标可比的用例（没解决的算不达标）
      at_reference: results.filter((x) => x.quality === 'match').length,
      at_reference_rate: comparable.length ? Math.round((comparable.filter((x) => x.quality === 'match').length / comparable.length) * 1000) / 1000 : null,
    }
    // 和同一范围的上一次比：解决率下降，或上次解决的用例这次没解决，都算退步
    // 跑多次的结果只和同样次数、同样门槛的上一次比，不和单次回放混在一起
    const scope = (ids ? `ids:${[...ids].sort().join(',')}` : name ? `software:${name}` : '*') + (runs > 1 ? `|runs:${runs}/${need}` : '')
    const prev = lastRun(scope)
    let baseline = null; let regressed = false; const lost = []
    if (prev) {
      const prevRows = JSON.parse(prev.results_json)
      const before = new Set(prevRows.filter((x) => x.solved).map((x) => x.case))
      const beforeMatch = new Set(prevRows.filter((x) => x.quality === 'match').map((x) => x.case))
      for (const x of results) if ((before.has(x.case) && !x.solved) || (beforeMatch.has(x.case) && x.quality !== 'match')) lost.push(x.case)
      regressed = lost.length > 0 || (prev.solve_rate != null && summary.solve_rate != null && summary.solve_rate < prev.solve_rate)
      baseline = { at: prev.at, evo_version: prev.evo_version, solve_rate: prev.solve_rate, avg_attempts_when_solved: prev.avg_attempts, avg_ms: prev.avg_ms }
    }
    if (results.length) {
      db.prepare('INSERT INTO evo_replay_runs(at, scope, evo_version, cases, solved, solve_rate, avg_attempts, avg_ms, results_json) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(clock(), scope, version, summary.cases, summary.solved, summary.solve_rate, summary.avg_attempts_when_solved, summary.avg_ms, JSON.stringify(results.map(({ case: c, solved: ok, attempts, quality, passes }) => ({ case: c, solved: ok, attempts, quality, ...(passes !== undefined ? { passes, runs } : {}) }))))
    }
    return { ...summary, scope, evo_version: version, baseline, regressed, lost, results }
  }

  const replayRuns = ({ limit = 20 } = {}) => db.prepare('SELECT seq, at, scope, evo_version, cases, solved, solve_rate, avg_attempts, avg_ms FROM evo_replay_runs ORDER BY seq DESC LIMIT ?').all(limit)

  // ---------- 查询 ----------

  function show(id) {
    const r = request(id)
    return {
      ...r, context: JSON.parse(r.context_json), triage: r.triage_json ? JSON.parse(r.triage_json) : null,
      proposal: r.proposal_json ? JSON.parse(r.proposal_json) : null,
      experiments: experiments(id).map(({ changed_json, violation_json, ...e }) => e), events: events(id),
    }
  }

  function list({ software: name, status } = {}) {
    const where = []; const args = []
    if (name) { where.push('software=?'); args.push(name) }
    if (status) { where.push('status=?'); args.push(status) }
    return db.prepare(`SELECT id, software, external_key, kind, source, status, attempts, updated, reason FROM evo_requests${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY updated DESC LIMIT 200`).all(...args)
  }

  const listSoftware = () => db.prepare('SELECT software, repo, executor, fingerprint, registered FROM evo_software ORDER BY software').all()

  return { register, registerExternal, intake, claim, report, submit, triage, run, pr, checkMerged, propose, decide, abandon, learn, tick, replay, replayDue, replayRuns, show, list, listSoftware, events, root }
}
