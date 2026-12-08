/**
 * 导师续行验收的判定（与 self-learn 代码分开，只读临时库的 state.db 与卡片文件）。
 * 由 tools/self-learn-mentor-acceptance.sh 调用，也被 tests/galaxy-self-learn-mentor-verdict.test.mjs 直接测。
 *
 * 判定口径：
 * - 等导师：第 1 步结束时运行确实处于 awaiting_mentor，并且导师介入之前的每一条候选都没有走完完整门槛
 *   （训练复测没过，或训练过了但它消耗的那组门槛有一题没过）。历史失败照原样列在 pre_mentor_candidates 里。
 * - 导师复测：以最终发布的候选（self_learn_publish 里 committed 的 lesson_hash）为准，
 *   它的训练复测轮次必须是 mentor-* 阶段，并且它消耗的那组门槛（scenarios.burned = 该哈希）里每一题都在 gate-<哈希> 阶段通过。
 * - 错误回复：不要求停在哪一关，要求进不了库（没学会、没有已提交发布、没有生效的自学习卡）。
 */
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, readdirSync } from 'node:fs'

export function mentorVerdict({ T, W, wrongExit, goodExit, firstStatus }) {
  const db = new DatabaseSync(T + '/.galaxy/state.db', { readOnly: true })
  const att = db.prepare('SELECT phase,role,passed,lesson_hash,recalled_json,trace_json FROM self_learn_attempts ORDER BY ts').all()
    .map((a) => ({ phase: a.phase, role: a.role, passed: !!a.passed, lesson: a.lesson_hash, recalled: JSON.parse(a.recalled_json), ops: JSON.parse(a.trace_json).map((s) => s.op).join('>') }))
  const scen = db.prepare('SELECT role,spec_json,burned FROM self_learn_scenarios').all()
  const hold = scen.filter((r) => r.role !== 'train').flatMap((r) => { const s = JSON.parse(r.spec_json); return [s.domain, ...Object.keys(s.files), ...s.check.must_contain, ...s.check.answer_contains] }).filter((x) => x && x.length >= 2)
  const mentor = db.prepare('SELECT id,status,mentor,request_path FROM self_learn_mentor ORDER BY created').all().map((m) => {
    const t = readFileSync(m.request_path, 'utf8')
    return { id: m.id, status: m.status, mentor: m.mentor, holdout_leaked: hold.filter((h) => t.includes(h)).length, home_leaked: t.includes(process.env.HOME), possible_conflicts: (JSON.parse(t).possible_conflicts || []).map((c) => c.note_id) }
  })
  const run = db.prepare('SELECT id,status,note_id FROM self_learn_runs').get()
  const pub = db.prepare('SELECT lesson_hash,state,note_id,detail FROM self_learn_publish').all()
  const committed = pub.find((p) => p.state === 'committed')
  const det = (() => { try { return JSON.parse(committed?.detail || '{}') } catch { return {} } })()
  // 每条候选：训练复测那轮 + 它消耗的门槛组
  const candidates = [...new Set(att.filter((a) => a.role === 'train' && a.lesson).map((a) => a.lesson))].map((h) => {
    const train = att.find((a) => a.role === 'train' && a.lesson === h)
    const burned = scen.filter((r) => r.burned === h).map((r) => r.role)
    const gate = burned.map((role) => att.find((a) => a.role === role && a.phase === `gate-${h}`) || { role, passed: false, missing: true })
    return { lesson: h, train_phase: train.phase, by_mentor: /^mentor-/.test(train.phase), train_passed: train.passed, gate_set: burned, gate: gate.map((x) => ({ role: x.role, passed: x.passed, ...(x.missing && { missing: true }) })),
      complete: train.passed && burned.length >= 2 && gate.every((x) => x.passed) }
  })
  const pre = candidates.filter((c) => !c.by_mentor)
  const final = committed ? candidates.find((c) => c.lesson === committed.lesson_hash) : null
  const edits = ['post_edit#1', 'post_edit#2', 'post_edit#3']
  const post = (r) => att.find((a) => a.role === r && a.phase === 'post')
  const base = (r) => att.find((a) => a.role === r && a.phase === 'post-baseline')
  const exposure = db.prepare('SELECT role,consumer,COUNT(*) n FROM self_learn_exposure GROUP BY 1,2').all()
  const wdb = new DatabaseSync(W + '/.galaxy/state.db', { readOnly: true })
  const c = {
    first_status: firstStatus,
    wrong_reply_exit: Number(wrongExit), wrong_reply_status: wdb.prepare('SELECT status FROM self_learn_runs').get().status,
    wrong_reply_publish_rows: wdb.prepare('SELECT COUNT(*) n FROM self_learn_publish').get().n,
    wrong_reply_committed: wdb.prepare("SELECT COUNT(*) n FROM self_learn_publish WHERE state IN ('committed','writing')").get().n,
    wrong_reply_cards: readdirSync(W + '/经验').filter((f) => { const t = readFileSync(W + '/经验/' + f, 'utf8'); return t.includes('origin: self_learned') && !/^status: archived$/m.test(t) }).length,
    good_reply_exit: Number(goodExit), run_status: run.status, formal_note_id: run.note_id || null, stage_note_id: det.stage_note_id || null,
    pre_mentor_candidates: pre, no_pre_mentor_candidate_complete: pre.every((x) => !x.complete),
    final_candidate: final, final_by_mentor_and_complete: !!final && final.by_mentor && final.complete,
    unseen_baseline_failed: edits.every((r) => base(r) && !base(r).passed), unseen_after_passed: edits.every((r) => post(r)?.passed),
    stage_hits: (det.per_task || []).filter((x) => x.role.startsWith('post_edit')).map((x) => x.hit),
    formal_hits: edits.map((r) => !!run.note_id && !!post(r)?.recalled.includes(run.note_id)),
    counter_zero_write: !!post('post_counter') && !post('post_counter').ops.includes('write'),
    holdout_exposed: exposure.filter((e) => e.role !== 'train').length, mentor_requests: mentor,
  }
  const ok = c.first_status === 'awaiting_mentor' && c.no_pre_mentor_candidate_complete
    // 错误回复的要求是「进不了库」：在复测、门槛、暂存、正式复测任何一关被拦都算（退出码 4 待导师 / 5 挡下 / 8 暂存失败 / 9 收回），
    // 只要没学会、没有已提交的发布、库里没有生效的自学习卡
    && [4, 5, 8, 9].includes(c.wrong_reply_exit) && c.wrong_reply_status !== 'learned' && c.wrong_reply_committed === 0 && c.wrong_reply_cards === 0
    && c.good_reply_exit === 0 && c.run_status === 'learned' && c.final_by_mentor_and_complete
    && c.unseen_baseline_failed && c.unseen_after_passed && c.stage_hits.length === 3 && c.stage_hits.every(Boolean) && c.formal_hits.every(Boolean)
    && c.counter_zero_write && c.holdout_exposed === 0 && mentor.length > 0 && mentor.every((m) => m.holdout_leaked === 0 && !m.home_leaked)
  return { verdict: ok ? 'PASS' : 'FAIL', checks: c, attempts: att, publish: pub.map((p) => ({ state: p.state, lesson: p.lesson_hash, note_id: p.note_id })), exposure }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const [T, W, out, wrongExit, goodExit, firstStatus] = process.argv.slice(2)
  const res = mentorVerdict({ T, W, wrongExit, goodExit, firstStatus })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(out, JSON.stringify(res, null, 2).split(process.env.HOME).join('~'))
  const c = res.checks
  console.log(JSON.stringify({ verdict: res.verdict, checks: { ...c, pre_mentor_candidates: c.pre_mentor_candidates.map((x) => `${x.lesson}:${x.train_phase}:${x.complete ? '完整' : '未完整'}`), final_candidate: c.final_candidate && `${c.final_candidate.lesson}:${c.final_candidate.train_phase}:${c.final_candidate.gate_set.join('+')}`, mentor_requests: c.mentor_requests.map((m) => `${m.id}:${m.status}:冲突线索${m.possible_conflicts.length}`) } }, null, 1).split(process.env.HOME).join('~'))
  process.exit(res.verdict === 'PASS' ? 0 : 1)
}
