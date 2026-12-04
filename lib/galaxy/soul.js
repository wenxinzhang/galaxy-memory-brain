/**
 * 灵魂更新通路：把已确认的硬性约定送进 soul.md，但**只在主人批准之后**落盘。
 *
 * 约定：
 * - 机器只维护 `galaxy:soul` 标记块内的内容；块外正文逐字保留，永不重写。
 * - 只接受 `status=active`、`origin=stated`、`strength=must|must_not` 的原则卡（决策卡需显式开启）。
 * - 提案先入库为 pending，连同当时的卡片快照、soul.md 哈希与身份版本一起定稿；
 *   批准时 soul.md 或标记块变了就判 stale，不覆盖主人刚改过的东西。
 * - 标记块被人工改过 → blocked_manual，要求先人工消歧，机器不擅自接管。
 * - 每次批准前把原文存进 soul_backups，可回滚；回滚本身也留备份。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openVault, parseSections } from './vault.js'

const sha = value => createHash('sha256').update(String(value)).digest('hex')
const BEGIN = '<!-- galaxy:soul:begin 由大脑灵魂提案通路维护；块外正文归主人所有 -->'
const END = '<!-- galaxy:soul:end -->'
const MAX_SOUL_BYTES = 48_000
const MAX_RULE_CHARS = 500
const KEEP_BACKUPS = 20
const STATUSES = ['pending', 'applied', 'rejected', 'stale', 'blocked_manual']
const STRENGTH_LABEL = { must: '必须', must_not: '不可' }
const json = value => JSON.stringify(value)

/** 取 soul.md 原文：必须是 1–48000 字节的普通文件。 */
function readSoul(directory) {
  const path = join(directory, 'soul.md')
  const stat = statSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_SOUL_BYTES) {
    throw Object.assign(new Error('soul.md must exist as a 1–48000 byte file before proposing'), { status: 409 })
  }
  return readFileSync(path, 'utf8')
}

function writeSoul(directory, content) {
  const path = join(directory, 'soul.md')
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, content)
    renameSync(tmp, path)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 清理失败不掩盖原错误 */ }
    throw error
  }
}

/** 拆出标记块内的正文；没有标记块返回 null。 */
export function extractManagedBlock(text) {
  const start = String(text).indexOf(BEGIN)
  if (start < 0) return null
  const end = String(text).indexOf(END, start)
  if (end < 0) return null
  return String(text).slice(start + BEGIN.length, end).replace(/^\n/, '').replace(/\n+$/, '')
}

/** 用新的块内正文替换（或追加）标记块；块外内容逐字保留。 */
export function spliceManagedBlock(text, blockBody) {
  const block = `${BEGIN}\n${blockBody.trim()}\n${END}`
  const source = String(text)
  const start = source.indexOf(BEGIN)
  const end = start < 0 ? -1 : source.indexOf(END, start)
  if (start < 0 || end < 0) return source.replace(/\s*$/, '') + '\n\n' + block + '\n'
  return source.slice(0, start) + block + source.slice(end + END.length)
}

/** 撤掉标记块（连同它自带的前后空行），块外正文逐字保留。 */
export function removeManagedBlock(text) {
  const source = String(text)
  const start = source.indexOf(BEGIN)
  const end = start < 0 ? -1 : source.indexOf(END, start)
  if (start < 0 || end < 0) return source
  const before = source.slice(0, start).replace(/\s+$/, '')
  const after = source.slice(end + END.length).replace(/^\s+/, '')
  const joined = before + (before && after ? '\n\n' : '') + after
  return joined ? joined + '\n' : ''
}

