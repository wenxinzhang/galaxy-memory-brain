/**
 * 本地记忆同步：把本人选定的本地记忆来源，按变化同步进现有共享库（vault 原则卡 + store 索引），不另建记忆库。
 *
 * 来源只能由本人（授权表里的 owner，身份取自宿主给的 GALAXY_PRINCIPAL）登记，写在 <stateDir>/memory-sources.json。
 * 支持两种格式：
 *   daily-lines    按日期逐行的记忆文件：目录下 YYYY-MM-DD*.md，每行「- 主题：内容」；同主题后一天的写法是前一条的修订
 *   claude-memory  Claude Code 的 auto-memory 目录：除 MEMORY.md 外每个 .md 是一条，文件名即主题
 *
 * 三种变化分开处理：
 *   同源修订  同一来源、同一主题，内容变了 → 新版本生效，旧版本停用并记墓碑，旧版本的派生卡打回复核
 *   删除      来源可读，但这条主题不见了 → 停用并记墓碑
 *   不可达    目录不存在、读不了、或一次性全部消失 → 不改任何东西，只记一次不可达（不误删）
 * 墓碑里的旧内容（同来源同主题同哈希）再出现，一律拒绝重新发布：旧客户端带着旧副本重连也复活不了。
 *
 * 权限只看本人写的来源配置，文件文字只能收窄、不能放宽：
 *   [私人] → 仅本人；[推断] 或句末问号 → 候选；[本次] → 不进长期库；（至YYYY-MM-DD）→ 过期时间
 *   凭据样式的内容一律不写入（只记哈希）；含个人路径、住址、电话的内容默认仅本人，除非本人配置的 route 把它分给某个岗位
 *   来源没有 --confirmed：全部候选；没有 --share：全部仅本人
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createKnowledgeLifecycle } from './lifecycle.js'
import { PartnerError, principalOf } from './partner.js'

const SOURCES_FILE = 'memory-sources.json'
const FORMATS = ['daily-lines', 'claude-memory']
const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
const norm = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
const s = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
const list = (v) => [].concat(v ?? []).map((x) => String(x).trim()).filter(Boolean)
const now = () => new Date().toISOString()
const deny = (m) => { throw new PartnerError('permission_denied', m) }

// 凭据样式：口令、令牌、密钥、私钥、带等号或冒号的长串（按词表拼出，避免规则本身被当成凭据）
const CRED_WORDS = ['pass' + 'word', 'pass' + 'wd', 'tok' + 'en', 'sec' + 'ret', 'api[_-]?key', 'access[_-]?key', '密' + '码', '口' + '令', '令' + '牌', '密' + '钥', '验证码']
export const CREDENTIAL = new RegExp(`(${CRED_WORDS.join('|')})\\s*[:：=]\\s*\\S{4,}|\\bsk-[A-Za-z0-9]{16,}|\\bgh[pousr]_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY`, 'i')
export const PERSONAL =/([A-Za-z]:\\|\/Users\/|\/home\/|~\/|桌面|Desktop|家里|住址|身份证|手机号|1[3-9]\d{9})/i

/* ------------------------------------------------------------------ 来源登记（只有本人） */
export function readSources(config) {
  const f = join(config.stateDir, SOURCES_FILE)
  if (!existsSync(f)) return { sources: {} }
  try { const j = JSON.parse(readFileSync(f, 'utf8')); return { sources: j?.sources && typeof j.sources === 'object' ? j.sources : {} } } catch { return { sources: {} } }
}
function owner(config, actor) {
  const p = principalOf(config, actor)
  if (p.anonymous) deny('没有可信身份（GALAXY_PRINCIPAL 未设置或不在授权表），不能登记记忆来源')
  if (!p.owner) deny(`${p.id} 不是本人，只有本人能选择接入哪些本地记忆来源`)
  return p
}
/** 登记或修改一个来源。route 形如「报销=报销岗」：内容含「报销」的条目只给报销岗。 */
export function writeSource(config, actor, name, { path = '', format = 'daily-lines', share = false, confirmed = false, routes = [], audience = [], project = '', remove = false } = {}) {
  const p = owner(config, actor)
  const id = s(name, 60)
  if (!/^[\w.-]{2,60}$/.test(id)) throw new PartnerError('invalid_input', '来源名只能用字母、数字和 . _ -')
  const all = readSources(config)
  if (remove) delete all.sources[id]
  else {
    if (!FORMATS.includes(format)) throw new PartnerError('invalid_input', `format 只能是 ${FORMATS.join('、')}`)
    if (!s(path)) throw new PartnerError('invalid_input', '需要 --path（本地记忆目录）')
    // route：「关键词|同义词=岗位|岗位」。内容含任一关键词的条目只给这些岗位；这组词同时记为条目的别名，
    // 让换了说法的提问也能对上（词是本人配置的，不是代码写死，也不来自记忆文件本身）
    const rs = list(routes).map((r) => { const [m, roles] = r.split('='); return { match: list(String(m || '').split('|')).filter((w) => w.length >= 2).slice(0, 12), audience: list(String(roles || '').split('|')) } })
    if (rs.some((r) => !r.match.length || !r.audience.length)) throw new PartnerError('invalid_input', 'route 写成「关键词|同义词=岗位|岗位」，关键词至少两个字')
    all.sources[id] = { path: resolve(path), format, share: !!share, confirmed: !!confirmed, routes: rs, audience: list(audience), ...(s(project, 120) ? { project: s(project, 120) } : {}), added_by: p.id, updated: now() }
  }
  mkdirSync(config.stateDir, { recursive: true })
  writeFileSync(join(config.stateDir, SOURCES_FILE), JSON.stringify(all, null, 2) + '\n', { mode: 0o600 })
  return remove ? { removed: id, note: '只是不再同步；已同步的条目保持现状，要撤回请删掉记忆行后再同步一次' } : { source: id, ...all.sources[id] }
}

