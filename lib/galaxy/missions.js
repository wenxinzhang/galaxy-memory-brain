import { createHash, randomUUID } from 'node:crypto'

const hash = text => createHash('sha256').update(text).digest('hex')

export function openMissions(db, { transaction, queue, verifyWorker, status, requireInput, identity, learning, acceptance }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS missions (
      id TEXT PRIMARY KEY, worker TEXT NOT NULL REFERENCES workers(id),
      path TEXT NOT NULL, target_text TEXT NOT NULL, target_digest TEXT NOT NULL, request_key TEXT UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('inspecting','writing','checking','verified','needs_review')),
      created INTEGER NOT NULL, updated INTEGER NOT NULL, evidence_job TEXT REFERENCES jobs(id), reason TEXT
    );
    CREATE TABLE IF NOT EXISTS mission_steps (
      mission TEXT NOT NULL REFERENCES missions(id), phase TEXT NOT NULL CHECK(phase IN ('inspect','write','verify')),
      job TEXT NOT NULL UNIQUE REFERENCES jobs(id), PRIMARY KEY (mission, phase)
    );
  `)
  const find = db.prepare('SELECT * FROM missions WHERE id=?')
  const byJob = db.prepare('SELECT missions.*, mission_steps.phase FROM mission_steps JOIN missions ON missions.id=mission_steps.mission WHERE mission_steps.job=?')
  const insertStep = db.prepare('INSERT INTO mission_steps VALUES (?, ?, ?)')
  const update = db.prepare('UPDATE missions SET status=?, updated=?, evidence_job=?, reason=? WHERE id=?')

  function transition(mission, next, evidence = null, reason = null) {
    update.run(next, Date.now(), evidence, reason, mission.id)
  }

  function schedule(mission, phase, task) {
    const job = queue(mission.worker, { ...task, path: mission.path })
    insertStep.run(mission.id, phase, job)
    return job
  }

  function submitInTransaction(worker, path, text, requestKey, identitySource) {
    requireInput(typeof text === 'string' && Buffer.byteLength(text) <= 48_000, 'invalid mission text')
    requireInput(requestKey === undefined || (typeof requestKey === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(requestKey)), 'invalid request key')
    const target = hash(text)
    if (requestKey) {
      const previous = db.prepare('SELECT id, worker, path, target_digest FROM missions WHERE request_key=?').get(requestKey)
      if (previous) {
        requireInput(previous.worker === worker && previous.path === path && previous.target_digest === target, 'request key conflict', 409)
        return previous.id
      }
    }
    verifyWorker(worker, ['file.read', 'file.write'])
    const id = randomUUID()
    const now = Date.now()
    db.prepare('INSERT INTO missions(id,worker,path,target_text,target_digest,request_key,status,created,updated) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, worker, path, text, target, requestKey ?? null, 'inspecting', now, now)
    schedule({ id, worker, path }, 'inspect', { action: 'file.read', digest_only: true })
    identity?.bind(id, identitySource)
    return id
  }

  function submit(...args) {
    return transaction(() => submitInTransaction(...args))
  }

  function inspected(mission, job, result, ok) {
    if (ok && result.digest === mission.target_digest) {
      transition(mission, 'verified', job, 'already_at_target')
      return
    }
    if (!ok && (result.ok !== false || result.error !== 'file_missing')) {
      transition(mission, 'needs_review', job, result.error || 'inspection_not_verified')
      return
    }
    learning.bindMission(mission.id, ok ? 'replace_file' : 'create_file')
    schedule(mission, 'write', { action: 'file.write', text: mission.target_text,
      ...(ok && { previous: result.digest }) })
    transition(mission, 'writing')
  }

  function completed(job, result, ok) {
    const row = byJob.get(job)
    if (!row) return
    const late = row.status === 'needs_review' && row.evidence_job === job && row.reason === 'result_unknown'
    if (row.phase === 'inspect' && (row.status === 'inspecting' || late)) {
      inspected(row, job, result, ok)
    } else if (row.phase === 'write' && (row.status === 'writing' || late)) {
      if (!ok) {
        transition(row, 'needs_review', job, result.error || 'write_not_verified')
        return
      }
      schedule(row, 'verify', { action: 'file.read', digest_only: true })
      transition(row, 'checking')
    } else if (row.phase === 'verify' && (row.status === 'checking' || late)) {
      const verified = ok && result.digest === row.target_digest
      transition(row, verified ? 'verified' : 'needs_review', job,
        verified ? null : result.error || 'readback_mismatch')
    }
  }

  function unknown(job) {
    const row = byJob.get(job)
    if (row && !['verified', 'needs_review'].includes(row.status)) {
      transition(row, 'needs_review', job, 'result_unknown')
    }
  }

  function reconciled(job, proof, verified) {
    const row = byJob.get(job)
    if (row?.phase === 'write' && row.status === 'needs_review' && row.reason === 'result_unknown') {
      transition(row, verified ? 'verified' : 'needs_review', proof,
        verified ? 'verified_after_reconnect' : 'readback_mismatch')
    }
  }

  function detail(id) {
    const row = find.get(id)
    if (!row) return null
    const { target_text: omitted, ...summary } = row
    const steps = db.prepare("SELECT phase, job FROM mission_steps WHERE mission=? ORDER BY CASE phase WHEN 'inspect' THEN 1 WHEN 'write' THEN 2 ELSE 3 END")
      .all(id).map(step => ({ phase: step.phase, ...status(step.job) }))
    const reviewed = acceptance(id)
    return { ...summary, identity: identity?.forTask(id) || null, steps,
      acceptance: { outcome: reviewed.outcome, reason: reviewed.reason, receipt_id: reviewed.receipt_id, learning: reviewed.learning } }
  }

  return { submit, submitInTransaction, detail, completed, unknown, reconciled }
}
