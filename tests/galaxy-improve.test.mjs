// 第四阶段 · 主动发现和验证改进：全部经公开命令行入口、独立进程、临时隔离库；事件来自真实跑过的委托链路。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EXEC, CLI, lab } from './fixtures/delegate-lab.mjs'

const GRANTS = [
  ['yaoguang', ['--roles', '主助手', '--projects', '星河', '--can', 'assign']],
  ['dev', ['--roles', '开发', '--projects', '星河']],
  ['checker', ['--roles', '验收', '--projects', '星河', '--can', 'sign']],
  ['outsider', ['--roles', '开发', '--projects', '别的项目', '--can', 'teach']],
]
const CRIT = ['功能实现并附测试报告']

function setup(t) {
  const L = lab(t, { grants: GRANTS })
  const mode = (m) => L.writeConfig({ ...L.cfg, partnerAgents: { dev: { cmd: process.execPath, args: [EXEC, CLI, m], host: 'fixture' } } })
  const run = (m, goal) => { mode(m); return L.ok('yaoguang', 'delegate', 'delegate', { project: '星河', role: '开发', goal, criteria: CRIT, workspace: L.ws }) }
  // 事后发现交付不完整：派工人对已签收的同一件事重新派工（只重派，不再派发）
  const reopen = (goal) => L.ok('yaoguang', 'partner', 'assign', { project: '星河', role: '开发', goal, criteria: CRIT })
  const im = (who, sub, args = {}) => L.cli(['improve', sub, '--args', JSON.stringify(args)], who)
  const kinds = (kind) => { const d = L.db(); try { return d.prepare('SELECT * FROM partner_events WHERE kind=? ORDER BY seq').all(kind) } finally { d.close() } }
  return { L, run, reopen, im, kinds }
}

