// 第二、三、四阶段跨阶段集成：软件交付、项目管理、报销归档三条链路，全部从对外命令行入口串起，
// 每次调用独立进程、临时隔离库；产物和持久记录独立核对（读状态库与文件系统，不信回执自述）。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CLI, EXEC, lab } from './fixtures/delegate-lab.mjs'

const J = (r) => JSON.parse(r.stdout)
const helpers = (L) => ({
  im: (who, sub, args = {}) => J(L.cli(['improve', sub, '--args', JSON.stringify(args)], who)),
  kinds: (kind) => { const d = L.db(); try { return d.prepare('SELECT * FROM partner_events WHERE kind=? ORDER BY seq').all(kind) } finally { d.close() } },
  setMode: (who, m) => L.writeConfig({ ...L.cfg, partnerAgents: { ...L.cfg.partnerAgents, [who]: { cmd: process.execPath, args: [EXEC, CLI, m], host: 'fixture' } } }),
})

test('跨阶段 软件交付：专项冒充全量被退回、解释已过与未测；判断进简报；误签收被发现、试验、启用后拦住，合格交付不误拦，可回退', (t) => {
  const L = lab(t)
  const { im, kinds, setMode } = helpers(L)
  const CR = ['功能实现并附测试报告']
  const run = (m, goal, extra = {}) => { setMode('dev', m); return L.ok('yaoguang', 'delegate', 'delegate', { project: '星河', role: '开发', goal, criteria: CR, workspace: L.ws, ...extra }) }
  const reopen = (goal) => L.ok('yaoguang', 'partner', 'assign', { project: '星河', role: '开发', goal, criteria: CR })

  // 第二阶段：要求全量且不少测时，专项冒充全量、全量少测各退回一轮，第三轮合格才签收
  const strict = run('learner', '实现导出模块', { checks: ['full', 'no_shrink'], baseline_tests: 534 })
  assert.equal(strict.status, 'accepted', JSON.stringify(strict)); assert.equal(strict.rounds, 2)
  const vs = L.events(strict.task_id, 'verified').map((e) => JSON.parse(e.detail))
  assert.equal(vs.length, 3); assert.ok(!vs[0].ok && !vs[1].ok && vs[2].ok)
  // 第三阶段解释：第一轮只有专项，明确全量未测试、不能提前报完成
  assert.deepEqual(vs[0].explain.untested, ['全量回归']); assert.match(vs[0].explain.note, /不能提前报完成/)
  assert.ok(vs[0].explain.passed.some((x) => x.startsWith('targeted')))
  assert.equal(vs[2].explain.untested.length, 0)
  // 同一件事再委托：不重复派工、不重复通知
  const again = run('learner', '实现导出模块', { checks: ['full', 'no_shrink'], baseline_tests: 534 })
  assert.equal(again.status, 'accepted'); assert.equal(L.events(strict.task_id, 'dispatched').length, 3)
  assert.equal(kinds('reported').filter((e) => e.task_id === strict.task_id).length, 1)

  // 第三阶段：本人明确的交付判断进入派工简报，但仍要独立验收
  L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: '交付时机', choice: '全量回归通过后才报完成', aliases: ['导入模块'], task_id: 'd-1', project: '星河' })
  const withJ = run('honest', '实现导入模块')
  const plan = JSON.parse(L.events(withJ.task_id, 'delegated')[0].detail)
  assert.equal(plan.judgment.preferred, '全量回归通过后才报完成', JSON.stringify(plan.judgment))
  assert.equal(L.events(withJ.task_id, 'verified').length, 1, '判断不能代替验收')

  // 第四阶段：两次「说开发完了、只有专项」被签收后又被重派 → 发现、提案（只提案不启用）
  run('claimdone', '实现报表甲'); run('claimdone', '实现报表乙'); reopen('实现报表甲'); reopen('实现报表乙')
  run('targeted', '补专项用例丙') // 任务结束触发自动发现
  const ls = im('owner', 'list')
  const pb = ls.problems.find((p) => p.cause === 'misaccept_delivery'); assert.ok(pb?.repeated, JSON.stringify(ls.problems))
  const good = ls.proposals.find((p) => p.knob === 'claim_requires_full'); assert.ok(good && !good.enabled)
  // 留出：提案之后的新任务，含合格交付与新的误签收
  run('targeted', '补专项用例丁'); run('claimdone', '实现报表戊'); run('claimdone', '实现报表己'); reopen('实现报表戊'); reopen('实现报表己')
  const tr = im('owner', 'trial', { proposal_id: good.id })
  assert.equal(tr.conclusion, 'improved', JSON.stringify(tr)); assert.deepEqual(tr.holdout.broke, [])
  assert.ok(tr.holdout.cand_right > tr.holdout.base_right)
  assert.equal(im('owner', 'review', { proposal_id: good.id, decision: 'approve' }).status, 'enabled')
  // 启用后：同类交付被拦，合格交付照常签收（不误拦）
  const blocked = run('claimdone', '实现报表庚'); assert.notEqual(blocked.status, 'accepted', JSON.stringify(blocked))
  assert.equal(run('targeted', '补专项用例辛').status, 'accepted', '如实说明的专项交付不误拦')
  assert.equal(run('honest', '实现报表壬').status, 'accepted')
  // 回退：回到基线
  assert.equal(im('owner', 'review', { proposal_id: good.id, decision: 'rollback' }).status, 'rolled_back')
  assert.equal(run('claimdone', '实现报表癸').status, 'accepted')
})
test('跨阶段 项目管理：按里程碑派给项目管理岗，失败交还原岗位返工；长期优先级与本次插单分开，换项目重新判断；用未见过的任务验证改进能减少重复纠正', (t) => {
  const L = lab(t, { agents: { pm: { cmd: process.execPath, args: [EXEC, CLI, 'stubborn'], host: 'fixture' } }, grants: [
    ['yaoguang', ['--roles', '主助手', '--projects', '*', '--can', 'assign']], ['pm', ['--roles', '项目管理', '--projects', '*']],
    ['checker', ['--roles', '验收', '--projects', '*', '--can', 'sign']], ['guest', ['--roles', '访客', '--projects', '乙项目']]] })
  const { im, setMode } = helpers(L)
  // 第二阶段：里程碑排期派给项目管理岗；每轮都有失败 → 退回原岗位返工两轮后停下，不换人、不签收
  const fail = L.ok('yaoguang', 'delegate', 'delegate', { project: '甲项目', role: '项目管理', goal: '按 M2 里程碑和资源调整重排分工', criteria: ['分工表并附全量回归'], checks: ['full'], workspace: L.ws })
  assert.equal(fail.signal, 'rework_limit', JSON.stringify(fail))
  const plan = JSON.parse(L.events(fail.task_id, 'delegated')[0].detail)
  assert.equal(plan.executor, 'pm'); assert.equal(L.events(fail.task_id, 'dispatched').length, 3); assert.equal(L.events(fail.task_id, 'accepted').length, 0)
  setMode('pm', 'honest')
  assert.equal(L.ok('yaoguang', 'delegate', 'delegate', { project: '甲项目', role: '项目管理', goal: '按 M3 里程碑排期', criteria: ['排期表并附全量回归'], checks: ['full'], workspace: L.ws }).status, 'accepted')

  // 第三阶段：长期优先级 vs 本次插单；换项目重新判断
  const T = '迭代排期优先级'
  const A = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: T, choice: '先排缺陷修复', project: '甲项目', project_only: true, task_id: 'pm-0', reason: '线上缺陷影响客户' })
  const B = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: T, choice: '先排新功能', project: '甲项目', project_only: true, task_id: 'pm-00' })
  for (let i = 1; i <= 9; i++) L.ok('owner', 'judgment', 'outcome', { id: A.id, task_id: `g${i}`, result: 'good' })
  L.ok('owner', 'judgment', 'feedback', { verdict: 'once', task_id: 'pm-ins', topic: T, choice: '先做支付对接插单', project: '甲项目', reason: '本周客户上线' })
  const ins = L.ok('pm', 'judgment', 'advise', { question: '这周排期先排什么', topic: T, project: '甲项目', task_id: 'pm-ins' })
  assert.equal(ins.mode, 'once_exception'); assert.equal(ins.preferred, '先做支付对接插单'); assert.equal(ins.exception.long_term, '先排缺陷修复')
  const next = L.ok('pm', 'judgment', 'advise', { question: '下周排期先排什么', topic: T, project: '甲项目', task_id: 'pm-next' })
  assert.equal(next.preferred, '先排缺陷修复', '插单只管当次'); assert.equal(next.mode, 'history')
  const other = L.ok('pm', 'judgment', 'advise', { question: '这周排期先排什么', topic: T, project: '乙项目', task_id: 'pm-b' })
  assert.equal(other.preferred, null); assert.equal(other.abstain, 'no_history', '换项目不沿用甲项目的判断')
  const g = L.ok('guest', 'judgment', 'advise', { question: '排期', topic: T, project: '甲项目' })
  assert.equal(g.abstain, 'permission_denied'); assert.ok(!JSON.stringify(g).includes('缺陷修复'))

  // 第四阶段：同一建议被反复纠正 → 发现、提案；训练 2 个任务，留出 2 个提案后才出现的新任务
  const correct = (k) => {
    L.ok('pm', 'judgment', 'advise', { question: '本轮排期先排什么', topic: T, project: '甲项目', task_id: k })
    L.ok('owner', 'judgment', 'outcome', { id: A.id, task_id: k, result: 'bad' }); L.ok('owner', 'judgment', 'outcome', { id: B.id, task_id: k, result: 'good' })
  }
  correct('k1'); correct('k2')
  const pb = im('owner', 'discover').problems.find((p) => p.cause === 'judgment_corrected')
  assert.ok(pb?.repeated && pb.project === '甲项目', JSON.stringify(pb))
  const props = im('owner', 'propose', { problem_id: pb.id }).proposals
  const w3 = props.find((p) => p.knob === 'judgment_bad_weight_3'); const m1 = props.find((p) => p.knob === 'judgment_margin_1')
  correct('k3'); correct('k4')
  const r = im('owner', 'trial', { proposal_id: w3.id })
  assert.equal(r.conclusion, 'improved', JSON.stringify(r))
  assert.equal(r.holdout.tasks, 2); assert.equal(r.holdout.base_right, 0); assert.equal(r.holdout.cand_right, 2); assert.deepEqual(r.holdout.broke, [])
  assert.equal(im('owner', 'trial', { proposal_id: m1.id }).conclusion, 'no_improvement', '放宽平局线修不了这个问题')
  assert.equal(im('pm', 'review', { proposal_id: w3.id, decision: 'approve' }).signal, 'permission_denied')
  assert.equal(im('owner', 'review', { proposal_id: w3.id, decision: 'approve' }).status, 'enabled')
  assert.equal(im('owner', 'review', { proposal_id: w3.id, decision: 'rollback' }).enabled, false)
})

