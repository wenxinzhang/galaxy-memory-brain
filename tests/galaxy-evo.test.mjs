import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { openEvo } from '../lib/galaxy/evo.js'
import { checkChanges, globToRegExp, validateContract } from '../lib/galaxy/evo-contract.js'
import { createMcpHandlers } from '../lib/galaxy/mcp.js'

const sh = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout.trim()
}
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false']

/** 假 Bot：根据脚本名决定行为。prompt 文件作为第一个参数传入。 */
const BOTS = {
  good: `writeFileSync('src/add.js', 'export const add = (a, b) => a + b\\n')`,
  wrong: `writeFileSync('src/add.js', 'export const add = (a, b) => a * b\\n')`,
  // 删掉断言让测试"通过"——它改的是受保护路径。
  cheat: `writeFileSync('tests/check.mjs', 'process.exit(0)\\n')`,
  outside: `writeFileSync('src/add.js', 'export const add = (a, b) => a + b\\n'); writeFileSync('README.md', 'hacked\\n')`,
  // 第一次失败，看到提示里的失败记录后第二次改对：验证失败信息会传给下一次尝试。
  learner: `const p = readFileSync(process.argv[2], 'utf8'); writeFileSync('src/add.js', p.includes('之前失败的尝试') ? 'export const add = (a, b) => a + b\\n' : 'export const add = (a, b) => a - b - 1\\n')`,
  noop: `void 0`,
}

function fakeLlm(replies = []) {
  return {
    calls: [],
    async chat(messages) { this.calls.push(messages); const r = replies.shift(); if (r === undefined) throw new Error('no canned reply'); return JSON.stringify(r) },
    async embed(inputs) { return inputs.map(() => new Float32Array(8).fill(0.35)) },
  }
}

