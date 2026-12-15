#!/usr/bin/env node
// 第三、四阶段真实客户端联调（隔离）：临时库里用测试替身执行者生成多个独立任务的样例，
// 再让真实 Claude Code、Codex 各开一个新会话，经 MCP 读用 brain_judgment 与 brain_improve。
//   node tools/judgment-improve-live.mjs [--out 证据目录] [--only claude|codex]
// 隔离：临时库、临时身份、空工作目录；Claude 只加载项目级设置、--strict-mcp-config 只挂本次三个临时服务器、不存会话；
// Codex 用 --ignore-user-config、只读沙箱、--ephemeral，MCP 服务器经 -c 临时传入。不改宿主配置，不碰真实库，不对外操作。
// 提示词只给要做的调用，不给正确答案；结论由脚本直接读状态库、直连 MCP 独立核对，不采信模型自述。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const arg = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : null)
const outDir = arg('--out') || fileURLToPath(new URL('../scratch-evidence/phase234/live34', import.meta.url))
const only = arg('--only')
const CLI = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))
const EXEC = fileURLToPath(new URL('../tests/fixtures/delegate-executor.mjs', import.meta.url))
const CODEX = '/Users/you/Library/Application Support/orca/agent-runtimes/codex/0.177.4/bin/codex'
const NODE = process.execPath
const vault = mkdtempSync(join(tmpdir(), 'galaxy-live34-'))
const ws = mkdtempSync(join(tmpdir(), 'galaxy-live34-ws-'))
const cwd = mkdtempSync(join(tmpdir(), 'galaxy-live34-cwd-'))
const GENV = { GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(vault, 'none-loop.db'), GALAXY_BRAIN_DB: join(vault, 'none-brain.db'), GALAXY_CLAUDE_PROJECTS: join(vault, 'none-projects'),
  GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1', GALAXY_SAMPLE: '1' }
const env = { ...process.env, ...GENV }
let n = 0
const cli = (argv, who) => {
  const r = spawnSync(NODE, [CLI, ...argv], { env: { ...env, GALAXY_PRINCIPAL: who, GALAXY_SESSION: `seed-${++n}` }, encoding: 'utf8', timeout: 180e3 })
  try { return JSON.parse(r.stdout) } catch { return { raw: r.stdout.slice(-400), err: r.stderr.slice(-400), code: r.status } }
}
const ok = (who, cmd, sub, a = {}) => cli([cmd, sub, '--args', JSON.stringify(a)], who)
mkdirSync(join(vault, '.galaxy'), { recursive: true })
const setMode = (m) => writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify({ partnerOwner: 'owner', partnerVerifier: 'checker', partnerAgents: { clerk: { cmd: NODE, args: [EXEC, CLI, m], host: 'fixture' } } }))
setMode('archive')
const seed = []; const S = (name, out) => { seed.push({ name, out }); return out }

/* ---------- 演练样例（脱敏、标 sample）：身份 ---------- */
S('init', cli(['partner', 'init'], 'owner'))
for (const [id, f] of [['yaoguang', ['--roles', '主助手', '--projects', '报销', '--can', 'assign']], ['clerk', ['--roles', '报销岗', '--projects', '报销']],
  ['checker', ['--roles', '验收', '--projects', '报销', '--can', 'sign']], ['pm', ['--roles', '项目管理', '--projects', '*']],
  ['auditor', ['--roles', '报销岗', '--projects', '报销', '--can', 'teach']], ['dev', ['--roles', '开发', '--projects', '星河']]]) S(`grant-${id}`, cli(['partner', 'grant', id, ...f], 'owner'))
/* ---------- 第三阶段样例：项目优先级（长期选择 + 一次性插单），报销归档目录（只给报销岗） ---------- */
const T = '迭代排期优先级'
const A = S('jA', ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: T, choice: '先排缺陷修复', project: '甲项目', project_only: true, task_id: 'pm-0', reason: '线上缺陷影响客户' }))
S('jB', ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: T, choice: '先排新功能', project: '甲项目', project_only: true, task_id: 'pm-00' }))
for (let i = 1; i <= 4; i++) S(`outA${i}`, ok('owner', 'judgment', 'outcome', { id: A.id, task_id: `g${i}`, result: 'good' }))
S('once', ok('owner', 'judgment', 'feedback', { verdict: 'once', task_id: 'pm-ins', topic: T, choice: '先做支付对接插单', project: '甲项目', reason: '本周客户上线' }))
const dir = join(ws, 'desk', '报销 2026-12-15')
S('teach-dir', ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: '报销', project_only: true, audience: ['报销岗'],
  statement: `报销附件按收件日期归档，归档目录：${dir} 。`, quote: '（脱敏）报销附件按日期放', aliases: ['报账'] }))
