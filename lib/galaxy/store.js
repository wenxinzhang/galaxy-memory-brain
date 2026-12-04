/**
 * L2 索引层 + 运行状态。
 *
 * - index.db：**可删可重建**。全部内容都能从 vault 的 Markdown 重新算出来
 *   （笔记镜像、FTS5 全文、wikilink 图、向量）。
 * - state.db：**不可重建**的运行流水（召回/引用/印证/反驳事件、提炼台账）。
 *   它不是知识，只是"这条知识被怎么用过"的记录；计数会定期回写到笔记 frontmatter。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { dot } from './llm.js'
import { parseSections, sha } from './vault.js'

const CJK = /[㐀-䶿一-鿿]/

/**
 * 中英混排分词：拉丁词整词小写；中文按二元组（单字成段时保留单字）。
 * 索引和查询用同一套切法，FTS5 的 BM25 才有意义。
 */
export function tokenize(text) {
  const out = []
  let latin = ''; let run = ''
  const flushLatin = () => { if (latin.length >= 2) out.push(latin.toLowerCase()); latin = '' }
  const flushRun = () => {
    if (run.length === 1) out.push(run)
    for (let i = 0; i < run.length - 1; i++) out.push(run.slice(i, i + 2))
    run = ''
  }
  for (const ch of String(text || '')) {
    if (CJK.test(ch)) { flushLatin(); run += ch }
    else if (/[A-Za-z0-9_]/.test(ch)) { flushRun(); latin += ch }
    else { flushLatin(); flushRun() }
  }
  flushLatin(); flushRun()
  return out
}

const STOP = new Set(['的', '了', '是', '我', '你', '他', '在', '和', '有', '就', '不', '也', '都', '这', '那', '吗', '呢', '吧', '啊',
  '一个', '这个', '那个', '什么', '怎么', '可以', '需要', '帮我', '一下', '我们', '你们', '然后', '还是', '就是', '没有', '如何', '为什',
  'the', 'is', 'to', 'of', 'and', 'in', 'it', 'for', 'on', 'my', 'me', 'do', 'be', 'an'])

export function queryTokens(text) {
  return [...new Set(tokenize(text).filter((t) => !STOP.has(t)))].slice(0, 48)
}

const vecToBlob = (v) => Buffer.from(v.buffer, v.byteOffset, v.byteLength)
const blobToVec = (b) => new Float32Array(new Uint8Array(b).buffer)

/** 笔记进向量库的文本：标题 + 最能代表"何时该想起它"的小节。 */
export function embedText(note) {
  const s = parseSections(note.body)
  const parts = [note.title, s['情境'], s['教训'], s['原则'], s['适用'], s['决定'], s._lead].filter(Boolean)
  return parts.join('\n').slice(0, 700)
}