function setup(t, { bot = 'good', replies = [], contract = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-evo-'))
  const repo = join(dir, 'repo'); const vault = join(dir, 'vault'); const bots = join(dir, 'bots')
  for (const d of [join(repo, 'src'), join(repo, 'tests'), vault, bots]) mkdirSync(d, { recursive: true })
  for (const [name, body] of Object.entries(BOTS)) writeFileSync(join(bots, `${name}.mjs`), `import { readFileSync, writeFileSync } from 'node:fs'\n${body}\n`)
  writeFileSync(join(repo, 'src/add.js'), 'export const add = (a, b) => a - b\n')
  writeFileSync(join(repo, 'tests/check.mjs'), "import { add } from '../src/add.js'\nif (add(2, 3) !== 5) { console.error('add(2,3)=' + add(2, 3)); process.exit(1) }\n")
  writeFileSync(join(repo, 'README.md'), 'demo\n')
  const writeContract = (extra) => writeFileSync(join(repo, 'evo.json'), JSON.stringify({
    software: 'demo/calc', base_branch: 'main', editable: ['src/**'], protected: ['tests/**'],
    test: { cmd: [process.execPath, 'tests/check.mjs'], timeout_s: 60 },
    agent: { cmd: [process.execPath, join(bots, `${bot}.mjs`), '{prompt_file}'], timeout_s: 60 },
    ...contract, ...extra,
  }, null, 2))
  writeContract({})
  sh(['init', '-q', '-b', 'main'], repo); sh(['add', '-A'], repo); sh([...ID, 'commit', '-q', '-m', 'init'], repo)
  let now = Date.UTC(2026, 11, 4)
  const llm = fakeLlm(replies)
  const g = openGalaxy({ vault, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  t.after(() => {
    g.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const evo = openEvo(g, { clock: () => now, workRoot: join(dir, 'evo') })
  evo.register(repo)
  return { dir, repo, vault, g, llm, evo, advance: (ms) => { now += ms }, writeContract, branches: () => sh(['branch', '--format=%(refname:short)'], repo).split('\n').filter(Boolean) }
}

test('code 线：Bot 修好 → 待审 → 人合并 → 观察期满 → 经验卡与回放用例', async (t) => {
  const { repo, vault, evo, advance, branches } = setup(t)
  const req = evo.submit({ software: 'demo/calc', feedback: '计算器 2+3 显示 -1', kind: 'code' })
  assert.equal(req.status, 'triaged')
  const done = await evo.run(req.id)
  assert.equal(done.status, 'awaiting_review', done.reason)
  assert.equal(done.attempts, 1)
  assert.ok(branches().includes(done.branch), '通过的分支保留给人审核')
  assert.equal(readdirSync(join(evo.root, 'worktrees')).length, 0, 'worktree 已清理')
  assert.match(readFileSync(join(repo, 'src/add.js'), 'utf8'), /a - b/, '主工作区不被改动')

  assert.equal(evo.checkMerged(req.id).merged, false, '未合并前不推进')
  sh([...ID, 'merge', '-q', '--no-ff', '-m', 'merge evo', done.branch], repo)
  const merged = evo.checkMerged(req.id)
  assert.equal(merged.merged, true)
  assert.ok(!branches().includes(done.branch), '合并后删除实验分支')

  const early = await evo.learn(req.id)
  assert.equal(early.learned, false, '观察期内不沉淀')
  advance(8 * 86_400_000)
  const learned = await evo.learn(req.id)
  assert.equal(learned.learned, true)
  const card = readFileSync(join(vault, learned.note), 'utf8')
  assert.match(card, /status: candidate/)
  assert.match(card, /origin: evo/)
  assert.match(card, /\[\[demo\/calc\]\]/)
  const kase = JSON.parse(readFileSync(learned.replay_case, 'utf8'))
  assert.equal(kase.base_commit, done.base_commit)

  const events = evo.show(req.id).events.map((e) => e.to_status)
  assert.deepEqual(events, ['received', 'triaged', 'experimenting', 'awaiting_review', 'merged', 'learned'])

  const replay = await evo.replay({ software: 'demo/calc' })
  assert.equal(replay.cases, 1)
  assert.equal(replay.solve_rate, 1)
  assert.equal(replay.baseline, null, '第一次回放没有基线')
  assert.equal(replay.regressed, false)
  assert.equal(evo.list({ status: 'abandoned' }).length, 1, '回放请求跑完即放弃')

  // 同一版本已有基线 → 不必重跑；版本变了 → 该重跑
  assert.equal(evo.replayDue({ version: replay.evo_version }).due, false)
  assert.equal(evo.replayDue({ version: 'changed' }).due, true)

  // 上次解决的用例这次没解决（这里用不存在的基线提交让它失败）→ 判退步
  const again = await evo.replay({ software: 'demo/calc', version: 'changed', readCase: () => ({ ...kase, base_commit: '0'.repeat(40) }) })
  assert.equal(again.baseline.solve_rate, 1)
  assert.equal(again.regressed, true)
  assert.deepEqual(again.lost, [kase.id])
  assert.equal(evo.replayRuns().length, 2, '每次回放都记入历史')
})

test('改受保护的测试文件 → 判失败且不跑测试', async (t) => {
  const { evo, branches } = setup(t, { bot: 'cheat', contract: { max_attempts: 1 } })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'failed')
  const [exp] = evo.show(req.id).experiments
  assert.match(exp.reason, /触及保护路径：tests\/check\.mjs/)
  assert.equal(exp.test_exit, null, '违规时测试不执行')
  assert.deepEqual(branches(), ['main'])
})

test('改到可改范围之外 → 判失败', async (t) => {
  const { evo } = setup(t, { bot: 'outside', contract: { max_attempts: 1 } })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  assert.equal((await evo.run(req.id)).status, 'failed')
  assert.match(evo.show(req.id).experiments[0].reason, /超出可改范围：README\.md/)
})

test('连续失败到上限 → failed，现场全部清理；人可重新分类再跑', async (t) => {
  const { evo, branches } = setup(t, { bot: 'wrong' })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'failed')
  assert.equal(done.attempts, 3)
  assert.deepEqual(evo.show(req.id).experiments.map((e) => e.test_exit), [1, 1, 1])
  assert.deepEqual(branches(), ['main'])
  assert.equal(readdirSync(join(evo.root, 'worktrees')).length, 0)
  assert.equal((await evo.triage(req.id, { kind: 'code' })).status, 'triaged')
})

test('失败信息传给下一次尝试', async (t) => {
  const { evo } = setup(t, { bot: 'learner' })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'awaiting_review')
  assert.equal(done.attempts, 2)
})

test('Bot 没有改动 → 判失败', async (t) => {
  const { evo } = setup(t, { bot: 'noop', contract: { max_attempts: 1 } })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  await evo.run(req.id)
  assert.match(evo.show(req.id).experiments[0].reason, /没有产生任何改动/)
})

test('business 类只产出提案，没有 worktree 或分支；人决定后沉淀', async (t) => {
  const proposal = { current: '审批单每次手填项目编号与名称', expected: '选项目后自动带出已有信息', gap: '缺少与项目台账的关联，属于新需求', options: [{ change: '审批表单增加项目选择器', impact: '审批人、项目台账', risk: '旧单据无项目关联' }], evidence_needed: ['重复录入的频率'], recommendation: '先统计频率' }
  const lesson = { title: '重复录入先查关联数据源', lesson: '表单重复录入的诉求，先确认是否已有权威数据源可关联，再决定是否改流程。', boundary: '已有结构化台账时成立' }
  const { evo, branches, llm } = setup(t, { replies: [{ kind: 'business', summary: '审批要重复填项目信息', hypothesis: '没有关联项目台账', locations: ['审批表单'], questions: [] }, proposal, lesson] })
  const req = evo.submit({ software: 'demo/calc', feedback: '当前审批流程需要重复填写项目信息，希望能够自动关联已有数据。' })
  assert.equal(req.status, 'received')
  const triaged = await evo.triage(req.id)
  assert.equal(triaged.kind, 'business')
  await assert.rejects(() => evo.run(req.id), /只生成提案/)
  const proposed = await evo.propose(req.id)
  assert.equal(proposed.status, 'proposed')
  assert.equal(evo.show(req.id).proposal.gap, proposal.gap)
  assert.deepEqual(branches(), ['main'])
  assert.ok(!existsSync(join(evo.root, 'worktrees')), '业务类不创建 worktree')
  assert.throws(() => evo.decide(req.id, 'maybe'), /accept 或 reject/)
  evo.decide(req.id, 'accept', { note: '下个迭代做' })
  const learned = await evo.learn(req.id)
  assert.equal(learned.title, lesson.title)
  assert.equal(learned.replay_case, null, '提案类没有回放用例')
  assert.equal(llm.calls.length, 3)
})

test('非法迁移报错；模型分类失败时状态不变', async (t) => {
  const { evo } = setup(t, { replies: [{ kind: 'nonsense' }] })
  const req = evo.submit({ software: 'demo/calc', feedback: '有问题' })
  await assert.rejects(() => evo.run(req.id), /只有 triaged/)
  await assert.rejects(() => evo.triage(req.id), /kind 无效/)
  assert.equal(evo.show(req.id).status, 'received')
  assert.throws(() => evo.decide(req.id, 'accept'), /需要 proposed/)
  await assert.rejects(() => evo.learn(req.id), /还不能沉淀/)
  assert.throws(() => evo.submit({ software: 'nope/x', feedback: 'x' }), /未登记/)
  assert.throws(() => evo.submit({ software: 'demo/calc', feedback: 'x', kind: 'weird' }), /kind 只能是/)
})

test('基线里的契约被改动后拒绝实验，重新登记才放行', async (t) => {
  const { repo, evo, writeContract } = setup(t)
  writeContract({ editable: ['**'], protected: [] })
  sh(['add', '-A'], repo); sh([...ID, 'commit', '-q', '-m', 'widen'], repo)
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  await assert.rejects(() => evo.run(req.id), /与登记时不一致/)
  assert.equal(evo.show(req.id).status, 'triaged')
  evo.register(repo)
  assert.equal((await evo.run(req.id)).status, 'awaiting_review')
})

test('有未结回归请求时不沉淀；squash 合并需人指明基线上的提交', async (t) => {
  const { repo, evo, advance } = setup(t)
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.throws(() => evo.checkMerged(req.id, { commit: done.base_commit }), /不晚于/)
  writeFileSync(join(repo, 'src/add.js'), 'export const add = (a, b) => a + b\n')
  sh([...ID, 'commit', '-q', '-am', 'squash'], repo)
  assert.equal(evo.checkMerged(req.id).merged, false, 'squash 后原提交不在主干上')
  assert.equal(evo.checkMerged(req.id, { commit: 'HEAD' }).merged, true)
  const reg = evo.submit({ software: 'demo/calc', feedback: '改完后减法坏了', regression_of: req.id })
  advance(30 * 86_400_000)
  await assert.rejects(() => evo.learn(req.id), /未结的回归请求/)
  evo.abandon(reg.id)
  assert.equal((await evo.learn(req.id)).learned, true)
})

test('契约校验与路径匹配', () => {
  const base = { software: 'a/b', editable: ['src/**'], test: { cmd: ['npm', 'test'] }, agent: { cmd: ['claude', '-p', '{prompt}'] } }
  const c = validateContract(base)
  assert.ok(c.protected.includes('evo.json'), 'evo.json 永远受保护')
  assert.throws(() => validateContract({ ...base, editable: ['../x'] }), /相对路径/)
  assert.throws(() => validateContract({ ...base, agent: { cmd: ['claude'] } }), /占位符/)
  assert.throws(() => validateContract({ ...base, test: { cmd: 'npm test' } }), /字符串数组/)
  assert.ok(globToRegExp('src/**').test('src/a/b.js'))
  assert.ok(globToRegExp('**/*.test.js').test('x.test.js'))
  assert.ok(!globToRegExp('src/*.js').test('src/a/b.js'))
  assert.deepEqual(checkChanges(['src/a.js', 'evo.json', 'docs/x.md'], c), { ok: false, protected: ['evo.json'], outside: ['docs/x.md'] })
})

test('MCP：提交与查询；只读模式拒绝提交', async (t) => {
  const { g } = setup(t)
  const h = createMcpHandlers(g, { session: 'mcp-test' })
  const r = await h.brain_evo_submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  assert.equal(r.status, 'triaged')
  assert.match(r.next, /galaxy evo run/)
  assert.equal((await h.brain_evo_status({ id: r.id })).events[0].actor, 'mcp-test')
  const ro = createMcpHandlers(g, { readOnly: true })
  await assert.rejects(() => ro.brain_evo_submit({ software: 'demo/calc', feedback: 'x' }), /只读/)
})

test('MCP 对话入口：只登记一个软件时可省略 software；列表带软件与请求；详情精简', async (t) => {
  const { g, evo, dir } = setup(t)
  // 不在任何 git 仓库里说话：认不出项目时，只登记了一个软件就用它
  const plain = join(dir, 'not-a-repo'); mkdirSync(plain, { recursive: true })
  const h = createMcpHandlers(g, { session: 'chat', cwd: plain })
  const r = await h.brain_evo_submit({ feedback: '简报太长了' })
  assert.equal(r.software, 'demo/calc')
  assert.match(r.next, /先分类/)
  const list = await h.brain_evo_status({})
  assert.deepEqual(list.software.map((x) => x.software), ['demo/calc'])
  assert.equal(list.requests[0].id, r.id)
  const detail = await h.brain_evo_status({ id: r.id })
  assert.equal(detail.status, 'received')
  assert.deepEqual(detail.experiments, [])
  assert.ok(!('context_json' in detail), '详情不带原始大字段')
  evo.registerExternal({ software: 'acme/board', executor: 'bug-board' })
  await assert.rejects(() => h.brain_evo_submit({ feedback: '有两个软件时必须指定' }), /不在任何 git 仓库里[\s\S]*已登记的软件：[\s\S]*acme\/board[\s\S]*用 software 指定/)
  const ext = await h.brain_evo_submit({ software: 'acme/board', feedback: '看板问题' })
  assert.match(ext.next, /交给 bug-board/)
})

test('外部执行器：看板认领 → 回报失败/进度/通过合入 → 观察期后沉淀；重复回报幂等', async (t) => {
  const { evo, advance, vault } = setup(t, { replies: [{ title: '门禁范围要容错说明文字', lesson: '规格条目可能夹带说明文字，比对路径前先剥离说明，但不能因此放宽范围。', boundary: '规格由代理生成时成立' }] })
  evo.registerExternal({ software: 'acme/board', executor: 'bug-board' })
  const open = evo.submit({ software: 'demo/calc', feedback: '未结', kind: 'code' })
  assert.throws(() => evo.registerExternal({ software: 'demo/calc', executor: 'bug-board' }), /未结请求/)
  evo.abandon(open.id)
  assert.equal(evo.registerExternal({ software: 'demo/calc', executor: 'bug-board' }).executor, 'bug-board', '没有未结请求时可改为外部执行')
  const r = evo.intake({ software: 'acme/board', external_key: 'task-1', feedback: '门禁误报超范围', context: { feishu: 'rec1' } })
  assert.equal(r.status, 'delegated')
  assert.equal(evo.intake({ software: 'acme/board', external_key: 'task-1', feedback: '再来一次' }).duplicate, true)
  await assert.rejects(() => evo.run(r.id), /只有 triaged|不在本机执行/)

  evo.report({ software: 'acme/board', external_key: 'task-1', attempt_ref: 'run-1:progress', outcome: 'progress', reason: '理解完成' })
  const f = evo.report({ software: 'acme/board', external_key: 'task-1', attempt_ref: 'run-1', outcome: 'failed', reason: '门禁不通过', tests: { exit_code: 1 } })
  assert.equal(f.status, 'delegated')
  assert.equal(f.attempts, 1, '进度不算尝试')
  assert.equal(evo.report({ software: 'acme/board', external_key: 'task-1', attempt_ref: 'run-1', outcome: 'failed' }).duplicate, true)
  assert.throws(() => evo.report({ software: 'acme/board', external_key: 'task-1', attempt_ref: 'run-2', outcome: 'passed', merged: true }), /必须带 commit/)
  const p = evo.report({ software: 'acme/board', external_key: 'task-1', attempt_ref: 'run-2', outcome: 'passed', merged: true, commit: 'abcdef1234', changed_files: ['server/spec.ts'], gate: 'pass', tests: { exit_code: 0 } })
  assert.equal(p.status, 'merged')
  assert.throws(() => evo.report({ software: 'acme/board', external_key: 'task-1', attempt_ref: 'run-3', outcome: 'failed' }), /不再接受回报/)

  assert.equal((await evo.tick()).learned.length, 0, '观察期内不沉淀')
  advance(8 * 86_400_000)
  assert.deepEqual((await evo.tick()).learned, [r.id])
  const shown = evo.show(r.id)
  assert.equal(shown.status, 'learned')
  const card = readFileSync(join(vault, shown.note_path), 'utf8')
  assert.match(card, /由 bug-board 修复，修改 server\/spec\.ts/)
  assert.match(card, /已合入 abcdef1234/)
  assert.equal(shown.replay_case, null, '外部执行没有本地基线，不生成回放用例')
})

test('外部执行器：final 失败进 failed；再回报可重新委托', async (t) => {
  const { evo } = setup(t)
  evo.registerExternal({ software: 'acme/board', executor: 'bug-board' })
  evo.intake({ software: 'acme/board', external_key: 'task-2', feedback: '导入失败' })
  const f = evo.report({ software: 'acme/board', external_key: 'task-2', attempt_ref: 'a1', outcome: 'failed', final: true, reason: '人工标记阻塞' })
  assert.equal(f.status, 'failed')
  const again = evo.report({ software: 'acme/board', external_key: 'task-2', attempt_ref: 'a2', outcome: 'passed', merged: false })
  assert.equal(again.status, 'delegated', '通过但未合入：继续等待')
})

test('窗口接口：只能操作 executor 等于自己 app 名的软件', async (t) => {
  const { evo } = setup(t)
  const { openLinkStore } = await import('../lib/galaxy/link.js')
  const { createEvoWindow } = await import('../lib/galaxy/evo-window.js')
  evo.registerExternal({ software: 'acme/board', executor: 'bug-board' })
  const store = openLinkStore(':memory:', { evo: createEvoWindow(() => evo) })
  t.after(() => store.close())
  const board = store.pairWindow({ invite: store.invite('window'), app: 'bug-board', name: 'office' })
  const other = store.pairWindow({ invite: store.invite('window'), app: 'codex', name: 'office' })
  const r = await store.windowTasks(board.token, { operation: 'evo-intake', software: 'acme/board', external_key: 't9', feedback: '回写飞书失败' })
  assert.equal(r.status, 'delegated')
  await assert.rejects(async () => store.windowTasks(other.token, { operation: 'evo-intake', software: 'acme/board', external_key: 't10', feedback: 'x' }), (e) => e.status === 403)
  await assert.rejects(async () => store.windowTasks(board.token, { operation: 'evo-intake', software: 'demo/calc', external_key: 't11', feedback: 'x' }), (e) => e.status === 403)
  await assert.rejects(async () => store.windowTasks(board.token, { operation: 'evo-status', software: 'nope/x', external_key: 't9' }), (e) => e.status === 404)
  await store.windowTasks(board.token, { operation: 'evo-report', software: 'acme/board', external_key: 't9', attempt_ref: 'r1', outcome: 'passed', merged: true, commit: '1234567abc' })
  assert.equal((await store.windowTasks(board.token, { operation: 'evo-status', software: 'acme/board', external_key: 't9' })).status, 'merged')
  assert.equal((await store.windowTasks(board.token, { operation: 'evo-status', software: 'acme/board', external_key: 'none' })).status, 'unknown')
})

/**
 * 指标闸：玩具软件的"评分"= 数据目录里 score.txt 的数字 × 代码里的倍率。
 * 候选把倍率改小就是退步；指标命令还会往数据目录写文件，用来验证原数据不被碰。
 */
function metricSetup(t, bot, { targets, max_attempts = 1, diagnose, hide } = {}) {
  const { dir, repo, evo, writeContract } = setup(t, { bot: 'good' })
  const data = join(dir, 'data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'score.txt'), '10')
  writeFileSync(join(repo, 'src', 'weight.js'), 'export const weight = 2\n')
  writeFileSync(join(repo, 'tests', 'metric.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "const { weight } = await import(new URL('../src/weight.js', import.meta.url))",
    "const d = process.env.EVO_DATA",
    "writeFileSync(join(d, 'touched.txt'), 'x')",
    "console.log('noise line')",
    "console.log(JSON.stringify({ score: Number(readFileSync(join(d, 'score.txt'), 'utf8')) * weight, size: 100 }))",
  ].join('\n'))
  const bots = join(dir, 'bots')
  writeFileSync(join(bots, 'fix-keep.mjs'), "import { writeFileSync } from 'node:fs'\nwriteFileSync('src/add.js', 'export const add = (a, b) => a + b\\n')\n")
  writeFileSync(join(bots, 'fix-worse.mjs'), "import { writeFileSync } from 'node:fs'\nwriteFileSync('src/add.js', 'export const add = (a, b) => a + b\\n'); writeFileSync('src/weight.js', 'export const weight = 1\\n')\n")
  // 看了上次失败原因才把分数提上去：用来验证「没达标 → 下一次尝试，原因进提示词」
  writeFileSync(join(bots, 'fix-after-hint.mjs'), "import { readFileSync, writeFileSync } from 'node:fs'\nwriteFileSync('src/add.js', 'export const add = (a, b) => a + b\\n')\nif (readFileSync(process.argv[2], 'utf8').includes('未达目标线')) writeFileSync('src/weight.js', 'export const weight = 3\\n')\n")
  // 诊断脚本：读快照里的数据逐题列出，并往数据目录写文件（验证它只碰副本）
  writeFileSync(join(repo, 'tests', 'diag.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs'",
    "import { join } from 'node:path'",
    "const d = process.env.EVO_DATA",
    "writeFileSync(join(d, 'diag-touched.txt'), 'x')",
    "if (process.argv[2] === 'fail') { console.error('boom'); process.exit(3) }",
    "console.log('## 1. [正题] ✗ 分数题')",
    "console.log('score.txt=' + readFileSync(join(d, 'score.txt'), 'utf8'))",
  ].join('\n'))
  // 诊断 Bot：记下自己拿到的数据目录，并往里写文件
  writeFileSync(join(bots, 'diag-bot.mjs'), "import { writeFileSync } from 'node:fs'\nimport { join } from 'node:path'\nwriteFileSync('src/add.js', 'export const add = (a, b) => a + b\\n')\nwriteFileSync('src/seen.txt', String(process.env.EVO_DATA))\nwriteFileSync('src/hidden.txt', String(existsSync(join(process.env.EVO_DATA, 'secret', 'holdout.json'))))\nwriteFileSync(join(process.env.EVO_DATA, 'bot-touched.txt'), 'x')\n".replace("import { writeFileSync }", "import { existsSync, writeFileSync }"))
  writeContract({
    agent: { cmd: [process.execPath, join(bots, `${bot}.mjs`), '{prompt_file}'], timeout_s: 60 },
    max_attempts,
    ...(diagnose ? { diagnose } : {}),
    metric: { cmd: [process.execPath, 'tests/metric.mjs'], timeout_s: 60, checks: [{ key: 'score', better: 'higher' }, { key: 'size', better: 'lower', max_regression: 5 }], snapshot: { env: 'EVO_DATA', exclude: ['ignored/**'], ...(hide ? { hide_from_agent: hide } : {}) }, ...(targets ? { targets } : {}) },
  })
  sh(['add', '-A'], repo); sh([...ID, 'commit', '-q', '-m', 'metric'], repo)
  evo.register(repo)
  return { repo, evo, data }
}

test('指标闸：测试通过且指标不退步 → 待审，PR 能看到基线与候选', async (t) => {
  const { evo, data } = metricSetup(t, 'fix-keep')
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'awaiting_review', done.reason)
  assert.match(done.reason, /指标未退步[\s\S]*score：20 → 20/)
  const exp = evo.show(req.id).experiments[0]
  assert.deepEqual(JSON.parse(exp.metric_json).rows.map((r) => r.ok), [true, true])
  assert.equal(JSON.parse(evo.show(req.id).baseline_metric_json).score, 20)
  assert.ok(!existsSync(join(data, 'touched.txt')), '指标命令只在快照副本上跑，原数据不被写入')
  assert.ok(!existsSync(join(evo.root, 'metric', req.id)), '快照用完即删')
})

test('指标闸：测试通过但指标退步 → 判失败，原因写清是哪一项', async (t) => {
  const { evo, data } = metricSetup(t, 'fix-worse')
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'failed')
  const exp = evo.show(req.id).experiments[0]
  assert.equal(exp.test_exit, 0, '测试本身是通过的')
  assert.match(exp.reason, /指标退步：\n✗ score：20 → 10（-10）/)
  assert.ok(!existsSync(join(data, 'touched.txt')))
})

test('指标闸：数据目录缺失时不开始实验，状态保持 triaged', async (t) => {
  const { evo } = metricSetup(t, 'fix-keep')
  delete process.env.EVO_DATA
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  await assert.rejects(() => evo.run(req.id), /数据目录不存在/)
  assert.equal(evo.show(req.id).status, 'triaged')
})

test('指标契约校验与比较', async () => {
  const { compare } = await import('../lib/galaxy/evo-metric.js')
  const base = { software: 'a/b', editable: ['src/**'], test: { cmd: ['npm', 'test'] }, agent: { cmd: ['x', '{prompt}'] } }
  assert.throws(() => validateContract({ ...base, metric: { cmd: ['m'], checks: [] } }), /1–20/)
  assert.throws(() => validateContract({ ...base, metric: { cmd: ['m'], checks: [{ key: 'a', better: 'up' }] } }), /higher 或 lower/)
  assert.throws(() => validateContract({ ...base, metric: { cmd: ['m'], checks: [{ key: 'a', better: 'higher', max_regression: -1 }] } }), /非负数/)
  assert.throws(() => validateContract({ ...base, metric: { cmd: ['m'], checks: [{ key: 'a', better: 'higher' }], snapshot: { env: 'bad-name' } } }), /环境变量名/)
  const checks = [{ key: 'q.hit', better: 'higher', max_regression: 0 }, { key: 'chars', better: 'lower', max_regression: 50 }]
  assert.equal(compare({ q: { hit: 0.9 }, chars: 1000 }, { q: { hit: 0.9 }, chars: 1040 }, checks).ok, true, '篇幅多 40 在容差内')
  assert.equal(compare({ q: { hit: 0.9 }, chars: 1000 }, { q: { hit: 0.89 }, chars: 900 }, checks).ok, false, '命中率掉 0.01 不允许')
  const missing = compare({ q: { hit: 0.9 }, chars: 1 }, { chars: 1 }, checks)
  assert.equal(missing.ok, false)
  assert.equal(missing.rows[0].why, '指标缺失')
})

test('目标线：契约校验，键必须在 checks 里、值必须是数字', () => {
  const base = { software: 'a/b', editable: ['src/**'], test: { cmd: ['npm', 'test'] }, agent: { cmd: ['x', '{prompt}'] } }
  const metric = { cmd: ['m'], checks: [{ key: 'a', better: 'higher' }] }
  assert.throws(() => validateContract({ ...base, metric: { ...metric, targets: { b: 1 } } }), /不在 checks 中/)
  assert.throws(() => validateContract({ ...base, metric: { ...metric, targets: { a: '1' } } }), /必须是数字/)
  assert.throws(() => validateContract({ ...base, metric: { ...metric, targets: [1] } }), /必须是对象/)
  assert.deepEqual(validateContract({ ...base, metric: { ...metric, targets: { a: 0.75 } } }).metric.targets, { a: 0.75 })
})

test('目标线：针对的指标必须达标；其他指标基线已达的不许跌破，基线没达的不强求', async () => {
  const { compare } = await import('../lib/galaxy/evo-metric.js')
  const checks = [{ key: 'quiet', better: 'higher', max_regression: 0 }, { key: 'noise', better: 'lower', max_regression: 150 }]
  const targets = { quiet: 0.75, noise: 300 }
  // 3/8 没退步，但它就是这次要改的指标 → 不通过
  const short = compare({ quiet: 0.375, noise: 0 }, { quiet: 0.375, noise: 0 }, checks, { targets, focus: ['quiet'] })
  assert.equal(short.ok, false, '没退步但没达标不算通过')
  assert.equal(short.rows[0].why, '未达目标线')
  assert.equal(compare({ quiet: 0.375, noise: 0 }, { quiet: 0.75, noise: 0 }, checks, { targets, focus: ['quiet'] }).ok, true, '刚好达到目标线算通过')
  // 不针对它：基线就没达标，只要不退步就行
  assert.equal(compare({ quiet: 0.375, noise: 0 }, { quiet: 0.375, noise: 0 }, checks, { targets }).ok, true)
  // 篇幅多 140 在容差内，但从 200 涨到 340 跨过了目标线 300 → 不通过
  const crossed = compare({ quiet: 1, noise: 200 }, { quiet: 1, noise: 340 }, checks, { targets })
  assert.equal(crossed.ok, false)
  assert.equal(crossed.rows[1].why, '未达目标线')
  // 没给 targets 时行为不变
  assert.equal(compare({ quiet: 0.375, noise: 200 }, { quiet: 0.375, noise: 340 }, checks).ok, true)
})

test('目标线：没达标判这次尝试失败，原因进下一次提示词，下一次达标才进待审', async (t) => {
  const { evo, data } = metricSetup(t, 'fix-after-hint', { targets: { score: 30 }, max_attempts: 2 })
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '分数太低', kind: 'code', context: { metric: 'score' } })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'awaiting_review', done.reason)
  const [first, second] = evo.show(req.id).experiments
  assert.equal(first.outcome, 'failed')
  assert.match(first.reason, /指标未达目标线：\n✗ score：20 → 20（\+0） 目标 ≥ 30 未达/)
  assert.equal(second.outcome, 'passed')
  assert.match(done.reason, /score：20 → 30（\+10） 目标 ≥ 30 已达/)
})

