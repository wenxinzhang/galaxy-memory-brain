import { createHash } from 'node:crypto'
import { actionContracts } from './actions.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const parse = value => { try { return JSON.parse(value) } catch { return null } }
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
const errors = new Set(actionContracts().flatMap(c => c.errors))
const safeError = error => errors.has(error) || ['readback_mismatch', 'result_unknown', 'write_not_verified', 'inspection_not_verified'].includes(error) ? error : 'execution_failed'

function contractFor(job, worker) {
  const task = parse(job.task) || {}
  const saved = task.contract_snapshot
  if (!saved) return { state: 'unknown', id: task.action, version: null, definition_hash: null, version_confirmation: 'not_reported' }
  const valid = saved.definition && saved.definition.id === task.action && saved.version === saved.definition.version
    && Number.isInteger(saved.version) && saved.version > 0
    && saved.definition_hash === hash(JSON.stringify(saved.definition))
    && saved.binding?.worker === job.worker && saved.binding?.platform === worker?.platform
    && saved.binding?.scope === worker?.scope && saved.binding?.operation === task.action
    && saved.binding?.protocol === saved.definition.executor?.protocol
    && saved.definition.executor?.scopes?.includes(worker?.scope)
  return { state: valid ? 'selected_by_brain' : 'invalid', id: task.action,
    version: Number.isInteger(saved.version) ? saved.version : null,
    definition_hash: digest(saved.definition_hash) ? saved.definition_hash : null,
    version_confirmation: 'not_reported' }
}

function reportedRead(job, mission) {
  if (!job || job.worker !== mission.worker || job.status !== 'verified') return false
  const task = parse(job.task); const report = parse(job.report)
  return task?.action === 'file.read' && task.path === mission.path && report?.ok === true && digest(report.digest)
    && (task.digest_only === true || (typeof report.text === 'string' && hash(report.text) === report.digest))
}

/** Read-only assessment. Payloads, file paths and identity documents stay in their original stores. */
export function buildExecutionEvidence(db, missionId) {
  const mission = db.prepare('SELECT * FROM missions WHERE id=?').get(missionId)
  if (!mission) return null
  const worker = db.prepare('SELECT id,platform,scope FROM workers WHERE id=?').get(mission.worker)
  const steps = db.prepare(`SELECT s.phase,j.rowid AS sequence,j.* FROM mission_steps s
    JOIN jobs j ON j.id=s.job WHERE s.mission=? ORDER BY j.rowid`).all(missionId)
  const extra = mission.evidence_job && !steps.some(s => s.id === mission.evidence_job)
    ? db.prepare('SELECT rowid AS sequence,* FROM jobs WHERE id=?').get(mission.evidence_job) : null
  if (extra) steps.push({ ...extra, phase: 'reconcile' })
  const route = hasTable(db, 'auto_routes') && db.prepare('SELECT id FROM auto_routes WHERE mission=?').get(missionId)
  const binding = hasTable(db, 'mission_method_bindings')
    ? db.prepare('SELECT method,definition_version FROM mission_method_bindings WHERE mission=?').get(missionId) : null
  const trace = steps.map(job => {
    const task = parse(job.task) || {}; const report = parse(job.report)
    return { phase: job.phase, job: job.id, worker: job.worker, action: ['file.read','file.write'].includes(task.action) ? task.action : 'unknown',
      status: job.status, sequence: job.sequence, started: job.started, finished: job.finished,
      contract: contractFor(job, worker), result: report ? { ok: report.ok === true,
        ...(digest(report.digest) && { digest: report.digest }), ...(report.ok === false && { error: safeError(report.error) }) } : null }
  })
  const base = { schema_version: 1, task: route?.id || missionId, mission: missionId,
    observed_at: new Date(mission.updated).toISOString(), worker: mission.worker,
    platform: worker?.platform || 'unknown', scope: worker?.scope || 'unknown',
    target_digest: digest(mission.target_digest) ? mission.target_digest : null, evidence_job: mission.evidence_job,
    method: binding ? { ...binding, version_state: 'recorded' } : { method: null, definition_version: null, version_state: 'unknown' }, trace,
    trust_boundary: 'paired_worker_readback; contract version not acknowledged by worker' }
  const verdict = (outcome, reason, eligible = false) => ({ ...base, outcome, reason,
    learning: { eligible, disposition: eligible ? 'promote' : outcome === 'failure' ? 'review_candidate' : outcome === 'success' ? 'none' : 'hold',
      revision_candidate: outcome === 'failure' ? { verified: false, signal: reason,
        instruction: reason === 'version_mismatch' ? '核对现场版本与写入前提，重新验证后再修订经验。'
          : '根据阶段、错误码及验收结果复核适用条件；修订线索尚未验证，不自动升级经验。' } : null } })
  if (!['verified', 'needs_review'].includes(mission.status)) return verdict('pending', 'awaiting_completion')
  if (mission.status === 'needs_review') {
    if (mission.reason === 'result_unknown') return verdict('unknown', 'result_unknown')
    const last = steps.find(s => s.id === mission.evidence_job)
    const report = last && parse(last.report)
    return report
      ? verdict('failure', safeError(mission.reason)) : verdict('unknown', 'insufficient_evidence')
  }
  if (trace.some(s => s.contract.state === 'invalid')) return verdict('unknown', 'invalid_contract_snapshot')
  const initial = steps.find(s => s.phase === 'inspect')
  const write = steps.find(s => s.phase === 'write')
  const proof = steps.find(s => s.id === mission.evidence_job)
  const read = proof && parse(proof.report)
  if (!reportedRead(proof, mission) || read.digest !== mission.target_digest) return verdict('unknown', 'readback_not_proven')
  if (mission.reason === 'already_at_target' && !write && proof.id === initial?.id) return verdict('success', 'already_at_target')
  if (!initial || !write || proof.id === write.id || !(initial.sequence < write.sequence && write.sequence < proof.sequence)) {
    return verdict('unknown', 'invalid_execution_order')
  }
  const initialTask = parse(initial.task); const first = parse(initial.report); const action = parse(write.task); const result = parse(write.report)
  const method = first?.ok === true ? 'replace_file' : first?.ok === false && first.error === 'file_missing' ? 'create_file' : null
  if (!method || initial.worker !== mission.worker || write.worker !== mission.worker || initialTask?.action !== 'file.read'
    || initialTask.path !== mission.path || action?.action !== 'file.write' || action.path !== mission.path
    || typeof action.text !== 'string' || hash(action.text) !== mission.target_digest
    || (method === 'replace_file' && (!reportedRead(initial, mission) || action.previous !== first.digest))
    || (method === 'create_file' && action.previous !== undefined)
    || (binding && binding.method !== method)) return verdict('unknown', 'inconsistent_execution_chain')
  const written = write.status === 'verified' && ((result?.ok === true && result.digest === mission.target_digest)
    || (!result && write.evidence_job === proof.id && mission.reason === 'verified_after_reconnect'))
  if (!written) return verdict('unknown', 'write_not_proven')
  return verdict('success', 'readback_verified', true)
}

