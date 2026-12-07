// Evo 验证（evo-20261205-0b23bf68）修掉的 5 处边界，钉成回归测试
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { renderCube } from '../lib/galaxy/cube.js'
import { createDelivery, renderVocab } from '../lib/galaxy/delivery.js'
import { parseSop, routeSop, validateSop } from '../lib/galaxy/sop.js'

test('连写的边 A --> B --> C 拆成两条边，C 能走到', () => {
  const g = parseSop('```mermaid\nflowchart TD\n  A[一] --> B[二] --> C[三]\n```')
  assert.ok(g.edges.some((e) => e.from === 'B' && e.to === 'C'))
  assert.deepEqual(validateSop(g), [])
})

test('单字网关条件（是/否）不会被任务描述里的同一个字误命中', () => {
  const g = parseSop('```mermaid\nflowchart TD\n  A[开始] --> G{需要甲方评审}\n  G -->|是| B[交甲方]\n  G -->|否| C[结束]\n```')
  assert.deepEqual(routeSop(g, { facts: ['是否需要做这个项目的交付材料'] }).undecided, ['G'])
  // 单字事实本身也不参与匹配（太容易误撞），这类网关一律交给智能体判断
  assert.deepEqual(routeSop(g, { facts: ['是'] }).undecided, ['G'])
})

function delivery(t) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-evofix-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  const sys = '流程/交付体系'; mkdirSync(join(dir, sys), { recursive: true })
  const D = ['阶段', '岗位', '交付物', '依据', '情境']
  const row = (id, c, text) => ({ id, coord: Object.fromEntries(D.map((d) => [d, c[d] || []])), text, source: 'team', ref: 'x' })
  writeFileSync(join(dir, sys, '知识点.md'), renderCube({ kind: 'cube', title: 't', version: 1, order_阶段: ['设计'] }, D, [
    row('K1', { 阶段: ['设计'], 岗位: ['后端开发'], 交付物: ['数据库设计说明书'], 情境: ['大项目'] }, '编写《数据库设计说明书》；完成标准：单独成册'),
  ]))
  writeFileSync(join(dir, sys, '词表.md'), renderVocab({ title: '词表' }, {
    docs: [{ name: '数据库设计说明书', aliases: ['DBDD'], phase: '设计', kind: '文档', upstream: [], downstream: [], summary: '' }],
    roles: [{ name: '后端开发', aliases: ['后端'] }], contexts: [{ name: '大项目', aliases: ['大型项目'], meaning: '' }],
  }))
  const d = createDelivery(g, sys); d.generate(); return d
}

test('阶段名不必完全相等：「设计阶段」能对上「设计」；空阶段不乱匹配', (t) => {
  const d = delivery(t)
  assert.equal(d.forStage('设计阶段', {}).stage, '设计')
  assert.equal(d.forStage('', {}).stage, null)
})

test('岗位和情境传别名也能筛到（「后端」「大型项目」）', (t) => {
  const d = delivery(t)
  assert.deepEqual(d.forStage('设计', { role: '后端', facts: ['大型项目'] }).documents.map((x) => x.name), ['数据库设计说明书'])
})

test('取交付物说明不能用路径越出交付物目录', (t) => {
  const d = delivery(t)
  assert.throws(() => d.card('../词表'), /没有这份交付物的说明/)
  assert.equal(d.card('DBDD').name, '数据库设计说明书')
})
