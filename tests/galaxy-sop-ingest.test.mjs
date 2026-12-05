import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createSopIngest, gateProcedure, renderSopBody } from '../lib/galaxy/sop-ingest.js'
import { parseSop, validateSop } from '../lib/galaxy/sop.js'

const resolve = (tags) => ({ refs: (tags || []).map((t) => `c:x#${t}`), hasUser: true })
const draft = (extra = {}) => ({
  title: '行业软件项目交付', domain: '示例行业/软件项目', triggers: ['项目交付', '研制总结报告'], stages: ['立项', '设计', '验收'],
  steps: [
    { id: 'S1', title: '核对合同责任边界', stage: '立项', how: '列出甲乙方和验收方各自交付物', check: '每份材料标明责任方', evidence: ['m1'],
      exceptions: [{ signal: '甲方要求乙方起草审批材料', action: '起草并用【甲方补】占位，然后继续 S2', verified: true }] },
    { id: 'S2', title: '编写设计说明书', stage: '设计', how: '按 SY/T 6227 附录 A', evidence: ['m3'] },
    { id: 'S3', title: '三方签字验收', stage: '验收', how: '签字页一式三份', evidence: ['m5'] },
  ],
  acceptance: '三方签字页齐全', evidence: ['m1'], ...extra,
})

/** 假模型：按系统提示词决定回答。盲写返回 blind，对齐返回 align，合并返回 merge。 */
function fakeLlm({ blind = { steps: [] }, align, merge } = {}) {
  return {
    lastModel: 'fake-strong',
    calls: [],
    async embed(inputs) { return inputs.map(() => new Float32Array(8).fill(0.35)) },
    async chat(messages) {
      const sys = messages[0].content; this.calls.push(sys.slice(0, 10))
      if (sys.includes('资深从业者')) return JSON.stringify(blind)
      if (sys.includes('比较两份流程')) return JSON.stringify(align)
      if (sys.includes('维护一张团队的业务流程图')) return JSON.stringify(merge)
      throw new Error('unexpected')
    },
  }
}

function setup(t, llm) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-sop-ingest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  t.after(() => g.close())
  return { g, dir, ingest: createSopIngest(g) }
}
const logOf = (dir, prefix) => readdirSync(join(dir, '_系统', '入库记录')).filter((f) => f.startsWith(prefix)).map((f) => readFileSync(join(dir, '_系统', '入库记录', f), 'utf8')).join('')

test('门控：少于 3 步、没有验收标准、步骤没出处 → 拒收', () => {
  assert.equal(gateProcedure(draft({ steps: draft().steps.slice(0, 2) }), resolve).reason, '少于 3 个步骤，不构成流程')
  assert.equal(gateProcedure(draft({ acceptance: '' }), resolve).reason, '没有验收标准')
  const noEv = draft(); noEv.steps[1].evidence = []
  assert.equal(gateProcedure(noEv, (t) => ({ refs: (t || []).map(String), hasUser: true })).reason, '有步骤找不到对话出处')
})

test('渲染：主路径、异常路径、网关分支都画进同一张图，结构合法', () => {
  const d = draft(); d.steps[1].branch = { question: '项目类型', options: [{ when: '示例行业', goto: 'S3' }, { when: '其他', goto: 'S3' }] }
  const body = renderSopBody(gateProcedure(d, resolve).draft)
  const g = parseSop(body)
  assert.deepEqual(validateSop(g), [])
  assert.ok(g.edges.some((e) => e.exception && e.from === 'S1' && e.to === 'E1'))
  assert.equal(g.nodes.get('G1').shape, 'gateway')
})

test('知识边界探测：模型盲写全都覆盖 → 判为参数化知识，不入库，有拒收和探测记录', async (t) => {
  const d = draft(); d.steps[0].exceptions = []
  const { g, dir, ingest } = setup(t, fakeLlm({ blind: { steps: [{ title: '核对', how: '' }] }, align: { steps: ['S1', 'S2', 'S3'].map((id) => ({ id, label: 'common', why: '' })) } }))
  const r = await ingest.ingest(d, { resolve, session: 's1' })
  assert.equal(r.action, 'rejected')
  assert.equal(r.delta_score, 0)
  assert.equal(g.store.allNotes("kind='procedure'").length, 0)
  assert.match(logOf(dir, '拒收-'), /参数化知识/)
  assert.match(logOf(dir, '探测-'), /"model":"fake-strong"/)
})

test('有增量 → 入库为候选 SOP；通用步骤压成一句话，增量步骤标「增量」并写出差异', async (t) => {
  const { g, dir, ingest } = setup(t, fakeLlm({ align: { steps: [{ id: 'S1', label: 'missing', why: '通用流程不会提验收方' }, { id: 'S2', label: 'differs', why: '要按 SY/T 6227' }, { id: 'S3', label: 'common' }] } }))
  const r = await ingest.ingest(draft(), { resolve, session: 's1' })
  assert.equal(r.action, 'created')
  assert.equal(r.delta_score, 0.67)
  await g.store.sync(g.vault, null)
  const file = readFileSync(join(dir, r.path), 'utf8')
  assert.match(file, /status: candidate/)
  assert.match(file, /probe_model: fake-strong/)
  assert.match(file, /### S1 核对合同责任边界\n- 阶段：立项\n- 类型：增量/)
  assert.match(file, /- 与通用做法的差异：通用流程不会提验收方/)
  assert.match(file, /### S3 三方签字验收\n- 阶段：验收\n- 类型：通用/)
})

test('同一件事再次提炼 → 模型把新内容并进已有流程图，直接写回，版本 +1；结构不合法的合并结果不写', async (t) => {
  const first = renderSopBody(gateProcedure(draft(), resolve).draft)
  const merged = first.replace('  S3[三方签字验收]', '  S3[三方签字验收]\n  S3 -.->|异常:验收方要电子签章| E2[导出 PDF 走电子签章]') + '\n### E2 导出 PDF 走电子签章\n- 做法：先导出 PDF\n'
  const llm = fakeLlm({ align: { steps: [{ id: 'S1', label: 'missing' }] }, merge: { changed: true, reason: 'S3 新增电子签章异常', body: merged } })
  const { g, dir, ingest } = setup(t, llm)
  const a = await ingest.ingest(draft(), { resolve, session: 's1' })
  await g.store.sync(g.vault, null)
  const b = await ingest.ingest(draft(), { resolve, session: 's2' })
  assert.equal(b.action, 'revised')
  assert.equal(b.version, 2)
  const file = readFileSync(join(dir, a.path), 'utf8')
  assert.match(file, /异常:验收方要电子签章/)
  assert.match(file, /S3 新增电子签章异常/)
  assert.match(file, /- s2/)

  llm.chat = async (m) => (m[0].content.includes('维护一张') ? JSON.stringify({ changed: true, reason: 'x', body: '# 坏的\n没有图' }) : '{}')
  await g.store.sync(g.vault, null)
  const c = await ingest.ingest(draft(), { resolve, session: 's3' })
  assert.equal(c.action, 'merge_invalid')
  assert.match(readFileSync(join(dir, a.path), 'utf8'), /version: 2/, '不合法的合并不写回')
})
