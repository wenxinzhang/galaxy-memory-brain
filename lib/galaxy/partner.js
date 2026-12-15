/**
 * 主助手协作层：同一个人的知识与判断，给主助手（数字分身 + 独立合伙人）和获准岗位共用。
 *
 * 不另建记忆库：知识仍是 vault 里的原则 / 决策卡（brief.js 召回、lifecycle.js 管状态、store.usage 记反馈），
 * 这里只补四样现有模块没有的东西：
 *   1. 可信身份：调用者是谁由宿主在启动进程时给出（环境变量 GALAXY_PRINCIPAL 或代码注入），
 *      权限查 <stateDir>/partner-grants.json（只由人用 `galaxy partner grant` 写）。工具参数里的岗位名不算授权。
 *   2. 临时例外：只对一个 task_id 生效，存在状态库，不写进 vault，不改全局。
 *   3. 派工台账：谁交付、谁验收、处于什么状态、缺什么证据；回执要有实物，签收时重新核对文件。
 *   4. 事件流水：成长评估只从这里的真实事件算，没有数据就标未知。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { createKnowledgeLifecycle, projectName, restrictionOf, values } from './lifecycle.js'

const oneLine = (t, max = 160) => { const x = String(t || '').replace(/^#+ .*$/gm, '').replace(/\s+/g, ' ').trim(); return x.length > max ? x.slice(0, max - 1) + '…' : x }

const GRANTS_FILE = 'partner-grants.json'
const CAN = ['read', 'teach', 'assign', 'sign']
const now = () => new Date().toISOString()
const day = () => now().slice(0, 10)
const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
const s = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const norm = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
const list = (v) => [].concat(v ?? []).map((x) => String(x).trim()).filter(Boolean)

/** 统一的拒绝信号：调用方据此决定是否换人、补材料，而不是重复派工。 */
export class PartnerError extends Error {
  constructor(signal, message, extra = {}) { super(message); this.signal = signal; this.extra = extra }
}
const deny = (message) => { throw new PartnerError('permission_denied', message) }

/* ------------------------------------------------------------------ 授权 */
export function readGrants(config) {
  const f = join(config.stateDir, GRANTS_FILE)
  if (!existsSync(f)) return { principals: {} }
  try { const j = JSON.parse(readFileSync(f, 'utf8')); return { principals: j?.principals && typeof j.principals === 'object' ? j.principals : {} } } catch { return { principals: {} } }
}

/*
 * 信任边界（如实说明）：授权表和 config.json 都在本机库目录里，GALAXY_PRINCIPAL 由宿主在启动进程时设置。
 * 这里挡住的是：省略身份、空白或未知身份、工具参数里自填岗位或 owner、匿名调用、岗位给自己提权、重复初始化。
 * 挡不住的是：同一系统账户下能直接改这些文件或冒设环境变量的进程。这不是操作系统级隔离，需要的话靠分账户或文件权限。
 */
const ownersOf = (grants) => Object.entries(grants.principals).filter(([, v]) => v?.owner).map(([k]) => k)
const saveGrants = (config, grants) => {
  mkdirSync(config.stateDir, { recursive: true })
  writeFileSync(join(config.stateDir, GRANTS_FILE), JSON.stringify(grants, null, 2) + '\n', { mode: 0o600 })
}

/**
 * 首次初始化：只在库里还没有任何所有者时可做；所有者取自本机可信配置 <stateDir>/config.json 的 partnerOwner
 * （不读环境变量、不读命令参数），且调用者身份（GALAXY_PRINCIPAL）必须与之一致。
 */
export function initOwner(config, actor) {
  const grants = readGrants(config)
  if (ownersOf(grants).length) throw new PartnerError('already_initialized', `已有所有者 ${ownersOf(grants).join('、')}，不能重新初始化；改授权请由所有者用 galaxy partner grant`)
  const configured = s(config.partnerOwner, 120)
  if (!configured) throw new PartnerError('not_configured', '本机配置里没有 partnerOwner：先由本人在 <库>/.galaxy/config.json 写明 {"partnerOwner": "<你的标识>"}，再以同一身份初始化')
  if (!/^[\w.:@-]{2,120}$/.test(configured)) throw new PartnerError('not_configured', 'partnerOwner 只能用字母、数字和 . _ : @ -')
  const who = s(actor, 120)
  if (!who) deny('初始化要以本人身份运行（设置 GALAXY_PRINCIPAL 为配置里的 partnerOwner）；匿名调用不能初始化')
  if (who !== configured) deny(`${who} 不是本机配置的所有者，不能初始化`)
  grants.principals[configured] = { roles: [], projects: ['*'], can: [...CAN], owner: true, updated: now(), initialized: now() }
  saveGrants(config, grants)
  return { principal: configured, ...grants.principals[configured] }
}

/**
 * 登记或修改一个调用者的岗位、项目范围和能力。actor 是发起者身份：必须是授权表里已登记的所有者，
 * 未设置、空白、未知、非所有者一律拒绝且不写文件。不能撤销或降级最后一个所有者。
 */
export function writeGrant(config, actor, id, { roles = [], projects = [], can = [], owner = false, revoke = false } = {}) {
  const a = principalOf(config, actor)
  if (a.anonymous) deny(s(actor) ? `${s(actor, 120)} 不在授权表里，不能授权` : '没有调用者身份（GALAXY_PRINCIPAL 未设置或为空），不能授权；首次使用请用 galaxy partner init')
  if (!a.owner) deny(`${a.id} 不是所有者，不能授权`)
  const pid = s(id, 120)
  if (!/^[\w.:@-]{2,120}$/.test(pid)) throw new PartnerError('invalid_input', '调用者标识只能用字母、数字和 . _ : @ -')
  const grants = readGrants(config)
  const owners = ownersOf(grants)
  if (owners.length === 1 && owners[0] === pid && (revoke || !owner)) throw new PartnerError('last_owner', `${pid} 是唯一的所有者，不能撤销或降级`)
  if (revoke) delete grants.principals[pid]
  else {
    const bad = list(can).filter((c) => !CAN.includes(c))
    if (bad.length) throw new PartnerError('invalid_input', `未知能力：${bad.join('、')}（可选 ${CAN.join('、')}）`)
    grants.principals[pid] = { roles: list(roles), projects: list(projects).length ? list(projects) : ['*'], can: [...new Set(['read', ...list(can)])], owner: !!owner, updated: now(), granted_by: a.id }
  }
  saveGrants(config, grants)
  return revoke ? { revoked: pid } : { principal: pid, ...grants.principals[pid] }
}

export function principalOf(config, id) {
  const pid = s(id, 120)
  const g = pid ? readGrants(config).principals[pid] : null
  if (!g) return { id: pid || 'anonymous', anonymous: true, roles: [], projects: [], can: [], owner: false }
  return { id: pid, anonymous: false, roles: list(g.roles), projects: list(g.projects), can: list(g.can), owner: !!g.owner }
}

const allowedIn = (p, project, key) => p.owner || p.projects.includes('*') || (!!project && p.projects.some((x) => norm(x) === norm(key(project) || project)))

