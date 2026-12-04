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
  t.after(() => rmSync(dir, { recursive: true, force: true }))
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
  t.after(() => g.close())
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
  assert.equal(evo.list({ status: 'abandoned' }).length, 1, '回放请求跑完即放弃')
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
