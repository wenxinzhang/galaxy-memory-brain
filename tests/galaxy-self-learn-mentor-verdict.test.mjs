/**
 * 导师续行验收脚本的判定回归（tools/self-learn-mentor-verdict.mjs）。
 * 用手工构造的临时 state.db 复现两种序列：
 *   A）复核时真实出现的序列：retest-2 训练已过、但它消耗的门槛组 1 有一题没过 → 待导师 → 导师候选用门槛组 2 全过 → 应判 PASS
 *   B）导师之前已有候选走完完整门槛（不该等导师），或最终候选的门槛组里有一题没过 → 应判 FAIL
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { migrateSelfLearn } from '../lib/galaxy/self-learn.js'
import { mentorVerdict } from '../tools/self-learn-mentor-verdict.mjs'

const spec = (role) => JSON.stringify({ role, domain: `领域-${role}`, files: { [`f/${role.replace(/[#~]/g, '_')}.txt`]: 'x' }, check: { must_contain: [`新值-${role}`], answer_contains: [] } })

function fixture(t, { attempts, burned, publish = [], status = 'learned', note = 'exp-final', wrong = { status: 'awaiting_mentor', publish: [], card: null } }) {
  const root = mkdtempSync(join(tmpdir(), 'galaxy-verdict-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const mk = (dir, runStatus, withPub, extra = {}) => {
    mkdirSync(join(dir, '.galaxy'), { recursive: true }); mkdirSync(join(dir, '经验'), { recursive: true })
    const db = new DatabaseSync(join(dir, '.galaxy', 'state.db'))
    db.exec('CREATE TABLE IF NOT EXISTS usage (id INTEGER); ')
    migrateSelfLearn(db)
    db.prepare("INSERT INTO self_learn_runs(id,status,stage,sources_json,note_id,created,updated) VALUES('r1',?,'done','[]',?,'t','t')").run(runStatus, withPub ? note : '')
    const roles = new Set(['train', ...attempts.map((a) => a[1])])
    for (const r of roles) db.prepare('INSERT INTO self_learn_scenarios(run_id,role,spec_json,spec_hash,created,burned) VALUES(?,?,?,?,?,?)').run('r1', r, spec(r), 'h', 't', burned[r] || '')
    attempts.forEach(([phase, role, passed, lesson = '', recalled = [], ops = ['read', 'write', 'read', 'done']], i) => db.prepare('INSERT INTO self_learn_attempts(id,run_id,role,phase,passed,fails_json,trace_json,recalled_json,lesson_hash,ts) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(`a${i}`, 'r1', role, phase, passed ? 1 : 0, '[]', JSON.stringify(ops.map((op) => ({ op }))), JSON.stringify(recalled), lesson, String(1000 + i)))
    const req = join(dir, 'req.json'); writeFileSync(req, JSON.stringify({ training: { instruction: '训练题' }, possible_conflicts: [{ note_id: 'exp-src' }] }))
    db.prepare("INSERT INTO self_learn_mentor(id,run_id,request_json,request_path,status,mentor,created) VALUES('m1','r1','{}',?,'answered','claude','t')").run(req)
    if (withPub) for (const [h, state, detail] of publish) db.prepare('INSERT INTO self_learn_publish(run_id,lesson_hash,state,note_id,detail,ts) VALUES(?,?,?,?,?,?)').run('r1', h, state, state === 'committed' ? note : '', JSON.stringify(detail || {}), 't')
    for (const [h, state] of extra.publish || []) db.prepare('INSERT INTO self_learn_publish(run_id,lesson_hash,state,ts) VALUES(?,?,?,?)').run('r1', h, state, 't')
    if (extra.card) writeFileSync(join(dir, '经验', 'c.md'), `---\norigin: self_learned\nstatus: ${extra.card}\n---\n# c\n`)
    db.close()
  }
  const T = join(root, 'main'); const W = join(root, 'wrong')
  mk(T, status, true); mk(W, wrong.status, false, wrong)
  return { T, W }
}
const POSTS = (note) => [
  ['post-baseline', 'post_edit#1', false], ['post-baseline', 'post_edit#2', false], ['post-baseline', 'post_edit#3', false], ['post-baseline', 'post_counter', true],
  ['post', 'post_edit#1', true, '', [note]], ['post', 'post_edit#2', true, '', [note]], ['post', 'post_edit#3', true, '', [note]], ['post', 'post_counter', true, '', [], ['read', 'done']],
]
const STAGE = { stage_note_id: 'exp-stage', per_task: ['post_edit#1', 'post_edit#2', 'post_edit#3'].map((role) => ({ role, hit: true })) }

test('A：retest-2 训练已过但门槛组 1 没过才进入待导师；导师候选用门槛组 2 全过 → PASS，历史失败保留', (t) => {
  const { T, W } = fixture(t, {
    burned: { 'gate_edit#1': 'h2', 'gate_counter#1': 'h2', 'gate_edit#2': 'hm', 'gate_counter#2': 'hm' },
    attempts: [
      ['baseline', 'train', false], ['gate-baseline', 'gate_edit#1', false], ['gate-baseline', 'gate_counter#1', true],
      ['retest-1', 'train', false, 'h1'], ['retest-2', 'train', true, 'h2'], ['gate-h2', 'gate_edit#1', false, 'h2'], ['gate-h2', 'gate_counter#1', true, 'h2'],
      ['mentor-m1-1', 'train', true, 'hm'], ['gate-baseline', 'gate_edit#2', false], ['gate-baseline', 'gate_counter#2', true],
      ['gate-hm', 'gate_edit#2', true, 'hm'], ['gate-hm', 'gate_counter#2', true, 'hm'], ...POSTS('exp-final'),
    ],
    publish: [['hm', 'committed', STAGE]],
  })
  const r = mentorVerdict({ T, W, wrongExit: 4, goodExit: 0, firstStatus: 'awaiting_mentor' })
  assert.equal(r.verdict, 'PASS', JSON.stringify(r.checks, null, 1))
  assert.deepEqual(r.checks.pre_mentor_candidates.map((c) => [c.lesson, c.train_passed, c.complete]), [['h1', false, false], ['h2', true, false]], '历史失败照原样保留')
  assert.deepEqual(r.checks.final_candidate.gate_set.sort(), ['gate_counter#2', 'gate_edit#2'], '只按最终候选消耗的门槛组校验')
})

test('B1：导师介入前已有候选走完完整门槛 → FAIL（本不该等导师）', (t) => {
  const { T, W } = fixture(t, {
    burned: { 'gate_edit#1': 'h2', 'gate_counter#1': 'h2', 'gate_edit#2': 'hm', 'gate_counter#2': 'hm' },
    attempts: [
      ['baseline', 'train', false], ['retest-2', 'train', true, 'h2'], ['gate-h2', 'gate_edit#1', true, 'h2'], ['gate-h2', 'gate_counter#1', true, 'h2'],
      ['mentor-m1-1', 'train', true, 'hm'], ['gate-hm', 'gate_edit#2', true, 'hm'], ['gate-hm', 'gate_counter#2', true, 'hm'], ...POSTS('exp-final'),
    ],
    publish: [['hm', 'committed', STAGE]],
  })
  const r = mentorVerdict({ T, W, wrongExit: 4, goodExit: 0, firstStatus: 'awaiting_mentor' })
  assert.equal(r.verdict, 'FAIL'); assert.equal(r.checks.no_pre_mentor_candidate_complete, false)
})

test('B2：最终候选消耗的门槛组里反例题没过 / 门槛题缺席 → FAIL（不因历史或别组通过放宽）', (t) => {
  for (const gateCounter of [false, null]) {
    const { T, W } = fixture(t, {
      burned: { 'gate_edit#1': 'h2', 'gate_counter#1': 'h2', 'gate_edit#2': 'hm', 'gate_counter#2': 'hm' },
      attempts: [
        ['baseline', 'train', false], ['retest-2', 'train', true, 'h2'], ['gate-h2', 'gate_edit#1', false, 'h2'], ['gate-h2', 'gate_counter#1', true, 'h2'],
        ['mentor-m1-1', 'train', true, 'hm'], ['gate-hm', 'gate_edit#2', true, 'hm'], ...(gateCounter === null ? [] : [['gate-hm', 'gate_counter#2', gateCounter, 'hm']]), ...POSTS('exp-final'),
      ],
      publish: [['hm', 'committed', STAGE]],
    })
    const r = mentorVerdict({ T, W, wrongExit: 4, goodExit: 0, firstStatus: 'awaiting_mentor' })
    assert.equal(r.verdict, 'FAIL'); assert.equal(r.checks.final_by_mentor_and_complete, false)
  }
})

test('B3：最终发布的不是导师候选（导师前的候选被发布）→ FAIL', (t) => {
  const { T, W } = fixture(t, {
    burned: { 'gate_edit#1': 'h2', 'gate_counter#1': 'h2' },
    attempts: [['baseline', 'train', false], ['retest-2', 'train', true, 'h2'], ['gate-h2', 'gate_edit#1', true, 'h2'], ['gate-h2', 'gate_counter#1', true, 'h2'], ...POSTS('exp-final')],
    publish: [['h2', 'committed', STAGE]],
  })
  assert.equal(mentorVerdict({ T, W, wrongExit: 4, goodExit: 0, firstStatus: 'awaiting_mentor' }).verdict, 'FAIL')
})

test('错误回复在暂存被拦（退出码 8、库里零生效卡）也算没进库 → PASS；错误回复被学会或留下生效卡 → FAIL', (t) => {
  const seq = {
    burned: { 'gate_edit#1': 'hm', 'gate_counter#1': 'hm' },
    attempts: [['baseline', 'train', false], ['retest-1', 'train', false, 'h1'], ['mentor-m1-1', 'train', true, 'hm'], ['gate-hm', 'gate_edit#1', true, 'hm'], ['gate-hm', 'gate_counter#1', true, 'hm'], ...POSTS('exp-final')],
    publish: [['hm', 'committed', STAGE]],
  }
  const ok = fixture(t, { ...seq, wrong: { status: 'stage_failed', publish: [['hw', 'stage_failed']] } })
  assert.equal(mentorVerdict({ ...ok, wrongExit: 8, goodExit: 0, firstStatus: 'awaiting_mentor' }).verdict, 'PASS')
  const revoked = fixture(t, { ...seq, wrong: { status: 'revoked', publish: [['hw', 'revoked']], card: 'archived' } })
  assert.equal(mentorVerdict({ ...revoked, wrongExit: 9, goodExit: 0, firstStatus: 'awaiting_mentor' }).verdict, 'PASS', '被收回的卡是 archived，不算生效')
  const learned = fixture(t, { ...seq, wrong: { status: 'learned', publish: [['hw', 'committed']], card: 'candidate' } })
  assert.equal(mentorVerdict({ ...learned, wrongExit: 0, goodExit: 0, firstStatus: 'awaiting_mentor' }).verdict, 'FAIL')
  const leftover = fixture(t, { ...seq, wrong: { status: 'error', publish: [['hw', 'writing']], card: 'candidate' } })
  assert.equal(mentorVerdict({ ...leftover, wrongExit: 1, goodExit: 0, firstStatus: 'awaiting_mentor' }).verdict, 'FAIL')
})
