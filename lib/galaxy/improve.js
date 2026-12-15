/**
 * 第四阶段 · 主动发现和验证改进：从已授权的派工与判断流水里找反复出现的问题，提出可逆改动，在隔离回放里
 * 真正跑原方案与候选方案，用提案之后才出现的新任务独立检验，再交本人审阅启用、拒绝、停用或回退。
 *
 * 不另建权威库：事件仍读写 partner_events，权限仍查 partner-grants.json；候选改动只能是 accept-policy.js
 * 登记表 KNOBS 里的开关，启用只写状态库 improve_flags（delegate.verify 与 judgment.advise 读它），不改配置、规则库和宿主。
 * 打分只来自回放结果与事后的真实结局（打回、重派、独立任务结果），不接受调用者自报分数，也不让模型给自己打分。
 * 受限信息不外泄：问题、提案、试验都按项目归属，看不到的项目只计数；输出只有任务 id、计数和开关名，不含正文。
 */
import { createHash } from 'node:crypto'
import { PartnerError, principalOf, projectKey } from './partner.js'
import { KNOBS, attachmentsOf, familyOf, judgeReports, policyOf } from './accept-policy.js'

const sha = (x) => createHash('sha256').update(String(x)).digest('hex')
const now = () => new Date().toISOString()
const s = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const norm = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
const J = (x, d = {}) => { try { return JSON.parse(x || '') ?? d } catch { return d } }

/** 原因分类：额度不足、工具故障和判断失误分开；只有可由登记开关改进的原因才提方案。 */
export const CAUSES = {
  misaccept_delivery: { family: 'accept', label: '只有专项结果却被签收，事后被打回或重派', fixable: true },
  misaccept_omission: { family: 'accept', label: '附件没有全部归档却被签收，事后被打回或重派', fixable: true },
  misaccept_other: { family: 'accept', label: '签收后被打回或重派，原因不在已登记规则里', fixable: false },
  judgment_corrected: { family: 'judgment', label: '判断建议被同一任务的后续结果纠正', fixable: true },
  quota: { family: 'host', label: '执行者额度不足（不是方案问题，不提改进）', fixable: false },
  tool_fault: { family: 'host', label: '工具或宿主故障（不是方案问题，不提改进）', fixable: false },
  rework_limit: { family: 'delivery', label: '返工到上限仍未通过', fixable: false },
}
export const MIN_REPEAT = 2 // 同一原因至少两个独立任务才算重复问题
export const MIN_HOLDOUT = 2 // 留出集至少两个独立任务才下结论
const QUOTA = /usage limit|quota|rate limit|额度|配额|429/i

