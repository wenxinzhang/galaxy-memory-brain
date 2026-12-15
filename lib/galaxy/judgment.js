/**
 * 第三阶段 · 个人判断：从授权的决策历史里给出「首选 / 备选 / 证据 / 反例 / 反转条件」，证据不足或冲突就不猜。
 *
 * 不另建权威库：每个独立决策是 vault 里的一张决策卡（meta.judgment=1），生效仍走 partner.confirm（lifecycle 的核实规则），
 * 撤回走 partner.correct，可见性复用 visibleTo，身份与授权复用 partner-grants.json，流水写 partner_events。
 * 这里只补：情境匹配与按独立任务去重的打分、一次性例外（只对一个 task_id）、建议的解释与反馈修正。
 * 判断结果是参考，永远不能当作用户的选择或执行许可。
 */
import { createHash } from 'node:crypto'
import { PartnerError, createPartner, grams, principalOf, projectKey, visibleTo } from './partner.js'
import { evaluateKnowledge, values } from './lifecycle.js'
import { familyOf, policyOf as policyOfKnobs } from './accept-policy.js'

const sha = (x) => createHash('sha256').update(String(x)).digest('hex')
const now = () => new Date().toISOString()
const s = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const list = (v) => [].concat(v ?? []).map((x) => String(x).trim()).filter(Boolean)
const norm = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
const KIND = { stated: '本人明确要求', inferred: '根据行为推测', once: '一次性例外' }
const NOTICE = '这是判断建议，不是用户的选择，也不是执行许可；执行仍按授权与当前要求。'

