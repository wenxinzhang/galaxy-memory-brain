// 第三阶段 · 个人判断：全部经公开命令行入口、独立进程、临时隔离库；样例已脱敏。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lab } from './fixtures/delegate-lab.mjs'

const TOPIC = '迭代排期优先级'
const GRANTS = [
  ['yaoguang', ['--roles', '主助手', '--projects', '*', '--can', 'assign,teach']],
  ['pm', ['--roles', '项目管理', '--projects', '*']],
  ['dev', ['--roles', '开发', '--projects', '星河']],
  ['checker', ['--roles', '验收', '--projects', '*', '--can', 'sign']],
]

test('判断 新证据改变选择：首选随独立任务结果反转，同任务重复上报只算一次，换说法也能对上', (t) => {
  const L = lab(t, { grants: GRANTS })
  const a = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: TOPIC, choice: '先修缺陷', options: ['先修缺陷', '先做新功能'],
    reason: '缺陷积压会拖慢验收', goal: '本周迭代排期', task_id: 'plan-w1', aliases: ['先修bug还是先做功能'], project: '星河' })
  assert.equal(a.status, 'active')
  const r1 = L.ok('pm', 'judgment', 'advise', { question: '这周先修bug还是先做功能', project: '星河' })
  assert.equal(r1.preferred, '先修缺陷', JSON.stringify(r1)); assert.equal(r1.mode, 'history')
  assert.equal(r1.evidence[0].reason, '缺陷积压会拖慢验收'); assert.match(r1.notice, /不是执行许可/)
  const b = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: TOPIC, choice: '先做新功能', goal: '上线前排期', task_id: 'plan-w2', project: '星河' })
  const tie = L.ok('pm', 'judgment', 'advise', { topic: TOPIC, project: '星河' })
  assert.equal(tie.preferred, null); assert.equal(tie.abstain, 'tie', JSON.stringify(tie))
  assert.equal(L.ok('owner', 'judgment', 'outcome', { id: b.id, task_id: 'plan-w3', result: 'good' }).recorded, true)
  assert.equal(L.ok('owner', 'judgment', 'outcome', { id: b.id, task_id: 'plan-w3', result: 'good' }).duplicate, true, '同一任务只算一次')
  const mid = L.ok('pm', 'judgment', 'advise', { topic: TOPIC, project: '星河' })
  assert.equal(mid.preferred, '先做新功能', JSON.stringify(mid))
  assert.equal(mid.evidence.find((e) => e.id === b.id).good_tasks, 1)
  L.ok('owner', 'judgment', 'outcome', { id: b.id, task_id: 'plan-w4', result: 'good' })
  L.ok('owner', 'judgment', 'outcome', { id: a.id, task_id: 'plan-w4', result: 'bad' })
  const r2 = L.ok('pm', 'judgment', 'advise', { question: '先修bug还是先做功能', project: '星河' })
  assert.equal(r2.preferred, '先做新功能'); assert.equal(r2.alternative, '先修缺陷')
  assert.ok(r2.counterexamples.some((c) => c.id === a.id && c.failed_tasks === 1))
  assert.ok(r2.flip_conditions.some((f) => /独立任务/.test(f)), JSON.stringify(r2.flip_conditions))
  assert.equal(r2.evidence.find((e) => e.id === b.id).reason, '本人未说明理由', '没说过的理由不记成本人观点')
})

test('判断 一次性例外只管当次，换任务恢复长期选择；撤回后不再主导；过期不用', (t) => {
  const L = lab(t, { grants: GRANTS })
  const a = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: TOPIC, choice: '先修缺陷', task_id: 'p1', project: '星河' })
  const ex = L.ok('owner', 'judgment', 'record', { kind: 'once', task_id: 'urgent-1', topic: TOPIC, choice: '先上支付对接', reason: '（脱敏）本周客户插单' })
  assert.equal(ex.scope, '仅本次任务')
  const inTask = L.ok('pm', 'judgment', 'advise', { topic: TOPIC, project: '星河', task_id: 'urgent-1' })
  assert.equal(inTask.preferred, '先上支付对接'); assert.equal(inTask.mode, 'once_exception'); assert.equal(inTask.exception.long_term, '先修缺陷')
  const next = L.ok('pm', 'judgment', 'advise', { topic: TOPIC, project: '星河', task_id: 'normal-2' })
  assert.equal(next.preferred, '先修缺陷', '例外结束后恢复'); assert.equal(next.exception, null)
  L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: TOPIC, choice: '按客户合同排', task_id: 'p-old', valid_until: '2020-01-01', project: '星河' })
  const exp = L.ok('pm', 'judgment', 'advise', { topic: TOPIC, project: '星河' })
  assert.equal(exp.preferred, '先修缺陷'); assert.ok(exp.skipped.some((x) => x.reason === '已过期'))
  const rv = L.ok('owner', 'judgment', 'feedback', { id: a.id, verdict: 'revise', choice: '缺陷与功能各占一半', reason: '（脱敏）团队扩编了' })
  const after = L.ok('pm', 'judgment', 'advise', { topic: TOPIC, project: '星河' })
  assert.equal(after.preferred, '缺陷与功能各占一半', JSON.stringify(after)); assert.ok(after.skipped.some((x) => x.id === a.id && x.reason === '已撤回'))
  L.ok('owner', 'judgment', 'feedback', { id: rv.id, verdict: 'revoke', reason: '（脱敏）改回逐次决定' })
  const none = L.ok('pm', 'judgment', 'advise', { topic: TOPIC, project: '星河' })
  assert.equal(none.preferred, null, '撤回后不猜旧路径'); assert.equal(none.abstain, 'no_history')
})

