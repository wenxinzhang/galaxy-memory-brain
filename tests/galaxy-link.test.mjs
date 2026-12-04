import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openLinkStore } from '../lib/galaxy/link.js'
import { execute } from '../remote/galaxy-worker.mjs'

test('one-time invitation pairs a scoped worker and brain verifies its evidence', async (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const invite = store.invite()
  const worker = store.pair({ invite, name: 'test', platform: 'win32', capabilities: ['file.write'] })
  assert.throws(() => store.pair({ invite, name: 'other', platform: 'win32', capabilities: ['file.write'] }), /invite/)
  assert.equal(store.authenticate(worker.token), worker.id)
  assert.throws(() => store.queue(worker.id, { action: 'file.read', path: 'check.txt' }), /capability/)
  const id = store.queue(worker.id, { action: 'file.write', path: 'check.txt', text: 'verified' })
  const task = store.claim(worker.id)
  assert.equal(task.id, id)
  assert.equal(store.claim(worker.id), null)
  const path = await mkdtemp(join(tmpdir(), 'galaxy-worker-test-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  const result = await execute(path, task)
  assert.equal(await readFile(join(path, 'check.txt'), 'utf8'), 'verified')
  assert.equal(store.report(worker.id, id, result).status, 'verified')
  assert.equal(store.report(worker.id, id, result).status, 'verified')
  assert.throws(() => store.report(worker.id, id, { ok: false, error: 'other' }), /conflict/)
})

test('workspace guard rejects escapes and requires a matching digest to replace', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'galaxy-worker-guard-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  await writeFile(join(path, 'check.txt'), 'old')
  for (const bad of ['../escaped.txt', 'C:/escaped.txt', 'a\\..\\escaped.txt', '.git/config', 'NUL.txt']) {
    const result = await execute(path, { action: 'file.write', path: bad, text: 'attempt' })
    assert.equal(result.ok, false, bad)
  }
  assert.equal((await execute(path, { action: 'file.write', path: 'check.txt', text: 'new' })).ok, false)
  const old = await execute(path, { action: 'file.read', path: 'check.txt' })
  assert.equal(old.text, 'old')
  assert.equal((await execute(path, { action: 'file.write', path: 'check.txt', text: 'new', previous: old.digest })).ok, true)
})

test('a lost write report blocks additional jobs until review and read-back reconciliation', async (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'test', platform: 'win32',
    capabilities: ['file.write', 'file.read'] })
  const id = store.queue(worker.id, { action: 'file.write', path: 'proof.txt', text: 'done' })
  const scratch = await mkdtemp(join(tmpdir(), 'galaxy-worker-lost-'))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  await execute(scratch, store.claim(worker.id))
  const earlier = store.queue(worker.id, { action: 'file.read', path: 'proof.txt' })
  assert.equal(store.claim(worker.id), null)
  assert.equal(store.review(id).status, 'needs_review')
  store.report(worker.id, earlier, await execute(scratch, store.claim(worker.id)))
  assert.throws(() => store.reconcile(id, earlier), /queued after review/)
  const probe = store.queue(worker.id, { action: 'file.read', path: 'proof.txt' })
  store.report(worker.id, probe, await execute(scratch, store.claim(worker.id)))
  assert.equal(store.reconcile(id, probe).status, 'verified')
  assert.equal(store.status(id).evidence_job, probe)
  store.revoke(worker.id)
  assert.equal(store.authenticate(worker.token), undefined)
  assert.throws(() => store.claim(worker.id), /authorization/)
})

test('machine pairing advertises scope and allows absolute local paths without a workspace', async (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'machine', platform: process.platform,
    capabilities: ['file.read', 'file.write'], scope: 'machine' })
  assert.equal(store.workers()[0].scope, 'machine')
  const tmp = await mkdtemp(join(tmpdir(), 'galaxy-machine-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const path = join(await realpath(tmp), 'proof.txt')
  const id = store.queue(worker.id, { action: 'file.write', path, text: 'machine mode' })
  assert.equal(store.report(worker.id, id, await execute(undefined, store.claim(worker.id), 'machine')).status, 'verified')
  assert.equal(await readFile(path, 'utf8'), 'machine mode')
  for (const path of ['relative.txt', '//server/share/proof.txt', '\\\\server\\share\\proof.txt']) {
    const result = await execute(undefined, { action: 'file.read', path }, 'machine')
    assert.equal(result.ok, false, path)
  }
})