/**
 * 项目标识：本机 config.json 的 partnerProjects = {登记名: [目录…]} 登记过的，路径和登记名都解析到登记名；
 * 只给简称（目录名）而对应多个登记项目时，strict 下停下报 ambiguous_project，不猜。没有登记时与原来一样按目录名。
 */
export function projectKey(config, project, { strict = false } = {}) {
  const raw = s(project, 500)
  if (!raw) return ''
  const reg = config?.partnerProjects && typeof config.partnerProjects === 'object' ? config.partnerProjects : {}
  const names = Object.keys(reg)
  if (!names.length) return projectName(raw) || raw
  const byName = names.find((k) => norm(k) === norm(raw))
  if (byName) return byName
  const looksPath = /[\\/]/.test(raw)
  if (looksPath) {
    const abs = resolve(raw)
    const hit = names.filter((k) => list(reg[k]).some((d) => { const r = resolve(d); return abs === r || abs.startsWith(r + sep) }))
    if (hit.length === 1) return hit[0]
  }
  const base = projectName(raw) || raw
  const same = names.filter((k) => list(reg[k]).some((d) => norm(projectName(d)) === norm(base)))
  if (same.length === 1) return same[0]
  if (same.length > 1 && strict && !looksPath) throw new PartnerError('ambiguous_project', `「${base}」对应多个已登记项目：${same.join('、')}；请给出完整路径或登记名`, { candidates: same })
  return base
}

/** 笔记对这个调用者是否可见：private 只给本人（owner）；audience 限定岗位；匿名只看不限岗位的个人通用知识。 */
export function visibleTo(note, p) {
  const meta = note.meta || {}
  if (meta.visibility === 'private') return p.owner ? null : 'private'
  const aud = restrictionOf(note)?.audience || []
  if (aud.length && !p.owner && !aud.some((r) => p.roles.includes(r))) return 'role_restricted'
  if (p.anonymous && (aud.length || /^project:/.test(note.scope || ''))) return 'anonymous'
  return null
}

const PROVENANCE = { stated: '用户明确说过', project: '项目约定', inferred: '观察推断', once: '单次要求' }
function provenanceOf(note) {
  if (/^project:/.test(note.scope || '')) return 'project'
  if (['stated', 'manual'].includes(note.meta?.origin)) return 'stated'
  return 'inferred'
}

/** 中文没有空格：按二字切片做字面重合，简称、换说法也能对上（「需求规格说明书」↔「需求说明」）。 */
export function grams(text) {
  const t = norm(text).replace(/[^\p{L}\p{N}]+/gu, ' ')
  const out = new Set()
  for (const w of t.split(' ').filter(Boolean)) {
    if (/^[\x00-\x7f]+$/.test(w)) { if (w.length > 1) out.add(w); continue }
    for (let i = 0; i < w.length - 1; i++) out.add(w.slice(i, i + 2))
  }
  return out
}
const STOP = new Set(['一下', '这个', '那个', '怎么', '什么', '应该', '需要', '可以', '我们', '你们', '这次', '时候', '一个', '哪里', '哪儿'])
function overlap(qg, note) {
  const ng = grams(`${note.title}\n${note.body}\n${list(note.meta?.tags).join(' ')}\n${list(note.meta?.aliases).join(' ')}`)
  let hit = 0; const words = []
  for (const g of qg) if (!STOP.has(g) && ng.has(g)) { hit++; words.push(g) }
  return { score: qg.size ? hit / Math.min(qg.size, 12) : 0, words }
}

