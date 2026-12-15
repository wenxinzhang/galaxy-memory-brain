import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openGalaxy } from '../lib/galaxy/index.js'

// 回归：词表笔记文件没变，但索引里还是按旧规则记成 procedure，简报会把它当成流程，挤掉交付切片（2026-12-12）
test('文件没变但推出的类型变了，同步也要重写索引；再同步一次不重复写', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-sync-kind-'))
  const g = openGalaxy({ vault: dir, llm: null }, { logger: null })
  t.after(() => { g.close(); rmSync(dir, { recursive: true, force: true }) })
  mkdirSync(join(dir, '流程', '某交付体系'), { recursive: true })
  const rel = '流程/某交付体系/词表.md'
  writeFileSync(join(dir, rel), '---\nkind: vocab\nstatus: active\ntitle: 某交付体系 · 词表\n---\n# 词表\n\n## 交付物\n| 标准名称 |\n|---|\n| 测试报告 |\n')
  await g.store.sync(g.vault, null)
  const kindOf = () => g.store.index.prepare('SELECT kind FROM notes WHERE path=?').get(rel)?.kind
  assert.equal(kindOf(), 'vocab')
  // 模拟旧规则留下的索引：hash、路径都和文件一致，只有类型是旧的
  g.store.index.prepare("UPDATE notes SET kind='procedure' WHERE path=?").run(rel)
  const s1 = await g.store.sync(g.vault, null)
  assert.equal(kindOf(), 'vocab')
  assert.equal(s1.changed, 1)
  const s2 = await g.store.sync(g.vault, null)
  assert.equal(s2.changed, 0)
})