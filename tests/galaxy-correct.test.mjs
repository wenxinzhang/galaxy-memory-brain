import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { addRelation, createCorrector } from '../lib/galaxy/correct.js'

/** 向量按「主题词」决定：讲妙控电量的卡同一方向，其余正交。 */
const llm = { lastModel: 'fake', async embed(xs) { return xs.map((t) => { const v = new Float32Array(8); v[/妙控|电量/.test(t) ? 0 : 1 + (t.length % 6)] = 1; return v }) }, async chat() { return '{}' } }

test('勘误：复述同一说法的在用卡标待复核并记关系；无关卡、历史卡、人手写的卡不动', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-correct-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  t.after(() => g.close())
  const mk = (title, lesson, meta = {}) => g.vault.create({ kind: 'experience', title, meta: { status: 'active', ...meta }, body: `## 教训\n${lesson}` })
  const wrong = mk('Windows读不到妙控电量', 'Windows 系统无法读取妙控设备电量，只能连 Mac 查看', { status: 'needs_review' })
  const again = mk('妙控电量只能在Mac看', 'Windows 系统无法读取妙控设备电量，只能连 Mac 查看电量')
  mk('部署前比对 md5', '覆盖共享环境前逐文件比对 md5')
  mk('旧的妙控结论', 'Windows 系统无法读取妙控设备电量，只能连 Mac 查看', { status: 'archived' })
  mk('人写的妙控笔记', 'Windows 系统无法读取妙控设备电量，只能连 Mac 查看', { origin: 'manual' })

  const c = createCorrector(g)
  const p = await c.plan(wrong.id)
  assert.deepEqual(p.restates.map((r) => r.title), ['妙控电量只能在Mac看'])
  assert.equal(g.store.getNote(again.id).status, 'active', 'plan 只读')
  const done = await c.apply(p)
  assert.equal(done.marked, 1)
  const n = g.store.getNote(again.id)
  assert.equal(n.status, 'needs_review')
  assert.deepEqual(n.meta.relations.restates, ['Windows读不到妙控电量'])
  assert.match(n.meta.lifecycle_history_json, /process:correct/)
})

test('关系字段：追加去重，不覆盖已有类型', () => {
  const r = addRelation({ relations: { supersedes: ['A'] } }, 'contradicted_by', 's1#m3')
  assert.deepEqual(r, { supersedes: ['A'], contradicted_by: ['s1#m3'] })
  assert.deepEqual(addRelation({ relations: r }, 'contradicted_by', 's1#m3').contradicted_by, ['s1#m3'])
})