/* ------------------------------------------------------------------ 解析 */
const FLAG = { private: /[[［(（]私人[\]］)）]|#私人/, inferred: /[[［(（]推断[\]］)）]|[?？]\s*$/, once: /[[［(（]本次[\]］)）]/ }
const UNTIL = /[（(]至\s*(\d{4}-\d{2}-\d{2})[)）]/
function item(source, key, raw, file, date) {
  const text = raw.replace(/[[［(（](私人|推断|本次)[\]］)）]|#私人/g, '').replace(UNTIL, '').trim()
  const topic = /^([^：:\s]{1,16})[：:]/.exec(text)?.[1] || ''
  return { source, key: key || (topic ? `topic:${norm(topic)}` : `line:${sha(norm(text)).slice(0, 12)}`), topic, text, file, date, hash: sha(norm(text)).slice(0, 16),
    private: FLAG.private.test(raw), inferred: FLAG.inferred.test(raw), once: FLAG.once.test(raw), valid_until: UNTIL.exec(raw)?.[1] || null }
}
/** 读一个来源：返回 {reachable, items, files}。读不到不抛错，交给调用方按「不可达」处理。 */
export function readSource(name, src) {
  let files
  try {
    if (!statSync(src.path).isDirectory()) return { reachable: false, why: '来源不是目录', items: [] }
    files = readdirSync(src.path).filter((f) => f.endsWith('.md')).sort()
  } catch (e) { return { reachable: false, why: e.code === 'ENOENT' ? '目录不存在' : `读不了（${e.code || e.message}）`, items: [] } }
  const byKey = new Map()
  for (const f of files) {
    let raw
    try { raw = readFileSync(join(src.path, f), 'utf8') } catch (e) { return { reachable: false, why: `文件读不了：${f}`, items: [] } }
    if (src.format === 'daily-lines') {
      const date = /^(\d{4}-\d{2}-\d{2})/.exec(f)?.[1]
      if (!date) continue
      for (const line of raw.split('\n')) {
        const m = /^\s*[-*]\s+(.{4,600})$/.exec(line)
        if (!m) continue
        const it = item(name, '', m[1], f, date)
        byKey.set(it.key, it) // 文件按日期排序：同主题后写的覆盖先写的（同源修订）
      }
    } else if (f !== 'MEMORY.md') {
      const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, '').replace(/^#.*$/gm, '').trim()
      const fm = /^---\n([\s\S]*?)\n---/.exec(raw)?.[1] || ''
      const title = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim() || basename(f, '.md')
      if (body.length >= 4) byKey.set(`file:${f}`, item(name, `file:${f}`, `${title}：${body.slice(0, 600).replace(/\s+/g, ' ')}`, f, ''))
    }
  }
  return { reachable: true, items: [...byKey.values()], files: files.length }
}
/* ------------------------------------------------------------------ 同步 */
const LOCK = 'memsync.lock'
/** 跨进程互斥：同一个库同一时刻只有一个同步在写。拿不到锁就等，超过 20 秒的旧锁视为残留。 */
async function withLock(config, fn) {
  mkdirSync(config.stateDir, { recursive: true })
  const f = join(config.stateDir, LOCK)
  const until = Date.now() + 15_000
  for (;;) {
    try { closeSync(openSync(f, 'wx')); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      try { if (Date.now() - statSync(f).mtimeMs > 20_000) { unlinkSync(f); continue } } catch { continue }
      if (Date.now() > until) throw new PartnerError('busy', '另一个同步正在进行，稍后重试')
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  try { return await fn() } finally { try { unlinkSync(f) } catch { /* 已被清理 */ } }
}

export function createMemsync({ config, vault, store, llm = null, principal = process.env.GALAXY_PRINCIPAL || '', session = process.env.GALAXY_SESSION || '' }) {
  const db = store.state
  db.exec(`
    CREATE TABLE IF NOT EXISTS memsync_items (source TEXT NOT NULL, key TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL,
      note_id TEXT, state TEXT NOT NULL, file TEXT, updated TEXT NOT NULL, PRIMARY KEY (source, key));
    CREATE TABLE IF NOT EXISTS memsync_tombstones (source TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, version INTEGER NOT NULL,
      reason TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY (source, key, hash));
    CREATE TABLE IF NOT EXISTS memsync_runs (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, source TEXT NOT NULL, principal TEXT NOT NULL,
      session TEXT NOT NULL, reachable INTEGER NOT NULL, dry_run INTEGER NOT NULL, summary TEXT NOT NULL);`)
  const lifecycle = createKnowledgeLifecycle({ vault, store })
  const row = (src, key) => db.prepare('SELECT * FROM memsync_items WHERE source=? AND key=?').get(src, key)
  const dead = (src, key, hash) => !!db.prepare('SELECT 1 FROM memsync_tombstones WHERE source=? AND key=? AND hash=?').get(src, key, hash)
  const bury = (src, key, hash, version, reason) => db.prepare('INSERT OR IGNORE INTO memsync_tombstones VALUES(?,?,?,?,?,?)').run(src, key, hash, version, reason, now())

  /** 按本人配置决定一条的去向；文件文字只能收窄。 */
  function classify(it, src, name) {
    if (it.once) return { skip: '单次要求，不进长期库' }
    if (CREDENTIAL.test(it.text)) return { skip: '疑似凭据，不写入（只记哈希）' }
    if (it.valid_until && it.valid_until < now().slice(0, 10)) return { skip: '已过期' }
    const routed = src.routes.filter((r) => list(r.match).some((w) => norm(it.text).includes(norm(w))))
    const aliases = [...new Set(routed.flatMap((r) => list(r.match)))]
    const audience = [...new Set(routed.length ? routed.flatMap((r) => r.audience) : src.audience)]
    let visibility = ''; const why = []
    if (it.private) { visibility = 'private'; why.push('记忆里标了私人') } else if (!src.share) { visibility = 'private'; why.push('来源未允许分享') } else if (PERSONAL.test(it.text) && !routed.length) { visibility = 'private'; why.push('含个人信息，默认仅本人') }
    if (routed.length) why.push(`按本人配置分给 ${audience.join('、')}`)
    const others = db.prepare("SELECT * FROM memsync_items WHERE key=? AND source<>? AND state IN ('active','candidate') AND hash<>?").all(it.key, name, it.hash)
    const conflict = it.topic && others.length ? others : []
    const active = src.confirmed && !it.inferred && !conflict.length
    if (!src.confirmed) why.push('来源未声明为本人确认，待确认')
    if (it.inferred) why.push('标了推断，待确认')
    if (conflict.length) why.push(`与来源 ${conflict.map((c) => c.source).join('、')} 冲突，待确认`)
    return { audience, visibility, active, conflict, why, aliases }
  }

  /** 已停用/改过的条目，把从它派生出的卡打回复核（引用了它的 id，或正文原样带着它的话）。 */
  async function invalidateDerived(old, actor, reason) {
    const quote = norm(old.meta?.source_quote || '')
    const hit = store.allNotes("status IN ('active','candidate')").filter((n) => n.id !== old.id && (
      list(n.meta?.restricted_from).includes(old.id) || list(n.meta?.derived_from).some((d) => d === old.id || d === old.title)
      || (quote.length >= 8 && norm(n.body).includes(quote))))
    for (const n of hit) await lifecycle.transition({ id: n.id, status: 'needs_review', reason: `${reason}（派生自 ${old.id}）`, actor })
    return hit.map((n) => n.id)
  }

  async function retire(r, actor, reason) {
    bury(r.source, r.key, r.hash, r.version, reason)
    const old = r.note_id ? store.getNote(r.note_id) : null
    let derived = []
    if (old && !['archived', 'superseded'].includes(old.status)) {
      await lifecycle.transition({ id: old.id, status: 'archived', reason, actor })
      derived = await invalidateDerived(old, actor, reason)
    }
    return derived
  }

  async function write(it, c, src, name, version, actor) {
    const ref = `memsync:${name}:${it.key}:v${version}:${it.hash}`
    const title = (it.topic || it.text).slice(0, 24) + (version > 1 ? ` v${version}` : '')
    const note = vault.create({ kind: 'principle', title, body: `## 原则\n${it.text}\n\n## 适用\n（未说明）\n\n## 例外\n（未说明）`, meta: {
      status: 'candidate', strength: 'prefer', scope: src.project ? `project:${src.project}` : 'personal', origin: src.confirmed ? 'stated' : 'proposed', confidence: c.active ? 0.9 : 0.5,
      ...(c.audience.length ? { audience: c.audience } : {}), ...(c.visibility ? { visibility: c.visibility } : {}), ...(it.valid_until ? { valid_until: it.valid_until } : {}),
      ...(it.topic ? { tags: [it.topic], conflict_group: `memsync:${it.key}` } : {}), ...(c.aliases.length ? { aliases: c.aliases } : {}),
      source_kind: 'local', source_quote: it.text, taught_by: src.added_by, taught_session: session, evidence: [ref], sessions: session ? [session] : [],
      mem_source: name, mem_key: it.key, mem_version: version, mem_hash: it.hash, mem_file: it.file, mem_date: it.date || null,
      decision_state: c.active ? '已确认' : '候选，待本人确认', share_reason: c.why.join('；'),
    } })
    if (c.active) {
      vault.updateMeta(note.path, { verified: true, confirmed_by: src.added_by })
      await store.sync(vault, null)
      await lifecycle.transition({ id: note.id, status: 'active', reason: '本人确认的本地记忆来源', actor, proof: ref })
    }
    for (const o of c.conflict) {
      const n = o.note_id && store.getNote(o.note_id)
      if (n && n.status === 'active') await lifecycle.transition({ id: n.id, status: 'needs_review', reason: `与来源 ${name} 的同主题条目冲突，待本人确认`, actor })
    }
    return note
  }
  /** 同步一个来源。dry_run 只返回计划（首次即存量预览）。输出里不带正文，只有主题、哈希、去向和原因。 */
  async function syncOne(name, src, { dry_run = false, actor }) {
    const read = readSource(name, src)
    const plan = []
    const add = (action, it, extra = {}) => plan.push({ action, key: it.key, topic: it.topic || null, hash: it.hash, file: it.file || null, ...extra })
    const rows = db.prepare("SELECT * FROM memsync_items WHERE source=? AND state IN ('active','candidate','private')").all(name)
    if (!read.reachable || (!read.items.length && rows.length)) {
      const why = read.reachable ? '来源一条都读不到（可能没挂载或被清空），按暂时不可达处理' : read.why
      const pending = db.prepare('SELECT MIN(ts) AS t FROM memsync_runs WHERE source=? AND reachable=0 AND seq > COALESCE((SELECT MAX(seq) FROM memsync_runs WHERE source=? AND reachable=1),0)').get(name, name).t
      if (!dry_run) db.prepare('INSERT INTO memsync_runs(ts,source,principal,session,reachable,dry_run,summary) VALUES(?,?,?,?,?,?,?)').run(now(), name, actor, session, 0, 0, JSON.stringify({ why }))
      return { source: name, reachable: false, why, pending_since: pending || now(), plan: [], note: '不可达时不改、不删任何条目；恢复后下一次同步自动补齐' }
    }
    const seen = new Set()
    for (const it of read.items) {
      seen.add(it.key)
      const r = row(name, it.key)
      // 先查墓碑：撤回时墓碑记的正是当前版本的哈希，排在「没变」前面才拦得住带旧副本重连
      if (dead(name, it.key, it.hash)) { add('refused', it, { reason: '这是已被修订或撤回的旧内容，不重新发布' }); continue }
      if (r && r.hash === it.hash) { add('unchanged', it, { reason: '内容没变，不重复写' }); continue }
      const c = classify(it, src, name)
      if (c.skip) { add('skipped', it, { reason: c.skip }); if (!dry_run && r) add('withdrawn', it, { derived: await retire(r, actor, `来源改为不进长期库：${c.skip}`) }); continue }
      const version = r ? r.version + 1 : 1
      const target = { visibility: c.visibility || 'shared', audience: c.audience, status: c.active ? 'active' : 'candidate', reason: c.why.join('；') }
      if (dry_run) { add(r ? 'revise' : 'create', it, { version, ...target }); continue }
      const note = await write(it, c, src, name, version, actor)
      const derived = r ? await retire(r, actor, `被同源第 ${version} 版取代`) : []
      db.prepare('INSERT OR REPLACE INTO memsync_items VALUES(?,?,?,?,?,?,?,?)').run(name, it.key, version, it.hash, note.id, c.visibility === 'private' ? 'private' : target.status, it.file, now())
      add(r ? 'revised' : 'created', it, { version, id: note.id, ...target, ...(derived.length ? { derived_invalidated: derived } : {}) })
    }
    for (const r of rows) {
      if (seen.has(r.key)) continue
      const it = { key: r.key, hash: r.hash, file: r.file }
      if (dry_run) { add('withdraw', it, { reason: '来源里已删掉这条' }); continue }
      const derived = await retire(r, actor, '本人在来源里删掉了这条')
      db.prepare("UPDATE memsync_items SET state='withdrawn', updated=? WHERE source=? AND key=?").run(now(), name, r.key)
      add('withdrawn', it, { reason: '来源里已删掉这条', ...(derived.length ? { derived_invalidated: derived } : {}) })
    }
    const counts = {}
    for (const x of plan) counts[x.action] = (counts[x.action] || 0) + 1
    if (!dry_run) db.prepare('INSERT INTO memsync_runs(ts,source,principal,session,reachable,dry_run,summary) VALUES(?,?,?,?,?,?,?)').run(now(), name, actor, session, 1, 0, JSON.stringify({ counts, plan }))
    return { source: name, reachable: true, dry_run, counts, plan }
  }

  /** 同步全部（或指定的）来源。只有本人能触发；写入在跨进程锁里做，重复、并发都只写一次。 */
  async function sync({ source = '', dry_run = false } = {}) {
    const p = owner(config, principal)
    const all = readSources(config).sources
    const names = source ? [source] : Object.keys(all)
    if (source && !all[source]) throw new PartnerError('not_found', `没有登记这个来源：${source}`)
    const go = async () => {
      await store.sync(vault, null)
      const out = []
      for (const n of names) out.push(await syncOne(n, all[n], { dry_run, actor: p.id }))
      if (!dry_run) { try { await store.sync(vault, llm) } catch { /* 向量是增强，失败不挡同步 */ } }
      return out
    }
    return { sources: dry_run ? await go() : await withLock(config, go) }
  }

  /** 诊断：每个来源的条目、墓碑、最近几次运行。只有本人能看。 */
  function status() {
    owner(config, principal)
    const src = readSources(config).sources
    return Object.fromEntries(Object.keys(src).map((n) => [n, {
      path: src[n].path, format: src[n].format, share: src[n].share, confirmed: src[n].confirmed, routes: src[n].routes,
      items: db.prepare('SELECT key, version, hash, note_id, state, file, updated FROM memsync_items WHERE source=? ORDER BY key').all(n),
      tombstones: db.prepare('SELECT key, hash, version, reason, ts FROM memsync_tombstones WHERE source=? ORDER BY ts').all(n),
      runs: db.prepare('SELECT ts, principal, reachable, summary FROM memsync_runs WHERE source=? ORDER BY seq DESC LIMIT 5').all(n).map((r) => ({ ...r, summary: JSON.parse(r.summary) })),
    }]))
  }
  return { sync, status }
}