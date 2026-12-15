/**
 * 主助手委托层（第二阶段）：一次交代后，主助手负责选岗、派发、等回执、独立验收、退回、签收和只报告一次。
 *
 * 不另建账本：派工、回执、签收仍是 partner.js 的 partner_tasks / partner_events，权限仍查 partner-grants.json。
 * 这里只补现有模块没有的东西：
 *   1. 选岗：按授权表里的岗位、项目范围和过往签收结果挑执行者；执行者、验收者、派工人三者分开。
 *   2. 派发：通过本机可信配置里的宿主适配器（config.partnerAgents）起一个新会话，等它退出（事件，不轮询）。
 *   3. 测试报告：testrun 在工作区执行命令并留下带工作区指纹的报告；verify 重新算指纹、核对范围和计数。
 *   4. 返工上限：自动退回最多两轮，再失败就停下报告原因。同一份回执只处理一次，同一结果只通知一次。
 * 模型只给语义建议（例如派工简报里的依据）；身份、授权、状态流转、轮数和幂等都由这里的确定性逻辑执行。
 */
import { createHash } from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PartnerError, principalOf, projectKey, readGrants } from './partner.js'
import { explainReports, familyOf, judgeReports, policyOf } from './accept-policy.js'

const now = () => new Date().toISOString()
const sha = (x) => createHash('sha256').update(typeof x === 'string' || Buffer.isBuffer(x) ? x : JSON.stringify(x)).digest('hex')
const s = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const list = (v) => [].concat(v ?? []).map((x) => String(x).trim()).filter(Boolean)
export const MAX_REWORK = 2
const REPORT_MARK = 'galaxy_test_report'

/** 工作区指纹：git HEAD + 每个改动/新增文件的内容哈希。报告和签收时各算一次，不一致就说明文件变了。 */
export function fingerprint(dir) {
  const ws = resolve(dir)
  const git = (...a) => execFileSync('git', a, { cwd: ws, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  let head = 'nogit'; let files = []
  try {
    head = git('rev-parse', 'HEAD').trim()
    files = git('status', '--porcelain', '-uall').split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, '').split(' -> ').pop())
  } catch {
    // 不是 git 仓库：遍历目录（跳过 node_modules 和隐藏目录，最多 5000 个文件）照样比内容
    head = 'nogit'; files = []
    const walk = (rel) => {
      if (files.length >= 5000) return
      let ents = []; try { ents = readdirSync(join(ws, rel), { withFileTypes: true }) } catch { return }
      for (const e of ents) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) walk(r); else if (e.isFile()) files.push(r)
      }
    }
    walk('')
  }
  const parts = files.sort().map((f) => {
    const p = join(ws, f)
    try { const st = statSync(p); return st.isFile() ? [f, sha(readFileSync(p))] : [f, 'dir'] } catch { return [f, 'deleted'] }
  })
  return { head, changed: parts.length, hash: sha([head, parts]).slice(0, 16) }
}

/** 解析 node --test（spec 或 TAP）的汇总行。解析不到的计数记 null，不猜。 */
export function parseCounts(text) {
  const out = {}
  for (const k of ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']) {
    const m = new RegExp(`^[\\s#ℹ]*${k}\\s+(\\d+)\\s*$`, 'm').exec(String(text || ''))
    out[k] = m ? Number(m[1]) : null
  }
  return out
}

/** 宿主适配器：只认本机可信配置 config.partnerAgents[执行者] = { cmd, args[], prompt_arg? }。工具参数里给的命令不算。 */
function adapterOf(config, principal) {
  const a = config.partnerAgents?.[principal]
  if (!a || !s(a.cmd, 500)) return null
  return { cmd: s(a.cmd, 500), args: list(a.args), timeout: Math.min(Number(a.timeout_ms) || 15 * 60e3, 60 * 60e3), host: s(a.host, 40) || 'cli' }
}

/** 通知通道：同样只认本机配置 config.partnerNotify = { cmd, args[] }，没有就只写报告文件并如实说明未通知。 */
function notifierOf(config) {
  const n = config.partnerNotify
  return n && s(n.cmd, 500) ? { cmd: s(n.cmd, 500), args: list(n.args) } : null
}