test('判断 弱证据拒猜、两条明确要求冲突保留判断、匿名不能记录、判断不是授权', (t) => {
  const L = lab(t, { grants: GRANTS })
  const inf = L.ok('yaoguang', 'judgment', 'record', { kind: 'inferred', topic: '周报格式', choice: '表格', reason: '（脱敏）最近三次都用了表格', task_id: 'wr-1' })
  assert.equal(inf.status, 'candidate'); assert.equal(inf.reason_recorded, false)
  const weak = L.ok('pm', 'judgment', 'advise', { topic: '周报格式' })
  assert.equal(weak.preferred, null); assert.equal(weak.abstain, 'weak_evidence', JSON.stringify(weak)); assert.equal(weak.evidence[0].adoptable, false)
  const stated = L.ok('yaoguang', 'judgment', 'record', { kind: 'stated', confirm: true, topic: '周报格式', choice: '段落', task_id: 'wr-2' })
  assert.equal(stated.status, 'candidate', '非本人自称明确要求也只是候选'); assert.equal(stated.kind, '根据行为推测')
  L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, strength: 'must', topic: '发布窗口', choice: '周二发布', task_id: 'rel-1' })
  L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, strength: 'must', topic: '发布窗口', choice: '周四发布', task_id: 'rel-2' })
  const c = L.ok('pm', 'judgment', 'advise', { topic: '发布窗口' })
  assert.equal(c.preferred, null); assert.equal(c.abstain, 'conflict'); assert.match(c.reason, /周二发布.*周四发布|周四发布.*周二发布/)
  const anon = L.cli(['judgment', 'record', '--args', JSON.stringify({ kind: 'stated', topic: 'x', choice: 'y' })], '')
  assert.equal(anon.code, 2); assert.equal(anon.out.signal, 'permission_denied')
  const fake = L.cli(['judgment', 'record', '--args', JSON.stringify({ kind: 'stated', confirm: true, topic: '发布窗口', choice: '周五发布' })], 'pm')
  assert.equal(fake.out.signal, 'permission_denied', '没有 teach 权限的岗位不能记录')
})

test('判断 跨项目与无权岗位无泄露：内容、id、选择都不出现在输出里，只给计数', (t) => {
  const L = lab(t, { grants: GRANTS })
  const projA = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: TOPIC, choice: '甲方专项优先', project: '甲项目', project_only: true, task_id: 'a-1' })
  const role = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: '报销附件归档', choice: '放到财务共享盘', audience: ['财务'], task_id: 'f-1' })
  const other = L.cli(['judgment', 'advise', '--args', JSON.stringify({ topic: TOPIC, project: '乙项目' })], 'pm')
  assert.equal(other.out.preferred, null); assert.ok(other.out.hidden_count >= 1)
  assert.ok(!other.stdout.includes('甲方专项优先') && !other.stdout.includes(projA.id), other.stdout)
  const dev = L.cli(['judgment', 'advise', '--args', JSON.stringify({ topic: '报销附件归档', project: '星河' })], 'dev')
  assert.equal(dev.out.preferred, null)
  assert.ok(!dev.stdout.includes('财务共享盘') && !dev.stdout.includes(role.id), dev.stdout)
  const denied = L.cli(['judgment', 'advise', '--args', JSON.stringify({ topic: TOPIC, project: '甲项目' })], 'dev')
  assert.equal(denied.out.abstain, 'permission_denied'); assert.ok(!denied.stdout.includes('甲方专项优先'))
  const spoof = L.cli(['judgment', 'advise', '--args', JSON.stringify({ topic: '报销附件归档', asRole: '财务' })], 'dev')
  assert.ok(!spoof.stdout.includes('财务共享盘'), '参数里的岗位名不算授权')
  assert.ok(!L.ok('dev', 'judgment', 'list', { project: '星河' }).some((x) => x.id === role.id))
  assert.equal(L.ok('owner', 'judgment', 'advise', { topic: TOPIC, project: '甲项目' }).preferred, '甲方专项优先', '本人在本项目照常可用')
})

test('判断接入第二阶段：派工计划和简报带判断建议（按接手岗位裁剪），交付仍要独立验收', (t) => {
  const L = lab(t, { mode: 'honest', grants: [['yaoguang', ['--roles', '主助手', '--projects', '星河', '--can', 'assign']], ['dev', ['--roles', '开发', '--projects', '星河']], ['checker', ['--roles', '验收', '--projects', '星河', '--can', 'sign']]] })
  L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: '登录页改版', choice: '沿用现有组件库', aliases: ['登录页改版'], task_id: 'ui-1', project: '星河' })
  L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: '登录页改版', choice: '换新设计系统', audience: ['设计'], task_id: 'ui-2', project: '星河' })
  const r = L.ok('yaoguang', 'delegate', 'delegate', { project: '星河', role: '开发', goal: '完成登录页改版', criteria: ['改版完成并通过全量回归'], checks: ['full'], workspace: L.ws })
  assert.equal(r.status, 'accepted', JSON.stringify(r))
  const plan = JSON.parse(L.events(r.task_id, 'delegated')[0].detail)
  assert.equal(plan.judgment.preferred, '沿用现有组件库', JSON.stringify(plan.judgment))
  assert.ok(!JSON.stringify(plan).includes('换新设计系统'), '受限给设计岗的决策不进开发岗的简报')
  assert.equal(L.events(r.task_id, 'verified').length, 1)
})