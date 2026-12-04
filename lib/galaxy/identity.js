import { createHash } from 'node:crypto'
import { openSync, readFileSync, fstatSync, closeSync } from 'node:fs'
import { join } from 'node:path'

export function openIdentity(db, directory, { transaction, requireInput }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS identity_versions (
      version TEXT PRIMARY KEY, soul TEXT NOT NULL, owner_profile TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS task_identity (
      task TEXT PRIMARY KEY REFERENCES auto_routes(id), version TEXT NOT NULL REFERENCES identity_versions(version)
    );
    CREATE TABLE IF NOT EXISTS mission_identity (
      task TEXT PRIMARY KEY REFERENCES missions(id), version TEXT NOT NULL REFERENCES identity_versions(version)
    );
  `)

  function read(name) {
    const fd = openSync(join(directory, name), 'r')
    try {
      const stat = fstatSync(fd)
      requireInput(stat.isFile() && stat.size > 0 && stat.size <= 48_000, 'Identity file must contain 1–48000 bytes')
      return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)).trim()
    } finally { closeSync(fd) }
  }

  function currentInTransaction() {
    requireInput(directory, 'Configure the brain identity directory first', 409)
    const soul = read('soul.md')
    const user = read('user.md')
    requireInput(soul && user, 'Both soul.md and user.md need content', 409)
    const version = createHash('sha256').update(JSON.stringify([soul, user])).digest('hex')
    db.prepare('INSERT OR IGNORE INTO identity_versions VALUES (?,?,?,?)').run(version, soul, user, Date.now())
    const row = db.prepare('SELECT recorded_at FROM identity_versions WHERE version=?').get(version)
    return { version, soul, user, recorded_at: row.recorded_at }
  }

  function current() {
    return transaction(currentInTransaction)
  }

  function bind(task, source) {
    if (!directory) return
    const table = db.prepare('SELECT 1 FROM missions WHERE id=?').get(task) ? 'mission_identity' : 'task_identity'
    if (source) {
      const existing = forTask(source)
      if (existing) {
        db.prepare('INSERT INTO ' + table + ' VALUES (?,?)').run(task, existing.version)
        return
      }
    }
    const profile = currentInTransaction()
    db.prepare('INSERT INTO ' + table + ' VALUES (?,?)').run(task, profile.version)
  }

  function forTask(task) {
    const row = db.prepare(`
      SELECT v.version,v.soul,v.owner_profile AS user,v.recorded_at
      FROM (SELECT * FROM task_identity UNION ALL SELECT * FROM mission_identity) t
      JOIN identity_versions v ON v.version=t.version WHERE t.task=?
    `).get(task)
    return row || null
  }

  function bindVersion(task, version) {
    requireInput(db.prepare('SELECT 1 FROM identity_versions WHERE version=?').get(version), 'Unknown identity version')
    const table = db.prepare('SELECT 1 FROM missions WHERE id=?').get(task) ? 'mission_identity' : 'task_identity'
    db.prepare('INSERT INTO ' + table + ' VALUES (?,?)').run(task,version)
  }

  return { current, bind, forTask, bindVersion }
}
