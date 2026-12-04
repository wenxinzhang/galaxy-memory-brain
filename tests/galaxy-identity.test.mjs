import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openLinkStore } from '../lib/galaxy/link.js'

test('different applications share current identity while a task retains its original snapshot', t => {
  const directory = mkdtempSync(join(tmpdir(), 'galaxy-identity-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'soul.md'), '# 银河大脑\n统一决策中枢。')
  writeFileSync(join(directory, 'user.md'), '# 主人\n用中文交流。')
  const store = openLinkStore(':memory:', { identityDirectory: directory })
  t.after(() => store.close())
  const app = name => store.pairWindow({ invite: store.invite('window'), app: name, name })
  const first = app('arbitrary-app-a')
  const second = app('arbitrary-app-b')
  const context = token => store.windowTasks(token, { operation: 'identity' })
  const before = context(first.token)
  assert.equal(before.soul, '# 银河大脑\n统一决策中枢。')
  assert.equal(context(second.token).version, before.version)
  const task = store.windowTasks(first.token, { operation: 'create',
    path: 'C:/example/file.txt', text: 'desired', request_key: 'profile-task' }).task
  writeFileSync(join(directory, 'user.md'), '# 主人\n用中文交流。先核对证据。')
  const after = context(second.token)
  assert.notEqual(after.version, before.version)
  assert.equal(store.windowTasks(second.token, { operation: 'status', task }).identity.version, before.version)
  const retry = store.windowTasks(first.token, { operation: 'create',
    path: 'C:/example/file.txt', text: 'desired', request_key: 'profile-task' }).task
  assert.equal(retry, task)
  assert.equal(store.missionStatus(task).identity.version, before.version)
  const next = store.submitAutoMission('C:/other/file.txt', 'new')
  assert.equal(store.missionStatus(next).identity.version, after.version)
  const worker = store.pair({ invite: store.invite(), name: 'body', platform: 'win32',
    scope: 'machine', capabilities: ['file.read', 'file.write'] })
  store.assignAutoMission(task, worker.id)
  const scheduled = store.missionStatus(task)
  assert.equal(scheduled.identity.version, before.version)
  assert.equal(store.missionStatus(scheduled.mission_id).identity.version, before.version)
})