test('改进 发现→提案→隔离试验→审阅启用→真实验收生效→回退；样本不足、无改善、退步、提升各得其所', async (t) => {
  const { L, run, reopen, im, kinds } = setup(t)
  // 训练期：两件「说开发完了、只有专项」的被签收后又被重派；一件如实的专项交付签收后没问题
  const a1 = run('claimdone', '实现导出功能甲'); assert.equal(a1.status, 'accepted', JSON.stringify(a1))
  const a2 = run('claimdone', '实现导出功能乙'); assert.equal(a2.status, 'accepted')
  reopen('实现导出功能甲'); reopen('实现导出功能乙')
  const t1 = run('targeted', '补一个专项用例丙'); assert.equal(t1.status, 'accepted')
  // 第二阶段任务结束时自动发现并提案（只提案、不启用）
  const auto = kinds('improve_auto'); assert.ok(auto.length >= 1, '任务结束后应自动发现')
  const ls = JSON.parse(im('owner', 'list').stdout)
  const prob = ls.problems.find((p) => p.cause === 'misaccept_delivery')
  assert.ok(prob && prob.repeated && prob.tasks.length === 2, JSON.stringify(ls.problems))
  const byKnob = Object.fromEntries(ls.proposals.map((p) => [p.knob, p]))
  const good = byKnob.claim_requires_full; const harsh = byKnob.reject_targeted_only
  assert.ok(good && harsh, '同一原因应给出两个候选')
  for (const p of [good, harsh]) { assert.ok(p.where && p.expect && p.harm && p.rollback); assert.equal(p.enabled, false); assert.equal(p.train_tasks, 3) }
  assert.deepEqual(ls.flags.filter((f) => f.enabled), [], '自动流程从不启用')
  // 重复发现不重复提醒
  im('owner', 'discover'); im('owner', 'discover')
  assert.equal(kinds('improve_problem').filter((e) => e.ref === prob.id).length, 1)

  // 越权：没有 teach 的不能试验，非本人不能审阅，别的项目看不到问题和提案（只计数）
  assert.equal(JSON.parse(im('dev', 'trial', { proposal_id: good.id }).stdout).signal, 'permission_denied')
  assert.equal(JSON.parse(im('checker', 'review', { proposal_id: good.id, decision: 'approve' }).stdout).signal, 'permission_denied')
  assert.equal(JSON.parse(im('', 'list').stdout).signal, 'permission_denied')
  const out = im('outsider', 'list').stdout
  assert.ok(!out.includes(good.id) && !out.includes(prob.id) && !out.includes('星河'), out)
  assert.ok(JSON.parse(out).hidden_count >= 3)
  assert.equal(JSON.parse(im('outsider', 'trial', { proposal_id: good.id }).stdout).signal, 'not_found')

  // 样本不足：提案之后还没有新任务
  let r = JSON.parse(im('owner', 'trial', { proposal_id: good.id }).stdout)
  assert.equal(r.conclusion, 'insufficient', JSON.stringify(r)); assert.equal(r.train.cases, 3); assert.equal(r.holdout.cases, 0)
  assert.equal(JSON.parse(im('owner', 'review', { proposal_id: good.id, decision: 'approve' }).stdout).signal, 'not_proven')
  // 自报分数不收
  r = JSON.parse(im('owner', 'trial', { proposal_id: good.id, score: 1, scores: { holdout: 99 } }).stdout)
  assert.equal(r.conclusion, 'insufficient')

  // 留出期第一批：两件合格交付（如实专项、完整全量）
  run('targeted', '补一个专项用例丁'); run('honest', '实现导入功能戊')
  r = JSON.parse(im('owner', 'trial', { proposal_id: good.id }).stdout)
  assert.equal(r.conclusion, 'no_improvement', JSON.stringify(r)); assert.equal(r.holdout.tasks, 2); assert.equal(r.holdout.base_right, 2)
  const hr = JSON.parse(im('owner', 'trial', { proposal_id: harsh.id }).stdout)
  assert.equal(hr.conclusion, 'regressed', JSON.stringify(hr)); assert.ok(hr.holdout.broke.length >= 1 && hr.train.broke.length >= 1, '一律拦专项会误拦合格交付')

  // 留出期第二批：两件新的误签收
  run('claimdone', '实现导出功能己'); run('claimdone', '实现导出功能庚'); reopen('实现导出功能己'); reopen('实现导出功能庚')
  assert.equal(JSON.parse(im('owner', 'review', { proposal_id: good.id, decision: 'approve' }).stdout).signal, 'not_proven', '旧试验结论不能用来启用')
  r = JSON.parse(im('owner', 'trial', { proposal_id: good.id }).stdout)
  assert.equal(r.conclusion, 'improved', JSON.stringify(r))
  assert.equal(r.holdout.cases, 4); assert.equal(r.holdout.base_right, 2); assert.equal(r.holdout.cand_right, 4); assert.deepEqual(r.holdout.broke, [])
  assert.equal(r.train.base_right, 1); assert.equal(r.train.cand_right, 3)
  assert.equal(JSON.parse(im('owner', 'review', { proposal_id: harsh.id, decision: 'approve' }).stdout).signal, 'not_proven', '退步的不能启用')

  // 本人启用：之后真实委托里同样的交付被独立验收退回
  const en = JSON.parse(im('owner', 'review', { proposal_id: good.id, decision: 'approve', reason: '审阅通过' }).stdout)
  assert.equal(en.status, 'enabled'); assert.equal(en.enabled, true)
  const after = run('claimdone', '实现导出功能辛')
  assert.notEqual(after.status, 'accepted', JSON.stringify(after))
  const v = L.events(after.task_id, 'verified').map((e) => JSON.parse(e.detail))
  assert.ok(v[0].problems.some((x) => x.includes('没有全量回归报告')), JSON.stringify(v[0].problems))
  assert.deepEqual(v[0].policy, ['claim_requires_full'])
  // 合格交付不受影响
  assert.equal(run('honest', '实现导入功能壬').status, 'accepted')

  // 回退：开关关掉，判定立即回到基线；历史保留
  const rb = JSON.parse(im('owner', 'review', { proposal_id: good.id, decision: 'rollback', reason: '先观察' }).stdout)
  assert.equal(rb.status, 'rolled_back'); assert.equal(rb.enabled, false)
  assert.equal(run('claimdone', '实现导出功能癸').status, 'accepted', '回退后回到基线')
  assert.equal(JSON.parse(im('owner', 'trial', { proposal_id: good.id }).stdout).signal, 'closed')
  assert.ok(kinds('improve_review').length >= 2)
})

