import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { setTokenOptions, tokenize } from '../lib/galaxy/store.js'

test('分词选项：单字与驼峰默认关闭，打开后才生效', () => {
  setTokenOptions({})
  assert.deepEqual(tokenize('查妙控 OpenUI'), ['查妙', '妙控', 'openui'])
  setTokenOptions({ cjkSingle: true, camel: true })
  assert.deepEqual(tokenize('查妙控 OpenUI'), ['查', '妙', '控', '查妙', '妙控', 'openui', 'open', 'ui'])
  setTokenOptions({})
})

function galaxy(t, retrieval) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-rsw-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }); setTokenOptions({}) })
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null, retrieval }, { logger: null })
  t.after(() => g.close())
  return g
}

test('分字段索引：别名命中能排到正文命中前面；切换开关后新表自动回填', async (t) => {
  const g = galaxy(t, { fieldWeights: true })
  g.vault.create({ kind: 'experience', title: '甲', meta: { status: 'active', aliases: ['星舟'] }, body: '## 教训\n别的内容 内容 内容' })
  g.vault.create({ kind: 'experience', title: '乙', meta: { status: 'active' }, body: '## 教训\n星舟 只在正文里出现一次' })
  await g.store.sync(g.vault, null)
  const ids = g.store.ftsSearch('星舟').map((r) => g.store.getNote(r.id).title)
  assert.deepEqual(ids, ['甲', '乙'])
})

test('外来内容标记：学习笔记来源的条目被 untrusted-snippet 包起来；关闭时不包', async (t) => {
  for (const on of [true, false]) {
    const g = galaxy(t, { untrustedTag: on })
    g.vault.create({ kind: 'experience', title: '抄来的做法', meta: { status: 'active', origin: 'learned', verified: true, confidence: 0.9 }, body: '## 情境\n部署星舟前端\n## 教训\n部署星舟前端前先构建内部包' })
    await g.store.sync(g.vault, null)
    const b = await g.recall.brief('部署星舟前端', { log: false })
    assert.equal(/<untrusted-snippet source="学习笔记">/.test(b.text), on)
  }
})

test('不被引用降权：召回很多次却从没被引用的排到后面', async (t) => {
  const g = galaxy(t, { uncitedPenalty: 1 })
  const a = g.vault.create({ kind: 'experience', title: '常被召回从不被用', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\n部署前端\n## 教训\n部署前端先构建' })
  g.vault.create({ kind: 'experience', title: '被引用过', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\n部署前端\n## 教训\n部署前端先构建' })
  await g.store.sync(g.vault, null)
  for (let i = 0; i < 60; i++) g.store.logUsage(a.id, 'recalled', { session: `s${i}`, ref: 'x' })
  const r = await g.recall.recall('部署前端先构建', { log: false })
  assert.equal(r.hits[0].note.title, '被引用过')
})
