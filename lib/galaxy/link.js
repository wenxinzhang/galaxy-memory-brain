import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:https'
import { DatabaseSync } from 'node:sqlite'
import { openMissions } from './missions.js'
import { openRouting } from './routing.js'
import { openWindows } from './windows.js'
import { openLearning } from './learning.js'
import { openIdentity } from './identity.js'
import { openSoul } from './soul.js'
import { openExecutionEvidence } from './evidence.js'
import { openDecisions } from './decisions.js'
import { openSkills } from './skills.js'
import { createSkillContext } from './skill-context.js'
import { actionContracts, MAX_ACTION_TEXT, validateActionTask, actionContractSnapshot } from './actions.js'

const actions = new Set(actionContracts().map(contract => contract.id))
const digest = value => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const maxText = MAX_ACTION_TEXT

class LinkError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

function requireInput(ok, message, status) {
  if (!ok) throw new LinkError(message, status)
}

const isText = (value, size) => typeof value === 'string' && Buffer.byteLength(value) <= size
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

export function openLinkStore(filename, { identityDirectory, soulVault, decisionProvider, skillVault, skillRecall, evo } = {}) {
  const db = new DatabaseSync(filename)
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS identity (slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS invites (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY, token_digest TEXT NOT NULL UNIQUE, name TEXT NOT NULL, platform TEXT NOT NULL,
      capabilities TEXT NOT NULL, last_seen INTEGER NOT NULL, revoked INTEGER,
      scope TEXT NOT NULL DEFAULT 'workspace' CHECK(scope IN ('workspace','machine'))
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, worker TEXT NOT NULL REFERENCES workers(id), task TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','verified','needs_review')),
      created INTEGER NOT NULL, started INTEGER, finished INTEGER, report TEXT,
      evidence_job TEXT REFERENCES jobs(id), review_fence INTEGER
    );
    CREATE INDEX IF NOT EXISTS jobs_for_worker ON jobs(worker, status, created);
  `)
  db.prepare('INSERT OR IGNORE INTO identity VALUES (1, ?)').run(randomUUID())
  const id = db.prepare('SELECT id FROM identity WHERE slot=1').get().id

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function addColumn(table, column, statement) {
    const hasColumn = () => db.prepare(`PRAGMA table_info(${table})`).all().some(item => item.name === column)
    if (!hasColumn()) {
      transaction(() => {
        if (!hasColumn()) db.exec(statement)
      })
    }
  }
  addColumn('workers', 'scope', "ALTER TABLE workers ADD COLUMN scope TEXT NOT NULL DEFAULT 'workspace' CHECK(scope IN ('workspace','machine'))")
  addColumn('jobs', 'review_fence', 'ALTER TABLE jobs ADD COLUMN review_fence INTEGER')
  addColumn('invites', 'kind', "ALTER TABLE invites ADD COLUMN kind TEXT NOT NULL DEFAULT 'worker'")

  function invite(kind = 'worker') {
    requireInput(['worker', 'window'].includes(kind), 'invalid invite kind')
    const token = secret()
    db.prepare('DELETE FROM invites WHERE expires<=?').run(Date.now())
    db.prepare('INSERT INTO invites(digest,expires,kind) VALUES (?, ?, ?)').run(digest(token), Date.now() + 5 * 60_000, kind)
    return token
  }

  function pair({ invite: token, name, platform, capabilities, scope = 'workspace' }) {
    requireInput(isText(token, 80), 'invalid invite', 401)
    requireInput(isText(name, 120) && name.trim() && isText(platform, 40), 'invalid worker identity')
    requireInput(Array.isArray(capabilities) && capabilities.length > 0 && capabilities.every(a => actions.has(a)), 'invalid capabilities')
    requireInput(scope === 'workspace' || scope === 'machine', 'invalid worker scope')
    return transaction(() => {
      const used = db.prepare("DELETE FROM invites WHERE digest=? AND expires>? AND kind='worker'").run(digest(token), Date.now())
      requireInput(used.changes === 1, 'invite expired or used', 401)
      const worker = randomUUID()
      const access = secret()
      db.prepare('INSERT INTO workers(id, token_digest, name, platform, capabilities, last_seen, scope) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(worker, digest(access), name.trim(), platform, JSON.stringify([...new Set(capabilities)]), Date.now(), scope)
      return { id: worker, token: access, brain_id: id, scope }
    })
  }

  function authenticate(token) {
    if (!isText(token, 80)) return undefined
    return db.prepare('SELECT id FROM workers WHERE token_digest=? AND revoked IS NULL').get(digest(token))?.id
  }

  function workers() {
    return db.prepare('SELECT id, name, platform, capabilities, last_seen, revoked, scope FROM workers ORDER BY name')
      .all().map(row => ({ ...row, capabilities: JSON.parse(row.capabilities) }))
  }

  function verifyWorker(worker, needed) {
    const details = db.prepare('SELECT id,capabilities,platform,scope FROM workers WHERE id=? AND revoked IS NULL').get(worker)
    requireInput(details, 'unknown worker', 404)
    const available = JSON.parse(details.capabilities)
    requireInput(needed.every(action => actions.has(action) && available.includes(action)), 'worker lacks capability')
    return { ...details, capabilities: available }
  }

  function queue(worker, task) {
    const checked = validateActionTask(task)
    requireInput(checked.ok, checked.error)
    task = checked.value
    const executor = verifyWorker(worker, [task.action])
    task.contract_snapshot = actionContractSnapshot(task.action, executor)
    const job = randomUUID()
    db.prepare('INSERT INTO jobs(id, worker, task, status, created) VALUES (?, ?, ?, ?, ?)')
      .run(job, worker, JSON.stringify(task), 'queued', Date.now())
    return job
  }

  function claim(worker) {
    return transaction(() => {
      requireInput(db.prepare('SELECT 1 FROM workers WHERE id=? AND revoked IS NULL').get(worker), 'worker authorization required', 401)
      const now = Date.now()
      db.prepare('UPDATE workers SET last_seen=? WHERE id=? AND (last_seen<? OR last_seen>?)')
        .run(now, worker, now - 10_000, now)
      routing.refreshWaiting(worker)
      if (db.prepare("SELECT 1 FROM jobs WHERE worker=? AND status='running'").get(worker)) return null
      const row = db.prepare(`
        SELECT id, task FROM jobs WHERE worker=? AND status='queued'
          AND (json_extract(task, '$.action')='file.read' OR NOT EXISTS (
            SELECT 1 FROM jobs pending WHERE pending.worker=?
              AND pending.status='needs_review' AND pending.report IS NULL AND pending.evidence_job IS NULL
              AND json_extract(pending.task, '$.action')='file.write'
          ))
        ORDER BY created, rowid LIMIT 1
      `).get(worker, worker)
      if (!row) return null
      db.prepare("UPDATE jobs SET status='running', started=? WHERE id=?").run(Date.now(), row.id)
      return { ...JSON.parse(row.task), id: row.id }
    })
  }

  function report(worker, job, result) {
    requireInput(isText(job, 40) && result && typeof result === 'object', 'invalid report')
    const { ok, text, digest: observed, error } = result
    requireInput(ok === true ? isDigest(observed) && (text === undefined || isText(text, maxText))
      : ok === false && isText(error, 80), 'invalid report evidence')
    return transaction(() => {
      requireInput(db.prepare('SELECT 1 FROM workers WHERE id=? AND revoked IS NULL').get(worker), 'worker authorization required', 401)
      const row = db.prepare('SELECT task, status, report, evidence_job FROM jobs WHERE id=? AND worker=?').get(job, worker)
      requireInput(row, 'unknown job for worker', 404)
      const task = JSON.parse(row.task)
      const digestOnly = task.action === 'file.read' && task.digest_only
      const sanitized = ok ? { ok, digest: observed, ...(!digestOnly && text !== undefined && { text }) } : { ok, error }
      const body = JSON.stringify(sanitized)
      if (row.report) {
        requireInput(row.report === body, 'report conflict', 409)
        return { status: row.status }
      }
      if (row.evidence_job) return { status: row.status }
      requireInput(row.status === 'running' || row.status === 'needs_review', 'job has not been claimed', 409)
      const verified = ok && (task.action === 'file.write'
        ? text === undefined && digest(task.text) === observed
        : (digestOnly && text === undefined) || (typeof text === 'string' && digest(text) === observed))
      const status = verified ? 'verified' : 'needs_review'
      db.prepare('UPDATE jobs SET status=?, report=?, finished=? WHERE id=?')
        .run(status, body, Date.now(), job)
      missions.completed(job, sanitized, verified)
      executionReviews.recordJob(job)
      learning.capture(job)
      return { status }
    })
  }

  function status(job) {
    const row = db.prepare('SELECT id, worker, task, status, created, started, finished, report, evidence_job FROM jobs WHERE id=?').get(job)
    if (!row) return null
    const { task, ...summary } = row
    const snapshot = JSON.parse(task).contract_snapshot || null
    return { ...summary, report: row.report && JSON.parse(row.report), contract_snapshot: snapshot,
      contract_state: snapshot ? 'selected_by_brain' : 'unknown' }
  }

  function revoke(worker) {
    const result = db.prepare('UPDATE workers SET revoked=coalesce(revoked, ?) WHERE id=?').run(Date.now(), worker)
    requireInput(result.changes === 1, 'unknown worker', 404)
    return { status: 'revoked' }
  }

  function review(job) {
    return transaction(() => {
      const result = db.prepare("UPDATE jobs SET status='needs_review', review_fence=(SELECT max(rowid) FROM jobs) WHERE id=? AND status='running'").run(job)
      requireInput(result.changes === 1, 'only a running job can be marked for review', 409)
      missions.unknown(job)
      executionReviews.recordJob(job)
      return { status: 'needs_review' }
    })
  }

  function reconcile(job, proof) {
    return transaction(() => {
      const row = db.prepare('SELECT * FROM jobs WHERE id=?').get(job)
      const evidence = db.prepare('SELECT rowid AS sequence, * FROM jobs WHERE id=?').get(proof)
      requireInput(row?.status === 'needs_review' && !row.report && !row.evidence_job, 'job is not waiting for reconciliation', 409)
      requireInput(evidence?.status === 'verified' && evidence.worker === row.worker
        && (row.review_fence === null ? evidence.started > row.started : evidence.sequence > row.review_fence),
      'use a verified read queued after review from the same worker')
      const task = JSON.parse(row.task)
      const read = JSON.parse(evidence.task)
      requireInput(task.action === 'file.write' && read.action === 'file.read' && task.path === read.path, 'proof must read the same file')
      const status = JSON.parse(evidence.report).digest === digest(task.text) ? 'verified' : 'needs_review'
      db.prepare('UPDATE jobs SET status=?, evidence_job=?, finished=? WHERE id=?').run(status, proof, Date.now(), job)
      missions.reconciled(job, proof, status === 'verified')
      executionReviews.recordJob(job)
      learning.capture(job)
      return { status }
    })
  }

  const identity = openIdentity(db, identityDirectory, { transaction, requireInput })
  const soul = openSoul(db, { transaction, requireInput, identity, vault: soulVault, identityDirectory })
  const learning = openLearning(db, { transaction, reviewMission: mission => executionReviews.recordMission(mission) })
  const missions = openMissions(db, { transaction, queue, verifyWorker, status, requireInput, identity, learning,
    acceptance: mission => executionReviews.forTask(mission) })
  const routing = openRouting(db, { transaction, missions, workers, requireInput, identity })
  const executionReviews = openExecutionEvidence(db, { transaction })
  const decisions = openDecisions(db,{transaction,requireInput,identity,workers,contracts:actionContracts,routing,evidence:executionReviews,provider:decisionProvider})
  const skills=openSkills(db,{vault:skillVault,learning,evidence:executionReviews.forTask,requireInput})
  const skillContext=createSkillContext({vault:skillVault,skills,recall:skillRecall})
  const windows = openWindows(db, { id, digest, secret, isText, requireInput, transaction, routing, learning, identity,
    evidence: executionReviews.forTask, decisions, skills, skillContext, evo })
  return {
    id, invite, pair, authenticate, workers, queue, claim, report, status, revoke, review, reconcile, actionContracts,
    submitMission: missions.submit, submitAutoMission: routing.submit, assignAutoMission: routing.assign,
    missionStatus: id => routing.detail(id) || missions.detail(id), close: () => { skillContext.close();decisions.close();db.close() },
    pairWindow: windows.pair, windowTasks: windows.tasks, revokeWindow: windows.revoke,
    windows: windows.list,
    experiences: learning.list, publishExperiences: learning.publish, executionEvidence: executionReviews.forTask,
    identity: identity.current,
    soulStatus: soul.status, soulEligible: soul.eligible, soulPropose: soul.propose,
    soulProposals: soul.proposals, soulApprove: soul.approve, soulReject: soul.reject, soulRollback: soul.rollback,
    soulAdopt: soul.adopt,
    listSkills:skills.list,skillBundle:skills.bundle,checkSkill:skills.check,
    loadSkillContext:skillContext.load,
    submitDecision:decisions.submit,decisionStatus:decisions.detail,pumpDecisions:decisions.pump,
    runDecision:decisions.run,
    continueDecision:decisions.resume,assignDecision:decisions.assign,listDecisions:decisions.list,decisionEnabled:decisions.enabled,
  }
}

async function readJson(req) {
  const content = []
  let bytes = 0
  for await (const data of req) {
    bytes += data.length
    requireInput(bytes <= 320_000, 'request too large', 413)
    content.push(data)
  }
  try {
    const value = JSON.parse(Buffer.concat(content).toString('utf8') || '{}')
    requireInput(value && typeof value === 'object' && !Array.isArray(value), 'invalid object')
    return value
  } catch {
    throw new LinkError('invalid JSON object')
  }
}

function respond(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

export function createLinkServer(store, tlsOptions, { learningVault } = {}) {
  return createServer({ ...tlsOptions, requestTimeout: 10_000 }, async (req, res) => {
    try {
      if (req.method === 'GET' && ['/connect', '/v1/info'].includes(req.url)) {
        respond(res, 200, {
          brain_id: store.id, name: '银河大脑', protocol: 'galaxy-link/1',
          endpoints: { pair: '/v1/pair', claim: '/v1/claim', report: '/v1/report' },
          actions: [...actions], scopes: ['workspace', 'machine'],
          action_contracts: actionContracts(),
          windows: { pair: '/v1/windows/pair', tasks: '/v1/windows/tasks',
            operations: ['create','status','list','assign','experiences','identity','evidence','decide','decision-status','decision-run','decision-continue','decision-assign','decisions','skills','skill','skill-check','skill-context'] },
          decisions: {enabled:store.decisionEnabled,model_calls:'asynchronous',supported_goals:['file_target']},
          skill_distribution: {operations:['skills','skill','skill-check'],format:'galaxy-skill/1',current_only:true},
        })
        return
      }
      requireInput(req.method === 'POST' && ['/v1/pair', '/v1/claim', '/v1/report', '/v1/windows/pair', '/v1/windows/tasks'].includes(req.url), 'unknown endpoint', 404)
      if (req.url === '/v1/windows/pair') {
        respond(res, 201, store.pairWindow(await readJson(req)))
        return
      }
      if (req.url === '/v1/pair') {
        respond(res, 201, store.pair(await readJson(req)))
        return
      }
      const token = /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization || '')?.[1]
      if (req.url === '/v1/windows/tasks') {
        const input = await readJson(req)
        respond(res, 200, await store.windowTasks(token, input))
        return
      }
      const worker = store.authenticate(token)
      requireInput(worker, 'worker authorization required', 401)
      const input = await readJson(req)
      const result = req.url === '/v1/claim'
        ? { task: store.claim(worker) }
        : store.report(worker, input.id, input.result)
      if (req.url === '/v1/report' && learningVault) {
        try { store.publishExperiences(learningVault) }
        catch { console.error('Experience export pending; verified task evidence retained.') }
      }
      respond(res, 200, result)
    } catch (error) {
      if (!res.destroyed) respond(res, error.status || 500, { error: error.status ? error.message : 'internal error' })
    }
  })
}
