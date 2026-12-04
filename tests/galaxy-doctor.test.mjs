import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { doctor, lastOnboardNote, remoteFreshness } from '../lib/galaxy/doctor.js'

const DAY = 86_400_000

test('远端新鲜度：按各机器最新一份会话算天数，越久越先报', () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-fresh-'))
  try {
    const now = Date.parse('2026-11-22T02:00:00Z')
    for (const [machine, days] of [['fuxing', 2], ['xingzhou', 0], ['stale-pc', 9]]) {
      mkdirSync(join(dir, machine), { recursive: true })
      writeFileSync(join(dir, machine, 'a.jsonl'), '{}\n')
      const t = new Date(now - days * DAY)
      utimesSync(join(dir, machine, 'a.jsonl'), t, t)
    }
    const rows = remoteFreshness(dir, now)
    assert.deepEqual(rows.map((r) => r.machine), ['stale-pc', 'fuxing', 'xingzhou'])
    assert.deepEqual(rows.map((r) => r.days), [9, 2, 0])
    assert.equal(remoteFreshness(join(dir, '不存在')).length, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('自接留痕：读出最近一次 onboard 的时间和结论，没跑过时返回 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-onboard-note-'))
  try {
    assert.equal(lastOnboardNote(dir), null)
    mkdirSync(join(dir, 'onboard'), { recursive: true })
    writeFileSync(join(dir, 'onboard', '2026-11-22.jsonl'),
      JSON.stringify({ id: 'a', role: 'note', content: '第一条', time: '2026-11-22T00:00:00.000Z' }) + '\n'
      + JSON.stringify({ id: 'b', role: 'note', content: '自接：主机 1 台（可达 1）', time: '2026-11-22T01:00:00.000Z' }) + '\n')
    const n = lastOnboardNote(dir)
    assert.equal(n.at, '2026-11-22 01:00')
    assert.match(n.content, /主机 1 台/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('体检里有「能力自接」和「远端回传新鲜度」两行，且不会因为没数据而崩', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-doctor-'))
  const llm = { chat: async () => '{}', embed: async () => { throw new Error('no embed in test') } }
  const g = openGalaxy({ vault: dir, llm }, { logger: { warn() {}, info() {} } })
  try {
    await g.store.sync(g.vault, null)
    const rows = await doctor(g)
    const names = rows.map((r) => r.name)
    assert.ok(names.includes('能力自接'), '应有能力自接体检行')
    assert.ok(names.includes('远端回传新鲜度'), '应有远端新鲜度行')
    const onboard = rows.find((r) => r.name === '能力自接')
    assert.equal(onboard.ok, false)
    assert.match(onboard.detail, /还没跑过 galaxy onboard/)
    assert.match(rows.find((r) => r.name === '远端回传新鲜度').detail, /还没有机器回传过会话/)
    assert.ok(rows.every((r) => typeof r.ok === 'boolean' && typeof r.detail === 'string'))
  } finally { g.close(); rmSync(dir, { recursive: true, force: true }) }
})