export function openSoul(db, { transaction, requireInput, identity, vault, identityDirectory }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS soul_proposals (
      id TEXT PRIMARY KEY, created INTEGER NOT NULL, status TEXT NOT NULL
        CHECK(status IN ('pending','applied','rejected','stale','blocked_manual')),
      base_hash TEXT NOT NULL, base_version TEXT NOT NULL, text TEXT NOT NULL, cards TEXT NOT NULL,
      added TEXT NOT NULL, changed TEXT NOT NULL, dropped TEXT NOT NULL,
      note TEXT, reason TEXT, applied_version TEXT, applied INTEGER
    );
    CREATE TABLE IF NOT EXISTS soul_sources (
      card TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, proposal TEXT NOT NULL,
      title TEXT NOT NULL, strength TEXT NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL,
      managed INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS soul_backups (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, soul TEXT NOT NULL, hash TEXT NOT NULL,
      recorded INTEGER NOT NULL, reason TEXT
    );
    CREATE INDEX IF NOT EXISTS soul_proposals_by_status ON soul_proposals(status, created);
  `)

  /** 有资格进入 soul.md 的卡片：已确认、人明说、硬约束。 */
  function eligible({ includeDecisions = false } = {}) {
    requireInput(vault, 'Configure the knowledge vault before proposing soul updates', 409)
    requireInput(identityDirectory, 'Configure the brain identity directory first', 409)
    const kinds = includeDecisions ? ['principle', 'decision'] : ['principle']
    const out = []
    for (const note of openVault(vault).scan()) {
      if (!kinds.includes(note.kind) || note.status !== 'active') continue
      if (String(note.meta.origin || '') !== 'stated') continue
      if (!STRENGTH_LABEL[note.strength]) continue
      if (note.meta.local_only === true || note.meta.sensitive === true) continue
      const rule = parseSections(note.body)?.['原则'] || ''
      const text = [...(rule || note.title)].slice(0, MAX_RULE_CHARS).join('').trim()
      if (!text) continue
      out.push({ card: note.id, path: note.path, kind: note.kind, title: note.title,
        strength: note.strength, text, hash: sha([note.id, note.strength, text].join("\u0000")) })
    }
    return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.card.localeCompare(b.card))
  }

  const applied = () => new Map(db.prepare('SELECT * FROM soul_sources').all().map(row => [row.card, row]))
  const order = (a, b) => String(a.kind).localeCompare(String(b.kind)) || String(a.card).localeCompare(String(b.card))
  const renderBlock = rows => ['## 主人硬性约定（机器维护，经主人批准后写入）',
    ...rows.map(row => `- ${STRENGTH_LABEL[row.strength] || row.strength}｜${row.title}（${row.card}）：${row.text}`)].join('\n')
  // managed=0 表示这条约定由主人的手写正文承载（基线认领），机器不再往标记块里重复塞一遍。
  const managedRows = rows => rows.filter(row => Number(row.managed ?? 1) === 1)

  function detail(row) {
    if (!row) return null
    const { added, changed, dropped, cards, ...rest } = row
    const parse = value => { try { return JSON.parse(value) } catch { return [] } }
    return { ...rest, added: parse(added), changed: parse(changed), dropped: parse(dropped), cards: parse(cards) }
  }

  /** 上次批准写进文件的标记块正文；从未批准过返回 null。 */
  function lastAppliedBlock() {
    const row = db.prepare("SELECT text FROM soul_proposals WHERE status='applied' ORDER BY applied DESC, rowid DESC LIMIT 1").get()
    return row ? extractManagedBlock(row.text) : null
  }

  function propose(options = {}) {
    requireInput(options === null || options === undefined || typeof options === 'object', 'invalid proposal options')
    const includeDecisions = options?.includeDecisions === true
    requireInput(!('includeDecisions' in (options || {})) || typeof options.includeDecisions === 'boolean',
      'invalid proposal option')
    const base = identity.current()
    const raw = readSoul(identityDirectory)
    const blockNow = extractManagedBlock(raw)
    const live = eligible({ includeDecisions })
    const known = lastAppliedBlock()
    // 主人删掉整个标记块 = 机器交还所有权后重新开始，按当前卡片重建，不算人工冲突。
    const cleared = blockNow === null && known !== null
    const rebuild = cleared && live.length > 0
    const manualEdit = blockNow !== null && blockNow !== known
    const state = rebuild ? new Map() : applied()
    const byCard = new Map(live.map(row => [row.card, row]))
    const added = live.filter(row => !state.has(row.card))
    const changed = live.filter(row => state.has(row.card) && state.get(row.card).hash !== row.hash)
    const dropped = [...state.values()].filter(row => !byCard.has(row.card))
    if (!rebuild && !added.length && !changed.length && !dropped.length && !manualEdit) {
      return { status: 'in_sync', proposal: null, diff: { added, changed, dropped }, identity: base }
    }
    const next = new Map(state)
    for (const row of dropped) next.delete(row.card)
    for (const row of added) next.set(row.card, row)
    // 改过内容的卡片沿用原来的归属：基线认领过的（managed=0）继续由手写正文承载，不进托管块。
    for (const row of changed) next.set(row.card, { ...row, managed: Number(state.get(row.card)?.managed ?? 1) })
    const cards = [...next.values()].sort(order)
    const shown = managedRows(cards)
    // 最后一条机器维护的约定也没了：撤掉标记块，不留下空壳，也不因此永久卡住提案。
    const text = shown.length ? spliceManagedBlock(raw, renderBlock(shown)) : removeManagedBlock(raw)
    requireInput(text.trim().length > 0 && Buffer.byteLength(text) <= MAX_SOUL_BYTES,
      `Proposed soul.md would be empty or exceed ${MAX_SOUL_BYTES} bytes`, 409)
    const id = randomUUID()
    const status = manualEdit ? 'blocked_manual' : 'pending'
    const note = manualEdit
      ? '标记块当前正文与上次批准写入的不一致，请先人工消歧或删除标记块后重新提案'
      : null
    transaction(() => {
      db.prepare("UPDATE soul_proposals SET status='stale', note=coalesce(note,'superseded by a newer proposal') WHERE status='pending'").run()
      db.prepare(`INSERT INTO soul_proposals(id,created,status,base_hash,base_version,text,cards,added,changed,dropped,note)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, Date.now(), status, sha(raw), base.version, text, json(cards), json(added.map(r => r.card)),
          json(changed.map(r => r.card)), json(dropped.map(r => r.card)), note)
    })
    return { status, proposal: detail(db.prepare('SELECT * FROM soul_proposals WHERE id=?').get(id)),
      diff: { added, changed, dropped }, text, identity: base }
  }

  function approve(id) {
    requireInput(typeof id === 'string' && id.length <= 40, 'soul proposal id required')
    const row = db.prepare('SELECT * FROM soul_proposals WHERE id=?').get(id)
    requireInput(row, 'unknown soul proposal', 404)
    requireInput(row.status === 'pending', `soul proposal is ${row.status}, only pending can be approved`, 409)
    const raw = readSoul(identityDirectory)
    // base_hash 已覆盖任何改动（含块内人工编辑）；提案正文里的新块与当前块必然不同，不能拿来比对。
    const drift = sha(raw) !== row.base_hash
    if (drift) {
      db.prepare("UPDATE soul_proposals SET status='stale', note=? WHERE id=?")
        .run('soul.md changed after this proposal', id)
    }
    requireInput(!drift, 'soul.md changed after this proposal; propose again', 409)
    const cards = JSON.parse(row.cards)
    const dropped = JSON.parse(row.dropped)
    writeSoul(identityDirectory, row.text)
    let version
    try {
      version = identity.current()
      transaction(() => {
        db.prepare('INSERT INTO soul_backups(soul,hash,recorded,reason) VALUES (?,?,?,?)')
          .run(raw, sha(raw), Date.now(), 'before approve ' + id)
        db.prepare('DELETE FROM soul_sources').run()
        for (const card of cards) {
          db.prepare('INSERT INTO soul_sources(card,path,kind,proposal,title,strength,text,hash,managed) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(card.card, card.path, card.kind, id, card.title, card.strength, card.text, card.hash,
              Number(card.managed ?? 1) === 0 ? 0 : 1)
        }
        db.prepare("UPDATE soul_proposals SET status='applied', applied=?, applied_version=? WHERE id=?")
          .run(Date.now(), version.version, id)
        db.prepare('DELETE FROM soul_backups WHERE seq<=(SELECT coalesce(max(seq),0)-? FROM soul_backups)').run(KEEP_BACKUPS)
      })
    } catch (error) {
      try { writeSoul(identityDirectory, raw) } catch { /* 回写失败时把错误留给主人核对 */ }
      throw error
    }
    return { status: 'applied', proposal: { ...detail(row), status: 'applied', applied_version: version.version },
      identity: version, previous_version: row.base_version, dropped }
  }

  function reject(id, reason) {
    requireInput(typeof id === 'string' && id.length <= 40, 'soul proposal id required')
    requireInput(reason === undefined || (typeof reason === 'string' && reason.trim() && reason.length <= 200),
      'invalid reject reason')
    return transaction(() => {
      const result = db.prepare("UPDATE soul_proposals SET status='rejected', reason=? WHERE id=? AND status='pending'")
        .run(reason || '主人未采纳', id)
      requireInput(result.changes === 1, 'only a pending soul proposal can be rejected', 409)
      return { status: 'rejected', id }
    })
  }

  function rollback() {
    const backup = db.prepare('SELECT * FROM soul_backups ORDER BY seq DESC LIMIT 1').get()
    requireInput(backup, 'no soul backup to roll back to', 404)
    const raw = readSoul(identityDirectory)
    writeSoul(identityDirectory, backup.soul)
    let version
    try {
      version = identity.current()
      transaction(() => {
        db.prepare('INSERT INTO soul_backups(soul,hash,recorded,reason) VALUES (?,?,?,?)')
          .run(raw, sha(raw), Date.now(), 'before rollback to backup ' + backup.seq)
      })
    } catch (error) {
      try { writeSoul(identityDirectory, raw) } catch { /* 同上 */ }
      throw error
    }
    return { status: 'rolled_back', backup_seq: backup.seq, identity: version }
  }

  function proposals({ status, limit = 20 } = {}) {
    requireInput(status === undefined || STATUSES.includes(status), 'invalid proposal status filter')
    const size = Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 20
    const rows = status
      ? db.prepare('SELECT * FROM soul_proposals WHERE status=? ORDER BY created DESC LIMIT ?').all(status, size)
      : db.prepare('SELECT * FROM soul_proposals ORDER BY created DESC LIMIT ?').all(size)
    return rows.map(detail)
  }

  function status() {
    const base = identity.current()
    const blockNow = extractManagedBlock(readSoul(identityDirectory))
    const live = eligible({ includeDecisions: true })
    const state = applied()
    return {
      version: base.version, soul_chars: base.soul.length,
      managed_block_present: blockNow !== null,
      block_matches_last_applied: blockNow === lastAppliedBlock(),
      applied_sources: [...state.values()].sort(order)
        .map(row => ({ card: row.card, kind: row.kind, title: row.title, managed: Number(row.managed ?? 1) === 1 })),
      hand_covered: [...state.values()].filter(row => Number(row.managed ?? 1) === 0).length,
      unapplied: live.filter(card => !state.has(card.card)).map(card => card.card),
      pending: db.prepare("SELECT count(*) AS n FROM soul_proposals WHERE status='pending'").get().n,
      blocked_manual: db.prepare("SELECT count(*) AS n FROM soul_proposals WHERE status='blocked_manual'").get().n,
      backups: db.prepare('SELECT count(*) AS n FROM soul_backups').get().n,
    }
  }

  /**
   * 基线认领：主人断言这些约定已由 soul.md 手写正文承载，登记为已应用且 managed=0，
   * 机器不再往托管块里重复塞一遍。必须写清理由，便于日后核对是否真的覆盖。
   */
  function adopt(reason) {
    requireInput(typeof reason === 'string' && reason.trim() && reason.length <= 200,
      'adopt needs a reason saying where these conventions are already covered', 400)
    const base = identity.current()
    const raw = readSoul(identityDirectory)
    const cards = eligible({ includeDecisions: true }).map(row => ({ ...row, managed: 0 }))
    const id = randomUUID()
    transaction(() => {
      db.prepare("UPDATE soul_proposals SET status='stale', note=coalesce(note,'superseded by a baseline adoption') WHERE status='pending'").run()
      db.prepare(`INSERT INTO soul_proposals(id,created,status,base_hash,base_version,text,cards,added,changed,dropped,note,applied,applied_version)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, Date.now(), 'applied', sha(raw), base.version, raw, json(cards), json([]), json([]), json([]),
          reason.trim(), Date.now(), base.version)
      db.prepare('DELETE FROM soul_sources').run()
      for (const card of cards) {
        db.prepare('INSERT INTO soul_sources(card,path,kind,proposal,title,strength,text,hash,managed) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(card.card, card.path, card.kind, id, card.title, card.strength, card.text, card.hash, 0)
      }
    })
    return { status: 'baselined', id, sources: cards.length, identity: base }
  }

  return { propose, approve, reject, rollback, adopt, proposals, status, eligible: options => eligible(options) }
}
