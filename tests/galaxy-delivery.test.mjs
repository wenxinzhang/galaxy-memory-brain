import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { renderCube } from '../lib/galaxy/cube.js'
import { createDelivery, renderVocab, stdDir } from '../lib/galaxy/delivery.js'

const DIMS = ['阶段', '岗位', '交付物', '依据', '情境']
const r = (id, coord, text, source = 'team', ref = '访谈') => ({ id, coord: Object.fromEntries(DIMS.map((d) => [d, coord[d] || []])), text, source, ref })
const ROWS = [
  r('K001', { 阶段: ['调研与需求'], 岗位: ['产品经理'], 交付物: ['需规'], 依据: ['GB/T 9385—2008 第4–5章'] }, '编写《需求规格说明书》；完成标准：甲方签字确认'),
  r('K002', { 阶段: ['调研与需求'], 岗位: ['甲方'], 交付物: ['需求规格说明书'] }, '批准/签字《需求规格说明书》'),
  r('K003', { 阶段: ['设计'], 岗位: ['后端开发'], 交付物: ['数据库设计说明书'], 依据: ['SY/T 6227—2005 第4–5章'], 情境: ['大项目'] }, '编写《数据库设计说明书》；完成标准：单独成册'),
  r('K004', { 阶段: ['设计'], 岗位: ['后端开发'], 交付物: ['详细设计说明书'] }, '编写《详细设计说明书》；完成标准：评审意见已落实'),
  r('K005', { 阶段: ['设计'], 交付物: ['详细设计说明书'], 情境: ['小项目'] }, '数据库和接口设计放进详细设计'),
  r('K006', { 阶段: ['设计'], 交付物: ['详细设计说明书'] }, '〔与团队做法不同〕标准把数据库设计列为独立文档', 'standard'),
  r('K007', { 阶段: ['设计'] }, '检查点（设计评审）：评审意见已落实到文档'),
]
const VOCAB = {
  docs: [
    { name: '需求规格说明书', aliases: ['需规', 'SRS'], phase: '调研与需求', kind: '文档', upstream: [], downstream: ['详细设计说明书'], summary: '需求基线' },
    { name: '详细设计说明书', aliases: ['SDD'], phase: '设计', kind: '文档', upstream: ['需求规格说明书'], downstream: [], summary: '' },
    { name: '数据库设计说明书', aliases: ['DBDD'], phase: '设计', kind: '文档', upstream: ['需求规格说明书'], downstream: [], summary: '' },
  ],
  roles: [{ name: '后端开发', aliases: ['后端'] }], contexts: [{ name: '大项目', aliases: [], meaning: '' }],
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-delivery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  const sys = '流程/交付体系'
  mkdirSync(join(dir, sys), { recursive: true })
  mkdirSync(join(dir, '_参考库', '标准规范', 'SY-T-6227-2005'), { recursive: true })
  writeFileSync(join(dir, sys, '知识点.md'), renderCube({ kind: 'cube', title: '交付体系 · 知识点', version: 1, order_阶段: ['调研与需求', '设计', '开发'] }, DIMS, ROWS))
  writeFileSync(join(dir, sys, '词表.md'), renderVocab({ title: '词表' }, VOCAB))
  return { g, dir, sys, d: createDelivery(g, sys) }
}

test('标准号换成参考库目录名', () => {
  assert.equal(stdDir('SY/T 6227—2005 第4–5章'), 'SY-T-6227-2005')
  assert.equal(stdDir('GB/T 8567—2006 §7.14'), 'GB-T-8567-2006')
  assert.equal(stdDir('Q/SY 10844—2021'), 'Q-SY-10844-2021')
})

test('总纲串起阶段、文档、标准；每份文档一张说明，带 RACI、上下游、依据、裁剪、与标准不一致处', async (t) => {
  const { d, dir, sys } = setup(t)
  assert.equal(d.normalize().update, 1, '别名「需规」统一成标准名')
  d.generate()
  const ov = readFileSync(join(dir, sys, '总纲.md'), 'utf8')
  assert.match(ov, /## 02 设计[\s\S]*\[\[流程\/交付体系\/交付物\/数据库设计说明书\|数据库设计说明书\]\]（后端开发，仅大项目）/)
  assert.match(ov, /\[\[_参考库\/标准规范\/SY-T-6227-2005\/来源\|SY\/T 6227—2005\]\]/, '参考库里有的标准链接过去')
  assert.match(ov, /进入下一步：评审意见已落实到文档/)
  const card = readFileSync(join(dir, sys, '交付物', '需求规格说明书.md'), 'utf8')
  assert.match(card, /\| 编写 \| 产品经理 \|/)
  assert.match(card, /\| 批准\/签字 \| 甲方 \|/)
  assert.match(card, /\| 下游用途 \| \[\[流程\/交付体系\/交付物\/详细设计说明书/)
  const sdd = readFileSync(join(dir, sys, '交付物', '详细设计说明书.md'), 'utf8')
  assert.match(sdd, /## 裁剪\n- 〔小项目〕数据库和接口设计放进详细设计/)
  assert.match(sdd, /## 与标准不一致处[\s\S]*标准把数据库设计列为独立文档/)
})

test('渐进加载：按阶段、岗位、情境只给这一阶段该出的文档；手改过的说明重新生成前先备份', async (t) => {
  const { d, dir, sys } = setup(t)
  d.normalize(); d.generate()
  const small = d.forStage('设计', { role: '后端开发', facts: ['小项目'] })
  assert.deepEqual(small.documents.map((x) => x.name), ['详细设计说明书'])
  assert.equal(small.next, '开发')
  const big = d.forStage('设计', { role: '后端开发', facts: ['大项目'] })
  assert.deepEqual(big.documents.map((x) => x.name).sort(), ['数据库设计说明书', '详细设计说明书'])
  assert.equal(d.card('DBDD').name, '数据库设计说明书', '别名也能取到说明')
  const f = join(dir, sys, '交付物', '详细设计说明书.md')
  writeFileSync(f, readFileSync(f, 'utf8') + '\n手改的一行\n')
  assert.deepEqual(d.generate().backed_up, ['详细设计说明书.md'])
})