export function openStore(config) {
  mkdirSync(config.stateDir, { recursive: true })
  const index = new DatabaseSync(join(config.stateDir, 'index.db'))
  const state = new DatabaseSync(join(config.stateDir, 'state.db'))
  for (const db of [index, state]) db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
  index.exec(`
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, strength TEXT, scope TEXT NOT NULL, confidence REAL NOT NULL,
      valid_until TEXT, meta_json TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL, mtime REAL NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(id UNINDEXED, title, body, tokenize='unicode61');
    CREATE TABLE IF NOT EXISTS links (src_id TEXT NOT NULL, dst_title TEXT NOT NULL, PRIMARY KEY(src_id, dst_title));
    CREATE INDEX IF NOT EXISTS idx_links_dst ON links(dst_title);
    CREATE TABLE IF NOT EXISTS embeddings (id TEXT PRIMARY KEY, model TEXT NOT NULL, text_hash TEXT NOT NULL, vector BLOB NOT NULL);
  `)
  state.exec(`
    CREATE TABLE IF NOT EXISTS usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, event TEXT NOT NULL,
      session TEXT NOT NULL DEFAULT '', ref TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '', ts TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_usage_note ON usage(note_id, event);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_dedupe ON usage(note_id, event, session, ref);
    CREATE TABLE IF NOT EXISTS ledger (
      key TEXT PRIMARY KEY, hash TEXT NOT NULL, prompt_version TEXT NOT NULL, status TEXT NOT NULL,
      created INTEGER NOT NULL DEFAULT 0, merged INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '', ts TEXT NOT NULL
    );
  `)

  const insNote = index.prepare(`INSERT INTO notes(id,path,kind,title,status,strength,scope,confidence,valid_until,meta_json,body,hash,mtime) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)

  /**
   * 让索引追上 vault：以文件为准，按内容 hash 增量更新；vault 里没有的笔记从索引删掉。
   * 向量服务不可用时不报错，只是这批笔记暂时没有向量（下次 sync 再补）。
   */
  async function sync(vault, llm = null) {
    const notes = vault.scan()
    const seen = new Set()
    const stats = { total: notes.length, changed: 0, removed: 0, embedded: 0, embed_error: '' }
    // 两篇笔记手抄了同一个 id 时，后者退回路径派生的 id，避免互相覆盖。
    for (const n of notes) { if (seen.has(n.id)) n.id = `path-${sha(n.path).slice(0, 12)}`; seen.add(n.id) }
    const existing = new Map(index.prepare('SELECT id, hash, path FROM notes').all().map((r) => [r.id, r]))
    index.exec('BEGIN')
    try {
      for (const n of notes) {
        const old = existing.get(n.id)
        if (old && old.hash === n.hash && old.path === n.path) continue
        index.prepare('DELETE FROM notes WHERE id=? OR path=?').run(n.id, n.path)
        index.prepare('DELETE FROM notes_fts WHERE id=?').run(n.id)
        index.prepare('DELETE FROM links WHERE src_id=?').run(n.id)
        insNote.run(n.id, n.path, n.kind, n.title, n.status, n.strength, n.scope, n.confidence, n.validUntil, JSON.stringify(n.meta), n.body, n.hash, n.mtime)
        index.prepare('INSERT INTO notes_fts(id,title,body) VALUES(?,?,?)').run(n.id, tokenize(n.title).join(' '), tokenize(`${n.body} ${n.tags.join(' ')}`).join(' '))
        for (const l of n.links) index.prepare('INSERT OR IGNORE INTO links(src_id,dst_title) VALUES(?,?)').run(n.id, l)
        stats.changed++
      }
      for (const [id] of existing) {
        if (seen.has(id)) continue
        for (const t of ['notes', 'notes_fts', 'embeddings']) index.prepare(`DELETE FROM ${t} WHERE id=?`).run(id)
        index.prepare('DELETE FROM links WHERE src_id=?').run(id)
        stats.removed++
      }
      index.exec('COMMIT')
    } catch (e) { index.exec('ROLLBACK'); throw e }
    if (llm) {
      const have = new Map(index.prepare('SELECT id, text_hash FROM embeddings WHERE model=?').all(config.embedModel).map((r) => [r.id, r.text_hash]))
      const todo = notes.filter((n) => !['archived', 'superseded'].includes(n.status))
        .map((n) => ({ id: n.id, text: embedText(n) })).map((x) => ({ ...x, h: sha(x.text) })).filter((x) => have.get(x.id) !== x.h)
      try {
        for (let i = 0; i < todo.length; i += 32) {
          const batch = todo.slice(i, i + 32)
          const vecs = await llm.embed(batch.map((x) => x.text), { timeout: 30_000 })
          for (const [j, x] of batch.entries()) {
            index.prepare('INSERT OR REPLACE INTO embeddings(id,model,text_hash,vector) VALUES(?,?,?,?)').run(x.id, config.embedModel, x.h, vecToBlob(vecs[j]))
            stats.embedded++
          }
        }
      } catch (e) { stats.embed_error = e.message }
    }
    return stats
  }

  const rowToNote = (r) => r && ({ ...r, meta: JSON.parse(r.meta_json), sections: parseSections(r.body) })
  const getNote = (id) => rowToNote(index.prepare('SELECT * FROM notes WHERE id=?').get(id))
  const getByTitle = (title) => rowToNote(index.prepare('SELECT * FROM notes WHERE title=?').get(title))
  const allNotes = (where = '1=1', ...args) => index.prepare(`SELECT * FROM notes WHERE ${where}`).all(...args).map(rowToNote)
  const vectors = () => new Map(index.prepare('SELECT id, vector FROM embeddings WHERE model=?').all(config.embedModel).map((r) => [r.id, blobToVec(r.vector)]))

  function ftsSearch(query, limit = 30) {
    const tokens = queryTokens(query)
    if (!tokens.length) return []
    const match = tokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ')
    try {
      return index.prepare(`SELECT id, bm25(notes_fts, 0, 4.0, 1.0) AS rank FROM notes_fts WHERE notes_fts MATCH ? ORDER BY rank LIMIT ?`).all(match, limit)
        .map((r) => ({ id: r.id, score: -r.rank }))
    } catch { return [] }
  }

  function vectorSearch(queryVec, limit = 30, minSim = 0.3) {
    const out = []
    for (const [id, v] of vectors()) { const s = dot(queryVec, v); if (s >= minSim) out.push({ id, score: s }) }
    return out.sort((a, b) => b.score - a.score).slice(0, limit)
  }

  /** 一跳邻居：我链接到的 + 链接到我的。 */
  function neighbors(id) {
    const self = index.prepare('SELECT title FROM notes WHERE id=?').get(id)
    if (!self) return []
    const out = index.prepare('SELECT n.id FROM links l JOIN notes n ON n.title=l.dst_title WHERE l.src_id=?').all(id).map((r) => r.id)
    const back = index.prepare('SELECT src_id AS id FROM links WHERE dst_title=?').all(self.title).map((r) => r.id)
    return [...new Set([...out, ...back])].filter((x) => x !== id)
  }

  /* ---------------------------------------------------------------- 使用流水 */
  function logUsage(noteId, event, { session = '', ref = '', detail = '' } = {}) {
    return state.prepare('INSERT OR IGNORE INTO usage(note_id,event,session,ref,detail,ts) VALUES(?,?,?,?,?,?)')
      .run(noteId, event, session, ref, String(detail).slice(0, 500), new Date().toISOString()).changes > 0
  }
  function usageCounts() {
    const map = new Map()
    for (const r of state.prepare('SELECT note_id, event, COUNT(*) AS n, MAX(ts) AS last FROM usage GROUP BY note_id, event').all()) {
      const c = map.get(r.note_id) || { recalled: 0, cited: 0, confirmed: 0, contradicted: 0, last: '' }
      c[r.event] = r.n; if (r.last > c.last) c.last = r.last
      map.set(r.note_id, c)
    }
    return map
  }
  const recalledIn = (session) => state.prepare("SELECT DISTINCT note_id FROM usage WHERE event='recalled' AND session=?").all(session).map((r) => r.note_id)

  /* ---------------------------------------------------------------- 提炼台账 */
  const ledgerGet = (key) => state.prepare('SELECT * FROM ledger WHERE key=?').get(key)
  function ledgerPut(key, row) {
    state.prepare(`INSERT INTO ledger(key,hash,prompt_version,status,created,merged,dropped,error,ts) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET hash=excluded.hash,prompt_version=excluded.prompt_version,status=excluded.status,
      created=excluded.created,merged=excluded.merged,dropped=excluded.dropped,error=excluded.error,ts=excluded.ts`)
      .run(key, row.hash, row.prompt_version, row.status, row.created || 0, row.merged || 0, row.dropped || 0, row.error || '', new Date().toISOString())
  }

  const close = () => { index.close(); state.close() }
  return { index, state, sync, getNote, getByTitle, allNotes, vectors, ftsSearch, vectorSearch, neighbors, logUsage, usageCounts, recalledIn, ledgerGet, ledgerPut, close }
}
