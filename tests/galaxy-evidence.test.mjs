import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { parseNote } from '../lib/galaxy/frontmatter.js'
import { resolveExecutionRef } from '../lib/galaxy/learning.js'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openLinkStore } from '../lib/galaxy/link.js'
import { execute } from '../remote/galaxy-worker.mjs'

async function fixture(t, persistent = false) {
  const root = await mkdtemp(join(tmpdir(), 'galaxy-evidence-'))
  const file = join(root, 'link.db')
  const store = openLinkStore(persistent ? file : ':memory:')
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  const worker = store.pair({ invite: store.invite(), name: 'body', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const next = async () => {
    const task = store.claim(worker.id)
    const result = await execute(root, task)
    store.report(worker.id, task.id, result)
    return { task, result }
  }
  return { root, file, store, worker, next }
}

test('verified execution has one redacted evidence receipt linked to its learned case', async t => {
  const { store, worker, next } = await fixture(t)
  assert.equal(typeof store.executionEvidence, 'function')
  const id = store.submitMission(worker.id, 'proof.txt', 'PRIVATE TARGET')
  assert.equal(store.executionEvidence(id).outcome, 'pending')
  for (let i = 0; i < 3; i++) await next()
  const evidence = store.executionEvidence(id)
  assert.equal(evidence.outcome, 'success')
  assert.equal(evidence.learning.eligible, true)
  assert.equal(evidence.receipt_state, 'recorded')
  assert.ok(evidence.receipt_id)
  assert.equal(evidence.trace.length, 3)
  assert.ok(evidence.trace.every(s => s.contract.version === 1))
  assert.equal(JSON.stringify(evidence).includes('PRIVATE TARGET'), false)
  assert.equal(JSON.stringify(evidence).includes('proof.txt'), false)
  const [experience] = store.experiences()
  assert.equal(experience.cases[0].receipt_id, evidence.receipt_id)
  assert.deepEqual(store.executionEvidence(id), evidence)
})

test('an already-satisfied goal records a successful check without inventing a new execution case', async t => {
  const { root, store, worker, next } = await fixture(t)
  await writeFile(join(root, 'existing.txt'), 'target')
  const id = store.submitMission(worker.id, 'existing.txt', 'target')
  await next()
  const evidence = store.executionEvidence(id)
  assert.equal(evidence.outcome, 'success')
  assert.equal(evidence.reason, 'already_at_target')
  assert.equal(evidence.learning.eligible, false)
  assert.equal(evidence.receipt_state, 'recorded')
  assert.deepEqual(store.experiences(), [])
})

test('authorized generic windows read the same task receipt while revoked windows are rejected', async t => {
  const { store, worker, next } = await fixture(t)
  const a = store.pairWindow({ invite: store.invite('window'), app: 'any-first-app', name: 'one' })
  const b = store.pairWindow({ invite: store.invite('window'), app: 'any-second-app', name: 'two' })
  const { task } = store.windowTasks(a.token, { operation: 'create', path: 'window.txt', text: 'PRIVATE TARGET', request_key: 'evidence-window' })
  store.assignAutoMission(task, worker.id)
  for (let i = 0; i < 3; i++) await next()
  const first = store.windowTasks(a.token, { operation: 'evidence', task })
  const second = store.windowTasks(b.token, { operation: 'evidence', task })
  assert.deepEqual(first, second)
  assert.equal(first.outcome, 'success')
  assert.equal(JSON.stringify(first).includes('PRIVATE TARGET'), false)
  store.revokeWindow(b.id)
  assert.throws(() => store.windowTasks(b.token, { operation: 'evidence', task }), /authorization/)
})

test('an inconsistent pinned contract blocks promotion even if the transport marked the file goal verified', async t => {
  const { root, file, store, worker, next } = await fixture(t, true)
  const id = store.submitMission(worker.id, 'contract.txt', 'target')
  await next()
  const write = store.claim(worker.id)
  const db = new DatabaseSync(file)
  const stored = JSON.parse(db.prepare('SELECT task FROM jobs WHERE id=?').get(write.id).task)
  stored.contract_snapshot.definition_hash = '0'.repeat(64)
  db.prepare('UPDATE jobs SET task=? WHERE id=?').run(JSON.stringify(stored), write.id)
  db.close()
  store.report(worker.id, write.id, await execute(root, write))
  await next()
  assert.equal(store.missionStatus(id).status, 'verified')
  assert.equal(store.missionStatus(id).acceptance.outcome, 'unknown')
  assert.equal(store.executionEvidence(id).reason, 'invalid_contract_snapshot')
  assert.deepEqual(store.experiences(), [])
})

test('source lookup exposes the receipt and rejects a source whose read-back record no longer matches', async t => {
  const { root, file, store, worker, next } = await fixture(t, true)
  const id = store.submitMission(worker.id, 'source.txt', 'PRIVATE TARGET')
  for (let i = 0; i < 3; i++) await next()
  const evidence = store.executionEvidence(id)
  const ref = 'galaxy-link:' + id + '#' + evidence.evidence_job
  const source = resolveExecutionRef(ref, root)
  assert.equal(source?.review?.receipt_id, evidence.receipt_id)
  assert.equal(JSON.stringify(source).includes('PRIVATE TARGET'), false)
  const db = new DatabaseSync(file)
  db.prepare('UPDATE jobs SET report=? WHERE id=?').run(JSON.stringify({ ok: true, digest: '0'.repeat(64) }), evidence.evidence_job)
  db.close()
  assert.equal(resolveExecutionRef(ref, root), null)
})

test('published experience includes receipt references without changing its stable ID or definition schema', async t => {
  const { root, store, worker, next } = await fixture(t)
  const id = store.submitMission(worker.id, 'publish.txt', 'PRIVATE TARGET')
  for (let i = 0; i < 3; i++) await next()
  const [experience] = store.experiences()
  store.publishExperiences(join(root, 'vault'))
  const note = parseNote(await readFile(join(root, 'vault', '经验', '执行经验-' + experience.id + '.md'), 'utf8'))
  assert.equal(note.meta.id, experience.id)
  assert.equal(note.meta.experience_schema, 2)
  assert.equal(note.meta.evidence_schema, 1)
  assert.ok(note.meta.evidence_receipts.includes(store.executionEvidence(id).receipt_id))
  assert.equal(JSON.parse(note.meta.case_versions_json)[0].receipt_id, store.executionEvidence(id).receipt_id)
  assert.equal(JSON.stringify(note).includes('PRIVATE TARGET'), false)
})

test('unknown writes hold learning, then a fresh read can recover success while preserving both receipts', async t => {
  const { root, store, worker, next } = await fixture(t)
  const id = store.submitMission(worker.id, 'lost.txt', 'target')
  await next()
  const write = store.claim(worker.id)
  const original = await execute(root, write)
  store.review(write.id)
  const unknown = store.executionEvidence(id)
  assert.equal(unknown.outcome, 'unknown')
  assert.equal(unknown.learning.eligible, false)
  assert.deepEqual(store.experiences(), [])
  const read = store.queue(worker.id, { action: 'file.read', path: 'lost.txt', digest_only: true })
  await next()
  store.reconcile(write.id, read)
  const recovered = store.executionEvidence(id)
  assert.equal(recovered.outcome, 'success')
  assert.equal(recovered.learning.eligible, true)
  assert.deepEqual(recovered.history.map(r => r.outcome), ['unknown', 'success'])
  assert.equal(recovered.trace.at(-1).phase, 'reconcile')
  assert.equal(store.status(write.id).report, null)
  assert.equal(store.experiences()[0].cases[0].receipt_id, recovered.receipt_id)
  store.report(worker.id, write.id, original)
  assert.equal(store.executionEvidence(id).history.length, 2)
  assert.equal(store.experiences()[0].version, 1)
})

test('a changed file at read-back keeps failed evidence as a candidate rather than a successful method', async t => {
  const { root, store, worker, next } = await fixture(t)
  const id = store.submitMission(worker.id, 'changed.txt', 'target')
  await next(); await next()
  await writeFile(join(root, 'changed.txt'), 'external modification')
  await next()
  const evidence = store.executionEvidence(id)
  assert.equal(evidence.outcome, 'failure')
  assert.equal(evidence.reason, 'readback_mismatch')
  assert.equal(evidence.learning.disposition, 'review_candidate')
  assert.deepEqual(store.experiences(), [])
})

test('an explicit mismatching write report is a failed acceptance and never a success experience', async t => {
  const { store, worker, next } = await fixture(t)
  const id = store.submitMission(worker.id, 'failure.txt', 'target')
  await next()
  const write = store.claim(worker.id)
  store.report(worker.id, write.id, { ok: true, digest: '0'.repeat(64) })
  const evidence = store.executionEvidence(id)
  assert.equal(evidence.outcome, 'failure')
  assert.equal(evidence.learning.eligible, false)
  assert.equal(evidence.learning.revision_candidate.verified, false)
  assert.equal(evidence.receipt_state, 'recorded')
  assert.deepEqual(store.experiences(), [])
})