test('the brain turns a file goal into inspect, write and independently read back', async (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'executor', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const root = await mkdtemp(join(tmpdir(), 'galaxy-mission-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'proof.txt'), 'before')
  const id = store.submitMission(worker.id, 'proof.txt', 'after', 'same-request')
  assert.equal(store.submitMission(worker.id, 'proof.txt', 'after', 'same-request'), id)
  assert.throws(() => store.submitMission(worker.id, 'proof.txt', 'different', 'same-request'), /request key conflict/)
  const inspect = store.claim(worker.id)
  assert.equal(inspect.action, 'file.read')
  assert.equal(inspect.digest_only, true)
  const before = await execute(root, inspect)
  assert.equal(before.text, undefined)
  store.report(worker.id, inspect.id, before)
  const write = store.claim(worker.id)
  assert.equal(write.previous, before.digest)
  store.report(worker.id, write.id, await execute(root, write))
  assert.equal(store.missionStatus(id).status, 'checking')
  const review = store.claim(worker.id)
  assert.equal(review.action, 'file.read')
  store.report(worker.id, review.id, await execute(root, review))
  const done = store.missionStatus(id)
  assert.equal(done.status, 'verified')
  assert.equal(done.evidence_job, review.id)
  assert.deepEqual(done.steps.map(step => step.phase), ['inspect', 'write', 'verify'])
  assert.equal(await readFile(join(root, 'proof.txt'), 'utf8'), 'after')
})

test('a late write report still requires a fresh digest; a mismatch stops the task', async (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'executor', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const root = await mkdtemp(join(tmpdir(), 'galaxy-mission-late-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = store.submitMission(worker.id, 'proof.txt', 'wanted')
  const inspect = store.claim(worker.id)
  store.report(worker.id, inspect.id, await execute(root, inspect))
  const write = store.claim(worker.id)
  const proof = await execute(root, write)
  store.review(write.id)
  assert.equal(store.missionStatus(id).reason, 'result_unknown')
  store.report(worker.id, write.id, proof)
  assert.equal(store.missionStatus(id).status, 'checking')
  await writeFile(join(root, 'proof.txt'), 'changed by someone else')
  const check = store.claim(worker.id)
  store.report(worker.id, check.id, await execute(root, check))
  const mission = store.missionStatus(id)
  assert.equal(mission.reason, 'readback_mismatch')
  assert.equal(mission.status, 'needs_review')
  assert.equal(store.claim(worker.id), null)
})

test('an older reader is compatible without storing its text, and an unknown read cannot block writes', (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'legacy', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const id = store.submitMission(worker.id, 'proof.txt', 'hello')
  const read = store.claim(worker.id)
  const digest = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
  store.report(worker.id, read.id, { ok: true, text: 'hello', digest })
  assert.equal(store.missionStatus(id).status, 'verified')
  assert.equal(store.status(read.id).report.text, undefined)
  const next = store.submitMission(worker.id, 'another.txt', 'content')
  const lost = store.claim(worker.id)
  store.review(lost.id)
  assert.equal(store.missionStatus(next).status, 'needs_review')
  const write = store.queue(worker.id, { action: 'file.write', path: 'third.txt', text: 'unblocked' })
  assert.equal(store.claim(worker.id).id, write)
})

test('auto routing uses a compatible online machine and resumes the same goal after reconnect', (t) => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  function pair(name, platform, scope, capabilities = ['file.read', 'file.write']) {
    return store.pair({ invite: store.invite(), name, platform, scope, capabilities })
  }
  const win = pair('windows', 'win32', 'machine')
  pair('mac', 'darwin', 'machine')
  pair('scoped windows', 'win32', 'workspace')
  pair('read-only windows', 'win32', 'machine', ['file.read'])
  now += 60_000
  const id = store.submitAutoMission('E:/test/proof.txt', 'done', 'request')
  assert.equal(store.missionStatus(id).status, 'awaiting_worker')
  assert.equal(store.missionStatus(id).routing.reason, 'worker_offline')
  assert.equal(store.claim(win.id).action, 'file.read')
  const resumed = store.missionStatus(id)
  assert.equal(resumed.worker, win.id)
  assert.equal(resumed.id, id)
  assert.equal(resumed.routing.reason, 'unique_compatible_online')
  assert.equal(store.submitAutoMission('E:/test/proof.txt', 'done', 'request'), id)
})

test('two devices with the same path format require an explicit choice under the original ID', (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const devices = ['desk', 'laptop'].map(name => store.pair({ invite: store.invite(),
    name, platform: 'win32', scope: 'machine', capabilities: ['file.read', 'file.write'] }))
  const id = store.submitAutoMission('C:/test/proof.txt', 'finished')
  assert.equal(store.missionStatus(id).routing.reason, 'ambiguous_workers')
  assert.equal(store.claim(devices[0].id), null)
  store.assignAutoMission(id, devices[1].id)
  assert.equal(store.missionStatus(id).id, id)
  assert.equal(store.missionStatus(id).worker, devices[1].id)
  assert.equal(store.claim(devices[1].id).path, 'C:/test/proof.txt')
})

test('an automatic goal waiting for a known device does not switch to a newly paired machine', (t) => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  function pair(name) {
    return store.pair({ invite: store.invite(), name, platform: 'win32', scope: 'machine',
      capabilities: ['file.read', 'file.write'] })
  }
  const old = pair('desk')
  now += 60_000
  const id = store.submitAutoMission('C:/test/proof.txt', 'finished')
  assert.equal(store.missionStatus(id).routing.waiting_for, old.id)
  store.revoke(old.id)
  const replacement = pair('laptop')
  assert.equal(store.claim(replacement.id), null)
  assert.equal(store.missionStatus(id).status, 'awaiting_worker')
  store.assignAutoMission(id, replacement.id)
  assert.equal(store.missionStatus(id).worker, replacement.id)
})

test('different app windows share owner tasks while their tokens cannot act as workers', (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const codex = store.pairWindow({ invite: store.invite('window'), app: 'codex', name: 'Windows' })
  const claude = store.pairWindow({ invite: store.invite('window'), app: 'claude-code', name: 'Mac' })
  assert.equal(store.authenticate(codex.token), undefined)
  const worker = store.pair({ invite: store.invite(), name: 'machine', platform: 'win32',
    scope: 'machine', capabilities: ['file.read', 'file.write'] })
  assert.throws(() => store.windowTasks(worker.token, { operation: 'list' }), /authorization/)
  const task = store.windowTasks(codex.token, { operation: 'create', path: 'C:/test/file.txt',
    text: 'goal', request_key: 'same-goal' }).task
  assert.equal(store.windowTasks(codex.token, { operation: 'create', path: 'C:/test/file.txt',
    text: 'goal', request_key: 'same-goal' }).task, task)
  const fromOther = store.windowTasks(claude.token, { operation: 'status', task })
  assert.equal(fromOther.id, task)
  assert.equal(fromOther.window.created_by, 'codex')
  assert.equal(fromOther.window.owner, store.id)
  assert.equal(store.windowTasks(claude.token, { operation: 'list' }).tasks[0].id, task)
  const code = store.invite('window')
  assert.throws(() => store.pair({ invite: code, name: 'wrong', platform: 'win32', capabilities: ['file.read'] }), /invite/)
  const other = store.pairWindow({ invite: code, app: 'dsh', name: 'desktop' })
  store.revokeWindow(other.id)
  assert.throws(() => store.windowTasks(other.token, { operation: 'status', task }), /authorization/)
  const future = store.pairWindow({ invite: store.invite('window'), app: 'future-agent.alpha', name: 'future window' })
  assert.equal(store.windowTasks(future.token, { operation: 'status', task }).id, task)
})

test('only independently read-back-verified missions become deduplicated experiences', async (t) => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'device', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const root = await mkdtemp(join(tmpdir(), 'galaxy-learning-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = store.submitAutoMission('proof.txt', 'private target contents')
  store.assignAutoMission(id, worker.id)
  assert.deepEqual(store.experiences(), [])
  for (let i = 0; i < 3; i++) {
    const task = store.claim(worker.id)
    store.report(worker.id, task.id, await execute(root, task))
    if (i < 2) assert.deepEqual(store.experiences(), [])
  }
  const [exp] = store.experiences()
  assert.equal(exp.cases.length, 1)
  assert.equal(exp.cases[0].task, id)
  assert.equal(exp.method, 'create_file')
  assert.equal(exp.version, 1)
  assert.equal(JSON.stringify(exp).includes('private target contents'), false)
  const vault = await mkdtemp(join(tmpdir(), 'galaxy-learning-vault-'))
  t.after(() => rm(vault, { recursive: true, force: true }))
  assert.equal(store.publishExperiences(vault)[0].status, 'published')
  const note = join(vault, '经验', '执行经验-' + exp.id + '.md')
  const original = await readFile(note, 'utf8')
  assert.match(original, /status: "active"/)
  assert.ok(original.includes(id) && !original.includes('private target contents'))
  await writeFile(note, original + '\nUser maintained note.\n')
  const next = store.submitAutoMission('second.txt', 'another target')
  store.assignAutoMission(next, worker.id)
  for (let i = 0; i < 3; i++) {
    const task = store.claim(worker.id)
    store.report(worker.id, task.id, await execute(root, task))
  }
  const all = store.experiences()
  assert.equal(all.length, 1)
  assert.equal(all[0].cases.length, 2)
  assert.equal(all[0].version, 2)
  assert.equal(store.publishExperiences(vault)[0].status, 'human_edit_preserved')
  assert.ok((await readFile(note, 'utf8')).endsWith('User maintained note.\n'))
  const window = store.pairWindow({ invite: store.invite('window'), app: 'any-app', name: 'window' })
  assert.equal(store.windowTasks(window.token, { operation: 'experiences' }).experiences[0].id, exp.id)
})
