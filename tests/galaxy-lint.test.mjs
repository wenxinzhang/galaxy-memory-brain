import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { serializeNote } from '../lib/galaxy/frontmatter.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { lint } from '../lib/galaxy/lint.js'

test('内容校验：断链、孤立实体、快到期、原则漂移、评测原题泄漏、OKF type', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-lint-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  mkdirSync(join(dir, '_系统', '评测'), { recursive: true })
  writeFileSync(join(dir, '_系统', '评测', 'gold.json'), JSON.stringify([{ q: '今天天气怎么样', negative: true }]))
  g.vault.create({ kind: 'entity', title: '星舟', meta: { status: 'active' }, body: '工作电脑' })
  g.vault.create({ kind: 'entity', title: '孤儿', meta: { status: 'active' }, body: '没人引用' })
  g.vault.create({ kind: 'experience', title: '经验甲', meta: { status: 'active', updated: '2026-12-01' }, body: '## 教训\n去 [[星舟]] 上做；参考 [[不存在的卡]]' })
  g.vault.create({ kind: 'experience', title: '经验乙', meta: { status: 'active', valid_until: '2026-12-20' }, body: '## 教训\n问「今天天气怎么样」时不注入' })
  g.vault.create({ kind: 'principle', title: '原则丙', meta: { status: 'active', updated: '2026-11-01', derived_from: ['[[经验甲]]'], type: 'Principle' }, body: '## 原则\n先查' })
  g.vault.create({ kind: 'experience', title: '已归档', meta: { status: 'archived' }, body: '[[也不存在]]' })

  // 旧式卡：升级前写的，没有 type
  writeFileSync(join(dir, '经验', '旧卡.md'), serializeNote({ id: 'exp-old', kind: 'experience', status: 'active' }, '# 旧卡\n\n## 教训\n去 [[星舟]]'))
  const r = await lint(g, { now: new Date('2026-12-05T00:00:00Z'), okf: true })
  const has = (check, re) => r.items.some((i) => i.check === check && re.test(`${i.path} ${i.detail}`))
  assert.ok(has('broken_link', /经验甲.*不存在的卡/))
  assert.ok(!has('broken_link', /星舟/), '存在的链接不报')
  assert.ok(!has('broken_link', /也不存在/), '已归档的不检查')
  assert.ok(has('orphan_entity', /孤儿/)); assert.ok(!has('orphan_entity', /星舟/))
  assert.ok(has('expiring', /经验乙.*2026-12-20/))
  assert.ok(has('drift', /原则丙.*经验甲/))
  assert.ok(has('gold_leak', /经验乙/)); assert.equal(r.errors, 1, '评测原题泄漏是 error')
  assert.ok(has('okf_type', /旧卡/)); assert.ok(!has('okf_type', /经验甲/), '新写入的卡自动带 type')
})
