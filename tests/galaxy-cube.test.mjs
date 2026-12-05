import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createCube, parseCube, renderCube, slice } from '../lib/galaxy/cube.js'

const DIMS = ['阶段', '岗位', '交付物', '依据', '情境']
const ROWS = [
  { id: 'K001', coord: { 阶段: ['设计'], 岗位: ['后端开发'], 交付物: ['数据库设计说明书'], 依据: ['SY/T 6227'], 情境: ['大项目'] }, text: '单独成册，交甲方评审', source: 'team', ref: '访谈 m25' },
  { id: 'K002', coord: { 阶段: ['设计'], 岗位: ['后端开发'], 交付物: ['详细设计说明书'], 依据: [], 情境: ['小项目'] }, text: '数据库设计和接口设计放进详细设计', source: 'team', ref: '访谈 m25' },
  { id: 'K003', coord: { 阶段: ['设计'], 岗位: [], 交付物: [], 依据: [], 情境: [] }, text: '文档标注所依据的标准编号', source: 'team', ref: '访谈 m27' },
  { id: 'K004', coord: { 阶段: ['设计'], 岗位: ['后端开发'], 交付物: ['数据库设计说明书'], 依据: ['SY/T 6227'], 情境: [] }, text: '表名用业务含义命名', source: 'standard', ref: 'SY/T 6227 §4' },
  { id: 'K005', coord: { 阶段: ['测试'], 岗位: ['测试工程师'], 交付物: ['测试报告'], 依据: [], 情境: [] }, text: '主要交测试报告', source: 'team', ref: '访谈 m31' },
]

test('切片：一个坐标取到所有交叉的知识；维度留空 = 不限；团队做法排在标准前面', () => {
  const cube = parseCube(renderCube({ title: '交付知识点' }, DIMS, ROWS))
  assert.equal(cube.rows.length, 5)
  const big = slice(cube, { 阶段: '设计', 岗位: '后端开发', 情境: ['大项目'] }).map((r) => r.id)
  assert.deepEqual(big, ['K001', 'K003', 'K004'], '小项目那条不出现；通用的 K003 和标准 K004 出现，团队做法在前')
  const small = slice(cube, { 阶段: '设计', 岗位: '后端开发', 情境: ['小项目'] }).map((r) => r.id)
  assert.deepEqual(small, ['K002', 'K003', 'K004'])
  assert.deepEqual(slice(cube, { 岗位: '测试工程师' }).map((r) => r.id), ['K003', 'K005'])
})

test('维度可增删；视图自动生成；视图被手改后，先把改动同步回知识点再重新生成', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-cube-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const llm = {
    lastModel: 'fake',
    async embed(x) { return x.map(() => new Float32Array(8).fill(0.3)) },
    async chat() { return JSON.stringify({ ops: [{ op: 'update', id: 'K001', text: '单独成册，交甲方和验收方评审' }, { op: 'add', text: '评审意见要留书面记录', coord: { 阶段: ['设计'], 岗位: ['后端开发'] } }] }) },
  }
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  t.after(() => g.close())
  mkdirSync(join(dir, '流程', '交付'), { recursive: true })
  writeFileSync(join(dir, '流程', '交付', '知识点.md'), renderCube({ kind: 'cube', title: '交付知识点', version: 1, order_阶段: ['设计', '测试'] }, DIMS, ROWS))
  const cube = createCube(g, '流程/交付/知识点.md')

  assert.deepEqual(cube.addDimension('风险', { after: '情境' }).dims, [...DIMS, '风险'])
  assert.deepEqual(cube.removeDimension('风险').dims, DIMS)
  assert.equal(cube.read().rows.length, 5, '增删维度不丢知识点')

  const specs = [{ name: '后端开发', title: '后端开发岗位视图', where: { 岗位: '后端开发' }, groupBy: '阶段' }, { name: '设计阶段', where: { 阶段: '设计' }, groupBy: '岗位' }]
  await cube.views(specs)
  const viewFile = join(dir, '流程', '交付', '视图', '后端开发.md')
  const v1 = readFileSync(viewFile, 'utf8')
  assert.match(v1, /## 设计\n- \[K001\] 单独成册，交甲方评审/)
  assert.doesNotMatch(v1, /K005/, '测试岗位的知识不在后端视图里')

  writeFileSync(viewFile, v1.replace('单独成册，交甲方评审', '单独成册，交甲方和验收方评审') + '- 评审意见要留书面记录\n')
  const r = await cube.views(specs)
  assert.deepEqual(r.reconciled.map((x) => [x.view, x.update, x.add]), [['后端开发', 1, 1]])
  const after = cube.read()
  assert.equal(after.rows.find((x) => x.id === 'K001').text, '单独成册，交甲方和验收方评审')
  assert.ok(after.rows.some((x) => x.text === '评审意见要留书面记录'))
  assert.match(readFileSync(join(dir, '流程', '交付', '视图', '设计阶段.md'), 'utf8'), /交甲方和验收方评审/, '改一处，其他视图同步')
  await g.store.sync(g.vault, null)
  const b = await g.recall.brief('数据库设计说明书怎么写', { log: false })
  assert.doesNotMatch(b.text, /\| 编号 \|/, '整张知识点表不会被当成一条笔记注入')
})
