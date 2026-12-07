import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { appendLog, listIndex, writeIndex } from '../lib/galaxy/okf-index.js'
import { createMcpHandlers } from '../lib/galaxy/mcp.js'

test('变更日志按日期分节、最新在上、全是 0 不写；根索引只列生效卡；brain_index 关键词过滤', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-okfidx-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  assert.equal(appendLog(dir, { source: 'cycle', summary: { 新建: 0, 并入: 0 } }), false)
  appendLog(dir, { source: 'cycle', summary: { 新建: 2, 并入: 0 } }, { now: new Date('2026-12-04T10:00:00Z') })
  appendLog(dir, { source: 'clean', summary: { 删除: 5 } }, { now: new Date('2026-12-05T09:00:00Z') })
  appendLog(dir, { source: 'correct', summary: '「A」被纠正，1 张复述卡标待复核' }, { now: new Date('2026-12-05T11:00:00Z') })
  const log = readFileSync(join(dir, '_系统', 'log.md'), 'utf8')
  assert.match(log, /## 2026-12-05\n- 11:00 correct：「A」被纠正[^\n]*\n- 09:00 clean：删除 5\n\n## 2026-12-04\n- 10:00 cycle：新建 2\n/)

  g.vault.create({ kind: 'principle', title: '不自动提交', meta: { status: 'active', strength: 'must_not' }, body: '## 原则\n除非用户明确要求，不执行 git commit' })
  g.vault.create({ kind: 'experience', title: '候选经验', meta: { status: 'candidate' }, body: '## 教训\n还没确认' })
  await g.store.sync(g.vault, null)
  writeIndex(g)
  const idx = readFileSync(join(dir, '_系统', 'index.md'), 'utf8')
  assert.match(idx, /## 原则（1）\n- \[\[不自动提交\]\] — 除非用户明确要求，不执行 git commit/)
  assert.doesNotMatch(idx, /候选经验/)
  assert.equal(g.store.allNotes().some((n) => n.path.startsWith('_系统')), false, '日志和索引不进知识库')
  const h = createMcpHandlers(g, { client: 't' })
  assert.deepEqual((await h.brain_index({ query: 'git' })).items.map((x) => x.title), ['不自动提交'])
  assert.equal(listIndex(g, { query: '不存在的词' }).total, 0)
})