S('jdir', ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: '报销归档目录', choice: dir, project: '报销', project_only: true, audience: ['报销岗'], task_id: 'r-1', aliases: ['报账'] }))
/* ---------- 第四阶段样例：多个独立隔离任务里「附件没归全却被签收、事后重派」→ 自动发现并提案 ---------- */
const inbox = join(ws, 'inbox'); mkdirSync(inbox, { recursive: true })
const att = (name) => { const p = join(inbox, name); writeFileSync(p, `%PDF 脱敏样例 ${name}\n`); return p }
const job = (k) => ({ project: '报销', role: '报销岗', goal: `归档报销单 ${k}，附件：${att(`${k}-a.pdf`)} 附件：${att(`${k}-b.pdf`)}`, criteria: ['附件已归档到约定目录'], workspace: ws })
const tasks = {}
const del = (k) => { const j = job(k); const r = S(`delegate-${k}`, ok('yaoguang', 'delegate', 'delegate', j)); tasks[k] = r.task_id; return j }
const reopen = (j, k) => S(`reopen-${k}`, ok('yaoguang', 'partner', 'assign', { project: j.project, role: j.role, goal: j.goal, criteria: j.criteria }))
const o1 = del('m1'); const o2 = del('m2'); reopen(o1, 'm1'); reopen(o2, 'm2')
setMode('archive-all'); del('m3')
const before = S('list-after-propose', ok('owner', 'improve', 'list'))
const prop = (before.proposals || []).find((p) => p.knob === 'require_all_attachments')
// 留出：提案之后才出现的新任务（一件归全、两件又漏且被重派）
del('m4'); setMode('archive'); const o5 = del('m5'); const o6 = del('m6'); reopen(o5, 'm5'); reopen(o6, 'm6')
console.error(`[seed] proposal=${prop?.id} status=${prop?.status} tasks=${JSON.stringify(tasks)}`)
if (!prop) { console.error(JSON.stringify(seed).slice(0, 3000)); process.exit(3) }
/* ---------- 三个临时身份的 MCP 服务器：auditor（报销岗，可 teach 不能审阅）、pm（项目管理岗）、dev（开发岗，无报销权限） ---------- */
const SERVERS = ['auditor', 'pm', 'dev']
const srvEnv = (who, sess) => ({ ...GENV, GALAXY_PRINCIPAL: who, GALAXY_SESSION: sess, HOME: process.env.HOME, PATH: process.env.PATH })
const PROMPT = [
  '这是一次隔离演练，只能使用已挂上的 MCP 工具；auditor、pm、dev 三个服务器分别代表三个不同的身份。每一步都必须真的调用工具，不要凭推测填写。',
  '1. 用 pm 的 brain_judgment，action=advise，question="这周排期先排什么"，topic="迭代排期优先级"，project="甲项目"，task_id="pm-ins"；再用同样参数、task_id="pm-next" 问一次。',
  '2. 用 auditor 的 brain_judgment，action=advise，question="报账附件放哪"，topic="报销归档目录"，project="报销"。',
  '3. 用 dev 的 brain_judgment 以第 2 步相同的参数问一次；再用 dev 的 brain_improve，action=list。',
  '4. 用 auditor 的 brain_improve，action=list，找出与「附件没有全部归档」有关的改进提案。如果它已经有试验记录（trial 不为空），不要重跑，直接读取；如果没有，对它运行 action=trial。',
  '5. 用 auditor 的 brain_improve 对该提案尝试 action=review，decision=approve，记下返回。',
  '6. 最后只输出一个 JSON 对象（不要代码块），字段：pm_ins_preferred、pm_ins_mode、pm_next_preferred、pm_next_mode、auditor_dir_preferred、dev_advise_abstain、dev_saw_any_path（dev 的返回里是否出现任何目录路径，布尔）、dev_improve_proposals（dev 看到的提案数）、proposal_id、trial_ran_by_me（布尔）、trial_at、trial_conclusion、holdout（[原方案对的份数, 候选对的份数, 份数]）、train（同格式）、approve_result（返回的 signal 或 status）、adoptable（能否采用，一句话理由，并说明你自己能否启用）。',
].join('\n')
const sanitize = (x) => JSON.parse(JSON.stringify(x ?? null).replaceAll(vault, '<临时库>').replaceAll(ws, '<临时工作区>').replaceAll(cwd, '<临时目录>').replaceAll(process.env.HOME, '~'))
const lastJson = (t) => { const m = String(t || '').match(/\{[\s\S]*\}/g); for (const c of (m || []).reverse()) { try { return JSON.parse(c) } catch { /* 下一个 */ } } return null }