/* ------------------------------------------------------------------ 主体 */
// 语义相近的门槛：字面不重合时（换了说法）靠向量接上；向量服务不可用时只按字面，缺口如实记进 gaps。
// 2026-12-14 用 bge-small-zh 对一条短约定实测 8 正 16 反：无关问题最高 0.565、正题最低 0.471，两者交叠，
// 所以向量只在 ≥0.6 时单独算数（不误召回），换说法主要靠本人配置的别名（整词出现在问题里就算相关）
const SIM_MIN = 0.6
export function createPartner({ config, vault, store, llm = null, principal = process.env.GALAXY_PRINCIPAL || '', session = process.env.GALAXY_SESSION || '', sample = process.env.GALAXY_SAMPLE === '1' }) {
  const db = store.state
  // 本模块里的项目名一律经登记表解析（同简称不同项目不串）；入口处用 strict 拦住有歧义的简称
  const projectName = (x) => projectKey(config, x)
  const projectAllowed = (p, project) => allowedIn(p, project, projectName)
  const strictProject = (project) => { if (project) projectKey(config, project, { strict: true }) }
  db.exec(`
    CREATE TABLE IF NOT EXISTS partner_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, principal TEXT NOT NULL, session TEXT NOT NULL,
      task_id TEXT, project TEXT, ref TEXT, detail TEXT, sample INTEGER NOT NULL DEFAULT 0, dedupe TEXT UNIQUE);
    CREATE TABLE IF NOT EXISTS partner_exceptions (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL, text TEXT NOT NULL, principal TEXT NOT NULL, ts TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS partner_tasks (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, project TEXT, role TEXT NOT NULL, goal TEXT NOT NULL, criteria TEXT NOT NULL,
      assigner TEXT NOT NULL, deliverer TEXT, verifier TEXT, status TEXT NOT NULL, receipt TEXT, receipt_hash TEXT,
      practice TEXT, missing TEXT, history TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL);`)
  const me = () => principalOf(config, principal)
  const need = (cap, project) => {
    strictProject(project)
    const p = me()
    if (p.anonymous) deny(`匿名调用者没有「${cap}」权限；由宿主启动时给出身份（GALAXY_PRINCIPAL），再由本人用 galaxy partner grant 授权`)
    if (!p.owner && !p.can.includes(cap)) deny(`${p.id} 没有「${cap}」权限`)
    if (project && !projectAllowed(p, project)) deny(`${p.id} 无权访问项目 ${projectName(project) || project}`)
    return p
  }
  /** 记事件；dedupe 相同则不重复记（重复回执不重复学习），返回是否新记。 */
  function event(kind, { task_id = null, project = '', ref = '', detail = {}, dedupe = null } = {}) {
    return db.prepare('INSERT OR IGNORE INTO partner_events(ts,kind,principal,session,task_id,project,ref,detail,sample,dedupe) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(now(), kind, me().id, session, task_id, projectName(project) || project || '', ref, JSON.stringify(detail), sample ? 1 : 0, dedupe).changes > 0
  }

  /* ---------------------------------------------------- 一、个人认知 */
  /**
   * 按身份、岗位、项目、场景取工作依据。返回采用的条目（带出处、适用范围、来源类别、命中原因）
   * 和未采用的条目及原因（不可见的只给数量和原因，不给内容）。
   */
  function context({ query = '', project = '', scene = '', environment = '', task_id = '', k = 8, asRole = null, qvec = null, vecError = '' } = {}) {
    const vecs = qvec ? store.vectors() : null
    const simOf = (id) => { const v = vecs?.get(id); if (!v) return 0; let d = 0; for (let i = 0; i < v.length; i++) d += v[i] * qvec[i]; return d }
    strictProject(project)
    let p = me()
    if (project && !projectAllowed(p, project)) {
      event('scope_denied', { task_id, project, detail: { query } })
      deny(`${p.id} 无权访问项目 ${projectName(project) || project}`)
    }
    // 派工时按接手岗位裁剪：只能比派工人更窄，不能更宽（匿名仍是匿名；非本人只保留自己本来就有的岗位）
    if (asRole) p = { ...p, owner: false, roles: p.owner ? [asRole] : p.roles.filter((r) => r === asRole) }
    const qg = grams(`${query} ${scene}`)
    const used = []; const skipped = []
    for (const note of vault.scan()) {
      if (!['principle', 'decision', 'fact', 'entity', 'experience', 'procedure'].includes(note.kind)) continue
      const why = []
      // 先看可见性：调用者看不到的条目，停用、过期了也只给原因，不给 id 和标题（标题可能就是那句约定本身）
      const hidden = visibleTo(note, p)
      if (hidden) { skipped.push({ id: null, title: null, reason: { private: '私有，仅本人可见', role_restricted: '限定其他岗位', anonymous: '匿名调用者只能看通用知识' }[hidden] }); continue }
      if (['archived', 'superseded'].includes(note.status)) { skipped.push({ id: note.id, title: note.title, reason: note.status === 'archived' ? '已停用' : '已被替代' }); continue }
      if (note.validUntil && note.validUntil < day()) { skipped.push({ id: note.id, title: note.title, reason: '已过期' }); continue }
      const m = /^project:(.+)$/.exec(note.scope || '')
      if (m) {
        if (!project || norm(projectName(m[1]) || m[1]) !== norm(projectName(project) || project)) { skipped.push({ id: note.id, title: note.title, reason: `只适用于项目 ${projectName(m[1]) || m[1]}` }); continue }
        why.push('项目匹配')
      }
      let ctxOk = true
      for (const [d, v] of [['scene', scene], ['environment', environment]]) {
        const allow = values(note.meta?.['applies_' + d])
        if (!allow.length) continue
        if (v && !allow.some((a) => norm(a) === norm(v))) { skipped.push({ id: note.id, title: note.title, reason: `适用${d === 'scene' ? '场景' : '环境'}是 ${allow.join('/')}` }); ctxOk = false; break }
        why.push(v ? `${d === 'scene' ? '场景' : '环境'}匹配` : `${d === 'scene' ? '场景' : '环境'}未给出，待核对`)
      }
      if (!ctxOk) continue
      const hard = note.kind === 'principle' && ['must', 'must_not'].includes(note.strength) && note.status === 'active'
      const ov = qg.size ? overlap(qg, note) : { score: 0, words: [] }
      const qn = norm(query)
      const alias = list(note.meta?.aliases).find((a) => a.length >= 2 && qn.includes(norm(a)))
      if (alias) { ov.score = Math.max(ov.score, 0.3); why.push(`别名命中：${alias}`) }
      const sim = qg.size ? simOf(note.id) : 0
      if (!hard && qg.size && ov.score < 0.15 && sim < SIM_MIN) continue
      if (hard) why.push('硬约束，始终带上')
      if (ov.words.length) why.push(`字面命中：${ov.words.slice(0, 6).join('、')}`)
      if (sim >= SIM_MIN) why.push(`语义相近 ${sim.toFixed(2)}`)
      const standing = note.status === 'active' ? 1 : 0.5
      used.push({ note, why, hard, score: (hard ? 1 : 0) + (ov.score + (sim >= SIM_MIN ? sim : 0)) * standing + (m ? 0.1 : 0) })
    }
    used.sort((a, b) => b.score - a.score)
    // 名额分开：硬约束再多也只占一部分，和问题相关的普通条目至少保留一半名额，不会被硬约束整体挤出预算
    const hardList = used.filter((x) => x.hard); const softList = used.filter((x) => !x.hard)
    const softTake = softList.slice(0, Math.max(k - hardList.length, Math.ceil(k / 2)))
    const hardTake = hardList.slice(0, Math.max(0, k - softTake.length))
    const top = [...hardTake, ...softTake]
    const kept = new Set(top)
    for (const x of used) if (!kept.has(x)) skipped.push({ id: x.note.id, title: x.note.title, reason: '相关度排在预算之外' })
    const exceptions = task_id ? db.prepare('SELECT id, text, principal, ts FROM partner_exceptions WHERE task_id=? ORDER BY ts').all(task_id) : []
    const items = top.map(({ note, why }) => ({
      id: note.id, title: note.title, kind: note.kind, status: note.status,
      source: PROVENANCE[provenanceOf(note)], scope: note.scope || 'personal',
      applies: { scene: values(note.meta?.applies_scene), environment: values(note.meta?.applies_environment) },
      text: oneLine(String(note.body || '').replace(/（未说明）|（未记录）/g, '')), provenance: { path: note.path, evidence: values(note.meta?.evidence).slice(0, 3), taught_by: note.meta?.taught_by || '' },
      why: why.join('；'), adoptable: note.status === 'active',
    }))
    const reasons = {}
    for (const x of skipped) reasons[x.reason] = (reasons[x.reason] || 0) + 1
    const gaps = []
    if (!items.length) gaps.push('没有找到相关的已知约定：按独立判断办，并请本人确认后再沉淀')
    if (items.some((i) => !i.adoptable)) gaps.push('有未确认条目：只能参考，不能当作授权或已确认事实')
    if (items.some((i) => /待核对/.test(i.why))) gaps.push('有条目缺场景信息，采用前先核对')
    if (qg.size && !qvec) gaps.push(`向量服务不可用${vecError ? `（${oneLine(vecError, 60)}）` : ''}：只按字面取，换了说法的约定可能漏掉`)
    const inherited = items.filter((i) => i.provenance.taught_by && i.provenance.taught_by !== p.id).map((i) => i.id)
    event('context', { task_id, project, ref: query.slice(0, 200), detail: { ids: items.map((i) => i.id), adoptable: items.filter((i) => i.adoptable).map((i) => i.id), inherited, skipped: reasons, as_role: asRole } })
    return { principal: { id: p.id, roles: p.roles, anonymous: p.anonymous }, project: projectName(project) || project || '', items, exceptions, skipped: reasons,
      // 诊断详情按权限给：只列调用者本来就能看到的条目（看不到的只按原因计数，不出 id 和标题）
      skipped_named: skipped.filter((x) => x.id).slice(0, 20), gaps }
  }

  /* ---------------------------------------------------- 二、决策学习 */
  const lifecycle = () => createKnowledgeLifecycle({ vault, store })
  const findByHash = (h) => vault.scan().find((n) => n.meta?.teach_hash === h)

  /**
   * 从授权的用户纠正或经选择的本地记录增量提议一条原则 / 决策。
   * - 只有本人（owner）的纠正且 confirm=true 才直接生效；其他一律候选。外来文本（source=external）永远是候选。
   * - once=true 是单次要求：只记为这个 task_id 的临时例外，不进长期库。
   * - 相同内容（同类型、同范围、同适用条件）不重复建卡，只补出处。dry_run 只返回将要写入的内容。
   */
  async function teach(a = {}) {
    const kind = ['principle', 'decision'].includes(a.kind) ? a.kind : 'decision'
    const statement = s(a.statement || a.decision)
    if (statement.length < 4) throw new PartnerError('invalid_input', '需要 statement（规范或决定本身）')
    const project = s(a.project)
    const p = need('teach', project)
    const source = ['correction', 'local', 'external'].includes(a.source) ? a.source : 'correction'
    const quote = s(a.quote, 600) || statement
    if (a.once) {
      const task_id = s(a.task_id, 120)
      if (!task_id) throw new PartnerError('invalid_input', '单次要求必须给出 task_id，只对这次任务生效')
      const id = 'exc-' + sha(`${task_id}\n${norm(statement)}`).slice(0, 12)
      const fresh = db.prepare('INSERT OR IGNORE INTO partner_exceptions(id,task_id,text,principal,ts) VALUES(?,?,?,?,?)').run(id, task_id, statement, p.id, now()).changes > 0
      event('exception', { task_id, project, ref: id, detail: { fresh }, dedupe: `exception:${id}` })
      return { exception: id, task_id, duplicate: !fresh, scope: '仅本次任务', note: '单次要求不写入长期库，也不改全局约定' }
    }
    const scope = a.project_only || a.scope === 'project' ? (projectName(project) || project ? `project:${projectName(project) || project}` : null) : 'personal'
    if (!scope) throw new PartnerError('invalid_input', '只对项目成立的约定要给出 project')
    const applies_scene = list(a.scene); const applies_environment = list(a.environment)
    const h = sha(JSON.stringify([kind, norm(statement), scope, applies_scene.map(norm).sort(), applies_environment.map(norm).sort()]))
    const title = s(a.title, 40) || oneLine(statement, 24)
    const body = kind === 'principle'
      ? `## 原则\n${statement}\n\n## 适用\n${s(a.applies_when) || '（未说明）'}\n\n## 例外\n${s(a.exceptions) || '（未说明）'}`
      : `## 情境\n${s(a.situation) || '（未记录）'}\n\n## 决定\n${statement}\n\n## 理由\n${s(a.reason) || '（未记录）'}\n\n## 放弃的方案\n${s(a.alternatives) || '（未记录）'}\n\n## 例外\n${s(a.exceptions) || '（未说明）'}`
    const ref = `partner:${source}:${sha(quote).slice(0, 12)}`
    const direct = source !== 'external' && p.owner && a.confirm === true
    const meta = {
      status: 'candidate', confidence: direct ? 0.9 : 0.5, scope, origin: source === 'external' ? 'external' : p.owner ? 'stated' : 'proposed',
      ...(kind === 'principle' ? { strength: ['must', 'must_not', 'prefer'].includes(a.strength) ? a.strength : 'prefer' } : {}),
      ...(applies_scene.length ? { applies_scene } : {}), ...(applies_environment.length ? { applies_environment } : {}),
      ...(list(a.audience).length ? { audience: list(a.audience) } : {}), ...(a.visibility === 'private' ? { visibility: 'private' } : {}),
      ...(list(a.tags).length ? { tags: list(a.tags) } : {}), ...(list(a.aliases).length ? { aliases: list(a.aliases) } : {}),
      ...(s(a.conflict_group) ? { conflict_group: s(a.conflict_group) } : {}),
      teach_hash: h, taught_by: p.id, taught_session: session, source_kind: source, source_quote: quote,
      evidence: [ref], sessions: session ? [session] : [], decision_state: direct ? '已确认' : '候选，待本人确认',
    }
    const existing = findByHash(h)
    if (a.dry_run) return { dry_run: true, duplicate: !!existing, would_write: existing ? { add_evidence: ref, to: existing.id } : { kind, title, scope, status: direct ? 'active' : 'candidate', body } }
    if (existing) {
      const before = existing.meta?.evidence || []
      vault.addEvidence(existing.path, { evidence: [ref], sessions: session ? [session] : [] })
      const repeat = event('teach', { project, ref: existing.id, detail: { duplicate: true, repeat_correction: values(before).includes(ref) ? false : true }, dedupe: `teach:${existing.id}:${ref}` })
      await store.sync(vault, null)
      return { id: existing.id, title: existing.title, duplicate: true, status: existing.status, counted: repeat, note: '同一约定已存在，只补了出处，没有新建' }
    }
    const note = vault.create({ kind, title, body, meta })
    await store.sync(vault, null)
    if (a.supersedes) await correct({ id: s(a.supersedes), action: 'archive', reason: `被新的约定 ${note.id} 取代：${oneLine(statement, 60)}` })
    let status = note.status
    if (direct) status = (await confirm({ id: note.id, proof: ref })).status
    event('teach', { project, ref: note.id, detail: { duplicate: false, kind, scope, direct, source }, dedupe: `teach:${note.id}:${ref}` })
    return { id: note.id, title: note.title, path: note.path, status, scope, duplicate: false, source: PROVENANCE[direct ? 'stated' : 'inferred'] }
  }

  /** 本人确认一条候选：复用 lifecycle 的生效规则（要有记录在案的核实证据）。只有 owner 能确认。 */
  async function confirm({ id, proof = '' } = {}) {
    const p = me()
    if (!p.owner) deny('只有本人能确认约定生效；岗位和匿名调用者的提议保持候选')
    await store.sync(vault, null)
    const note = store.getNote(s(id))
    if (!note) throw new PartnerError('not_found', `没有这条知识：${id}`)
    const ref = s(proof) || `partner:confirm:${p.id}:${sha(note.id + note.body).slice(0, 10)}`
    vault.updateMeta(note.path, { verified: true, evidence: [...new Set([...values(note.meta.evidence), ref])], decision_state: '已确认', confirmed_by: p.id })
    const r = await lifecycle().transition({ id: note.id, status: 'active', reason: '本人确认', actor: p.id, proof: ref })
    event('confirm', { ref: note.id, dedupe: `confirm:${note.id}` })
    return { id: r.id, title: r.title, status: r.status }
  }

  /** 纠正：停用（archive）或打回复核（review）一条约定，留下谁、为什么，历史可追溯。 */
  async function correct({ id, action = 'archive', reason = '' } = {}) {
    const p = me()
    if (!p.owner && !p.can.includes('teach')) deny(`${p.id} 没有纠正约定的权限`)
    if (!s(reason)) throw new PartnerError('invalid_input', '纠正要写明理由')
    await store.sync(vault, null)
    const note = store.getNote(s(id))
    if (!note) throw new PartnerError('not_found', `没有这条知识：${id}`)
    // 非本人只能打回复核，不能直接停用本人的约定
    const status = action === 'review' || !p.owner ? 'needs_review' : 'archived'
    const r = await lifecycle().transition({ id: note.id, status, reason: s(reason), actor: p.id })
    event('correct', { ref: note.id, detail: { status, reason: s(reason) } })
    return { id: r.id, title: r.title, status: r.status, history: JSON.parse(r.meta.lifecycle_history_json || '[]').length }
  }

  /**
   * 反馈：照做有效（confirmed）/ 无效（contradicted）/ 该想起没想起（missed）。
   * 同一任务对同一条的同一信号只记一次（重复回执不重复学习）；两次不同任务的反驳会把生效约定打回复核。
   */
  async function feedback({ id, signal, task_id = '', why = '', cause = '' } = {}) {
    const p = need('read')
    if (!['confirmed', 'contradicted', 'missed'].includes(signal)) throw new PartnerError('invalid_input', 'signal 只能是 confirmed、contradicted 或 missed')
    const tid = s(task_id, 120)
    if (!tid) throw new PartnerError('invalid_input', '反馈要带 task_id，用来去重和归因')
    await store.sync(vault, null)
    const note = s(id) ? store.getNote(s(id)) : null
    const CAUSES = ['missing_knowledge', 'recall_miss', 'scope_denied', 'wrong_adoption', 'not_verified']
    let c = CAUSES.includes(cause) ? cause : ''
    if (signal === 'missed' && !c) {
      const ctx = db.prepare("SELECT detail FROM partner_events WHERE kind='context' AND task_id=?").all(tid).map((r) => JSON.parse(r.detail || '{}'))
      c = !note ? 'missing_knowledge' : ctx.some((d) => (d.ids || []).includes(note.id)) ? 'wrong_adoption' : 'recall_miss'
    }
    if (signal === 'contradicted' && !c) c = 'wrong_adoption'
    const fresh = event('feedback', { task_id: tid, ref: note?.id || '', detail: { signal, why: s(why, 300), cause: c }, dedupe: `feedback:${tid}:${note?.id || 'none'}:${signal}` })
    if (note && fresh && signal !== 'missed') store.logUsage(note.id, signal, { session: 'partner', ref: `task:${tid}`, detail: s(why) })
    let review = null
    if (note && fresh && signal === 'contradicted' && note.status === 'active') {
      const tasks = db.prepare("SELECT COUNT(DISTINCT task_id) AS n FROM partner_events WHERE kind='feedback' AND ref=? AND json_extract(detail,'$.signal')='contradicted'").get(note.id).n
      if (tasks >= 2) review = (await lifecycle().transition({ id: note.id, status: 'needs_review', reason: `${tasks} 个独立任务反馈照做无效`, actor: p.id })).status
    }
    return { recorded: fresh, duplicate: !fresh, cause: c || null, ...(review ? { status: review } : {}) }
  }
  /* ---------------------------------------------------- 三、主助手与岗位 */
  const OPEN = ['assigned', 'delivered', 'returned', 'failed']
  const getTask = (id) => {
    const r = db.prepare('SELECT * FROM partner_tasks WHERE id=?').get(s(id, 120))
    if (!r) throw new PartnerError('not_found', `没有这个派工：${id}`)
    return { ...r, criteria: JSON.parse(r.criteria), receipt: r.receipt ? JSON.parse(r.receipt) : null, practice: r.practice ? JSON.parse(r.practice) : null, missing: r.missing ? JSON.parse(r.missing) : [], history: JSON.parse(r.history) }
  }
  function saveTask(t, patch, step) {
    const n = { ...t, ...patch, updated: now(), history: [...t.history, { at: now(), by: me().id, ...step }].slice(-40) }
    db.prepare(`UPDATE partner_tasks SET deliverer=?, verifier=?, status=?, receipt=?, receipt_hash=?, missing=?, history=?, updated=? WHERE id=?`)
      .run(n.deliverer, n.verifier, n.status, n.receipt ? JSON.stringify(n.receipt) : null, n.receipt_hash, JSON.stringify(n.missing || []), JSON.stringify(n.history), n.updated, n.id)
    return view(n)
  }
  const view = (t) => ({ task_id: t.id, title: t.title, project: t.project, role: t.role, goal: t.goal, criteria: t.criteria, assigner: t.assigner,
    deliverer: t.deliverer, verifier: t.verifier, status: t.status, missing: t.missing, attempts: t.history.filter((h) => h.step === 'receipt' && h.accepted_receipt).length,
    receipt: t.receipt && { files: t.receipt.files.map((f) => f.path), summary: t.receipt.summary }, history: t.history })

  /**
   * 派工：给接手岗位最小必要信息（目标、验收条件、按该岗位裁剪过的工作依据）。
   * 同一项目、岗位、目标的派工没结束前再派一次，返回 already_assigned，不重复派。
   */
  function assign({ title = '', project = '', role = '', goal = '', criteria = [], verifier = '', practice = null } = {}) {
    const p = need('assign', project)
    if (!s(role) || !s(goal) || !list(criteria).length) throw new PartnerError('invalid_input', '派工要有 role（接手岗位）、goal（目标）和至少一条 criteria（验收条件）')
    const id = 'task-' + sha(JSON.stringify([norm(projectName(project) || project), norm(role), norm(goal)])).slice(0, 12)
    const old = db.prepare('SELECT status FROM partner_tasks WHERE id=?').get(id)
    if (old && OPEN.includes(old.status) && old.status !== 'failed') throw new PartnerError('already_assigned', `这件事已派给 ${s(role)}，状态 ${old.status}；不重复派工`, { task_id: id })
    const pr = practice && s(practice.key) ? { key: s(practice.key, 80), steps: list(practice.steps).slice(0, 12), scene: s(practice.scene, 80) } : null
    const t = { id, title: s(title, 80) || oneLine(goal, 30), project: projectName(project) || project || '', role: s(role, 60), goal: s(goal), criteria: list(criteria).slice(0, 12),
      verifier: s(verifier, 120) || p.id }
    if (old) {
      saveTask(getTask(id), { status: 'assigned', missing: t.criteria, receipt: null, receipt_hash: null }, { step: 'reassigned', note: '上次失败或已结束后重新派工' })
      event('reassigned', { task_id: id, project, ref: t.role })
    } else {
      db.prepare(`INSERT INTO partner_tasks(id,title,project,role,goal,criteria,assigner,deliverer,verifier,status,receipt,receipt_hash,practice,missing,history,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, t.title, t.project, t.role, t.goal, JSON.stringify(t.criteria), p.id, null, t.verifier, 'assigned', null, null, pr ? JSON.stringify(pr) : null, JSON.stringify(t.criteria), JSON.stringify([{ at: now(), by: p.id, step: 'assigned' }]), now(), now())
      event('assigned', { task_id: id, project, ref: t.role, detail: { practice: pr?.key || null }, dedupe: `assigned:${id}` })
    }
    const basis = context({ query: `${t.title} ${t.goal}`, project, scene: pr?.scene || '', task_id: id, k: 5, asRole: t.role })
    return { ...view(getTask(id)), brief: { goal: t.goal, criteria: t.criteria, basis: basis.items.filter((i) => i.adoptable).map((i) => ({ id: i.id, text: i.text, source: i.source })), exceptions: basis.exceptions.map((e) => e.text), gaps: basis.gaps } }
  }

  /** 读文件当证据：路径、大小、内容哈希。文件不存在或为空就不算实物。 */
  function fileProof(f) {
    const path = resolve(String(f))
    try {
      const st = statSync(path)
      if (!st.isFile() || st.size === 0) return { path, ok: false, why: st.isFile() ? '文件为空' : '不是文件' }
      return { path, ok: true, size: st.size, hash: sha(readFileSync(path)) }
    } catch { return { path, ok: false, why: '文件不存在' } }
  }

  /**
   * 回执：接手岗位交付实物。evidence 是 {验收条件: 文件路径} 的对照；只有报错、没有文件的回执不收，
   * 与上一次完全相同的回执（同文件同内容同说明）返回 duplicate_receipt，不改状态、不重复计数。
   */
  function receipt({ task_id, files = [], evidence = {}, summary = '', error = '' } = {}) {
    const t = getTask(task_id)
    const p = need('read', t.project)
    if (!p.owner && !p.roles.includes(t.role)) deny(`${p.id} 不是接手岗位 ${t.role}，不能交回执`)
    if (['accepted', 'cancelled'].includes(t.status)) throw new PartnerError('already_closed', `派工已${t.status === 'accepted' ? '签收' : '取消'}，回执不再受理`, { task_id: t.id })
    const proofs = [...new Set([...list(files), ...Object.values(evidence || {}).flat().map(String)])].map(fileProof)
    const real = proofs.filter((x) => x.ok)
    const h = sha(JSON.stringify([real.map((x) => [x.path, x.hash]).sort(), s(summary), s(error)]))
    if (h === t.receipt_hash) {
      event('duplicate_receipt', { task_id: t.id, project: t.project })
      throw new PartnerError('duplicate_receipt', '和上一次回执完全相同，没有新证据；不重复处理', { task_id: t.id, status: t.status })
    }
    if (!real.length) {
      const failed = !!s(error)
      event(failed ? 'delivery_failed' : 'receipt_rejected', { task_id: t.id, project: t.project, detail: { error: s(error, 300), bad: proofs.map((x) => x.why) } })
      const v = saveTask(t, { status: failed ? 'failed' : t.status, receipt_hash: h, deliverer: p.id }, { step: 'receipt', accepted_receipt: false, why: failed ? '只有报错' : '没有实物文件' })
      return { ...v, signal: failed ? 'delivery_failed' : 'no_evidence', note: failed ? '交付失败：只有报错，没有产物。修复后重新回执，或由派工人重新派工' : '回执没有可核对的文件，不能进入验收', bad_files: proofs.filter((x) => !x.ok) }
    }
    const byCrit = {}
    for (const c of t.criteria) byCrit[c] = list(evidence?.[c]).map((x) => resolve(x)).filter((x) => real.some((r) => r.path === x))
    const missing = t.criteria.filter((c) => !byCrit[c].length)
    const rec = { files: real.map(({ path, size, hash }) => ({ path, size, hash })), by_criterion: byCrit, summary: s(summary), at: now() }
    event('receipt', { task_id: t.id, project: t.project, detail: { files: real.length, missing } })
    const v = saveTask(t, { status: 'delivered', receipt: rec, receipt_hash: h, missing, deliverer: p.id }, { step: 'receipt', accepted_receipt: true, files: real.length, missing })
    return { ...v, signal: missing.length ? 'evidence_incomplete' : 'ready_for_signoff', bad_files: proofs.filter((x) => !x.ok) }
  }
  /**
   * 签收：验收人重新读一遍回执里的文件（内容哈希要和交付时一致），缺证据或文件变了都拒收。
   * decision=return 打回并写明缺什么；派出、交付都不等于完成，只有 accepted 才算。
   */
  async function signoff({ task_id, decision = 'accept', note = '', missing = [] } = {}) {
    const t = getTask(task_id)
    const p = need('sign', t.project)
    if (!p.owner && p.id !== t.verifier) deny(`验收人是 ${t.verifier}，${p.id} 不能签收`)
    if (t.status === 'accepted') throw new PartnerError('already_closed', '已经签收过，不重复签收', { task_id: t.id })
    if (t.status !== 'delivered') throw new PartnerError('not_ready', `状态是 ${t.status}，没有可验收的回执`, { task_id: t.id, missing: t.missing })
    if (decision === 'return') {
      const why = list(missing).length ? list(missing) : [s(note) || '验收人打回']
      event('returned', { task_id: t.id, project: t.project, detail: { why }, dedupe: `returned:${t.id}:${t.receipt_hash}` })
      const v = saveTask(t, { status: 'returned', missing: why }, { step: 'returned', why })
      await practiceOutcome(t, false)
      return { ...v, signal: 'returned' }
    }
    const changed = t.receipt.files.map((f) => ({ f, now: fileProof(f.path) })).filter(({ f, now: x }) => !x.ok || x.hash !== f.hash)
    if (changed.length || t.missing.length) {
      const why = [...changed.map(({ f, now: x }) => `${f.path}：${x.ok ? '交付后内容变了' : x.why}`), ...t.missing.map((c) => `缺证据：${c}`)]
      event('signoff_refused', { task_id: t.id, project: t.project, detail: { why }, dedupe: `refused:${t.id}:${t.receipt_hash}` })
      const v = saveTask(t, { status: 'returned', missing: why }, { step: 'signoff_refused', why })
      await practiceOutcome(t, false)
      return { ...v, signal: changed.length ? 'evidence_changed' : 'evidence_incomplete', refused: why }
    }
    const first = !t.history.some((h) => ['returned', 'signoff_refused', 'reassigned'].includes(h.step) || (h.step === 'receipt' && !h.accepted_receipt))
    event('accepted', { task_id: t.id, project: t.project, detail: { first_pass: first, practice: t.practice?.key || null, deliverer: t.deliverer }, dedupe: `accepted:${t.id}` })
    const v = saveTask(t, { status: 'accepted', missing: [] }, { step: 'accepted', note: s(note) })
    await practiceOutcome(t, true)
    return { ...v, signal: 'accepted', first_pass: first }
  }

  function cancel({ task_id, reason = '' } = {}) {
    const t = getTask(task_id)
    const p = need('assign', t.project)
    if (!p.owner && p.id !== t.assigner) deny(`只有派工人 ${t.assigner} 能取消`)
    if (t.status === 'accepted') throw new PartnerError('already_closed', '已签收的派工不能取消')
    event('cancelled', { task_id: t.id, project: t.project, detail: { reason: s(reason) } })
    return saveTask(t, { status: 'cancelled' }, { step: 'cancelled', reason: s(reason) })
  }

  /** 台账：只列调用者有权看的项目；每件事谁交付、谁验收、什么状态、缺什么证据。 */
  function tasks({ status = '', project = '' } = {}) {
    const p = need('read', project)
    return db.prepare('SELECT id FROM partner_tasks ORDER BY updated DESC').all().map((r) => getTask(r.id))
      .filter((t) => (!status || t.status === status) && (!project || norm(t.project) === norm(projectName(project) || project)) && projectAllowed(p, t.project || '*'))
      .filter((t) => p.owner || t.assigner === p.id || t.verifier === p.id || p.roles.includes(t.role))
      .map((t) => { const { history, ...v } = view(t); return { ...v, steps: history.length } })
  }

  /* ---------------------------------------------------- 四、经验转流程 */
  const procOf = (key) => vault.scan().find((n) => n.kind === 'procedure' && n.meta?.practice_key === key && !['archived', 'superseded'].includes(n.status))
  /** 一个做法在独立任务里的战绩：按 task_id 去重，同一任务重试只算一次（以最后结果为准）。 */
  function practiceStats(key) {
    const rows = db.prepare('SELECT id FROM partner_tasks').all().map((r) => getTask(r.id)).filter((t) => t.practice?.key === key)
    const ok = rows.filter((t) => t.status === 'accepted')
    // 反例：最终没签收的，以及中途打回、拒收、只交报错或失败后重派过的（即便后来签收）
    const bad = rows.filter((t) => ['returned', 'failed'].includes(t.status) || t.history.some((h) => ['returned', 'signoff_refused', 'reassigned'].includes(h.step) || (h.step === 'receipt' && !h.accepted_receipt)))
    return { tasks: rows, ok, bad, independent_goals: new Set(ok.map((t) => norm(t.goal))).size }
  }

  /** 生效流程在新任务里失败：记反例；两个独立任务失败就打回复核（失败反馈影响下次使用）。 */
  async function practiceOutcome(t, success) {
    if (!t.practice?.key) return
    const proc = procOf(t.practice.key)
    if (!proc) return
    store.logUsage(proc.id, success ? 'confirmed' : 'contradicted', { session: 'partner', ref: `task:${t.id}`, detail: success ? '按流程交付并签收' : '按流程交付被打回' })
    if (success || proc.status !== 'active') return
    const n = db.prepare("SELECT COUNT(DISTINCT ref) AS n FROM usage WHERE note_id=? AND event='contradicted' AND session='partner'").get(proc.id).n
    if (n >= 2) await lifecycle().transition({ id: proc.id, status: 'needs_review', reason: `${n} 个独立任务按此流程交付被打回`, actor: me().id })
  }

  const label = (x) => oneLine(x, 40).replace(/[\[\]{}()|"<>]/g, ' ').trim() || '步骤'
  /**
   * 把多个独立任务里签收通过的同一做法提成候选流程（带适用边界、验收方式和反例）。
   * 少于 min_tasks 个不同目标的签收不提；已有同名流程只补证据。生效仍要本人 confirm，可用 correct 撤销。
   */
  async function promote({ key, min_tasks = 2, dry_run = false } = {}) {
    const p = need('teach')
    const k = s(key, 80)
    if (!k) throw new PartnerError('invalid_input', '要给出做法的 key（派工时 practice.key）')
    const st = practiceStats(k)
    const evidence = st.ok.map((t) => `partner:task:${t.id}`)
    if (st.independent_goals < Math.max(2, Number(min_tasks) || 2)) {
      return { promoted: false, signal: 'insufficient_evidence', independent_successes: st.independent_goals, needed: Math.max(2, Number(min_tasks) || 2),
        note: '同一任务的重试只算一次；需要更多不同目标的签收证据' }
    }
    const existing = procOf(k)
    if (existing) {
      if (!dry_run) { vault.addEvidence(existing.path, { evidence }); await store.sync(vault, null) }
      return { promoted: false, duplicate: true, id: existing.id, status: existing.status, independent_successes: st.independent_goals }
    }
    const steps = st.ok[0].practice.steps.length ? st.ok[0].practice.steps : [st.ok[0].goal]
    const projects = [...new Set(st.ok.map((t) => t.project).filter(Boolean))]
    const scenes = [...new Set(st.ok.map((t) => t.practice.scene).filter(Boolean))]
    const criteria = [...new Set(st.ok.flatMap((t) => t.criteria))]
    const graph = steps.map((x, i) => `S${i + 1}[${label(x)}]`).join(' --> ')
    const body = [`## 流程图`, '```mermaid', 'flowchart TD', `  ${graph}`, '```', '', '## 节点',
      ...steps.map((x, i) => `### S${i + 1} ${label(x)}\n- 类型：增量\n- 做法：${oneLine(x, 200)}`), '',
      '## 适用边界', `- 项目：${projects.join('、') || '不限'}`, `- 场景：${scenes.join('、') || '未限定'}`, `- 依据：${st.independent_goals} 个不同目标的任务签收通过`, '',
      '## 验收', ...criteria.map((c) => `- ${c}`), '',
      '## 反例', ...(st.bad.length ? st.bad.map((t) => `- ${t.title}：${(t.missing || []).join('；') || t.status}`) : ['- （暂无）'])].join('\n')
    const title = `做法 ${label(k)}`
    if (dry_run) return { dry_run: true, would_write: { kind: 'procedure', title, body } }
    const note = vault.create({ kind: 'procedure', title, body, meta: { status: 'candidate', practice_key: k, domain: projects.length === 1 ? projects[0] : '', triggers: [k, ...scenes],
      ...(projects.length === 1 ? { scope: `project:${projects[0]}` } : {}), ...(scenes.length ? { applies_scene: scenes } : {}), evidence, origin: 'proposed', taught_by: p.id, version: 1 } })
    await store.sync(vault, null)
    event('promoted', { ref: note.id, detail: { key: k, tasks: st.ok.map((t) => t.id) }, dedupe: `promoted:${note.id}` })
    return { promoted: true, id: note.id, title: note.title, path: note.path, status: note.status, independent_successes: st.independent_goals, counterexamples: st.bad.length }
  }
  /* ---------------------------------------------------- 五、成长评估 */
  const CAUSE_LABEL = { missing_knowledge: '缺少知识', recall_miss: '召回未命中', scope_denied: '范围不允许', wrong_adoption: '采用错误', not_verified: '执行未验收' }
  const ratio = (num, den) => ({ numerator: num, denominator: den, value: den ? Math.round((num / den) * 1000) / 1000 : 'unknown' })

  /** 从事件流水算指标。sample=true 只算样例事件，false 只算真实事件；二者从不混算。 */
  function metrics({ project = '', sample: wantSample = false } = {}) {
    const rows = db.prepare('SELECT * FROM partner_events WHERE sample=? ORDER BY seq').all(wantSample ? 1 : 0)
      .filter((r) => !project || norm(r.project) === norm(projectName(project) || project))
      .map((r) => ({ ...r, detail: JSON.parse(r.detail || '{}') }))
    const notes = new Map(vault.scan().map((n) => [n.id, n]))
    const fb = rows.filter((r) => r.kind === 'feedback')
    const consist = fb.filter((r) => ['confirmed', 'contradicted'].includes(r.detail.signal))
    const teach = rows.filter((r) => r.kind === 'teach')
    const accepted = rows.filter((r) => r.kind === 'accepted')
    const assigned = new Set(rows.filter((r) => ['assigned', 'reassigned'].includes(r.kind)).map((r) => r.task_id))
    const touched = new Set(rows.filter((r) => ['returned', 'signoff_refused', 'reassigned', 'receipt_rejected', 'delivery_failed'].includes(r.kind)).map((r) => r.task_id))
    const ctx = rows.filter((r) => r.kind === 'context' && (r.detail.adoptable || []).length)
    const inherits = ctx.filter((r) => (r.detail.adoptable || []).some((id) => {
      const n = notes.get(id); if (!n) return false
      return (n.meta?.taught_session && n.meta.taught_session !== r.session) || (n.meta?.taught_by && n.meta.taught_by !== r.principal)
    }))
    const failures = []
    for (const r of fb.filter((x) => x.detail.signal !== 'confirmed')) failures.push({ cause: r.detail.cause || 'wrong_adoption', task_id: r.task_id, ref: r.ref, why: r.detail.why || '' })
    for (const r of rows.filter((x) => x.kind === 'scope_denied')) failures.push({ cause: 'scope_denied', task_id: r.task_id, ref: r.ref, why: r.detail.query || '' })
    for (const r of rows.filter((x) => ['signoff_refused', 'receipt_rejected', 'delivery_failed', 'returned'].includes(x.kind))) failures.push({ cause: 'not_verified', task_id: r.task_id, ref: r.kind, why: [].concat(r.detail.why || r.detail.error || r.detail.bad || []).join('；') })
    const byCause = Object.fromEntries(Object.keys(CAUSE_LABEL).map((c) => [c, failures.filter((f) => f.cause === c).length]))
    const missingData = []
    if (!consist.length) missingData.push('没有照做有效/无效的反馈，个人决策一致率未知')
    if (!teach.length) missingData.push('没有教学/纠正事件，重复纠正率未知')
    if (!accepted.length) missingData.push('没有签收事件，首次验收通过率未知')
    if (!assigned.size) missingData.push('没有派工事件，人工干预率未知')
    if (!ctx.length) missingData.push('没有取用工作依据的事件，继承率未知')
    return {
      kind: wantSample ? 'sample' : 'real', events: rows.length, project: projectName(project) || project || '',
      metrics: {
        decision_consistency: { label: '个人决策一致', ...ratio(consist.filter((r) => r.detail.signal === 'confirmed').length, consist.length), basis: '照做有效 / (有效+无效) 的反馈' },
        repeat_correction: { label: '重复纠正', ...ratio(teach.filter((r) => r.detail.duplicate && r.detail.repeat_correction).length, teach.length), basis: '同一约定被再次纠正 / 全部教学与纠正（越低越好）' },
        first_pass: { label: '首次验收通过', ...ratio(accepted.filter((r) => r.detail.first_pass).length, accepted.length), basis: '一次签收通过 / 全部签收' },
        intervention: { label: '人工干预', ...ratio([...assigned].filter((t) => touched.has(t)).length, assigned.size), basis: '经过打回、拒收、失败或重派的派工 / 全部派工（越低越好）' },
        inheritance: { label: '跨会话或跨岗位继承', ...ratio(inherits.length, ctx.length), basis: '采用了其他会话或其他人教的约定 / 有可采用依据的取用' },
      },
      failures_by_cause: Object.fromEntries(Object.entries(byCause).map(([c, n]) => [CAUSE_LABEL[c], n])),
      failure_samples: failures.slice(-10).map((f) => ({ ...f, cause: CAUSE_LABEL[f.cause] || f.cause })),
      missing_data: missingData,
    }
  }

  /** 分场景回放：按项目把派工、回执、签收、反馈按时间排开，看每件事卡在哪一步。 */
  function replay({ project = '', task_id = '', sample: wantSample = null } = {}) {
    need('read', project)
    const rows = db.prepare('SELECT seq, ts, kind, principal, session, task_id, project, ref, detail, sample FROM partner_events ORDER BY seq').all()
      .filter((r) => (wantSample === null || r.sample === (wantSample ? 1 : 0)) && (!project || norm(r.project) === norm(projectName(project) || project)) && (!task_id || r.task_id === task_id))
    const scenes = {}
    for (const r of rows) (scenes[r.project || '（个人通用）'] ||= []).push({ ts: r.ts, kind: r.kind, who: r.principal, session: r.session, task_id: r.task_id, ref: r.ref, sample: !!r.sample, detail: JSON.parse(r.detail || '{}') })
    return { scenes }
  }

  /** 报告：真实指标与样例指标分开写，附分子分母、缺失数据和失败样例。写到 out 或 <stateDir>/reports/。 */
  function report({ project = '', out = '' } = {}) {
    need('read', project)
    const real = metrics({ project, sample: false }); const smp = metrics({ project, sample: true })
    const sec = (m, head) => [`## ${head}（事件 ${m.events} 条）`, '', '| 指标 | 分子 | 分母 | 值 | 口径 |', '|---|---|---|---|---|',
      ...Object.values(m.metrics).map((x) => `| ${x.label} | ${x.numerator} | ${x.denominator} | ${x.value === 'unknown' ? '未知' : x.value} | ${x.basis} |`), '',
      '失败归因：' + Object.entries(m.failures_by_cause).map(([k, v]) => `${k} ${v}`).join('，'), '',
      ...(m.missing_data.length ? ['缺失数据：', ...m.missing_data.map((x) => `- ${x}`), ''] : []),
      ...(m.failure_samples.length ? ['失败样例：', ...m.failure_samples.map((f) => `- [${f.cause}] ${f.task_id || '-'} ${f.ref || ''} ${oneLine(f.why, 80)}`), ''] : [])].join('\n')
    const text = [`# 主助手成长评估${project ? ' · ' + (projectName(project) || project) : ''}`, '', `生成时间：${now()}；只从事件流水计算，无数据标未知。`, '',
      sec(real, '真实使用'), sec(smp, '样例回放（不计入真实指标）')].join('\n')
    const file = s(out, 500) ? resolve(out) : join(config.stateDir, 'reports', `partner-${day()}.md`)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, text + '\n')
    return { path: file, real, sample: smp }
  }

  // 对外的 context 不接受 asRole：参数里的岗位名不算授权，只有派工内部按接手岗位裁剪时才用
  const publicContext = async ({ asRole, qvec, ...a } = {}) => {
    let v = null; let err = ''
    const q = s(a.query)
    if (q && llm) {
      try { v = (await llm.embed([`${config.retrieval?.queryPrefix || ''}${q.slice(0, 500)}`]))[0] } catch (e) { err = e.message }
    } else if (q) err = '没有向量客户端'
    return context({ ...a, qvec: v, vecError: err })
  }
  return { whoami: () => { const p = me(); return { id: p.id, anonymous: p.anonymous, roles: p.roles, projects: p.projects, can: p.can, owner: p.owner } },
    context: publicContext, teach, confirm, correct, feedback, assign, receipt, signoff, cancel, tasks, promote, metrics, replay, report }
}
