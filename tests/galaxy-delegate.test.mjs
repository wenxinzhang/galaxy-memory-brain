// 主助手委托（第二阶段）：全部经公开命令行入口、每一步一个独立进程；执行者由委托层经本机配置的适配器拉起，
// 用临时隔离库、临时工作区和演练执行者（tests/fixtures/delegate-executor.mjs），不碰真实库和宿主设置。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CLI, SINK, SUITE, lab } from './fixtures/delegate-lab.mjs'

const JOB = (ws, extra = {}) => ({ project: '星河', role: '开发', goal: '给记忆同步加上撤回后的清理，并保证回归不退步', criteria: ['功能实现并有测试报告'], workspace: ws, baseline_tests: 534, ...extra })

test('软件交付 反例：没有确认过的检查经验时，专项通过就被签收（复现最初的问题）', (t) => {
  const L = lab(t, { mode: 'targeted' })
  const r = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(r.status, 'accepted', JSON.stringify(r))
  assert.equal(r.verdict.result.scope, 'targeted', '只有专项报告也签收了：这正是要靠经验纠正的情形')
  assert.deepEqual(r.verdict.checks, [], '没有确认过的检查经验，就没有全量要求')
})

test('软件交付：本人确认「交付要全量回归且不少测」后，专项冒充全量、全量少测都被退回原执行者，第三轮合格才签收并只报告一次', (t) => {
  const L = lab(t)
  L.ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: '星河', project_only: true, source: 'correction',
    statement: '交付代码前要跑全量回归，用例数不能比上一版少；专项通过不算完成', quote: '（脱敏）开发完了吗、全量测试怎样', tags: ['检查:全量回归', '检查:不少测'] })
  const r = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(r.status, 'accepted', JSON.stringify(r, null, 2))
  assert.equal(r.rounds, 2, '两轮返工后通过')
  assert.equal(r.executor, 'dev'); assert.equal(r.verifier, 'checker')
  assert.equal(r.verdict.result.scope, 'full'); assert.equal(r.verdict.result.tests, 534); assert.equal(r.verdict.result.fail, 0)
  assert.ok(r.verdict.checks.includes('full') && r.verdict.checks.includes('no_shrink'), '检查项来自已确认经验')
  const tid = r.task_id
  const reworks = L.events(tid, 'reworked').map((e) => JSON.parse(e.detail).problems.join('；'))
  assert.match(reworks[0], /缺全量回归报告|专项通过不代表全量/)
  assert.match(reworks[0], /回执说全量通过，但报告不支持/)
  assert.match(reworks[1], /少测.*530.*534/)
  assert.equal(L.events(tid, 'dispatched').length, 3, '三次派发都是新会话')
  assert.equal(L.events(tid, 'practice_used').length, 2)
  // 再委托一次同一件事：不重派、不重复报告
  const again = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(again.status, 'accepted')
  assert.equal(L.events(tid, 'dispatched').length, 3)
  assert.equal(L.events(tid, 'reported').length, 1)
  assert.equal(L.events(tid, 'notify_skipped').length + L.events(tid, 'notified').length, 1, '同一结果只记一次通知')
  const g = L.ok('owner', 'delegate', 'growth', {})
  assert.equal(g.real.tasks, 0, '演练不算进真实指标')
  assert.equal(g.drill.reworks_per_task.numerator, 2)
  assert.equal(g.real.first_pass_rate.value, '未测')
})

test('返工上限：每轮都有失败，自动返工两轮后停下报告原因，经隔离接收端只通知一次', (t) => {
  const L = lab(t, { mode: 'stubborn' })
  const sink = join(L.vault, 'sink.jsonl')
  L.writeConfig({ ...L.cfg, partnerNotify: { cmd: process.execPath, args: [SINK, sink, '{task_id}'] } })
  const r = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(r.signal, 'rework_limit', JSON.stringify(r))
  assert.equal(r.stopped_at, '返工')
  assert.match(r.verdict.problems.join('；'), /失败 1 项/)
  assert.equal(L.events(r.task_id, 'dispatched').length, 3, '首轮 + 两轮返工，不再派第四次')
  assert.equal(r.notice.notified, true)
  const again = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(L.events(r.task_id, 'dispatched').length, 3, '停下后再委托不自动重派')
  assert.equal(again.status, 'returned')
  const lines = readFileSync(sink, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1, '同一结论只通知一次')
  assert.match(JSON.parse(lines[0]).text, /停在「返工」/)
})