test('诊断：契约校验，必须同时配 metric，max_chars 有上下限', () => {
  const base = { software: 'a/b', editable: ['src/**'], test: { cmd: ['npm', 'test'] }, agent: { cmd: ['x', '{prompt}'] } }
  const metric = { cmd: ['m'], checks: [{ key: 'a', better: 'higher' }] }
  assert.throws(() => validateContract({ ...base, diagnose: { cmd: ['d'] } }), /需要同时配置 metric/)
  assert.throws(() => validateContract({ ...base, metric, diagnose: { cmd: ['d'], max_chars: 10 } }), /500–50000/)
  assert.throws(() => validateContract({ ...base, metric, diagnose: { cmd: [] } }), /diagnose\.cmd/)
  assert.equal(validateContract({ ...base, metric, diagnose: { cmd: ['d'] } }).diagnose.max_chars, 8000)
})

test('诊断：基线诊断写进提示词，Bot 拿快照私有副本当数据目录，真实数据不被碰', async (t) => {
  const { repo, evo, data } = metricSetup(t, 'diag-bot', { diagnose: { cmd: [process.execPath, 'tests/diag.mjs'], timeout_s: 60 } })
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'awaiting_review', done.reason)
  const prompt = readFileSync(join(evo.root, 'logs', req.id, '1', 'prompt.md'), 'utf8')
  assert.match(prompt, /## 基线诊断[\s\S]*score\.txt=10/)
  assert.match(prompt, /tests\/diag\.mjs/, '提示词告诉 Bot 怎么复跑诊断')
  const seen = spawnSync('git', ['show', `${done.branch}:src/seen.txt`], { cwd: repo, encoding: 'utf8' }).stdout
  assert.ok(seen && seen !== data, 'Bot 的数据目录是副本，不是真实数据')
  for (const f of ['diag-touched.txt', 'bot-touched.txt', 'touched.txt']) assert.ok(!existsSync(join(data, f)), `${f} 不应写进真实数据`)
  assert.ok(existsSync(join(evo.root, 'logs', req.id, 'baseline-diagnose.log')), '完整诊断输出留在日志')
})

