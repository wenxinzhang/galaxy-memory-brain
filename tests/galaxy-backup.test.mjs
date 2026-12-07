import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { runBackup } from '../lib/galaxy/backup.js'

test('每日备份：知识目录 + state.db 一致副本；一天一份；超过保留期的删除；不备份原始层', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-backup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  g.vault.create({ kind: 'experience', title: '一条经验', body: '## 教训\n先备份' })
  mkdirSync(join(dir, '_原始'), { recursive: true }); writeFileSync(join(dir, '_原始', 'big.jsonl'), 'x')
  g.store.state.exec("CREATE TABLE IF NOT EXISTS t(v); INSERT INTO t VALUES ('kept')")
  const old = join(g.config.stateDir, 'backups', 'daily-20260101'); mkdirSync(old, { recursive: true })

  const r = runBackup(g, { now: new Date('2026-12-05T10:00:00Z') })
  assert.equal(r.created, true)
  assert.ok(existsSync(join(r.dir, 'vault', '经验', '一条经验.md')))
  assert.ok(!existsSync(join(r.dir, 'vault', '_原始')))
  const copy = new DatabaseSync(join(r.dir, 'state.db')); assert.equal(copy.prepare('SELECT v FROM t').get().v, 'kept'); copy.close()
  assert.deepEqual(r.removed, ['daily-20260101'])
  assert.equal(runBackup(g, { now: new Date('2026-12-05T20:00:00Z') }).created, false, '同一天不重复备份')
  assert.deepEqual(readdirSync(join(g.config.stateDir, 'backups')), ['daily-20261205'])
})
