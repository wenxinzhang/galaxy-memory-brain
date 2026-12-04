import test from 'node:test'
import assert from 'node:assert/strict'
import { openLinkStore } from '../lib/galaxy/link.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

test('the brain exposes versioned action contracts independently of application names', t => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  assert.equal(typeof store.actionContracts, 'function')
  const contracts = store.actionContracts()
  assert.deepEqual(contracts.map(c => c.id), ['file.read', 'file.write'])
  for (const contract of contracts) {
    assert.equal(contract.version, 1)
    assert.ok(contract.input_schema.required.includes('path'))
    assert.ok(contract.preconditions.length)
    assert.ok(contract.affects.length)
    assert.ok(contract.verification)
    assert.equal(contract.executor.protocol, 'galaxy-link/1')
  }
  assert.equal(contracts[0].effect, 'read')
  assert.equal(contracts[1].effect, 'write')
  contracts[0].input_schema.properties.path.maxBytes = 1
  assert.equal(store.actionContracts()[0].input_schema.properties.path.maxBytes, 512)
})

test('queued jobs pin brain-selected contracts and device bindings without exposing target text', t => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-contract-'))
  const file = join(dir, 'link.db')
  let store = openLinkStore(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const win = store.pair({ invite: store.invite(), name: 'body-one', platform: 'win32', scope: 'machine', capabilities: ['file.write'] })
  const mac = store.pair({ invite: store.invite(), name: 'body-two', platform: 'darwin', capabilities: ['file.read'] })
  const id = store.queue(win.id, { action: 'file.write', path: 'C:/proof.txt', text: 'PRIVATE TARGET',
    contract_snapshot: { version: 999, definition: { id: 'shell.execute' } } })
  const task = store.claim(win.id)
  assert.ok(task.contract_snapshot, 'the queued task needs a brain-generated contract snapshot')
  const snapshot = task.contract_snapshot
  assert.equal(snapshot.version, 1)
  assert.equal(snapshot.definition.id, 'file.write')
  assert.equal(snapshot.definition_hash, createHash('sha256').update(JSON.stringify(snapshot.definition)).digest('hex'))
  assert.equal(snapshot.binding.worker, win.id)
  assert.equal(snapshot.binding.platform, 'win32')
  assert.equal(snapshot.binding.scope, 'machine')
  assert.equal(snapshot.version_confirmation, 'not_reported')
  assert.deepEqual(store.status(id).contract_snapshot, snapshot)
  assert.equal(JSON.stringify(store.status(id)).includes('PRIVATE TARGET'), false)
  const read = store.queue(mac.id, { action: 'file.read', path: 'proof.txt' })
  assert.equal(store.status(read).contract_snapshot.binding.scope, 'workspace')
  assert.equal(store.status(read).contract_snapshot.binding.platform, 'darwin')
  assert.throws(() => store.queue(mac.id, { action: 'file.write', path: 'proof.txt', text: 'no' }), /capability/)
  store.close()
  store = openLinkStore(file)
  assert.deepEqual(store.status(id).contract_snapshot, snapshot)
  // A historical task had no contract record; opening it must not invent one.
  const db = new DatabaseSync(file)
  db.prepare('UPDATE jobs SET task=? WHERE id=?').run(JSON.stringify({ action: 'file.read', path: 'proof.txt' }), read)
  db.close()
  assert.equal(store.status(read).contract_snapshot, null)
  assert.equal(store.status(read).contract_state, 'unknown')
})

test('queue validates contract parameters and UTF-8 limits before persisting a job', t => {
  const store = openLinkStore(':memory:')
  t.after(() => store.close())
  const worker = store.pair({ invite: store.invite(), name: 'any-body', platform: 'win32',
    capabilities: ['file.read', 'file.write'] })
  assert.throws(() => store.queue(worker.id, { action: 'file.read', path: 'x.txt', digest_only: 'false' }), /digest_only/)
  assert.throws(() => store.queue(worker.id, { action: 'file.read', path: 'x.txt', text: 'not a read parameter' }), /parameter/)
  assert.throws(() => store.queue(worker.id, { action: 'file.write', path: 'x.txt', text: 'a', previous: 'A'.repeat(64) }), /previous/)
  assert.throws(() => store.queue(worker.id, { action: 'file.write', path: 'x.txt', text: '密'.repeat(16001) }), /text/)
  assert.doesNotThrow(() => store.queue(worker.id, { action: 'file.write', path: 'x.txt', text: '密'.repeat(16000) }))
  assert.doesNotThrow(() => store.queue(worker.id, { action: 'file.write', path: 'empty.txt', text: '' }))
})