export function createJudgment({ config, vault, store, llm = null, principal = process.env.GALAXY_PRINCIPAL || '', session = process.env.GALAXY_SESSION || '', sample = process.env.GALAXY_SAMPLE === '1' }) {
  const db = store.state
  const partner = createPartner({ config, vault, store, llm, principal, session, sample })
  db.exec(`CREATE TABLE IF NOT EXISTS judgment_exceptions (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, topic TEXT NOT NULL, choice TEXT NOT NULL, reason TEXT, principal TEXT NOT NULL, ts TEXT NOT NULL)`)
  const me = () => principalOf(config, principal)
  const pkey = (x) => projectKey(config, x)
  const ev = (kind, { task_id = null, project = '', ref = '', detail = {}, dedupe = null } = {}) =>
    db.prepare('INSERT OR IGNORE INTO partner_events(ts,kind,principal,session,task_id,project,ref,detail,sample,dedupe) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(now(), kind, me().id, session, task_id, pkey(project) || project || '', ref, JSON.stringify(detail), sample ? 1 : 0, dedupe).changes > 0
  const allowed = (p, project) => p.owner || p.projects.includes('*') || (!!project && p.projects.some((x) => norm(x) === norm(pkey(project) || project)))
  const need = (cap, project) => {
    if (project) projectKey(config, project, { strict: true })
    const p = me()
    if (p.anonymous) throw new PartnerError('permission_denied', `匿名调用者不能${cap === 'teach' ? '记录决策' : '使用判断'}`)
    if (cap !== 'read' && !p.owner && !p.can.includes(cap)) throw new PartnerError('permission_denied', `${p.id} 没有「${cap}」权限`)
    if (project && !allowed(p, project)) throw new PartnerError('permission_denied', `${p.id} 无权访问项目 ${pkey(project) || project}`)
    return p
  }
  const cards = () => vault.scan().filter((n) => n.kind === 'decision' && String(n.meta?.judgment) === '1')
  /** 本人审阅后启用的 judgment 家族开关（improve_flags）；表不存在就是基线。 */
  const enabledJudgmentKnobs = () => { try { return db.prepare('SELECT knob FROM improve_flags WHERE enabled=1').all().map((r) => r.knob).filter((k) => familyOf(k) === 'judgment') } catch { return [] } }
  /** policy：显式给开关名数组（第四阶段隔离试验用）时只认 judgment 家族；null 表示读状态库。 */
  const policyOf = (knobs) => policyOfKnobs(list(knobs).filter((k) => familyOf(k) === 'judgment'))

  /**
   * 记录一个独立决策。kind：stated（本人明确要求，本人记录且 confirm=true 才直接生效）、inferred（行为推测，永远候选，
   * 理由不记成本人观点）、once（一次性例外，只写例外表，只对这个 task_id 生效）。同一任务同一话题同一选择只建一张卡。
   */
  async function record(a = {}) {
    const topic = s(a.topic, 80); const choice = s(a.choice, 200); const project = s(a.project, 500)
    if (!topic || !choice) throw new PartnerError('invalid_input', '决策要有 topic（是什么问题）和 choice（最终选择）')
    const kind = ['stated', 'inferred', 'once'].includes(a.kind) ? a.kind : 'inferred'
    const p = need('teach', project)
    const task_id = s(a.task_id, 120)
    if (kind === 'once') {
      if (!task_id) throw new PartnerError('invalid_input', '一次性例外必须给出 task_id，只对这次任务生效')
      const id = 'jex-' + sha(`${task_id}\n${norm(topic)}\n${norm(choice)}`).slice(0, 12)
      const fresh = db.prepare('INSERT OR IGNORE INTO judgment_exceptions VALUES (?,?,?,?,?,?,?)').run(id, task_id, topic, choice, s(a.reason, 600), p.id, now()).changes > 0
      ev('judgment_exception', { task_id, project, ref: id, detail: { topic, choice }, dedupe: `jex:${id}` })
      return { exception: id, task_id, duplicate: !fresh, scope: '仅本次任务', note: '一次性例外不改长期选择，任务结束后自动恢复' }
    }
    const scope = a.project_only && project ? `project:${pkey(project) || project}` : 'personal'
    const stated = kind === 'stated' && p.owner
    const reasonByOwner = stated && !!s(a.reason)
    const h = sha(JSON.stringify([task_id || s(a.goal), norm(topic), norm(choice), scope]))
    const existing = cards().find((n) => n.meta?.judgment_hash === h)
    if (existing) {
      vault.addEvidence(existing.path, { evidence: [`judgment:${task_id || 'manual'}`], sessions: session ? [session] : [] })
      return { id: existing.id, duplicate: true, status: existing.status, note: '同一任务的同一决策已记录，只补出处' }
    }
    const options = list(a.options).slice(0, 8)
    const body = [`## 情境\n${s(a.goal) || topic}`, `## 约束\n${list(a.constraints).join('；') || '（未记录）'}`,
      `## 可选方案\n${options.join('、') || '（未记录）'}`, `## 决定\n${choice}`,
      `## 理由\n${reasonByOwner ? s(a.reason) : '（本人未说明理由）'}`,
      `## 适用范围\n${scope === 'personal' ? '个人通用' : scope}${list(a.scene).length ? `；场景 ${list(a.scene).join('/')}` : ''}${s(a.valid_until) ? `；有效至 ${s(a.valid_until)}` : ''}`].join('\n\n')
    const meta = {
      status: 'candidate', scope, judgment: 1, judgment_topic: topic, judgment_choice: choice, judgment_options: options,
      judgment_kind: stated ? 'stated' : 'inferred', reason_by: reasonByOwner ? 'owner' : 'none', judgment_hash: h,
      origin: stated ? 'stated' : 'inferred', conflict_group: `judgment:${norm(topic)}`, taught_by: p.id, taught_session: session,
      ...(!reasonByOwner && s(a.reason) ? { observed_basis: s(a.reason, 600) } : {}),
      ...(a.strength === 'must' && stated ? { strength: 'must' } : {}),
      ...(task_id ? { task_id } : {}), ...(s(a.valid_until) ? { valid_until: s(a.valid_until, 10) } : {}),
      ...(list(a.scene).length ? { applies_scene: list(a.scene) } : {}), ...(list(a.environment).length ? { applies_environment: list(a.environment) } : {}),
      ...(list(a.audience).length ? { audience: list(a.audience) } : {}), ...(list(a.aliases).length ? { aliases: list(a.aliases) } : {}),
      evidence: [`judgment:${task_id || 'manual'}:${sha(choice).slice(0, 8)}`], sessions: session ? [session] : [],
    }
    const note = vault.create({ kind: 'decision', title: s(a.title, 40) || `${topic}：${choice}`.slice(0, 40), body, meta })
    await store.sync(vault, null)
    let status = note.status
    if (stated && a.confirm === true) status = (await partner.confirm({ id: note.id })).status
    if (s(a.supersedes)) await partner.correct({ id: s(a.supersedes), action: 'archive', reason: `改版：由 ${note.id} 取代（${choice}）` })
    ev('judgment_record', { task_id: task_id || null, project, ref: note.id, detail: { topic, choice, kind: meta.judgment_kind }, dedupe: `jrec:${note.id}` })
    return { id: note.id, status, kind: KIND[meta.judgment_kind], scope, reason_recorded: reasonByOwner }
  }
  /** 后续结果：按 (决策, 任务) 去重，同一任务重复上报只算一次；结果是之后打分的证据。 */
  function outcome({ id, task_id = '', result, note = '' } = {}) {
    const p = need('read')
    const tid = s(task_id, 120)
    if (!tid || !['good', 'bad'].includes(result)) throw new PartnerError('invalid_input', 'outcome 要有 task_id 和 result（good/bad）')
    const card = cards().find((n) => n.id === s(id))
    if (!card || visibleTo(card, p)) throw new PartnerError('not_found', `没有这条决策：${id}`)
    const fresh = ev('judgment_outcome', { task_id: tid, project: card.scope.replace(/^project:/, ''), ref: card.id, detail: { result, note: s(note, 300) }, dedupe: `jout:${card.id}:${tid}` })
    return { recorded: fresh, duplicate: !fresh }
  }
  const outcomesOf = (id, exclude = '') => {
    const rows = db.prepare("SELECT task_id, detail FROM partner_events WHERE kind='judgment_outcome' AND ref=?").all(id).map((r) => ({ t: r.task_id, ...JSON.parse(r.detail || '{}') })).filter((r) => !exclude || r.t !== exclude)
    return { good: new Set(rows.filter((r) => r.result === 'good').map((r) => r.t)), bad: new Set(rows.filter((r) => r.result === 'bad').map((r) => r.t)) }
  }

  /**
   * 判断建议：先按身份、项目、有效期与适用条件筛，再在同类决策里按独立任务的结果打分。
   * 明确要求（本人 must）优先；两条有效的明确要求互相矛盾、证据太弱或差距太小都保留判断（preferred=null）。
   * 看不到的条目只按原因计数，不出 id、标题和选择。
   */
  function advise({ question = '', topic = '', project = '', scene = '', environment = '', task_id = '', asRole = null, policy = null } = {}, { exclude_task = '', dry = false } = {}) {
    // 第二个参数只给第四阶段隔离回放用（对外入口不传）：exclude_task 留一法排除当次任务的结果，dry 不写流水
    let p
    try { p = need('read', project) } catch (e) {
      if (e.signal !== 'permission_denied') throw e
      if (!dry) ev('judgment_denied', { task_id: s(task_id, 120) || null, project, detail: { why: e.message } })
      return { preferred: null, abstain: 'permission_denied', reason: e.message, evidence: [], notice: NOTICE }
    }
    // 派工时按接手岗位裁剪：只能更窄不能更宽
    const viewer = asRole ? { ...p, owner: false, roles: p.owner ? [asRole] : p.roles.filter((r) => r === asRole) } : p
    const qg = grams(`${question} ${topic}`); const tn = norm(topic)
    const proj = pkey(project) || project
    const hidden = {}; const skipped = []; const hits = []
    const today = now().slice(0, 10)
    // 打分参数：基线 1.5 / 0.5；只认登记表里 judgment 家族的开关（本人审阅启用，或第四阶段隔离试验注入）
    const pol = policyOf(policy ?? enabledJudgmentKnobs())
    const badW = pol.badWeight ?? 1.5; const tieM = pol.tieMargin ?? 0.5
    for (const n of cards()) {
      const why = visibleTo(n, viewer)
      if (why) { hidden[why] = (hidden[why] || 0) + 1; continue }
      const m = /^project:(.+)$/.exec(n.scope || '')
      if (m && norm(m[1]) !== norm(proj)) { hidden.other_project = (hidden.other_project || 0) + 1; continue }
      const ng = grams(`${n.meta.judgment_topic} ${n.title} ${list(n.meta.aliases).join(' ')}`)
      let hit = 0; for (const g of qg) if (ng.has(g)) hit++
      const rel = tn && norm(n.meta.judgment_topic) === tn ? 1 : qg.size ? hit / Math.min(qg.size, 8) : 0
      const alias = list(n.meta.aliases).some((a) => a.length >= 2 && norm(question).includes(norm(a)))
      if (rel < 0.25 && !alias) continue
      if (['archived', 'superseded'].includes(n.status)) { skipped.push({ id: n.id, reason: n.status === 'archived' ? '已撤回' : '已被取代' }); continue }
      if (n.validUntil && n.validUntil < today) { skipped.push({ id: n.id, reason: '已过期' }); continue }
      const chk = evaluateKnowledge(n, { scene, environment })
      if (!chk.eligible) { skipped.push({ id: n.id, reason: `适用条件不符（${chk.reason}）` }); continue }
      const o = outcomesOf(n.id, s(exclude_task, 120))
      const active = n.status === 'active'
      const base = active ? (n.meta.judgment_kind === 'stated' ? 2 : 1) : 0.3
      hits.push({ n, o, active, score: base + o.good.size - badW * o.bad.size, unknown: chk.context_unknown })
    }
    const tid = s(task_id, 120)
    const exc = tid ? db.prepare('SELECT * FROM judgment_exceptions WHERE task_id=? ORDER BY ts').all(tid).filter((x) => (tn && norm(x.topic) === tn) || hits.some((h) => norm(h.n.meta.judgment_topic) === norm(x.topic))) : []
    const evidence = hits.map(({ n, o, active }) => ({ id: n.id, choice: n.meta.judgment_choice, kind: KIND[n.meta.judgment_kind], status: n.status, adoptable: active,
      reason: n.meta.reason_by === 'owner' ? (/## 理由\n([^\n]+)/.exec(n.body)?.[1] || '') : '本人未说明理由', good_tasks: o.good.size, bad_tasks: o.bad.size, valid_until: n.validUntil || null }))
    const by = new Map()
    for (const h of hits) { const k = norm(h.n.meta.judgment_choice); const g = by.get(k) || { choice: h.n.meta.judgment_choice, score: 0, active: false, ids: [], must: false }; g.score += h.score; g.active ||= h.active; g.ids.push(h.n.id); g.must ||= h.active && h.n.meta.strength === 'must'; by.set(k, g) }
    const ranked = [...by.values()].sort((a, b) => b.score - a.score)
    const counter = hits.filter((h) => h.o.bad.size).map((h) => ({ id: h.n.id, choice: h.n.meta.judgment_choice, failed_tasks: h.o.bad.size }))
    const out = { question: s(question, 300), topic, preferred: null, alternative: null, mode: null, abstain: null, evidence, counterexamples: counter, flip_conditions: [],
      exception: null, skipped, hidden_count: Object.values(hidden).reduce((a, b) => a + b, 0), notice: NOTICE }
    const must = ranked.filter((g) => g.must)
    if (must.length > 1) { out.abstain = 'conflict'; out.reason = `两条有效的明确要求互相矛盾：${must.map((g) => g.choice).join(' / ')}；需本人裁定` }
    else if (must.length === 1) { out.preferred = must[0].choice; out.mode = 'explicit'; out.alternative = ranked.find((g) => g !== must[0])?.choice || null; out.flip_conditions.push('明确要求优先；只有本人撤回或改版这条要求才会改变') }
    else if (!ranked.length) { out.abstain = 'no_history'; out.reason = '没有可用的同类决策：按独立判断办，并请本人确认后再沉淀' }
    else {
      const [b, c] = ranked
      if (!b.active || b.score < 1.5) { out.abstain = 'weak_evidence'; out.reason = `证据不足：最高的「${b.choice}」只有 ${b.active ? '' : '未确认的'}弱证据（得分 ${b.score.toFixed(1)}），不猜` }
      else if (c && b.score - c.score < tieM) { out.abstain = 'tie'; out.reason = `「${b.choice}」与「${c.choice}」证据相当，需本人取舍` }
      else {
        out.preferred = b.choice; out.mode = 'history'; out.alternative = c?.choice || null
        const gap = c ? b.score - c.score : b.score
        out.flip_conditions.push(c ? `「${c.choice}」再有 ${Math.ceil(gap + 0.01)} 个独立任务成功，或「${b.choice}」再有 ${Math.ceil(gap / (1 + badW) + 0.01)} 个独立任务失败，建议会反转`
          : `「${b.choice}」再有 ${Math.ceil((b.score - 1.5) / badW + 0.01)} 个独立任务失败就会降为证据不足`)
      }
    }
    const lead = hits.filter((h) => out.preferred && norm(h.n.meta.judgment_choice) === norm(out.preferred))
    for (const h of lead) {
      for (const d of ['scene', 'environment']) if (values(h.n.meta['applies_' + d]).length) out.flip_conditions.push(`${d === 'scene' ? '场景' : '环境'}不在 ${values(h.n.meta['applies_' + d]).join('/')} 时不适用`)
      if (h.n.validUntil) out.flip_conditions.push(`${h.n.validUntil} 之后过期`)
      if (h.unknown.length) out.flip_conditions.push(`未给出${h.unknown.join('、')}，采用前先核对`)
    }
    if (exc.length) { const x = exc.at(-1); out.exception = { choice: x.choice, task_id: x.task_id, long_term: out.preferred }; out.preferred = x.choice; out.mode = 'once_exception'; out.abstain = null }
    out.flip_conditions = [...new Set(out.flip_conditions)]
    if (!dry) ev('judgment_advice', { task_id: tid || null, project, ref: tn || norm(question).slice(0, 60), detail: { preferred: out.preferred, mode: out.mode, abstain: out.abstain, ids: evidence.map((e) => e.id), as_role: asRole, topic, question: s(question, 300), scene, environment }, dedupe: tid ? `jadv:${tid}:${tn || sha(question).slice(0, 8)}:${sha(JSON.stringify([out.preferred, out.abstain, evidence.map((e) => [e.id, e.good_tasks, e.bad_tasks])])).slice(0, 8)}` : null })
    return out
  }

  /** 纠正：confirm 确认、reject 驳回（记一次失败结果）、once 限于本次、revise 改版（新卡取代旧卡）、revoke 撤回。 */
  async function feedback({ id = '', verdict, task_id = '', reason = '', ...rest } = {}) {
    if (verdict === 'confirm') return partner.confirm({ id })
    if (verdict === 'revoke') return partner.correct({ id, action: 'archive', reason: s(reason) || '本人撤回' })
    if (verdict === 'reject') return outcome({ id, task_id, result: 'bad', note: s(reason) || '本人驳回' })
    if (verdict === 'once') return record({ ...rest, kind: 'once', task_id, reason })
    if (verdict === 'revise') {
      const old = cards().find((n) => n.id === s(id))
      if (!old) throw new PartnerError('not_found', `没有这条决策：${id}`)
      return record({ topic: old.meta.judgment_topic, project: old.scope.startsWith('project:') ? old.scope.slice(8) : '', project_only: old.scope.startsWith('project:'),
        kind: 'stated', confirm: true, reason, ...rest, supersedes: old.id })
    }
    throw new PartnerError('invalid_input', 'verdict 只能是 confirm、reject、once、revise 或 revoke')
  }

  /** 列出调用者可见的决策（看不到的只计数）。 */
  function list_({ project = '' } = {}) {
    const p = need('read', project)
    const vis = cards().filter((n) => !visibleTo(n, p) && (!/^project:/.test(n.scope) || norm(n.scope.slice(8)) === norm(pkey(project) || project)))
    return vis.map((n) => ({ id: n.id, topic: n.meta.judgment_topic, choice: n.meta.judgment_choice, kind: KIND[n.meta.judgment_kind], status: n.status, scope: n.scope, valid_until: n.validUntil }))
  }

  return { record, outcome, advise, feedback, list: list_ }
}