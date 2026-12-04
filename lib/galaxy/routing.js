import { createHash, randomUUID } from 'node:crypto'

const heartbeatWindow = 30_000
const required = ['file.read', 'file.write']

function location(path, requireInput) {
  requireInput(typeof path === 'string' && path.length > 0 && Buffer.byteLength(path) <= 512, 'invalid file path')
  if (/^[A-Za-z]:[\\/][^\\/]/.test(path)) return 'windows'
  if (/^\/[^/]/.test(path)) return 'posix'
  requireInput(!path.includes(':') && !/^[\\/]/.test(path), 'use a fixed-disk path or a workspace-relative path')
  return 'workspace'
}

function workerLocation(worker) {
  if (worker.scope === 'workspace') return 'workspace'
  return worker.platform === 'win32' ? 'windows' : 'posix'
}

function eligible(worker, mode) {
  return worker.revoked === null && workerLocation(worker) === mode
    && required.every(action => worker.capabilities.includes(action))
}

function recentlySeen(worker, now) {
  return worker.last_seen <= now && worker.last_seen >= now - heartbeatWindow
}

export function openRouting(db, { transaction, missions, workers, requireInput, identity }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auto_routes (
      id TEXT PRIMARY KEY, target TEXT REFERENCES workers(id), waiting_for TEXT REFERENCES workers(id), request_key TEXT UNIQUE,
      path TEXT NOT NULL, location TEXT NOT NULL, target_text TEXT NOT NULL, target_digest TEXT NOT NULL,
      reason TEXT NOT NULL, mission TEXT REFERENCES missions(id), created INTEGER NOT NULL, selected_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS auto_routes_pending ON auto_routes(location, created) WHERE mission IS NULL;
  `)
  const find = db.prepare('SELECT * FROM auto_routes WHERE id=?')
  const setReason = db.prepare('UPDATE auto_routes SET reason=? WHERE id=? AND reason<>?')
  const pending = db.prepare(`
    SELECT * FROM auto_routes WHERE mission IS NULL AND location=?
      AND (coalesce(target, waiting_for) IS NULL OR coalesce(target, waiting_for)=?)
      AND (reason<>'ambiguous_workers' OR target IS NOT NULL)
    ORDER BY created, rowid
  `)

  function choose(row, list) {
    if (row.reason === 'no_compatible_worker' && !row.target) return
    if (row.location === 'workspace' && !row.target) {
      setReason.run('workspace_requires_selection', row.id, 'workspace_requires_selection')
      return
    }
    const pinned = row.target || row.waiting_for
    const candidates = list.filter(worker => eligible(worker, row.location)
      && (!pinned || worker.id === pinned))
    const now = Date.now()
    let reason
    if (candidates.length > 1 || (!row.target && row.reason === 'ambiguous_workers')) reason = 'ambiguous_workers'
    else if (!candidates.length) reason = pinned ? 'target_not_compatible' : 'no_compatible_worker'
    else if (!recentlySeen(candidates[0], now)) {
      if (!pinned) db.prepare('UPDATE auto_routes SET waiting_for=? WHERE id=?').run(candidates[0].id, row.id)
      reason = 'worker_offline'
    }
    if (reason) {
      setReason.run(reason, row.id, reason)
      return
    }
    const worker = candidates[0]
    const mission = missions.submitInTransaction(worker.id, row.path, row.target_text, undefined, row.id)
    db.prepare('UPDATE auto_routes SET mission=?, reason=?, selected_at=? WHERE id=?')
      .run(mission, row.target ? 'selected_worker_online' : 'unique_compatible_online', now, row.id)
  }

  function submitInTransaction(path, text, requestKey, options = {}) {
    const mode = location(path, requireInput)
    requireInput(typeof text === 'string' && Buffer.byteLength(text) <= 48_000, 'invalid mission text')
    requireInput(requestKey === undefined || (typeof requestKey === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(requestKey)), 'invalid request key')
    const digest = createHash('sha256').update(text).digest('hex')
      if (requestKey) {
        const previous = db.prepare('SELECT id, path, target_digest FROM auto_routes WHERE request_key=?').get(requestKey)
        if (previous) {
          requireInput(previous.path === path && previous.target_digest === digest, 'request key conflict', 409)
          return previous.id
        }
      }
      const id = randomUUID()
      db.prepare('INSERT INTO auto_routes(id, request_key, path, location, target_text, target_digest, reason, created) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, requestKey ?? null, path, mode, text, digest, 'discovering', Date.now())
      if (options.worker) {
        requireInput(workers().some(w=>w.id===options.worker && eligible(w,mode)), 'selected worker is not compatible')
        db.prepare('UPDATE auto_routes SET target=? WHERE id=?').run(options.worker,id)
      }
      if (options.identityVersion) identity.bindVersion(id,options.identityVersion)
      else identity?.bind(id)
      choose(find.get(id), workers())
      return id
  }

  function submit(...args) {
    return transaction(() => submitInTransaction(...args))
  }

  function assign(id, workerId) {
    return transaction(() => {
      const row = find.get(id)
      requireInput(row, 'unknown auto task', 404)
      if (row.mission) {
        requireInput(missions.detail(row.mission).worker === workerId, 'task is already assigned', 409)
        return id
      }
      const list = workers()
      requireInput(list.some(worker => worker.id === workerId && eligible(worker, row.location)), 'selected worker is not compatible')
      db.prepare('UPDATE auto_routes SET target=? WHERE id=?').run(workerId, id)
      choose({ ...row, target: workerId }, list)
      return id
    })
  }

  function refreshWaiting(workerId) {
    const list = workers()
    const worker = list.find(candidate => candidate.id === workerId)
    if (!worker || !eligible(worker, workerLocation(worker))) return
    for (const row of pending.all(workerLocation(worker), workerId)) choose(row, list)
  }

  function detail(id) {
    const row = find.get(id)
    if (!row) return null
    const profile = identity?.forTask(id)
    const routing = { reason: row.reason, location: row.location, target: row.target,
      waiting_for: row.waiting_for, selected_at: row.selected_at }
    if (row.mission) {
      const mission = missions.detail(row.mission)
      const active = workers().some(worker => worker.id === mission.worker && worker.revoked === null)
      if (!active && !['verified', 'needs_review'].includes(mission.status)) {
        return { ...mission, identity: profile, id, mission_id: row.mission, status: 'needs_review',
          reason: 'assigned_worker_revoked', routing }
      }
      return { ...mission, identity: profile, id, mission_id: row.mission, routing }
    }
    const now = Date.now()
    const candidates = workers().filter(worker => eligible(worker, row.location))
      .map(worker => ({ id: worker.id, name: worker.name, online: recentlySeen(worker, now) }))
    return { id, identity: profile, path: row.path, status: 'awaiting_worker', routing: { ...routing, candidates }, steps: [] }
  }

  return { submit, submitInTransaction, assign, refreshWaiting, detail }
}