/** 起一个独立进程并等它退出：退出本身就是事件，不轮询、不常驻。 */
function run(cmd, args, { cwd, env, input = '', timeout = 15 * 60e3 } = {}) {
  return new Promise((res) => {
    let out = ''; let err = ''; let done = false
    const child = spawn(cmd, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { if (!done) { child.kill('SIGTERM'); err += '\n[超时被终止]' } }, timeout)
    child.stdout.on('data', (c) => { out += c; if (out.length > 4e6) out = out.slice(-2e6) })
    child.stderr.on('data', (c) => { err += c; if (err.length > 1e6) err = err.slice(-5e5) })
    child.on('error', (e) => { done = true; clearTimeout(timer); res({ code: null, out, err: err + e.message, spawnError: e.code || e.message }) })
    child.on('close', (code, signal) => { done = true; clearTimeout(timer); res({ code, signal, out, err }) })
    child.stdin.end(input)
  })
}
/** 已确认经验里的检查标签 → 确定性检查。经验由本人教、本人确认；这里只认标签，不解析自然语言。 */
export const CHECK_TAGS = { '检查:全量回归': 'full', '检查:不少测': 'no_shrink', '检查:零失败': 'zero_fail' }

export function createDelegate({ config, vault, store, llm = null, principal = process.env.GALAXY_PRINCIPAL || '', session = process.env.GALAXY_SESSION || '', partnerFactory }) {
  const db = store.state
  const mk = partnerFactory || ((who) => import('./partner.js').then((m) => m.createPartner({ config, vault, store, llm, principal: who, session })))
  const partnerP = mk(principal)
  const P = () => partnerP
  const stop = (signal, message, extra = {}) => { throw new PartnerError(signal, message, extra) }
  const norm = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
  const projectName = (x) => projectKey(config, x)
  const ev = (kind, { task_id = null, project = '', ref = '', detail = {}, dedupe = null } = {}) =>
    db.prepare('INSERT OR IGNORE INTO partner_events(ts,kind,principal,session,task_id,project,ref,detail,sample,dedupe) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(now(), kind, s(principal, 120) || 'anonymous', session, task_id, project || '', ref, JSON.stringify(detail), process.env.GALAXY_SAMPLE === '1' ? 1 : 0, dedupe).changes > 0
  const evs = (task_id, kind) => db.prepare('SELECT * FROM partner_events WHERE task_id=? AND kind=? ORDER BY seq').all(task_id, kind).map((r) => ({ ...r, detail: JSON.parse(r.detail || '{}') }))
  // 派工世代：每次重新派工（partner.assign 记 reassigned）开一代；派发、返工、停下、验收都只看当前这一代
  const genSeq = (task_id) => db.prepare("SELECT MAX(seq) AS m FROM partner_events WHERE task_id=? AND kind='reassigned'").get(task_id)?.m || 0
  const gen = (task_id) => db.prepare("SELECT COUNT(*) AS n FROM partner_events WHERE task_id=? AND kind='reassigned'").get(task_id).n
  const cur = (task_id, kind) => { const g0 = genSeq(task_id); return evs(task_id, kind).filter((e) => e.seq > g0) }
  const taskRow = (id) => { const r = db.prepare('SELECT * FROM partner_tasks WHERE id=?').get(s(id, 120)); if (!r) stop('not_found', `没有这个派工：${id}`); return { ...r, criteria: JSON.parse(r.criteria), receipt: r.receipt ? JSON.parse(r.receipt) : null, missing: r.missing ? JSON.parse(r.missing) : [], history: JSON.parse(r.history) } }
  const planOf = (task_id) => evs(task_id, 'delegated').at(-1)?.detail || null
  /** 本人审阅后启用的改进开关（第四阶段 improve.js 写入）；表不存在就是基线。 */
  const enabledKnobs = () => { try { return db.prepare("SELECT knob FROM improve_flags WHERE enabled=1").all().map((r) => r.knob) } catch { return [] } }

  /* ------------------------------------------------ 测试报告：执行者跑，验收者独立复核 */
  /** 在工作区跑命令，留下报告（命令、范围、计数、退出码、工作区指纹）并把报告哈希记进事件流水，伪造的报告查不到登记。 */
  async function testrun({ task_id = '', workspace = '', command = '', scope = 'targeted', label = '' } = {}) {
    const p = await P(); const me = p.whoami()
    if (me.anonymous) stop('permission_denied', '匿名调用者不能登记测试报告')
    const ws = resolve(s(workspace, 500) || process.cwd()); const cmd = s(command, 1000)
    if (!cmd) stop('invalid_input', '要给出 command（例如 npm test）')
    if (!['full', 'targeted', 'check'].includes(scope)) stop('invalid_input', 'scope 只能是 full、targeted 或 check')
    const before = fingerprint(ws)
    const r = await run('/bin/sh', ['-c', cmd], { cwd: ws, env: process.env, timeout: 30 * 60e3 })
    const text = `${r.out}\n${r.err}`
    const after = fingerprint(ws)
    const rep = { [REPORT_MARK]: 1, task_id: s(task_id, 120), label: s(label, 80), scope, command: cmd, workspace: ws, exit_code: r.code, counts: parseCounts(text),
      fingerprint: after, stable: before.hash === after.hash, by: me.id, at: now(), tail: text.slice(-1500) }
    const dir = join(config.stateDir, 'reports', 'tests'); mkdirSync(dir, { recursive: true })
    const body = JSON.stringify(rep, null, 2) + '\n'
    const file = join(dir, `${rep.at.replace(/[:.]/g, '-')}-${sha(body).slice(0, 8)}.json`)
    writeFileSync(file, body)
    ev('testrun', { task_id: rep.task_id || null, ref: sha(body), detail: { file, scope, exit_code: r.code, counts: rep.counts, fp: after.hash }, dedupe: `testrun:${sha(body)}` })
    return { path: file, scope, exit_code: r.code, counts: rep.counts, fingerprint: after.hash, stable: rep.stable }
  }

  /** 复核一份报告：是否登记过、文件有没有变、工作区是否还是测时那份、计数能否解析。 */
  function checkReport(file) {
    const problems = []
    let rep = null; let body = ''
    try { body = readFileSync(file, 'utf8') } catch { return { file, report: true, ok: false, problems: [`${file}：读不到`] } }
    // 普通产物不是报告；带报告标记却解析不了的才算坏报告
    try { rep = JSON.parse(body) } catch { return body.includes(REPORT_MARK) ? { file, report: true, ok: false, problems: [`${file}：报告不是合法 JSON`] } : { file, report: false } }
    if (!rep?.[REPORT_MARK]) return { file, report: false }
    const reg = db.prepare("SELECT detail FROM partner_events WHERE kind='testrun' AND ref=?").get(sha(body))
    if (!reg) problems.push(`${file}：报告没有登记过（不是测试入口产生的，或登记后被改过）`)
    if (rep.workspace && existsSync(rep.workspace)) {
      const fp = fingerprint(rep.workspace)
      if (fp.hash !== rep.fingerprint?.hash) problems.push(`${file}：报告过期，测试之后工作区又变了（${rep.fingerprint?.hash} → ${fp.hash}）`)
    } else problems.push(`${file}：报告里的工作区不存在`)
    if (rep.stable === false) problems.push(`${file}：测试期间工作区在变，结果不可用`)
    const c = rep.counts || {}
    if (rep.exit_code !== 0) problems.push(`${file}：退出码 ${rep.exit_code}`)
    if (c.fail == null || c.tests == null) problems.push(`${file}：解析不到测试计数`)
    else if (c.fail > 0) problems.push(`${file}：失败 ${c.fail} 项`)
    return { file, report: true, ok: !problems.length, problems, rep }
  }

  /** 本次派发开始时间：早于它的报告是旧报告重放。 */
  const attemptStart = (task_id) => evs(task_id, 'dispatched').at(-1)?.ts || evs(task_id, 'delegated').at(-1)?.ts || ''

  /**
   * 独立验收（纯确定性）：逐份核对回执里的测试报告，再按本次检查项比较。
   * 专项通过不算全量通过；少测、过期、改动、矛盾、缺报告都不签收。同一份回执只判一次，结果存进流水。
   */
  async function verify({ task_id } = {}) {
    const t = taskRow(task_id)
    const me = (await P()).whoami()
    if (me.anonymous || !(me.owner || [t.assigner, t.verifier].includes(me.id))) stop('permission_denied', '只有派工人、验收人或所有者能验收这件派工')
    if (t.status !== 'delivered') stop('not_ready', `状态是 ${t.status}，没有可验收的回执`, { task_id: t.id })
    const done = cur(t.id, 'verified').find((e) => e.ref === t.receipt_hash)
    if (done) return { ...done.detail, replayed: true }
    const plan = planOf(t.id) || {}
    const checks = list(plan.checks)
    const problems = []
    const reports = (t.receipt?.files || []).map((f) => checkReport(f.path)).filter((r) => r.report !== false)
    // 有检查项才要求测试报告；交了报告的不管有没有检查项都照样核对
    if (checks.length && !reports.length) problems.push('回执里没有测试报告（要用 galaxy delegate testrun 生成）')
    if (t.missing?.length) problems.push(...t.missing.map((c) => `缺证据：${c}`))
    const since = attemptStart(t.id)
    for (const r of reports) {
      problems.push(...(r.problems || []))
      if (!r.rep) continue
      if (r.rep.task_id && r.rep.task_id !== t.id) problems.push(`${r.file}：报告属于别的派工 ${r.rep.task_id}`)
      if (since && r.rep.at < since) problems.push(`${r.file}：报告早于本轮派发（${r.rep.at} < ${since}），是旧报告`)
    }
    // 判定规则在 accept-policy.js（纯函数，第四阶段试验复用同一份）；启用的改进开关只读状态库 improve_flags
    const judged = judgeReports({ checks, reports: reports.map((r) => r.rep).filter(Boolean), claim: `${t.receipt?.summary || ''}`, baseline: plan.baseline_tests, goal: plan.goal || t.goal || '', files: t.receipt?.files || [] }, policyOf(enabledKnobs().filter((k) => familyOf(k) === 'accept')))
    problems.push(...judged.problems)
    const best = judged.best
    const head = best || reports.find((r) => r.rep)?.rep || null
    const verdict = { task_id: t.id, ok: !problems.length, problems: [...new Set(problems)], checks, receipt: t.receipt_hash,
      result: head && { version: head.fingerprint?.head, workspace_fp: head.fingerprint?.hash, scope: head.scope, ...head.counts, exit_code: head.exit_code },
      reports: reports.map((r) => ({ file: r.file, scope: r.rep?.scope, counts: r.rep?.counts, exit_code: r.rep?.exit_code })),
      explain: explainReports(reports.map((r) => r.rep).filter(Boolean)), policy: enabledKnobs(), at: now(),
      // 第四阶段回放用的判定输入：只有报告摘要、回执说明和文件名，不含文件内容
      inputs: { checks, reports: reports.map((r) => r.rep).filter(Boolean).map((r) => ({ scope: r.scope, counts: r.counts, exit_code: r.exit_code })), claim: `${t.receipt?.summary || ''}`.slice(0, 500),
        baseline: Number(plan.baseline_tests) || 0, goal: `${plan.goal || t.goal || ''}`.slice(0, 1000), files: (t.receipt?.files || []).map((f) => String(f.path || '').split(/[\\/]/).pop()) } }
    ev('verified', { task_id: t.id, project: t.project, ref: t.receipt_hash, detail: verdict, dedupe: `verified:${t.id}:g${gen(t.id)}:${t.receipt_hash}` })
    return verdict
  }

  /* ------------------------------------------------ 选岗：岗位 + 项目范围 + 有宿主适配器 + 过往一次通过率 */
  function candidates({ project = '', role = '' } = {}) {
    const g = readGrants(config).principals
    const verifier = s(config.partnerVerifier, 120)
    const stats = (id) => {
      const acc = db.prepare("SELECT detail FROM partner_events WHERE kind='accepted' AND sample=?").all(process.env.GALAXY_SAMPLE === '1' ? 1 : 0)
        .map((r) => JSON.parse(r.detail || '{}')).filter((d) => d.deliverer === id)
      return { accepted: acc.length, first_pass: acc.filter((d) => d.first_pass).length }
    }
    const out = []; const skipped = []
    for (const id of Object.keys(g)) {
      const p = principalOf(config, id)
      const why = []
      if (id === principal) why.push('是派工人本人')
      if (id === verifier) why.push('是验收人')
      if (role && !p.roles.some((r) => norm(r) === norm(role))) why.push(`没有岗位 ${role}`)
      if (project && !(p.projects.includes('*') || p.projects.some((x) => norm(x) === norm(projectName(project) || project)))) why.push('项目范围外')
      if (!adapterOf(config, id)) why.push('本机没有它的宿主适配器')
      if (why.length) { skipped.push({ id, why }); continue }
      const st = stats(id)
      out.push({ id, roles: p.roles, host: adapterOf(config, id).host, ...st, rate: st.accepted ? st.first_pass / st.accepted : null })
    }
    out.sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.accepted - a.accepted || a.id.localeCompare(b.id))
    return { chosen: out[0] || null, ranked: out, skipped }
  }

  /** 从已确认、可见的经验里取检查项：只认带检查标签的条目，并留下依据 id。 */
  async function checksFromPractice({ project = '', goal = '', task_id = '' } = {}) {
    const p = await P()
    let items = []
    try { items = (await p.context({ query: goal, project, task_id, k: 8 })).items || [] } catch { items = [] }
    const out = []
    const notes = new Map(vault.scan().map((n) => [n.id, n]))
    for (const i of items.filter((x) => x.adoptable === true)) {
      const tags = list(notes.get(i.id)?.meta?.tags)
      for (const tag of tags) if (CHECK_TAGS[tag]) out.push({ check: CHECK_TAGS[tag], basis: i.id, source: i.source || null })
    }
    return out
  }

  /** 第三阶段判断建议：按接手岗位裁剪（只能更窄），失败不挡派工，只如实记下。 */
  async function adviceFor({ project, goal, task_id, role }) {
    try {
      const { createJudgment } = await import('./judgment.js')
      const a = createJudgment({ config, vault, store, llm, principal, session }).advise({ question: goal, project, task_id, asRole: role })
      return { preferred: a.preferred, alternative: a.alternative, mode: a.mode, abstain: a.abstain, reason: a.reason || '', flip_conditions: a.flip_conditions, evidence_ids: a.evidence.map((e) => e.id) }
    } catch (e) { return { preferred: null, abstain: 'unavailable', reason: String(e.message).slice(0, 200), flip_conditions: [], evidence_ids: [] } }
  }

  /* ------------------------------------------------ 派发：起执行者的新会话，等它退出 */
  function briefText(t, plan, attempt, problems) {
    const G = s(config.partnerCli, 500) || 'galaxy'
    return [
      `你是岗位「${t.role}」的执行者，派工编号 ${t.id}（第 ${attempt} 轮）。`,
      `目标：${t.goal}`,
      `验收条件：\n${t.criteria.map((c, i) => `${i + 1}. ${c}`).join('\n')}`,
      plan.basis?.length ? `工作依据（已确认）：\n${plan.basis.map((b) => `- ${b.text}`).join('\n')}` : '',
      plan.judgment?.preferred ? `判断建议（只是参考，不是授权）：首选「${plan.judgment.preferred}」${plan.judgment.alternative ? `，备选「${plan.judgment.alternative}」` : ''}${plan.judgment.flip_conditions?.length ? `；反转条件：${plan.judgment.flip_conditions.join('；')}` : ''}`
        : plan.judgment?.abstain && plan.judgment.abstain !== 'no_history' ? `判断：保留（${plan.judgment.reason}），按目标和验收条件独立判断` : '',
      problems?.length ? `上一轮验收没通过，要逐条解决：\n${problems.map((x) => `- ${x}`).join('\n')}` : '',
      `完成后：用 \`${G} delegate testrun --args '{"task_id":"${t.id}","scope":"full","command":"<测试命令>"}'\` 生成测试报告，` +
        `再用 \`${G} partner receipt --args '{"task_id":"${t.id}","files":[<产物和报告路径>],"evidence":{<验收条件: 文件>},"summary":"<一句话>"}'\` 交回执。做不到就在回执 error 里写原因。`,
    ].filter(Boolean).join('\n\n')
  }

  async function dispatch(t, plan, attempt, problems, { resume = false } = {}) {
    const ad = adapterOf(config, plan.executor)
    if (!ad) return { ok: false, signal: 'no_adapter', note: `本机没有 ${plan.executor} 的宿主适配器，不能实际派发` }
    const base = `dispatch:${t.id}:g${gen(t.id)}:${attempt}:${t.receipt_hash || 'none'}`
    const tries = cur(t.id, 'dispatched').filter((e) => e.dedupe === base || e.dedupe?.startsWith(`${base}:retry`))
    let key = base
    if (tries.length) {
      const last = tries.at(-1).dedupe
      const exited = cur(t.id, 'dispatch_exit').some((e) => e.dedupe === `exit:${last}`)
      if (exited) return { ok: true, reused: true, code: cur(t.id, 'dispatch_exit').find((e) => e.dedupe === `exit:${last}`)?.detail?.code }
      if (!resume) return { ok: false, signal: 'interrupted', note: `第 ${attempt} 轮已派出但没有退出记录（可能中途重启），也没收到回执；不盲目重派，确认后带 resume:true 再委托一次` }
      ev('dispatch_abandoned', { task_id: t.id, project: t.project, detail: { attempt, key: last }, dedupe: `abandon:${last}` })
      key = `${base}:retry${tries.length}`
    }
    const prompt = briefText(t, plan, attempt, problems)
    const args = ad.args.map((a) => a.replaceAll('{prompt}', prompt).replaceAll('{task_id}', t.id))
    const viaStdin = !ad.args.some((a) => a.includes('{prompt}'))
    const env = { ...process.env, GALAXY_PRINCIPAL: plan.executor, GALAXY_SESSION: `delegate-${t.id}-${attempt}-${Date.now()}`, GALAXY_TASK: t.id }
    ev('dispatched', { task_id: t.id, project: t.project, ref: plan.executor, detail: { attempt, host: ad.host, cmd: ad.cmd }, dedupe: key })
    const r = await run(ad.cmd, args, { cwd: plan.workspace || process.cwd(), env, input: viaStdin ? prompt : '', timeout: ad.timeout })
    ev('dispatch_exit', { task_id: t.id, project: t.project, ref: plan.executor, detail: { attempt, code: r.code, signal: r.signal || null, spawnError: r.spawnError || null, tail: s(r.err, 600) }, dedupe: `exit:${key}` })
    if (r.spawnError) return { ok: false, signal: 'host_unavailable', note: `执行者宿主起不来：${r.spawnError}` }
    return { ok: true, code: r.code, hint: exitHint(r.err) }
  }

  /** 执行者会话的退出线索：只取 stderr 里明确的 ERROR 行，截短，便于如实报告阻塞原因（如额度用完）。 */
  function exitHint(err) {
    const line = s(err, 20000).split('\n').map((l) => l.trim()).filter((l) => /^(error|fatal)\b[:：]?/i.test(l)).at(-1)
    return line ? line.slice(0, 200) : ''
  }

  /** 第四阶段：每次任务有结果（签收、停下）后自动发现问题并提案；只提案不启用，失败不挡交付，只如实记下。 */
  async function improveAuto(t) {
    try {
      const { createImprove } = await import('./improve.js')
      const r = createImprove({ config, vault, store, llm, principal, session }).auto()
      if (r.announced.length || r.proposed.length) ev('improve_auto', { task_id: t.id, project: t.project, detail: r, dedupe: `improve_auto:${t.id}:${sha(JSON.stringify(r)).slice(0, 8)}` })
      return r
    } catch (e) { ev('improve_auto_failed', { task_id: t.id, project: t.project, detail: { why: String(e.message).slice(0, 200) } }); return null }
  }

  /* ------------------------------------------------ 通知：同一结果只通知一次 */
  async function notify(t, text) {
    const key = `notified:${t.id}:${sha(text).slice(0, 12)}`
    if (db.prepare('SELECT 1 FROM partner_events WHERE dedupe=?').get(key)) return { notified: true, duplicate: true }
    const n = notifierOf(config)
    const file = join(config.stateDir, 'reports', 'delegate', `${t.id}.md`)
    mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text + '\n')
    if (!n) { ev('notify_skipped', { task_id: t.id, project: t.project, detail: { file, why: '没配置通知通道' }, dedupe: `skip:${key}` }); return { notified: false, file, why: '本机没配置通知通道（partnerNotify），只写了报告文件' } }
    const r = await run(n.cmd, n.args.map((a) => a.replaceAll('{task_id}', t.id).replaceAll('{file}', file)), { input: text, timeout: 60e3 })
    if (r.code !== 0) { ev('notify_failed', { task_id: t.id, project: t.project, detail: { code: r.code, err: s(r.err, 300) } }); return { notified: false, file, why: `通知命令退出码 ${r.code}` } }
    ev('notified', { task_id: t.id, project: t.project, ref: sha(text), detail: { file, channel: n.cmd }, dedupe: key })
    return { notified: true, file }
  }

  function summaryText(t, plan, verdict, extra = '') {
    const r = verdict?.result || {}
    return [`# ${t.title}（${t.id}）`, `执行：${plan.executor}；验收：${plan.verifier}；返工 ${cur(t.id, 'reworked').length} 轮`,
      verdict ? `结果：版本 ${r.version || '未知'}，范围 ${r.scope || '未知'}，共 ${r.tests ?? '未知'} 项，通过 ${r.pass ?? '未知'}，失败 ${r.fail ?? '未知'}，跳过 ${r.skipped ?? '未知'}，退出码 ${r.exit_code ?? '未知'}` : '',
      verdict?.problems?.length ? `未解决：\n${verdict.problems.map((x) => `- ${x}`).join('\n')}` : '', extra].filter(Boolean).join('\n')
  }

  /** 停下：如实说明停在哪一步、为什么，并只报告一次。 */
  async function halt(t, plan, step, signal, reason, verdict = null) {
    const out = { task_id: t?.id || null, status: t?.status || 'not_started', stopped_at: step, signal, reason, verdict }
    if (!t) return out
    const key = `halted:${t.id}:g${gen(t.id)}:${signal}:${t.receipt_hash || 'none'}`
    const prev = db.prepare('SELECT detail FROM partner_events WHERE dedupe=?').get(key)
    if (prev) return { ...JSON.parse(prev.detail).result, replayed: true }
    out.notice = plan ? await notify(t, summaryText(t, plan, verdict, `停在「${step}」：${reason}`)) : null
    ev('halted', { task_id: t.id, project: t.project, detail: { step, signal, reason, result: out }, dedupe: key })
    await improveAuto(t) // 停下事件写入后再发现，才看得到本次
    return out
  }

  /**
   * 一次委托：选岗 → 派工 → 派发 → 等回执 → 独立验收 → 退回（最多 MAX_REWORK 轮）→ 签收 → 只报告一次。
   * 重启后再调用同一委托（同项目、岗位、目标）会接着原派工继续，已通过的步骤不重做。
   */
  async function delegate({ title = '', project = '', role = '', goal = '', criteria = [], checks = [], baseline_tests = 0, workspace = '', resume = false, redo = false } = {}) {
    const p = await P(); const me = p.whoami()
    if (me.anonymous) stop('permission_denied', '匿名调用者不能委托；由宿主以本人或主助手身份启动')
    const verifier = s(config.partnerVerifier, 120)
    if (!verifier) return halt(null, null, '选验收人', 'no_verifier', '本机配置没有 partnerVerifier（独立验收身份），不能自己验收自己派的活')
    if (verifier === me.id) return halt(null, null, '选验收人', 'self_verify', '验收人不能是派工人本人')
    // 同一委托（同项目、岗位、目标）的派工编号与 partner.assign 的算法一致；已签收的直接给结论，不重开
    let task_id = 'task-' + sha(JSON.stringify([norm(projectName(project) || project), norm(role), norm(goal)])).slice(0, 12)
    let brief = null; let pick = null
    const existing = db.prepare('SELECT status FROM partner_tasks WHERE id=?').get(task_id)
    const settled = existing && planOf(task_id) && existing.status === 'accepted' && !redo
    if (!settled) {
      try {
        pick = candidates({ project, role })
        if (!pick.chosen && !(existing && planOf(task_id))) return halt(null, null, '选岗', 'no_capable_role', `没有可派的「${role}」：${pick.skipped.map((x) => `${x.id}（${x.why.join('、')}）`).join('；') || '授权表里没有其他人'}`)
        brief = p.assign({ title, project, role, goal, criteria, verifier })
        task_id = brief.task_id
      } catch (e) {
        if (e.signal !== 'already_assigned') throw e
        task_id = e.extra.task_id
      }
    }
    let plan = planOf(task_id)
    if (!plan) {
      const fromPractice = await checksFromPractice({ project, goal, task_id })
      const valid = [...new Set([...list(checks).filter((c) => Object.values(CHECK_TAGS).includes(c)), ...fromPractice.map((c) => c.check)])]
      plan = { executor: pick.chosen.id, verifier, checks: valid, check_basis: fromPractice, baseline_tests: Number(baseline_tests) || 0,
        workspace: resolve(s(workspace, 500) || process.cwd()), basis: brief?.brief?.basis || [], why_executor: pick.ranked.slice(0, 3),
        judgment: await adviceFor({ project, goal, task_id, role }) }
      ev('delegated', { task_id, project, ref: plan.executor, detail: plan, dedupe: `delegated:${task_id}` })
      for (const b of fromPractice) ev('practice_used', { task_id, project, ref: b.basis, detail: b, dedupe: `practice:${task_id}:${b.basis}:${b.check}` })
      plan = planOf(task_id)
    }
    const vP = await mk(plan.verifier)
    let lastProblems = taskRow(task_id).missing || []
    for (let guard = 0; guard < 2 * (MAX_REWORK + 2); guard++) {
      const t = taskRow(task_id)
      if (t.status === 'cancelled') return halt(t, plan, '跟进', 'cancelled', '派工已取消')
      if (t.status === 'accepted') {
        const v = cur(t.id, 'verified').at(-1)?.detail || null
        const notice = await notify(t, summaryText(t, plan, v, '已签收。'))
        ev('reported', { task_id: t.id, project: t.project, detail: { notified: notice.notified }, dedupe: `reported:${t.id}` })
        await improveAuto(t)
        return { task_id: t.id, status: 'accepted', verdict: v, rounds: cur(t.id, 'reworked').length, executor: plan.executor, verifier: plan.verifier, notice }
      }
      if (t.status === 'failed') return halt(t, plan, '等回执', 'delivery_failed', '执行者只交回了报错，没有产物；需要你决定是否重派')
      const rounds = cur(t.id, 'reworked').length
      if (t.status === 'delivered') {
        const verdict = await verify({ task_id: t.id })
        if (verdict.ok) {
          const sg = await vP.signoff({ task_id: t.id, decision: 'accept', note: '独立验收通过' })
          if (sg.signal === 'accepted') continue
          lastProblems = sg.refused || ['签收复核未通过']
        } else lastProblems = verdict.problems
        if (rounds >= MAX_REWORK) {
          if (taskRow(t.id).status === 'delivered') await vP.signoff({ task_id: t.id, decision: 'return', missing: lastProblems })
          return halt(taskRow(t.id), plan, '返工', 'rework_limit', `已自动返工 ${MAX_REWORK} 轮仍未通过`, { ...verdict, problems: lastProblems })
        }
        if (taskRow(t.id).status === 'delivered') await vP.signoff({ task_id: t.id, decision: 'return', missing: lastProblems })
        ev('reworked', { task_id: t.id, project: t.project, detail: { round: rounds + 1, problems: lastProblems }, dedupe: `reworked:${t.id}:g${gen(t.id)}:${t.receipt_hash}` })
        continue
      }
      if (t.status === 'returned' && cur(t.id, 'halted').some((e) => e.detail?.signal === 'rework_limit')) return halt(t, plan, '返工', 'rework_limit', `已自动返工 ${MAX_REWORK} 轮仍未通过`, cur(t.id, 'verified').at(-1)?.detail || null)
      const before = t.receipt_hash
      const d = await dispatch(t, plan, rounds + 1, t.status === 'returned' ? lastProblems : [], { resume })
      if (!d.ok) return halt(t, plan, '派发', d.signal, d.note)
      const after = taskRow(t.id)
      const lastStep = after.history.at(-1)
      if (after.receipt_hash !== before && lastStep?.step === 'receipt' && lastStep.accepted_receipt === false && after.status !== 'failed')
        return halt(after, plan, '等回执', 'no_evidence', '执行者交了回执但没有可核对的实物文件，不能宣告成功')
      if (after.receipt_hash === before && !['delivered', 'accepted', 'failed'].includes(after.status)) return halt(after, plan, '等回执', 'no_receipt', `执行者会话已退出（退出码 ${d.code ?? '未知'}），但没有交回执${d.hint ? `；宿主报错：${d.hint}` : ''}`)
    }
    return halt(taskRow(task_id), plan, '跟进', 'loop_guard', '状态流转超出预期轮数，停下等人看')
  }

  /** 进展：派工人或验收人问一次就记一次「催问」，用来衡量是否还需要人来追。只给有权看的人。 */
  async function status({ task_id } = {}) {
    const p = await P(); const me = p.whoami()
    const t = taskRow(task_id); const plan = planOf(t.id)
    if (me.anonymous || !(me.owner || [t.assigner, t.verifier].includes(me.id))) stop('permission_denied', '只有派工人、验收人或所有者能看这件委托的进展')
    ev('status_asked', { task_id: t.id, project: t.project, ref: me.id })
    const kinds = ['delegated', 'dispatched', 'dispatch_exit', 'verified', 'reworked', 'halted', 'notified', 'notify_skipped', 'reported']
    return { task_id: t.id, status: t.status, executor: plan?.executor || null, verifier: plan?.verifier || null, missing: t.missing,
      steps: kinds.map((k) => [k, evs(t.id, k).length]).filter(([, n]) => n).map(([k, n]) => ({ kind: k, n })) }
  }

  /**
   * 成长指标：只从流水里的真实事件算，按独立任务去重；真实与演练（sample）分开，分母为 0 记「未测」。
   */
  function growth({ project = '' } = {}) {
    const rate = (a, b) => ({ numerator: a, denominator: b, value: b ? Math.round((a / b) * 1000) / 1000 : '未测' })
    const one = (sample) => {
      const rows = db.prepare('SELECT kind, task_id, detail FROM partner_events WHERE sample=? AND task_id IS NOT NULL' + (project ? ' AND project=?' : ''))
        .all(...[sample, ...(project ? [projectName(project) || project] : [])])
      const by = (k) => new Set(rows.filter((r) => r.kind === k).map((r) => r.task_id))
      const delegated = by('delegated'); const tasks = [...delegated]
      const cnt = (k) => rows.filter((r) => r.kind === k && delegated.has(r.task_id)).length
      const accepted = rows.filter((r) => r.kind === 'accepted' && delegated.has(r.task_id))
      const first = accepted.filter((r) => JSON.parse(r.detail || '{}').first_pass).length
      return {
        tasks: tasks.length,
        status_asks_per_task: rate(cnt('status_asked'), tasks.length),
        reworks_per_task: rate(cnt('reworked'), tasks.length),
        first_pass_rate: rate(first, accepted.length),
        accepted_rate: rate(accepted.length, tasks.length),
        practice_reuse_rate: rate([...by('practice_used')].filter((id) => delegated.has(id)).length, tasks.length),
        halted: rows.filter((r) => r.kind === 'halted' && delegated.has(r.task_id)).reduce((m, r) => { const k = JSON.parse(r.detail || '{}').signal; m[k] = (m[k] || 0) + 1; return m }, {}),
      }
    }
    return { real: one(0), drill: one(1), note: '真实任务与演练分开计；每项给分子、分母，分母为 0 记未测' }
  }

  return { testrun, checkReport, verify, candidates, delegate, status, growth }
}