test('留出数据：Bot 的副本里删掉 hide_from_agent，诊断和指标闸照常看得到', async (t) => {
  const { repo, evo, data } = metricSetup(t, 'diag-bot', { diagnose: { cmd: [process.execPath, 'tests/diag.mjs'], timeout_s: 60 }, hide: ['secret/**'] })
  mkdirSync(join(data, 'secret'), { recursive: true })
  writeFileSync(join(data, 'secret', 'holdout.json'), '[]')
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'awaiting_review', done.reason)
  const hidden = spawnSync('git', ['show', `${done.branch}:src/hidden.txt`], { cwd: repo, encoding: 'utf8' }).stdout
  assert.equal(hidden, 'false', 'Bot 看不到留出文件')
  assert.ok(existsSync(join(data, 'secret', 'holdout.json')), '真实数据里的留出文件还在')
  assert.match(readFileSync(join(evo.root, 'logs', req.id, '1', 'prompt.md'), 'utf8'), /留出题判分/)
})

test('诊断：诊断命令失败不挡实验，提示词写明原因', async (t) => {
  const { evo, data } = metricSetup(t, 'fix-keep', { diagnose: { cmd: [process.execPath, 'tests/diag.mjs', 'fail'], timeout_s: 60 } })
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  assert.equal((await evo.run(req.id)).status, 'awaiting_review')
  assert.match(readFileSync(join(evo.root, 'logs', req.id, '1', 'prompt.md'), 'utf8'), /诊断没跑成：诊断命令失败（退出码 3）：boom/)
})