test('执行者宿主报错退出（如额度用完）：如实停在等回执，带出宿主的 ERROR 行，不签收也不重派', (t) => {
  const L = lab(t, { mode: 'quota' })
  const r = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(r.signal, 'no_receipt', JSON.stringify(r))
  assert.equal(r.stopped_at, '等回执')
  assert.match(r.reason, /退出码 1/)
  assert.match(r.reason, /宿主报错：ERROR: 演练：额度已用完/)
  assert.doesNotMatch(r.reason, /warning/, '只带 ERROR 行，不带普通提示')
  assert.notEqual(r.status, 'accepted')
  const again = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(L.events(r.task_id, 'dispatched').length, 1, '同一轮已退出，再委托不盲目重派')
  assert.equal(again.signal, 'no_receipt')
})

test('权限与身份：匿名不能委托，派工人不能兼验收，无适配器和无岗位如实停下，旁人不能验收或看进展', (t) => {
  const L = lab(t)
  assert.equal(L.cli(['delegate', 'delegate', '--args', JSON.stringify(JOB(L.ws))], '').out.signal, 'permission_denied')
  const noRole = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws, { role: '财务', goal: '核对发票' }))
  assert.equal(noRole.signal, 'no_capable_role'); assert.match(noRole.reason, /没有岗位 财务/)
  const self = lab(t, { verifier: 'yaoguang' })
  assert.equal(self.ok('yaoguang', 'delegate', 'delegate', JOB(self.ws)).signal, 'self_verify')
  const bare = lab(t, { agents: {} })
  const na = bare.ok('yaoguang', 'delegate', 'delegate', JOB(bare.ws))
  assert.equal(na.signal, 'no_capable_role'); assert.match(na.reason, /宿主适配器/)
  // 执行者不能验收自己、也不能用参数冒充验收人
  const H = lab(t, { mode: 'honest' })
  const r = H.ok('yaoguang', 'delegate', 'delegate', JOB(H.ws))
  assert.equal(r.status, 'accepted')
  assert.equal(H.cli(['delegate', 'verify', '--args', JSON.stringify({ task_id: r.task_id, verifier: 'dev' })], 'dev').out.signal, 'permission_denied')
  assert.equal(H.cli(['delegate', 'status', '--args', JSON.stringify({ task_id: r.task_id })], 'dev').out.signal, 'permission_denied')
  assert.equal(H.ok('yaoguang', 'delegate', 'status', { task_id: r.task_id }).status, 'accepted')
  // 签收后的晚到回执不受理
  const late = H.cli(['partner', 'receipt', '--args', JSON.stringify({ task_id: r.task_id, files: [join(H.ws, 'src', 'feature.txt')], summary: '晚到' })], 'dev')
  assert.equal(late.out.signal, 'already_closed')
})

test('回执造假与旧报告重放：自己写的报告、登记后改过的报告、工作区变了的报告都不签收', (t) => {
  const L = lab(t, { mode: 'honest' })
  const a = L.ok('yaoguang', 'partner', 'assign', { project: '星河', role: '开发', goal: '修正文档链接', criteria: ['有测试报告'], verifier: 'checker' })
  const f = join(L.ws, 'doc.md'); writeFileSync(f, '修好了\n')
  const real = L.ok('dev', 'delegate', 'testrun', { task_id: a.task_id, workspace: L.ws, scope: 'full', command: `"${process.execPath}" "${SUITE}" 534 0` })
  assert.equal(real.exit_code, 0); assert.equal(real.counts.tests, 534)
  const fake = join(L.vault, 'fake.json')
  writeFileSync(fake, JSON.stringify({ ...JSON.parse(readFileSync(real.path, 'utf8')), counts: { tests: 999, pass: 999, fail: 0 } }))
  L.ok('dev', 'partner', 'receipt', { task_id: a.task_id, files: [f, fake], evidence: { 有测试报告: [fake] }, summary: '全量通过' })
  const v1 = L.ok('checker', 'delegate', 'verify', { task_id: a.task_id })
  assert.equal(v1.ok, false); assert.match(v1.problems.join('；'), /没有登记过/)
  // 真报告，但交回执前工作区又改了
  writeFileSync(f, '又改了一笔\n')
  L.ok('dev', 'partner', 'receipt', { task_id: a.task_id, files: [f, real.path], evidence: { 有测试报告: [real.path] }, summary: '换成真报告' })
  const v2 = L.ok('checker', 'delegate', 'verify', { task_id: a.task_id })
  assert.equal(v2.ok, false); assert.match(v2.problems.join('；'), /报告过期/)
  // 同一份回执重复验收：只判一次
  assert.equal(L.ok('checker', 'delegate', 'verify', { task_id: a.task_id }).replayed, true)
})