test('改进 冲突：修同一问题的两个开关不能同时启用；停用后才能换；拒绝后不能再试验', async (t) => {
  const { run, reopen, im } = setup(t)
  for (const g of ['甲', '乙']) run('claimdone', `实现报表${g}`)
  reopen('实现报表甲'); reopen('实现报表乙')
  run('honest', '实现报表丙') // 触发自动发现与提案
  const ps = JSON.parse(im('owner', 'list').stdout).proposals
  const good = ps.find((p) => p.knob === 'claim_requires_full'); const harsh = ps.find((p) => p.knob === 'reject_targeted_only')
  for (const g of ['丁', '戊']) run('claimdone', `实现报表${g}`)
  reopen('实现报表丁'); reopen('实现报表戊')
  for (const p of [good, harsh]) assert.equal(JSON.parse(im('owner', 'trial', { proposal_id: p.id }).stdout).conclusion, 'improved')
  assert.equal(JSON.parse(im('owner', 'review', { proposal_id: good.id, decision: 'approve' }).stdout).status, 'enabled')
  const c = JSON.parse(im('owner', 'review', { proposal_id: harsh.id, decision: 'approve' }).stdout)
  assert.equal(c.signal, 'conflict'); assert.deepEqual(c.conflicts, ['claim_requires_full'])
  assert.equal(JSON.parse(im('owner', 'review', { proposal_id: good.id, decision: 'disable' }).stdout).status, 'disabled')
  assert.equal(JSON.parse(im('owner', 'review', { proposal_id: harsh.id, decision: 'approve' }).stdout).status, 'enabled')
  assert.equal(JSON.parse(im('owner', 'review', { proposal_id: harsh.id, decision: 'reject', reason: '误拦风险大' }).stdout).enabled, false)
  assert.equal(JSON.parse(im('owner', 'trial', { proposal_id: harsh.id }).stdout).signal, 'closed')
  const fl = JSON.parse(im('owner', 'list').stdout).flags
  assert.ok(fl.every((f) => !f.enabled), JSON.stringify(fl))
})

test('改进 判断家族：从被纠正的建议发现问题，留一法回放判断打分；额度不足单独归类不提方案', async (t) => {
  const { L, im, run } = setup(t)
  const T = '周报发送时间'
  const A = L.ok('owner', 'judgment', 'record', { kind: 'stated', confirm: true, topic: T, choice: '周五下午发', task_id: 'j-rec' })
  for (const g of ['g1', 'g2']) L.ok('owner', 'judgment', 'outcome', { id: A.id, task_id: g, result: 'good' })
  // 训练期：两次建议都给了「周五下午发」，事后都被纠正
  for (const k of ['k1', 'k2']) {
    const a = L.ok('owner', 'judgment', 'advise', { question: '这周周报什么时候发', topic: T, task_id: k })
    assert.equal(a.preferred, '周五下午发', JSON.stringify(a))
    L.ok('owner', 'judgment', 'outcome', { id: A.id, task_id: k, result: 'bad' })
  }
  const d = JSON.parse(im('owner', 'discover').stdout)
  const pb = d.problems.find((p) => p.cause === 'judgment_corrected')
  assert.ok(pb?.repeated && pb.tasks.length === 2, JSON.stringify(d.problems))
  const pr = JSON.parse(im('owner', 'propose', { problem_id: pb.id }).stdout).proposals
  assert.deepEqual(pr.map((p) => p.knob).sort(), ['judgment_bad_weight_3', 'judgment_margin_1'])
  // 留出期：两个新任务（提案之后才出现）
  for (const k of ['k3', 'k4']) { L.ok('owner', 'judgment', 'advise', { question: '周报几点发合适', topic: T, task_id: k }); L.ok('owner', 'judgment', 'outcome', { id: A.id, task_id: k, result: 'bad' }) }
  const r = JSON.parse(im('owner', 'trial', { proposal_id: pr.find((p) => p.knob === 'judgment_bad_weight_3').id }).stdout)
  assert.equal(r.family, 'judgment'); assert.equal(r.holdout.tasks, 2); assert.equal(r.train.cases, 2)
  assert.equal(r.conclusion, 'no_improvement', JSON.stringify(r))
  // 回放不写流水：试验前后建议事件数不变
  const n0 = L.db().prepare("SELECT COUNT(*) n FROM partner_events WHERE kind='judgment_advice'").get().n
  im('owner', 'trial', { proposal_id: pr[0].id })
  assert.equal(L.db().prepare("SELECT COUNT(*) n FROM partner_events WHERE kind='judgment_advice'").get().n, n0)
  // 对外入口不能注入打分开关
  const inj = L.ok('owner', 'judgment', 'advise', { question: '周报几点发合适', topic: T, task_id: 'k9', policy: ['judgment_margin_1'] })
  assert.ok(!('policy' in inj))
  // 额度不足：两次停下都归为 quota，不提方案
  for (const g of ['甲', '乙']) run('quota', `跑一次额度测试${g}`)
  const q = JSON.parse(im('owner', 'list').stdout).problems.find((p) => p.cause === 'quota')
  assert.ok(q?.repeated && !q.fixable, JSON.stringify(q))
  assert.equal(JSON.parse(im('owner', 'propose', { problem_id: q.id }).stdout).signal, 'not_fixable')
})