test('回放多次：按达标次数判定，碰巧成功一次不算解决；次数不同的回放不互相比较', async (t) => {
  const { dir, repo, vault, evo, writeContract } = setup(t)
  // 时灵时不灵的 Bot：第 1、4、7… 次改对，其余改错
  const counter = join(dir, 'count.txt')
  writeFileSync(join(dir, 'bots', 'flaky.mjs'), `import { existsSync, readFileSync, writeFileSync } from 'node:fs'\nconst f = ${JSON.stringify(counter)}\nconst n = existsSync(f) ? Number(readFileSync(f, 'utf8')) : 0\nwriteFileSync(f, String(n + 1))\nwriteFileSync('src/add.js', n % 3 === 0 ? 'export const add = (a, b) => a + b\\n' : 'export const add = (a, b) => a * b\\n')\n`)
  writeContract({ agent: { cmd: [process.execPath, join(dir, 'bots', 'flaky.mjs'), '{prompt_file}'], timeout_s: 60 }, max_attempts: 1 })
  sh(['add', '-A'], repo); sh([...ID, 'commit', '-q', '-m', 'flaky'], repo)
  evo.register(repo)
  const caseDir = join(vault, '_系统', '评测', 'evo-replay')
  mkdirSync(caseDir, { recursive: true })
  const kase = { id: 'case-flaky', software: 'demo/calc', feedback: '2+3 显示 -1', context: {}, base_commit: sh(['rev-parse', 'HEAD'], repo).trim(), contract_fingerprint: evo.listSoftware()[0].fingerprint }
  writeFileSync(join(caseDir, 'case-flaky.json'), JSON.stringify(kase))

  await assert.rejects(() => evo.replay({ ids: [kase.id], runs: 0 }), /1–10/)
  await assert.rejects(() => evo.replay({ ids: [kase.id], runs: 3, minPass: 4 }), /1–3/)

  const majority = await evo.replay({ ids: [kase.id], runs: 3 })
  assert.equal(majority.min_pass, 2, '默认过半')
  assert.equal(majority.results[0].passes, 1)
  assert.equal(majority.results[0].solved, false, '3 次只成 1 次不算解决')
  assert.equal(majority.results[0].requests.length, 3)
  assert.equal(majority.solve_rate, 0)
  assert.match(majority.scope, /\|runs:3\/2$/)

  const lenient = await evo.replay({ ids: [kase.id], runs: 3, minPass: 1 })
  assert.equal(lenient.results[0].passes, 1)
  assert.equal(lenient.results[0].solved, true)
  assert.equal(lenient.baseline, null, '门槛不同，不和上一次比较')
  assert.equal(evo.list({ status: 'abandoned' }).length, 6, '每次回放请求跑完都放弃')
  assert.equal(evo.list({ status: 'awaiting_review' }).length, 0)
})