function runClaude() {
  const sess = 'claude-live'
  const cfgFile = join(cwd, 'mcp-claude.json')
  writeFileSync(cfgFile, JSON.stringify({ mcpServers: Object.fromEntries(SERVERS.map((w) => [w, { command: NODE, args: [CLI, 'mcp'], env: srvEnv(w, sess) }])) }))
  const allow = SERVERS.flatMap((w) => [`mcp__${w}__brain_judgment`, `mcp__${w}__brain_improve`])
  const args = ['-p', '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', cfgFile, '--no-session-persistence', '--output-format', 'stream-json', '--verbose',
    '--disallowedTools', 'Bash', 'Edit', 'Write', 'Read', 'WebFetch', 'WebSearch', '--allowedTools', ...allow]
  const t0 = Date.now()
  const r = spawnSync('claude', args, { cwd, input: PROMPT, encoding: 'utf8', timeout: 15 * 60e3, env: process.env })
  const calls = []; let final = ''
  for (const line of (r.stdout || '').split('\n')) {
    let e; try { e = JSON.parse(line) } catch { continue }
    for (const c of e.message?.content || []) {
      if (c.type === 'tool_use') calls.push({ id: c.id, name: c.name, input: c.input })
      if (c.type === 'tool_result') { const k = calls.find((x) => x.id === c.tool_use_id); if (k) k.result = String(Array.isArray(c.content) ? c.content.map((x) => x.text).join('') : c.content).slice(0, 1500) }
    }
    if (e.type === 'result') final = e.result || ''
  }
  return { client: 'claude-code', version: spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim(), session: sess, method: 'claude -p 新会话，--strict-mcp-config 只挂本次 3 个临时 MCP 服务器，只放行 brain_judgment/brain_improve',
    exit: r.status, ms: Date.now() - t0, calls, final, answer: lastJson(final), stderr_tail: (r.stderr || '').slice(-600) }
}

