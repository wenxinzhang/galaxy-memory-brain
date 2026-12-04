import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startHostServices } from '../lib/host-autostart.js'

test('the DSH brain plugin never starts application services', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-ownership-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const health = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    health.push(String(url))
    return { ok: true }
  })
  startHostServices({
    embedAutostartDir: dir,
    browserProfile: dir,
    browserAutostart: true,
    voiceLoopEnabled: true,
    learnLoopEnabled: true,
    chatTtsEnabled: true,
    gatewayEnabled: false,
  })
  await Promise.resolve()
  assert.deepEqual({ health, logs: readdirSync(dir) }, {
    health: ['http://127.0.0.1:8781/health'],
    logs: [],
  })
})
