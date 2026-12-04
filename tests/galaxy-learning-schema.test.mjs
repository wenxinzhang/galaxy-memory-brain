import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openLinkStore } from '../lib/galaxy/link.js'
import { execute } from '../remote/galaxy-worker.mjs'
import { DatabaseSync } from 'node:sqlite'
import { parseNote, serializeNote } from '../lib/galaxy/frontmatter.js'

test('a verified case binds its structured method before writing and exports its version', async t => {
  const root = await mkdtemp(join(tmpdir(), 'galaxy-schema-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'device', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const mission = store.submitMission(worker.id, 'proof.txt', 'PRIVATE TARGET')
  for (let i = 0; i < 3; i++) {
    const job = store.claim(worker.id)
    store.report(worker.id, job.id, await execute(root, job))
  }
  const [exp] = store.experiences()
  assert.equal(exp.schema_version, 2)
  assert.equal(exp.definition_version, 1)
  assert.equal(exp.definition.scenario.situation, exp.situation)
  assert.ok(exp.definition.conditions.requires.length)
  assert.ok(exp.definition.conditions.excludes.length)
  assert.deepEqual(exp.definition.steps.map(s => s.id), ['inspect', 'write', 'verify'])
  assert.ok(exp.definition.exceptions.some(e => e.signal === 'readback_mismatch'))
  assert.equal(exp.cases[0].mission, mission)
  assert.equal(exp.cases[0].worker, worker.id)
  assert.equal(exp.cases[0].definition_version, exp.definition_version)
  assert.equal(exp.cases[0].version_status, 'recorded')
  assert.equal(JSON.stringify(exp).includes('PRIVATE TARGET'), false)
  store.publishExperiences(root)
  const note = await readFile(join(root, '经验', '执行经验-' + exp.id + '.md'), 'utf8')
  assert.match(note, /experience_schema: 2/)
  assert.match(note, /## 执行步骤/)
  assert.match(note, /## 异常分支/)
  assert.match(note, /definition v1/)
  const parsed = parseNote(note)
  assert.equal(typeof parsed.meta.method_definition_json, 'string', 'structured metadata must survive the existing scalar-only YAML writer')
  const roundTrip = parseNote(serializeNote({ ...parsed.meta, updated: '2026-11-19' }, parsed.body))
  assert.deepEqual(JSON.parse(roundTrip.meta.method_definition_json), exp.definition)
  assert.equal(JSON.parse(roundTrip.meta.case_versions_json)[0].definition_version, 1)
})

test('upgrading an old database preserves evidence and leaves historical method versions unknown', async t => {
  const root = await mkdtemp(join(tmpdir(), 'galaxy-schema-old-'))
  const file = join(root, 'link.db')
  let store = openLinkStore(file)
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  const worker = store.pair({ invite: store.invite(), name: 'old-device', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  store.submitMission(worker.id, 'old.txt', 'old target')
  for (let i = 0; i < 3; i++) {
    const job = store.claim(worker.id)
    store.report(worker.id, job.id, await execute(root, job))
  }
  const [before] = store.experiences()
  store.publishExperiences(root)
  store.close()
  const db = new DatabaseSync(file)
  db.exec('DROP TABLE mission_method_bindings; DROP TABLE learned_method_definitions; DROP TABLE learned_exports;')
  db.close()
  store = openLinkStore(file)
  const [after] = store.experiences()
  assert.equal(after.id, before.id)
  assert.equal(after.version, before.version)
  assert.equal(after.last_verified, before.last_verified)
  assert.equal(after.cases[0].evidence_job, before.cases[0].evidence_job)
  assert.equal(after.cases[0].verified_at, before.cases[0].verified_at)
  assert.equal(after.cases[0].definition_version, null)
  assert.equal(after.cases[0].version_status, 'unknown')
  assert.ok(Array.isArray(after.definitions), 'method snapshots must be available to resolve case versions')
  assert.equal(after.definitions[0].version, 1)
  assert.equal(after.definitions[0].definition.source.kind, 'built_in')
  assert.equal(store.publishExperiences(root)[0].status, 'published', 'schema-only upgrades must refresh an already exported experience')
  const note = await readFile(join(root, '经验', '执行经验-' + after.id + '.md'), 'utf8')
  assert.match(note, /历史未记录/)
})

test('cases retain the method selected before writing while later definitions remain separately readable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'galaxy-schema-pinned-'))
  const file = join(root, 'link.db')
  const store = openLinkStore(file)
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  const worker = store.pair({ invite: store.invite(), name: 'device', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const mission = store.submitMission(worker.id, 'first.txt', 'first target')
  const inspect = store.claim(worker.id)
  store.report(worker.id, inspect.id, await execute(root, inspect))
  const db = new DatabaseSync(file)
  assert.equal(db.prepare('SELECT definition_version FROM mission_method_bindings WHERE mission=?').get(mission).definition_version, 1)
  const old = db.prepare('SELECT * FROM learned_method_definitions WHERE method=?').get('create_file')
  const newer = JSON.parse(old.definition_json)
  newer.scenario.situation = 'A future definition must not rewrite an earlier case.'
  db.prepare('INSERT INTO learned_method_definitions VALUES (?,?,?,?,?)')
    .run('create_file', 2, 'future-revision', JSON.stringify(newer), Date.now())
  db.close()
  for (let i = 0; i < 2; i++) {
    const job = store.claim(worker.id)
    store.report(worker.id, job.id, await execute(root, job))
  }
  const [first] = store.experiences()
  assert.equal(first.cases[0].definition_version, 1)
  assert.equal(first.definitions.length, 2)
  assert.equal(first.definitions[0].definition.scenario.situation, first.situation)
  store.submitMission(worker.id, 'second.txt', 'second target')
  for (let i = 0; i < 3; i++) {
    const job = store.claim(worker.id)
    store.report(worker.id, job.id, await execute(root, job))
  }
  const [next] = store.experiences()
  assert.equal(next.id, first.id)
  assert.equal(next.version, 2)
  assert.equal(next.definition_version, 1)
  assert.ok(next.cases.every(c => c.definition_version === 1))
})