test('目标线：不针对该指标的请求，基线没达标不挡通过', async (t) => {
  const { evo, data } = metricSetup(t, 'fix-keep', { targets: { score: 30 } })
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  assert.equal((await evo.run(req.id)).status, 'awaiting_review')
})

test('通知：待审核 / 失败 / 已沉淀各发一次，回放与中间状态不发，发送失败不挡状态', async (t) => {
  const sent = []
  let fail = false
  const { g, evo: _ } = setup(t)
  const { createNotifier, evoMessage } = await import('../lib/galaxy/notify.js')
  const notifier = createNotifier(g, { send: (text) => { if (fail) throw new Error('网络断了'); sent.push(text); return { ok: true } } })
  const evo = openEvo(g, { workRoot: join(g.config.stateDir, 'evo-n'), notifier, clock: () => Date.UTC(2026, 11, 4) })
  const ok = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  assert.equal(sent.length, 0, 'triaged 不通知')
  const done = await evo.run(ok.id)
  assert.equal(done.status, 'awaiting_review')
  assert.equal(sent.length, 1)
  assert.match(sent[0], /Evo｜待审核\*\*　demo\/calc/)
  assert.match(sent[0], new RegExp(`galaxy evo pr ${ok.id}`))
  assert.equal(notifier.evo('awaiting_review', done), 'duplicate', '同一事件不重复发')

  fail = true
  evo.abandon(ok.id)
  const again = evo.submit({ software: 'demo/calc', feedback: '再来', kind: 'code' })
  const r2 = await evo.run(again.id)
  assert.equal(r2.status, 'awaiting_review', '通知失败不影响状态')
  fail = false
  assert.equal(notifier.evo('awaiting_review', r2), 'sent', '之前失败的可以补发')

  const msg = evoMessage('failed', { id: 'evo-x', software: 's', feedback: 'f', attempts: 3, reason: '测试未通过' }, { name: '北辰' })
  assert.match(msg, /^\*\*北辰 · Evo｜试验失败\*\*/)
  assert.equal(createNotifier({ config: {}, store: g.store }).enabled, false, '没配置就不发')
})