export function createImprove({ config, vault, store, principal = process.env.GALAXY_PRINCIPAL || '', session = process.env.GALAXY_SESSION || '', sample = process.env.GALAXY_SAMPLE === '1', llm = null }) {
  const db = store.state
  db.exec(`CREATE TABLE IF NOT EXISTS improve_problems (
      id TEXT PRIMARY KEY, cause TEXT NOT NULL, project TEXT NOT NULL, tasks TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, announced INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS improve_proposals (
      id TEXT PRIMARY KEY, problem_id TEXT NOT NULL, knob TEXT NOT NULL, project TEXT NOT NULL, train TEXT NOT NULL, status TEXT NOT NULL,
      trial TEXT, history TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS improve_flags (knob TEXT PRIMARY KEY, enabled INTEGER NOT NULL, proposal_id TEXT, by TEXT, updated TEXT NOT NULL);`)
  const me = () => principalOf(config, principal)
  const pkey = (x) => projectKey(config, x) || x || ''
  const ev = (kind, { task_id = null, project = '', ref = '', detail = {}, dedupe = null } = {}) =>
    db.prepare('INSERT OR IGNORE INTO partner_events(ts,kind,principal,session,task_id,project,ref,detail,sample,dedupe) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(now(), kind, me().id, session, task_id, project || '', ref, JSON.stringify(detail), sample ? 1 : 0, dedupe).changes > 0
  const sees = (p, project) => p.owner || p.projects.includes('*') || p.projects.some((x) => norm(x) === norm(pkey(project)))
  const need = (cap) => {
    const p = me()
    if (p.anonymous) throw new PartnerError('permission_denied', '匿名调用者不能使用改进流程')
    if (cap === 'owner' && !p.owner) throw new PartnerError('permission_denied', `只有本人（所有者）能审阅、启用或回退改进；${p.id} 不能`)
    if (cap && cap !== 'owner' && cap !== 'read' && !p.owner && !p.can.includes(cap)) throw new PartnerError('permission_denied', `${p.id} 没有「${cap}」权限`)
    return p
  }
  const tasksOf = (p) => db.prepare('SELECT id, project, status FROM partner_tasks').all().filter((t) => sees(p, t.project))
  const evsOf = (task_id) => db.prepare('SELECT seq, kind, ref, detail, sample FROM partner_events WHERE task_id=? ORDER BY seq').all(task_id).map((r) => ({ ...r, detail: J(r.detail) }))
  const cards = () => vault.scan().filter((n) => n.kind === 'decision' && String(n.meta?.judgment) === '1')

  /* ------------------------------------------------ 案例：每份验收判定 / 每次判断建议，配上事后的真实结局 */
  /**
   * 验收案例：每条带回放输入的 verified 事件（同一回执只算一份）。结局：判定通过后签收且没被打回、重派 → 应通过；
   * 判定通过后又被打回或重派 → 应拒（误签收）；判定不通过 → 应拒（开关只会多拦，不会放行）。
   */
  function acceptCases(p, project = '') {
    const out = []
    for (const t of tasksOf(p)) {
      if (project && norm(t.project) !== norm(pkey(project))) continue
      const es = evsOf(t.id); const seen = new Set()
      for (const v of es.filter((e) => e.kind === 'verified' && e.detail?.inputs)) {
        if (seen.has(v.ref)) continue; seen.add(v.ref)
        const after = es.filter((e) => e.seq > v.seq)
        // 签收后再被打开只可能是重派；本轮内的打回/拒签只算到下一份判定之前
        const nextV = after.find((e) => e.kind === 'verified')?.seq ?? Infinity
        const reopened = v.detail.ok && after.some((e) => e.kind === 'reassigned' || (['returned', 'signoff_refused'].includes(e.kind) && e.seq < nextV))
        const accepted = after.some((e) => e.kind === 'accepted')
        const truth = !v.detail.ok || reopened ? 'reject' : accepted ? 'pass' : null
        if (!truth) continue // 还没有结局的不算样本
        out.push({ task_id: t.id, project: t.project, key: `${t.id}:${v.ref}`, seq: v.seq, truth, inputs: v.detail.inputs, base_ok: !!v.detail.ok, sample: v.sample })
      }
    }
    return out
  }
  /** 判断案例：带 task_id 的建议事件，结局是同一任务里对各选择记的 good/bad 结果。 */
  function judgmentCases(p, project = '') {
    const choiceOf = new Map(cards().map((n) => [n.id, n.meta.judgment_choice]))
    const rows = db.prepare("SELECT seq, task_id, project, detail, sample FROM partner_events WHERE kind='judgment_advice' AND task_id IS NOT NULL ORDER BY seq").all()
    const out = []; const seen = new Set()
    for (const r of rows) {
      if (!sees(p, r.project) || (project && norm(r.project) !== norm(pkey(project)))) continue
      const d = J(r.detail); const key = `${r.task_id}:${norm(d.topic || d.question)}`
      if (seen.has(key) || !(d.topic || d.question)) continue
      const outs = db.prepare("SELECT ref, detail FROM partner_events WHERE kind='judgment_outcome' AND task_id=?").all(r.task_id).map((o) => ({ choice: choiceOf.get(o.ref), result: J(o.detail).result })).filter((o) => o.choice)
      if (!outs.length) continue
      seen.add(key)
      out.push({ task_id: r.task_id, project: r.project, key, seq: r.seq, good: [...new Set(outs.filter((o) => o.result === 'good').map((o) => norm(o.choice)))],
        bad: [...new Set(outs.filter((o) => o.result === 'bad').map((o) => norm(o.choice)))], base_preferred: d.preferred, ask: { question: d.question || '', topic: d.topic || '', project: r.project, scene: d.scene || '', environment: d.environment || '', task_id: r.task_id, asRole: d.as_role || null }, sample: r.sample })
    }
    return out
  }
  /* ------------------------------------------------ 回放：同一输入分别跑原方案与候选方案（不写库、不读开关表） */
  const acceptRejects = (c, knobs) => !c.base_ok || judgeReports(c.inputs, policyOf(knobs)).problems.length > 0
  const acceptRight = (c, knobs) => acceptRejects(c, knobs) === (c.truth === 'reject')
  let J0 = null
  async function judge() { return (J0 ??= (await import('./judgment.js')).createJudgment({ config, vault, store, llm, principal, session, sample })) }
  async function judgmentPick(c, knobs) {
    const a = (await judge()).advise({ ...c.ask, policy: knobs }, { exclude_task: c.task_id, dry: true })
    return a.preferred ? norm(a.preferred) : null
  }
  const judgmentRight = (c, pick) => (c.good.length ? c.good.includes(pick) : !(pick && c.bad.includes(pick)))

  /* ------------------------------------------------ 发现：按任务去重、按原因合并，同一问题只提醒一次 */
  function classify(p) {
    const found = [] // { cause, project, task_id }
    for (const t of tasksOf(p)) {
      for (const h of evsOf(t.id).filter((e) => e.kind === 'halted')) {
        const sig = h.detail?.signal; const why = `${h.detail?.reason || ''}`
        if (sig === 'rework_limit') found.push({ cause: 'rework_limit', project: t.project, task_id: t.id })
        else if (QUOTA.test(why)) found.push({ cause: 'quota', project: t.project, task_id: t.id })
        else if (['no_receipt', 'dispatch_failed', 'no_adapter', 'spawn_failed', 'timeout'].includes(sig)) found.push({ cause: 'tool_fault', project: t.project, task_id: t.id })
      }
    }
    for (const c of acceptCases(p)) {
      if (!(c.base_ok && c.truth === 'reject')) continue
      const full = (c.inputs.reports || []).some((r) => r.scope === 'full')
      const have = new Set(c.inputs.files || [])
      // 附件缺失优先归为遗漏（归档类回执本来就没有测试报告）；有报告但没有全量才算专项冒充完成
      const missAtt = attachmentsOf(c.inputs.goal).some((a) => !have.has(a))
      const cause = missAtt ? 'misaccept_omission' : !full && (c.inputs.reports || []).length ? 'misaccept_delivery' : 'misaccept_other'
      found.push({ cause, project: c.project, task_id: c.task_id })
    }
    for (const c of judgmentCases(p)) if (c.base_preferred && c.bad.includes(norm(c.base_preferred)) && !c.good.includes(norm(c.base_preferred))) found.push({ cause: 'judgment_corrected', project: c.project, task_id: c.task_id })
    return found
  }
  function discover() {
    const p = need('read')
    const groups = new Map()
    for (const f of classify(p)) { const k = `${f.cause}|${norm(f.project)}`; const g = groups.get(k) || { cause: f.cause, project: f.project, tasks: new Set() }; g.tasks.add(f.task_id); groups.set(k, g) }
    const announced = []
    for (const g of groups.values()) {
      const id = 'prob-' + sha(`${g.cause}|${norm(g.project)}`).slice(0, 12)
      const old = db.prepare('SELECT * FROM improve_problems WHERE id=?').get(id)
      const tasks = [...new Set([...J(old?.tasks, []), ...g.tasks])].sort()
      if (old) db.prepare('UPDATE improve_problems SET tasks=?, last_seen=? WHERE id=?').run(JSON.stringify(tasks), tasks.length !== J(old.tasks, []).length ? now() : old.last_seen, id)
      else db.prepare('INSERT INTO improve_problems(id,cause,project,tasks,first_seen,last_seen,announced) VALUES(?,?,?,?,?,?,0)').run(id, g.cause, g.project, JSON.stringify(tasks), now(), now())
      if (tasks.length >= MIN_REPEAT && !(old?.announced)) {
        db.prepare('UPDATE improve_problems SET announced=1 WHERE id=?').run(id)
        if (ev('improve_problem', { project: g.project, ref: id, detail: { cause: g.cause, tasks: tasks.length }, dedupe: `improve_problem:${id}` })) announced.push(id)
      }
    }
    return { problems: problems(p), announced }
  }
  const problems = (p) => db.prepare('SELECT * FROM improve_problems ORDER BY first_seen').all().filter((r) => sees(p, r.project))
    .map((r) => ({ id: r.id, cause: r.cause, label: CAUSES[r.cause]?.label || r.cause, project: r.project, tasks: J(r.tasks, []), repeated: J(r.tasks, []).length >= MIN_REPEAT, fixable: !!CAUSES[r.cause]?.fixable }))

  /* ------------------------------------------------ 提案：只用登记表里修这个原因的开关；训练集在提案这一刻冻结 */
  function propose({ problem_id = '' } = {}, { internal = false } = {}) {
    const p = internal ? need('read') : need('teach')
    const pb = problems(p).find((x) => x.id === s(problem_id, 60))
    if (!pb) throw new PartnerError('not_found', `没有这个问题：${problem_id}`)
    if (!pb.repeated) return { problem_id: pb.id, proposals: [], signal: 'not_repeated', note: `只在 ${pb.tasks.length} 个任务出现，至少 ${MIN_REPEAT} 个独立任务才提改进` }
    if (!pb.fixable) return { problem_id: pb.id, proposals: [], signal: 'not_fixable', note: `${CAUSES[pb.cause]?.label || pb.cause}：不提方案改进，只如实报告` }
    const fam = CAUSES[pb.cause].family
    const train = [...new Set((fam === 'judgment' ? judgmentCases(p, pb.project) : acceptCases(p, pb.project)).map((c) => c.task_id))].sort()
    const out = []
    for (const [knob, k] of Object.entries(KNOBS).filter(([, k]) => k.fixes.includes(pb.cause))) {
      const id = 'imp-' + sha(`${pb.id}|${knob}`).slice(0, 12)
      if (!db.prepare('SELECT 1 FROM improve_proposals WHERE id=?').get(id)) {
        db.prepare('INSERT INTO improve_proposals(id,problem_id,knob,project,train,status,trial,history,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(id, pb.id, knob, pb.project, JSON.stringify(train), 'proposed', null, JSON.stringify([{ at: now(), by: me().id, step: 'proposed' }]), now(), now())
        ev('improve_proposed', { project: pb.project, ref: id, detail: { knob, problem: pb.id, train: train.length }, dedupe: `improve_proposed:${id}` })
      }
      out.push(view(getProposal(id, p)))
    }
    return { problem_id: pb.id, proposals: out }
  }
  function getProposal(id, p) {
    const r = db.prepare('SELECT * FROM improve_proposals WHERE id=?').get(s(id, 60))
    if (!r || !sees(p, r.project)) throw new PartnerError('not_found', `没有这个改进提案：${id}`)
    return { ...r, train: J(r.train, []), trial: J(r.trial, null), history: J(r.history, []) }
  }
  const view = (r) => { const k = KNOBS[r.knob] || {}; return { id: r.id, problem_id: r.problem_id, knob: r.knob, label: k.label, where: k.where, expect: k.expect, harm: k.harm, rollback: k.rollback,
    project: r.project, status: r.status, train_tasks: r.train.length, trial: r.trial, enabled: !!db.prepare('SELECT enabled FROM improve_flags WHERE knob=?').get(r.knob)?.enabled } }
  /* ------------------------------------------------ 试验：训练集 = 提案时已有任务；留出集 = 提案之后才出现的新任务 */
  async function trial({ proposal_id = '' } = {}) {
    const p = need('teach')
    const pr = getProposal(proposal_id, p)
    if (['rejected', 'rolled_back'].includes(pr.status)) throw new PartnerError('closed', `提案已${pr.status === 'rejected' ? '拒绝' : '回退'}，要再试请重新发现问题后提案`, { proposal_id: pr.id })
    const fam = familyOf(pr.knob); const knobs = [pr.knob]
    const cases = fam === 'judgment' ? judgmentCases(p, pr.project) : acceptCases(p, pr.project)
    const train = new Set(pr.train)
    const sets = { train: cases.filter((c) => train.has(c.task_id)), holdout: cases.filter((c) => !train.has(c.task_id)) }
    const m = {}
    for (const [name, cs] of Object.entries(sets)) {
      const r = { cases: cs.length, tasks: new Set(cs.map((c) => c.task_id)).size, sample_cases: cs.filter((c) => c.sample).length, base_right: 0, cand_right: 0, fixed: [], broke: [], cand_wrong: [] }
      for (const c of cs) {
        let b, k
        if (fam === 'judgment') { b = judgmentRight(c, await judgmentPick(c, [])); k = judgmentRight(c, await judgmentPick(c, knobs)) }
        else { b = acceptRight(c, []); k = acceptRight(c, knobs) }
        r.base_right += b ? 1 : 0; r.cand_right += k ? 1 : 0
        if (!b && k) r.fixed.push(c.task_id)
        if (b && !k) r.broke.push(c.task_id) // 原方案对、候选错：验收即误拦合格交付，判断即把对的建议改错
        if (!k) r.cand_wrong.push(c.task_id)
      }
      for (const x of ['fixed', 'broke', 'cand_wrong']) r[x] = [...new Set(r[x])].slice(0, 10)
      m[name] = r
    }
    const h = m.holdout; const t = m.train
    let conclusion, reason
    if (h.tasks < MIN_HOLDOUT || !t.cases) { conclusion = 'insufficient'; reason = `样本不足：训练 ${t.cases} 份、留出 ${h.tasks} 个新任务（至少 ${MIN_HOLDOUT} 个），不下结论` }
    else if (h.broke.length || t.broke.length || h.cand_right < h.base_right || t.cand_right < t.base_right) { conclusion = 'regressed'; reason = `退步：候选把原来对的 ${h.broke.length + t.broke.length} 份改错（留出 ${h.cand_right}/${h.cases} 对原 ${h.base_right}/${h.cases}）` }
    else if (h.cand_right === h.base_right) { conclusion = 'no_improvement'; reason = `无改善：留出集候选 ${h.cand_right}/${h.cases} 与原方案相同` }
    else { conclusion = 'improved'; reason = `提升：留出集 ${h.base_right}/${h.cases} → ${h.cand_right}/${h.cases}，训练集 ${t.base_right}/${t.cases} → ${t.cand_right}/${t.cases}，没有把原来对的改错` }
    const hw = db.prepare('SELECT MAX(seq) AS m FROM partner_events').get().m || 0
    const res = { knob: pr.knob, family: fam, conclusion, reason, train: t, holdout: h, at: now(), events_upto: hw, isolation: '纯函数/只读回放：不写流水、不读开关表，开关只在本次回放里注入' }
    db.prepare('UPDATE improve_proposals SET trial=?, status=?, history=?, updated=? WHERE id=?')
      .run(JSON.stringify(res), pr.status === 'enabled' ? 'enabled' : 'trialed', JSON.stringify([...pr.history, { at: now(), by: p.id, step: 'trial', conclusion }]), now(), pr.id)
    ev('improve_trial', { project: pr.project, ref: pr.id, detail: { knob: pr.knob, conclusion, holdout: [h.base_right, h.cand_right, h.cases], train: [t.base_right, t.cand_right, t.cases] }, dedupe: `improve_trial:${pr.id}:${hw}` })
    return { proposal_id: pr.id, ...res }
  }

  /* ------------------------------------------------ 审阅：只有本人；启用要求最近一次试验是提升且不与已启用开关冲突 */
  function review({ proposal_id = '', decision = '', reason = '' } = {}) {
    const p = need('owner')
    const pr = getProposal(proposal_id, p)
    const set = (enabled) => db.prepare('INSERT INTO improve_flags(knob,enabled,proposal_id,by,updated) VALUES(?,?,?,?,?) ON CONFLICT(knob) DO UPDATE SET enabled=excluded.enabled, proposal_id=excluded.proposal_id, by=excluded.by, updated=excluded.updated').run(pr.knob, enabled ? 1 : 0, pr.id, p.id, now())
    let status
    if (decision === 'approve') {
      if (pr.trial?.conclusion !== 'improved') throw new PartnerError('not_proven', `最近一次试验结论是 ${pr.trial?.conclusion || '未试验'}，只有确有提升的方案才能启用`, { proposal_id: pr.id })
      const hw = db.prepare('SELECT MAX(seq) AS m FROM partner_events').get().m || 0
      const fresh = (fam) => (fam === 'judgment' ? judgmentCases(p, pr.project) : acceptCases(p, pr.project)).filter((c) => c.seq > pr.trial.events_upto).length
      if (hw > pr.trial.events_upto && fresh(familyOf(pr.knob))) throw new PartnerError('stale_trial', '试验之后又有新案例，先重跑试验再启用', { proposal_id: pr.id })
      const clash = db.prepare('SELECT knob FROM improve_flags WHERE enabled=1').all().map((r) => r.knob)
        .filter((k) => k !== pr.knob && KNOBS[k] && KNOBS[k].fixes.some((f) => KNOBS[pr.knob].fixes.includes(f)))
      if (clash.length) throw new PartnerError('conflict', `与已启用的 ${clash.join('、')} 修的是同一问题，先停用或回退它再启用`, { proposal_id: pr.id, conflicts: clash })
      set(true); status = 'enabled'
    } else if (decision === 'reject') { if (pr.status === 'enabled') set(false); status = 'rejected' }
    else if (decision === 'disable') { if (pr.status !== 'enabled') throw new PartnerError('not_enabled', '提案没有启用，不需要停用'); set(false); status = 'disabled' }
    else if (decision === 'rollback') { if (!['enabled', 'disabled'].includes(pr.status)) throw new PartnerError('not_enabled', '提案没有启用过，无从回退'); set(false); status = 'rolled_back' }
    else throw new PartnerError('invalid_input', 'decision 只能是 approve、reject、disable 或 rollback')
    db.prepare('UPDATE improve_proposals SET status=?, history=?, updated=? WHERE id=?').run(status, JSON.stringify([...pr.history, { at: now(), by: p.id, step: decision, reason: s(reason, 300) }]), now(), pr.id)
    ev('improve_review', { project: pr.project, ref: pr.id, detail: { knob: pr.knob, decision, status }, dedupe: null })
    return view(getProposal(pr.id, p))
  }

  /** 列出：可见的问题、提案和全局开关状态；看不到的项目只计数。 */
  function list_() {
    const p = need('read')
    const all = db.prepare('SELECT id, project FROM improve_proposals ORDER BY created').all()
    const vis = all.filter((r) => sees(p, r.project))
    const hiddenP = db.prepare('SELECT project FROM improve_problems').all().filter((r) => !sees(p, r.project)).length
    return { problems: problems(p), proposals: vis.map((r) => view(getProposal(r.id, p))), flags: db.prepare('SELECT knob, enabled, updated FROM improve_flags').all(), hidden_count: hiddenP + all.length - vis.length }
  }

  /** 自动：任务结束、被打回或纠正后由第二阶段调用；只发现和提案，从不启用。 */
  function auto() {
    const d = discover()
    const made = []
    for (const id of d.announced) { const pb = d.problems.find((x) => x.id === id); if (pb?.fixable) made.push(...propose({ problem_id: id }, { internal: true }).proposals.map((x) => x.id)) }
    return { announced: d.announced, proposed: made }
  }

  return { discover, propose, trial, review, list: list_, auto }
}