export function openExecutionEvidence(db, { transaction }) {
  transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS execution_receipts (
    id TEXT PRIMARY KEY, mission TEXT NOT NULL REFERENCES missions(id), outcome TEXT NOT NULL,
    evidence_json TEXT NOT NULL, recorded_at INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS execution_receipts_mission ON execution_receipts(mission,recorded_at);
  CREATE INDEX IF NOT EXISTS missions_evidence_for_review ON missions(evidence_job);`))
  const receiptId = evidence => 'review-' + hash(JSON.stringify(evidence))
  function recordMission(mission) {
    const evidence = buildExecutionEvidence(db, mission)
    if (!evidence || evidence.outcome === 'pending') return null
    const id = receiptId(evidence)
    db.prepare('INSERT OR IGNORE INTO execution_receipts VALUES (?,?,?,?,?)')
      .run(id, mission, evidence.outcome, JSON.stringify(evidence), Date.now())
    return { ...evidence, receipt_id: id, receipt_state: 'recorded' }
  }
  function recordJob(job) {
    const row = db.prepare('SELECT mission AS id FROM mission_steps WHERE job=?').get(job)
      || db.prepare('SELECT id FROM missions WHERE evidence_job=? LIMIT 1').get(job)
    return row ? recordMission(row.id) : null
  }
  function forTask(task) {
    const mission = db.prepare('SELECT id FROM missions WHERE id=?').get(task)
    const route = mission ? null : db.prepare('SELECT mission FROM auto_routes WHERE id=?').get(task)
    if (!mission && !route) return null
    if (route && !route.mission) return { schema_version: 1, task, outcome: 'pending', reason: 'awaiting_assignment',
      learning: { eligible: false, disposition: 'hold', revision_candidate: null }, receipt_id: null, receipt_state: 'not_recorded', trace: [], history: [] }
    const evidence = buildExecutionEvidence(db, mission?.id || route.mission)
    const id = receiptId(evidence)
    const saved = db.prepare('SELECT id FROM execution_receipts WHERE id=?').get(id)
    const history = db.prepare('SELECT id,outcome,recorded_at FROM execution_receipts WHERE mission=? ORDER BY recorded_at,rowid').all(evidence.mission)
    return { ...evidence, receipt_id: saved ? id : null, receipt_state: saved ? 'recorded' : 'not_recorded', history }
  }
  return { recordMission, recordJob, forTask }
}