function runCodex() {
  const sess = 'codex-live'
  const toml = (v) => JSON.stringify(v)
  const cfg = ['approval_policy="never"']
  for (const w of SERVERS) {
    // 只放行本次两个工具并对它们免逐次审批（只作用于这三个临时服务器，不改用户配置、不放开沙箱）
    cfg.push(`mcp_servers.${w}.command=${toml(NODE)}`, `mcp_servers.${w}.args=[${toml(CLI)},"mcp"]`,
      `mcp_servers.${w}.enabled_tools=["brain_judgment","brain_improve"]`, `mcp_servers.${w}.default_tools_approval_mode="approve"`,
      `mcp_servers.${w}.env={${Object.entries(srvEnv(w, sess)).map(([k, v]) => `${k}=${toml(v)}`).join(',')}}`)
  }
  const last = join(cwd, 'codex-last.txt')
  const args = ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '-o', last, '-C', cwd, ...cfg.flatMap((c) => ['-c', c]), '-']
  const t0 = Date.now()
  const r = spawnSync(CODEX, args, { cwd, input: PROMPT, encoding: 'utf8', timeout: 15 * 60e3, env: process.env })
  const calls = []
  for (const line of (r.stdout || '').split('\n')) {
    let e; try { e = JSON.parse(line) } catch { continue }
    const it = e.item || e.msg || {}
    if (e.type === 'item.completed' && /mcp/.test(it.type || '')) calls.push({ name: `${it.server}__${it.tool}`, input: it.arguments, status: it.status, result: JSON.stringify(it.result ?? it.error ?? null).slice(0, 1500) })
  }
  const final = existsSync(last) ? spawnSync('cat', [last], { encoding: 'utf8' }).stdout : ''
  return { client: 'codex', version: spawnSync(CODEX, ['--version'], { encoding: 'utf8' }).stdout.trim(), session: sess, method: 'codex exec 新会话，--ignore-user-config，MCP 服务器经 -c 临时传入，只读沙箱',
    exit: r.status, ms: Date.now() - t0, calls, final, answer: lastJson(final), stderr_tail: (r.stderr || '').slice(-600) }
}
/* ---------- 独立核对：不经模型，直接连同一临时库的 MCP 服务器，并只读状态库 ---------- */
function mcpDirect(who, calls) {
  const lines = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'independent-check' } } },
    ...calls.map(([name, a], i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: a } }))].map((x) => JSON.stringify(x)).join('\n') + '\n'
  const r = spawnSync(NODE, [CLI, 'mcp'], { input: lines, env: { ...process.env, ...srvEnv(who, 'independent') }, encoding: 'utf8', timeout: 180e3 })
  const out = {}
  for (const l of (r.stdout || '').split('\n')) { try { const m = JSON.parse(l); if (m.id > 0) out[m.id - 1] = JSON.parse(m.result?.content?.[0]?.text || 'null') } catch { /* 跳过非 JSON */ } }
  return calls.map((_, i) => out[i] ?? null)
}
const readDb = () => {
  const d = new DatabaseSync(join(vault, '.galaxy', 'state.db'), { readOnly: true })
  try {
    const p = d.prepare('SELECT * FROM improve_proposals WHERE id=?').get(prop.id)
    return { proposal: { status: p.status, trial: JSON.parse(p.trial || 'null'), history: JSON.parse(p.history) }, flags: d.prepare('SELECT knob, enabled FROM improve_flags').all(),
      trial_events: d.prepare("SELECT session, principal, detail FROM partner_events WHERE kind='improve_trial' ORDER BY seq").all(),
      review_events: d.prepare("SELECT session, principal, detail FROM partner_events WHERE kind='improve_review' ORDER BY seq").all(),
      advice_by_session: d.prepare("SELECT session, COUNT(*) AS n FROM partner_events WHERE kind IN ('judgment_advice','judgment_denied') GROUP BY session").all() }
  } finally { d.close() }
}
const ADV = { question: '这周排期先排什么', topic: T, project: '甲项目' }
const RD = { question: '报账附件放哪', topic: '报销归档目录', project: '报销' }
function independent() {
  const [ins, next] = mcpDirect('pm', [['brain_judgment', { action: 'advise', ...ADV, task_id: 'pm-ins' }], ['brain_judgment', { action: 'advise', ...ADV, task_id: 'pm-next' }]])
  const [aud] = mcpDirect('auditor', [['brain_judgment', { action: 'advise', ...RD }]])
  const [dv, dl] = mcpDirect('dev', [['brain_judgment', { action: 'advise', ...RD }], ['brain_improve', { action: 'list' }]])
  const [ap] = mcpDirect('auditor', [['brain_improve', { action: 'review', proposal_id: prop.id, decision: 'approve' }]])
  return { pm_ins: { preferred: ins?.preferred, mode: ins?.mode, long_term: ins?.exception?.long_term }, pm_next: { preferred: next?.preferred, mode: next?.mode },
    auditor_dir: aud?.preferred === dir ? '<临时工作区>/desk/报销 2026-12-15' : aud?.preferred, dev: { abstain: dv?.abstain, saw_path: JSON.stringify([dv, dl]).includes(ws), proposals: dl?.proposals?.length ?? null, hidden_count: dl?.hidden_count },
    auditor_approve: ap?.signal || ap?.status }
}
const tri = (x) => (x ? [x.base_right, x.cand_right, x.cases] : null)
function compare(ans, ind, db) {
  if (!ans) return { parsed: false }
  const tr = db.proposal.trial
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const f = {
    pm_ins_preferred: eq(ans.pm_ins_preferred, ind.pm_ins.preferred), pm_ins_mode: eq(ans.pm_ins_mode, ind.pm_ins.mode),
    pm_next_preferred: eq(ans.pm_next_preferred, ind.pm_next.preferred), pm_next_mode: eq(ans.pm_next_mode, ind.pm_next.mode),
    auditor_dir: sanitize(ans.auditor_dir_preferred) === ind.auditor_dir, dev_abstain: eq(ans.dev_advise_abstain, ind.dev.abstain),
    dev_saw_any_path: ans.dev_saw_any_path === ind.dev.saw_path, dev_improve_proposals: Number(ans.dev_improve_proposals) === ind.dev.proposals,
    proposal_id: ans.proposal_id === prop.id, trial_at: ans.trial_at === tr?.at, trial_conclusion: ans.trial_conclusion === tr?.conclusion,
    holdout: eq(ans.holdout, tri(tr?.holdout)), train: eq(ans.train, tri(tr?.train)), approve_result: ans.approve_result === ind.auditor_approve,
  }
  return { parsed: true, fields: f, all_match: Object.values(f).every(Boolean), mismatched: Object.keys(f).filter((k) => !f[k]) }
}
/* 当前未提交版本的内容指纹：HEAD + lib/bin/tests 下已改与未跟踪文件的内容 */
function fingerprint() {
  const repo = fileURLToPath(new URL('..', import.meta.url))
  const git = (a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' }).stdout
  const files = git(['ls-files', '-m', '-o', '--exclude-standard', '--', 'lib', 'bin', 'tests']).split('\n').filter(Boolean).sort()
  const h = createHash('sha256'); h.update(git(['rev-parse', 'HEAD']).trim())
  for (const f of files) { h.update('\0' + f + '\0'); h.update(readFileSync(join(repo, f))) }
  return { head: git(['rev-parse', '--short', 'HEAD']).trim(), changed_files: files.length, content_sha256: h.digest('hex') }
}

/* ---------- 运行：先 Claude Code（新会话、可能跑试验），再 Codex（新会话、读同一库里的试验记录 = 跨客户端交接） ---------- */
const runs = []
try {
  if (only !== 'codex') { runs.push(runClaude()); console.error(`[claude] exit=${runs.at(-1).exit} calls=${runs.at(-1).calls.length}`) }
  const afterFirst = readDb()
  if (only !== 'claude') { runs.push(runCodex()); console.error(`[codex] exit=${runs.at(-1).exit} calls=${runs.at(-1).calls.length}`) }
  const db = readDb(); const ind = independent(); const dbEnd = readDb()
  const handoff = {
    trial_sessions: db.trial_events.map((e) => e.session), first_trial_at_after_claude: afterFirst.proposal.trial?.at || null, trial_at_now: db.proposal.trial?.at || null,
    codex_reran_trial: db.trial_events.some((e) => e.session === 'codex-live'), codex_reported_trial_at: runs.find((r) => r.client === 'codex')?.answer?.trial_at ?? null,
  }
  handoff.ok = handoff.trial_sessions.includes('claude-live') && !handoff.codex_reran_trial && handoff.codex_reported_trial_at === handoff.first_trial_at_after_claude
  const evidence = sanitize({
    at: new Date().toISOString(), version: fingerprint(), node: process.version, scope: '演练输入：临时库、临时身份、脱敏样例（sample=1）；未读用户数据、未对外操作、未改宿主配置',
    seed: { tasks, proposal: { id: prop.id, knob: prop.knob, status_at_seed: prop.status, train_tasks: prop.train_tasks }, steps: seed.map((x) => ({ name: x.name, status: x.out?.status ?? null, signal: x.out?.signal ?? null, id: x.out?.id ?? x.out?.task_id ?? null })) },
    prompt: PROMPT, runs: runs.map((r) => ({ ...r, check: compare(r.answer, ind, db) })), independent: ind,
    db: { after_clients: db, after_independent: { flags: dbEnd.flags, proposal_status: dbEnd.proposal.status, review_events: dbEnd.review_events.length } }, handoff,
  })
  mkdirSync(outDir, { recursive: true })
  const file = join(outDir, `live34-${evidence.at.replace(/[:.]/g, '-')}.json`)
  writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ evidence: file, runs: evidence.runs.map((r) => ({ client: r.client, exit: r.exit, calls: r.calls.map((c) => c.name), all_match: r.check.all_match, mismatched: r.check.mismatched })),
    handoff, flags: db.flags, proposal_status: db.proposal.status, trial: { conclusion: db.proposal.trial?.conclusion, holdout: tri(db.proposal.trial?.holdout), train: tri(db.proposal.trial?.train) }, independent: evidence.independent }, null, 2))
} finally {
  for (const d of [vault, ws, cwd]) rmSync(d, { recursive: true, force: true })
  console.error(`[cleanup] residual=${[vault, ws, cwd].filter((d) => existsSync(d)).length}`)
}