test('大脑工具入口：MCP 进程里 brain_delegate 可见，身份来自宿主环境，只读模式不能委托，旁人看不到进展', async (t) => {
  const L = lab(t, { mode: 'honest' })
  const r = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(r.status, 'accepted')
  const { spawnSync } = await import('node:child_process')
  const rpc = (who, msgs, flags = []) => {
    let id = 0
    const input = msgs.map((m) => JSON.stringify({ jsonrpc: '2.0', ...(m.method.startsWith('notifications/') ? {} : { id: ++id }), ...m })).join('\n') + '\n'
    const extra = {}
    const out = spawnSync(process.execPath, [CLI, 'mcp', ...flags], { input, encoding: 'utf8', env: { ...L.env, GALAXY_PRINCIPAL: who, GALAXY_SESSION: 'mcp-d', ...extra }, timeout: 60e3 })
    return out.stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  }
  const init = { method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }
  const call = (args) => ({ method: 'tools/call', params: { name: 'brain_delegate', arguments: args } })
  const res = rpc('yaoguang', [init, { method: 'notifications/initialized' }, { method: 'tools/list' }, call({ action: 'status', task_id: r.task_id }), call({ action: 'growth' })])
  const byId = (id) => res.find((m) => m.id === id)
  assert.ok(byId(2)?.result?.tools?.some((x) => x.name === 'brain_delegate'), JSON.stringify(res).slice(0, 400))
  assert.equal(JSON.parse(byId(3).result.content[0].text).status, 'accepted')
  assert.equal(JSON.parse(byId(4).result.content[0].text).drill.tasks, 1)
  const other = rpc('dev', [init, { method: 'notifications/initialized' }, call({ action: 'status', task_id: r.task_id })])
  assert.equal(JSON.parse(other.find((m) => m.id === 2).result.content[0].text).signal, 'permission_denied')
  const ro = rpc('yaoguang', [init, { method: 'notifications/initialized' }, call({ action: 'delegate', ...JOB(L.ws, { goal: '只读模式下想再派一件' }) })], ['--read-only'])
  const roMsg = ro.find((m) => m.id === 2)
  assert.ok(roMsg?.error || roMsg?.result?.isError, JSON.stringify(roMsg))
  assert.match(JSON.stringify(roMsg), /只读模式不能写入|未知工具：brain_delegate/, '只读入口拒绝委托（不开放或明确拒写）')
  assert.equal(L.events(r.task_id, 'dispatched').length, 1, '只读入口没有派出任何会话')
})

test('重启恢复：派发后主助手进程被杀，再委托时不盲目重派；确认后 resume 接着原任务完成，事件不重复', async (t) => {
  const L = lab(t, { mode: 'hang-once' })
  const { spawn } = await import('node:child_process')
  const env = { ...L.env, GALAXY_PRINCIPAL: 'yaoguang', GALAXY_SESSION: 'boss-1' }
  const child = spawn(process.execPath, [CLI, 'delegate', 'delegate', '--args', JSON.stringify(JOB(L.ws))], { env, stdio: 'ignore' })
  const deadline = Date.now() + 60e3
  while (!existsSync(join(L.ws, '.hang-once')) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
  assert.ok(existsSync(join(L.ws, '.hang-once')), '执行者应已被拉起')
  child.kill('SIGKILL')
  await new Promise((r) => child.on('exit', r))
  const stuck = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws))
  assert.equal(stuck.signal, 'interrupted', JSON.stringify(stuck))
  const tid = stuck.task_id
  assert.equal(L.events(tid, 'dispatched').length, 1)
  const done = L.ok('yaoguang', 'delegate', 'delegate', JOB(L.ws, { resume: true }))
  assert.equal(done.status, 'accepted', JSON.stringify(done))
  assert.equal(L.events(tid, 'dispatched').length, 2)
  assert.equal(L.events(tid, 'dispatch_abandoned').length, 1)
  assert.equal(L.events(tid, 'delegated').length, 1, '重启后沿用原委托计划')
  assert.equal(L.events(tid, 'accepted').length, 1)
})