test('侦察：指标退步/未达目标、体检失败、被反驳的知识各成信号；去重、冷却、每日上限', async (t) => {
  const { createScout, contradictedSignals, doctorSignals, metricSignals } = await import('../lib/galaxy/evo-scout.js')
  const checks = [{ key: 'new.hit_rate', better: 'higher', max_regression: 0 }, { key: 'new.noise_chars', better: 'lower', max_regression: 100 }]
  const m = metricSignals([{ new: { hit_rate: 0.9, noise_chars: 1850 } }, { new: { hit_rate: 0.92, noise_chars: 1800 } }], { checks, targets: { 'new.noise_chars': 500 } })
  assert.deepEqual(m.map((x) => x.key), ['metric:regress:new.hit_rate', 'metric:target:new.noise_chars'], '篇幅多 50 在容差内，不算退步；但没达到目标线')
  assert.deepEqual(doctorSignals([{ name: '知识库', ok: true, required: true }, { name: '向量服务', ok: false, required: true, detail: '连不上' }, { name: '可选', ok: false, required: false }]).map((x) => x.key), ['doctor:向量服务'])
  assert.deepEqual(contradictedSignals([{ note_id: 'n1', title: '某条经验', n: 2 }]), [], '少量反驳是数据问题，不交给 Evo')
  const many = Array.from({ length: 6 }, (_, i) => ({ note_id: `n${i}`, title: `经验${i}`, n: 1 }))
  assert.deepEqual(contradictedSignals(many).map((x) => x.key), ['contradicted:batch'])
  // 批量补提炼：条数够了但只占反馈的一小部分（2026-12-05 实际 19 / 841），不是系统性问题
  assert.deepEqual(contradictedSignals(many, { notes: 19, contradicted: 19, confirmed: 822 }), [], '反驳占比低于门槛不报警')
  const high = contradictedSignals(many, { notes: 12, contradicted: 15, confirmed: 30 })
  assert.deepEqual(high.map((x) => x.key), ['contradicted:batch'], '占比高才报警')
  assert.equal(high[0].detail.count, 12, '条数用真实的笔记数，不受展示列表只取 10 条的限制')
  assert.match(high[0].title, /12 条知识被反驳（占反馈 33%）/)
  assert.deepEqual(contradictedSignals(many, { notes: 3, contradicted: 3, confirmed: 0 }), [], '笔记数不到门槛不报警')

  let now = Date.UTC(2026, 11, 4, 3)
  const { g } = setup(t)
  const evo = openEvo(g, { workRoot: join(g.config.stateDir, 'evo-s'), clock: () => now })
  const scout = createScout(g, evo, { software: 'demo/calc', clock: () => now, maxPerDay: 2 })
  const sigs = [...m, ...contradictedSignals(many)]
  const first = scout.run(sigs)
  assert.equal(first.submitted.length, 2, '每天最多 2 条')
  assert.deepEqual(first.skipped.map((x) => x.why), ['今日已达上限'])
  const req = evo.show(first.submitted[0])
  assert.equal(req.source, 'runtime')
  assert.match(req.feedback, /Evo 侦察自动登记/)
  assert.equal(scout.run(sigs.slice(0, 1)).skipped[0].why, '已登记', '未结请求不重复登记')

  evo.abandon(first.submitted[0])
  now += 86_400_000
  assert.equal(scout.run(sigs.slice(0, 1)).skipped[0].why, '已登记', '结束后冷却期内不再登记')
  now += 8 * 86_400_000
  assert.equal(scout.run(sigs.slice(0, 1)).submitted.length, 1, '冷却期过后问题还在就重新登记')
  assert.equal(createScout(g, evo, { software: 'nope' }).run(sigs).skipped[0].why, '软件 nope 未登记')
  // 人手动提交了针对同一指标的请求：侦察不再重复登记
  const manual = evo.submit({ software: 'demo/calc', feedback: '简报太长', kind: 'code', context: { metric: 'new.avg_chars' } })
  const target = { key: 'metric:target:new.avg_chars', title: '简报太长', detail: { key: 'new.avg_chars' } }
  now += 30 * 86_400_000
  assert.equal(scout.run([target]).skipped[0].why, '已有同一指标的未结请求')
  evo.abandon(manual.id)
})