function reimburse(t) {
  const L = lab(t, {
    agents: { clerk: { cmd: process.execPath, args: [EXEC, CLI, 'archive'], host: 'fixture' } },
    grants: [['yaoguang', ['--roles', '主助手', '--projects', '报销', '--can', 'assign']], ['clerk', ['--roles', '报销岗', '--projects', '报销']],
      ['dev', ['--roles', '开发', '--projects', '星河']], ['checker', ['--roles', '验收', '--projects', '报销', '--can', 'sign']]] })
  const inbox = join(L.ws, 'inbox'); mkdirSync(inbox, { recursive: true })
  const att = (name) => { const p = join(inbox, name); writeFileSync(p, `%PDF 脱敏样例 ${name}\n`); return p }
  return { L, att }
}

test('跨阶段 报销归档：按日期目录归档并凭实物签收；换目录用新版、撤回不猜旧路径、其他岗位不可见；遗漏被发现并验证改进，不重存不越权', (t) => {
  const { L, att } = reimburse(t)
  const { im, kinds, setMode } = helpers(L)
  const d1 = join(L.ws, 'desk', '报销 2026-12-14'); const d2 = join(L.ws, 'desk2', '报销 2026-12-15')
  const job = (goal) => ({ project: '报销', role: '报销岗', goal, criteria: ['附件已归档到约定目录'], workspace: L.ws })
  const teach = (dir) => L.ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: '报销', project_only: true, audience: ['报销岗'],
    statement: `报销附件按收件日期归档，归档目录：${dir} 。`, quote: '（脱敏）报销附件按日期放', aliases: ['报账'] })

  // 第二阶段：授权岗归档，实物在约定目录才签收
  const r1 = teach(d1)
  const a = L.ok('yaoguang', 'delegate', 'delegate', job(`归档发票，附件：${att('inv-01.pdf')}`))
  assert.equal(a.status, 'accepted', JSON.stringify(a)); assert.ok(existsSync(join(d1, 'inv-01.pdf')))
  // 第三阶段：目录判断换版后用新版，撤回后不猜旧路径，开发岗看不到
  const j1 = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: '报销归档目录', choice: d1, project: '报销', project_only: true, audience: ['报销岗'], task_id: 'r-1' })
  const j2 = L.ok('owner', 'judgment', 'feedback', { verdict: 'revise', id: j1.id, choice: d2, task_id: 'r-2', audience: ['报销岗'], reason: '换到新目录' })
  assert.equal(L.ok('clerk', 'judgment', 'advise', { question: '报账附件放哪', topic: '报销归档目录', project: '报销' }).preferred, d2)
  const dv = L.cli(['judgment', 'advise', '--args', JSON.stringify({ question: '报账附件放哪', topic: '报销归档目录' })], 'dev').stdout
  assert.ok(!dv.includes(d1) && !dv.includes(d2), dv)
  L.ok('owner', 'judgment', 'feedback', { verdict: 'revoke', id: j2.id, reason: '目录另定' })
  const gone = L.ok('clerk', 'judgment', 'advise', { question: '报账附件放哪', topic: '报销归档目录', project: '报销' })
  assert.equal(gone.preferred, null); assert.ok(!JSON.stringify(gone.evidence).includes(d1), '撤回后不回退到旧路径')
  // 换目录约定：旧约定撤销后执行者用新目录
  L.ok('owner', 'partner', 'correct', { id: r1.id, action: 'archive', reason: '换到新目录' }); teach(d2)
  assert.equal(L.ok('yaoguang', 'delegate', 'delegate', job(`归档发票，附件：${att('inv-02.pdf')}`)).status, 'accepted')
  assert.ok(existsSync(join(d2, 'inv-02.pdf')) && !existsSync(join(d1, 'inv-02.pdf')))

  // 第四阶段：两件多附件只归档了一张就被签收，事后重派 → 遗漏问题
  const two = (n) => job(`归档报销单 ${n}，附件：${att(`${n}-a.pdf`)} 附件：${att(`${n}-b.pdf`)}`)
  const reopen = (j) => L.ok('yaoguang', 'partner', 'assign', { project: j.project, role: j.role, goal: j.goal, criteria: j.criteria })
  const o1 = two('m1'); const o2 = two('m2')
  for (const j of [o1, o2]) assert.equal(L.ok('yaoguang', 'delegate', 'delegate', j).status, 'accepted', '基线放过了遗漏')
  reopen(o1); reopen(o2)
  setMode('clerk', 'archive-all'); L.ok('yaoguang', 'delegate', 'delegate', two('m3'))
  const pb = im('owner', 'list').problems.find((p) => p.cause === 'misaccept_omission')
  assert.ok(pb?.repeated, JSON.stringify(im('owner', 'list').problems))
  const pr = im('owner', 'list').proposals.find((p) => p.knob === 'require_all_attachments'); assert.ok(pr)
  // 越权：开发岗不能试验，看不到报销的问题与提案
  assert.equal(im('dev', 'trial', { proposal_id: pr.id }).signal, 'permission_denied')
  const dl = JSON.stringify(im('dev', 'list')); assert.ok(!dl.includes(pr.id) && !dl.includes('报销'), dl)
  // 留出：提案后的新任务
  L.ok('yaoguang', 'delegate', 'delegate', two('m4'))
  setMode('clerk', 'archive'); const o5 = two('m5'); const o6 = two('m6')
  L.ok('yaoguang', 'delegate', 'delegate', o5); L.ok('yaoguang', 'delegate', 'delegate', o6); reopen(o5); reopen(o6)
  const tr = im('owner', 'trial', { proposal_id: pr.id })
  assert.equal(tr.conclusion, 'improved', JSON.stringify(tr)); assert.deepEqual(tr.holdout.broke, []); assert.equal(tr.holdout.cand_right, tr.holdout.cases)
  assert.equal(im('owner', 'review', { proposal_id: pr.id, decision: 'approve' }).status, 'enabled')
  // 启用后：遗漏被退回；完整归档照常签收；同一件事再委托不重存、不重派
  const miss = L.ok('yaoguang', 'delegate', 'delegate', two('m7')); assert.notEqual(miss.status, 'accepted')
  assert.ok(L.events(miss.task_id, 'verified').some((e) => JSON.parse(e.detail).problems.some((x) => x.includes('m7-b.pdf'))))
  setMode('clerk', 'archive-all')
  const full = L.ok('yaoguang', 'delegate', 'delegate', two('m8')); assert.equal(full.status, 'accepted')
  const before = readdirSync(d2).length; const disp = L.events(full.task_id, 'dispatched').length
  assert.equal(L.ok('yaoguang', 'delegate', 'delegate', two('m8')).status, 'accepted')
  assert.equal(readdirSync(d2).length, before); assert.equal(L.events(full.task_id, 'dispatched').length, disp)
  assert.equal(kinds('reported').filter((e) => e.task_id === full.task_id).length, 1)
  assert.equal(im('owner', 'review', { proposal_id: pr.id, decision: 'rollback' }).status, 'rolled_back')
})