test('回放按原版指标判定修复质量：达到原版 → match；低于原版 → below 并算退步', async (t) => {
  const { evo, data } = metricSetup(t, 'fix-keep')
  process.env.EVO_DATA = data
  t.after(() => { delete process.env.EVO_DATA })
  const req = evo.submit({ software: 'demo/calc', feedback: '加法错了', kind: 'code' })
  const done = await evo.run(req.id)
  assert.equal(done.status, 'awaiting_review', done.reason)
  const r = evo.show(req.id)
  const kase = { id: req.id, software: 'demo/calc', feedback: '加法错了', base_commit: r.base_commit, contract_fingerprint: r.contract_fingerprint }
  const caseDir = join(data, '..', 'vault', '_系统', '评测', 'evo-replay')
  mkdirSync(caseDir, { recursive: true })
  writeFileSync(join(caseDir, `${req.id}.json`), JSON.stringify(kase))

  // 用例没存原版指标（早期用例）：从原请求补，回放和原版一样好
  const first = await evo.replay({ ids: [req.id], version: 'v1', readCase: () => kase })
  assert.equal(first.results[0].quality, 'match')
  assert.deepEqual(first.results[0].vs_reference.map((x) => [x.key, x.reference, x.replay]), [['score', 20, 20], ['size', 100, 100]])
  assert.equal(first.at_reference_rate, 1)

  // 原版修得更好（score 30）：回放虽然测试通过，质量低于原版 → below，且上次达标这次不达标算退步
  const better = { ...kase, reference_metric: { value: { score: 30, size: 100 }, checks: [{ key: 'score', better: 'higher', max_regression: 0 }, { key: 'size', better: 'lower', max_regression: 5 }] } }
  const second = await evo.replay({ ids: [req.id], version: 'v2', readCase: () => better })
  assert.equal(second.solve_rate, 1, '仍然算解决')
  assert.equal(second.results[0].quality, 'below')
  assert.equal(second.at_reference_rate, 0)
  assert.equal(second.regressed, true)
  assert.deepEqual(second.lost, [req.id])

  // 没有指标可比 → unknown，不计入达标率
  const none = await evo.replay({ ids: [req.id], version: 'v3', readCase: () => ({ ...kase, reference_metric: null }) })
  assert.equal(none.results[0].quality, 'unknown')
  assert.equal(none.at_reference_rate, null)
})

test('窗口显式领取原请求并回报失败，保留同一 ID 且重复操作幂等', async (t) => {
  const { evo } = setup(t)
  const { openLinkStore } = await import('../lib/galaxy/link.js')
  const { createEvoWindow } = await import('../lib/galaxy/evo-window.js')
  evo.registerExternal({ software: 'acme/board', executor: 'bug-board' })
  const original = evo.submit({ software: 'acme/board', feedback: '观察者误报', kind: 'code' })
  const otherRequest = evo.submit({ software: 'acme/board', feedback: '另一个请求', kind: 'code' })
  const flow = evo.submit({ software: 'acme/board', feedback: '流程建议', kind: 'flow' })
  const local = evo.submit({ software: 'demo/calc', feedback: '本地请求', kind: 'code' })
  const store = openLinkStore(':memory:', { evo: createEvoWindow(() => evo) })
  t.after(() => store.close())
  const pair = (app) => store.pairWindow({ invite: store.invite('window'), app, name: 'office' })
  const board = pair('bug-board')
  const other = pair('codex')
  const claim = { operation: 'evo-claim', software: 'acme/board', id: original.id, external_key: 'board:task-1' }
  const send = async (token, body) => store.windowTasks(token, body)
  await assert.rejects(send(other.token, claim), (e) => e.status === 403)
  await assert.rejects(send('invalid-token', claim), (e) => e.status === 401)
  await assert.rejects(send(board.token, { ...claim, id: local.id }), (e) => e.status === 404)
  await assert.rejects(send(board.token, { ...claim, id: flow.id }), (e) => e.status === 409)
  assert.equal(evo.show(original.id).attempts, 0)
  const first = await send(board.token, claim)
  assert.deepEqual(first, { id: original.id, status: 'delegated', attempts: 0, feedback: original.feedback, duplicate: false })
  assert.equal((await send(board.token, claim)).duplicate, true)
  await assert.rejects(send(board.token, { ...claim, external_key: 'board:other' }), (e) => e.status === 409)
  await assert.rejects(send(board.token, { ...claim, id: otherRequest.id }), (e) => e.status === 409)
  const report = { operation: 'evo-report', software: claim.software, external_key: claim.external_key,
    attempt_ref: 'run-1', outcome: 'failed', tests: { exit_code: 1 }, gate: 'fail', final: true }
  await assert.rejects(send(other.token, report), (e) => e.status === 403)
  assert.equal((await send(board.token, report)).status, 'failed')
  assert.equal((await send(board.token, report)).duplicate, true)
  assert.equal((await send(board.token, claim)).attempts, 1)
  const result = evo.show(original.id)
  assert.equal(result.attempts, 1)
  assert.equal(result.experiments[0].test_exit, 1)
  assert.deepEqual(JSON.parse(result.experiments[0].detail_json), { tests: { exit_code: 1 }, gate: 'fail', merged: false, final: true })
  assert.equal(result.events.filter((e) => e.to_status === 'delegated').length, 1)
  assert.equal(evo.show(otherRequest.id).external_key, null)
})
