import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createSopRegistry, parseSop, routeSop, saveSopVersion, validateSop } from '../lib/galaxy/sop.js'

export const SAMPLE = `# 行业软件项目交付

## 流程图
\`\`\`mermaid
flowchart TD
  S1[核对合同责任边界] --> G1{项目类型}
  G1 -->|示例行业| S2[按 SY/T 6227 编写设计说明书]
  G1 -->|其他| S3[按 GB/T 8567 编写]
  S2 --> S4[三方签字验收]
  S3 --> S4
  S1 -.->|异常:甲方要求乙方起草审批材料| E1[起草并留占位]
  E1 --> S2
\`\`\`

## 节点
### S1 核对合同责任边界
- 阶段：立项
- 类型：增量
- 做法：列出甲方、乙方、验收方三方各自的交付物
- 检查点：每份材料都标明责任方
### G1 项目类型
### S2 按 SY/T 6227 编写设计说明书
- 阶段：设计
- 类型：增量
- 做法：章节按 SY/T 6227 附录 A
### S3 按 GB/T 8567 编写
- 阶段：设计
- 类型：通用
- 做法：常规国标模板
### S4 三方签字验收
- 阶段：验收
- 类型：增量
- 做法：签字页甲方、乙方、验收方各一份
### E1 起草并留占位
- 做法：起草，但用【甲方补：xxx】占位

## 验收
三方签字页齐全
`

test('解析：节点、网关、异常路径都在一个文件里', () => {
  const g = parseSop(SAMPLE)
  assert.equal(g.start, 'S1')
  assert.equal(g.nodes.get('G1').shape, 'gateway')
  assert.equal(g.nodes.get('E1').shape, 'exception')
  assert.deepEqual(g.edges.filter((e) => e.exception).map((e) => [e.from, e.to, e.cond]), [['S1', 'E1', '甲方要求乙方起草审批材料']])
  assert.deepEqual(validateSop(g), [])
})

test('校验：网关缺条件、节点走不到、细节没对上都报出来', () => {
  const bad = parseSop("```mermaid\nflowchart TD\n  A[一] --> G{选}\n  G --> B[二]\n  G -->|x| C[三]\n  D[孤立]\n```\n### Z 不存在")
  const p = validateSop(bad).join('\n')
  assert.match(p, /网关 G 的出边要写条件/)
  assert.match(p, /Z 不在流程图中/)
  assert.match(p, /D 从起点走不到|找不到起点/)
  assert.deepEqual(validateSop(parseSop('# 没有图')), ['缺少 ## 流程图（```mermaid 块）'])
})

test('按情境选路径：命中网关条件只走一条；不命中就把分支都列出来', () => {
  const g = parseSop(SAMPLE)
  const oil = routeSop(g, { facts: ['示例行业'] })
  assert.deepEqual(oil.steps.filter((s) => !s.gateway).map((s) => s.id), ['S1', 'S2', 'S4'])
  assert.deepEqual(oil.undecided, [])
  assert.equal(oil.steps[0].exceptions[0].to, 'E1')
  const unknown = routeSop(g, {})
  assert.deepEqual(unknown.undecided, ['G1'])
  assert.ok(unknown.steps.some((s) => s.id === 'S3'))
})

test('注册中心：列表、按阶段裁剪、写新版本、回退、索引', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-sop-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  const n = g.vault.create({ kind: 'procedure', title: '行业软件项目交付', meta: { status: 'candidate', version: 1, domain: '示例行业/软件项目', triggers: ['项目交付'] }, body: SAMPLE })
  await g.store.sync(g.vault, null)
  const reg = createSopRegistry(g)
  assert.equal(reg.list()[0].problems.length, 0)

  const shown = reg.show('行业软件项目交付', { stage: '设计', facts: ['示例行业'] })
  assert.match(shown.text, /试用中/)
  assert.match(shown.text, /- S1 核对合同责任边界〔立项〕\n/, '非当前阶段只列标题')
  assert.match(shown.text, /S2 .*〔重点〕\n  - 做法：章节按 SY\/T 6227/, '当前阶段的增量步骤完整展开')

  const v2 = saveSopVersion(g, n, { body: SAMPLE.replace('三方签字验收', '三方签字并归档'), actor: 'model', reason: '执行反馈：多了归档' })
  assert.equal(v2.version, 2)
  assert.ok(existsSync(v2.snapshot))
  await g.store.sync(g.vault, null)
  assert.match(readFileSync(join(dir, '流程', '行业软件项目交付.md'), 'utf8'), /签字并归档/)

  const v3 = reg.rollback('行业软件项目交付', 1)
  assert.equal(v3.version, 3, '回退也是一个新版本')
  await g.store.sync(g.vault, null)
  const back = readFileSync(join(dir, '流程', '行业软件项目交付.md'), 'utf8')
  assert.doesNotMatch(back, /签字并归档/)
  assert.match(back, /回退到 v1/)

  reg.writeIndex()
  await g.store.sync(g.vault, null)
  assert.match(readFileSync(join(dir, '流程', '_索引.md'), 'utf8'), /\[\[行业软件项目交付\]\].*v3/)
  assert.equal(g.store.allNotes("kind='procedure'").length, 1, '_索引.md 不进知识库')
})

test('流程转正：两个不同任务验收通过 → candidate 变 active；最近 5 次失败 ≥ 3 → needs_review', async (t) => {
  const { createSopBridge } = await import('../lib/galaxy/sop-bridge.js')
  const { createWorkflows } = await import('../lib/galaxy/workflows.js')
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-sop-run-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  const n = g.vault.create({ kind: 'procedure', title: '行业软件项目交付', meta: { status: 'candidate', version: 1, triggers: ['项目交付'] }, body: SAMPLE })
  await g.store.sync(g.vault, null)
  const wf = createWorkflows(g.store.state)
  const bridge = createSopBridge(g, wf)
  assert.equal(bridge.syncDefinitions().changed, 1)
  assert.equal(bridge.syncDefinitions().changed, 0, '没变化不生成新版本')
  const r1 = wf.start({ project: 'any/repo', environment: 'linux', query: '准备项目交付', task_id: 't1' })
  assert.equal(r1.status, 'matched', 'project 为 * 的行业流程对任何项目都能匹配')
  const id = r1.workflow.id
  assert.equal((await bridge.recordOutcome(id, { passed: true, taskId: 't1' })).status, 'candidate')
  assert.equal((await bridge.recordOutcome(id, { passed: true, taskId: 't1' })).status, 'candidate', '同一任务重复通过不算')
  assert.equal((await bridge.recordOutcome(id, { passed: true, taskId: 't2' })).status, 'active')
  for (const k of [1, 2]) await bridge.recordOutcome(id, { passed: false, taskId: `f${k}` })
  assert.equal((await bridge.recordOutcome(id, { passed: false, taskId: 'f3' })).status, 'needs_review')
  void n
})

test('执行闭环：候选异常分支被另一任务验证通过 → 写进流程图', async (t) => {
  const { createMcpHandlers } = await import('../lib/galaxy/mcp.js')
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-sop-run2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  g.vault.create({ kind: 'procedure', title: '行业软件项目交付', meta: { status: 'candidate', version: 1, triggers: ['项目交付'] }, body: SAMPLE })
  const h = createMcpHandlers(g, { client: 'test' })
  const sig = '验收方要求电子版盖章'

  const r1 = await h.brain_workflow_start({ project: 'a/x', environment: 'windows', query: '项目交付', task_id: 't1' })
  await h.brain_workflow_report({ run_id: r1.run_id, step_id: 'S4', signal: sig, outcome: 'resolved', action: '先导出 PDF 再走电子签章，然后继续 S4', proof: 't1 签章完成' })

  const r2 = await h.brain_workflow_start({ project: 'a/y', environment: 'windows', query: '项目交付', task_id: 't2' })
  const st = await h.brain_workflow_step({ run_id: r2.run_id, step_id: 'S4', signal: sig })
  assert.equal(st.status, 'candidate')
  const done = await h.brain_workflow_report({ run_id: r2.run_id, step_id: 'S4', signal: sig, outcome: 'passed', branch_id: st.branch.id, proof: 't2 电子签章完成，回执号 123' })
  assert.equal(done.status, 'active')
  assert.equal(done.sop_revision.version, 2)
  const file = readFileSync(join(dir, '流程', '行业软件项目交付.md'), 'utf8')
  assert.match(file, /S4 -\.->\|异常:验收方要求电子版盖章\| E2\[先导出 PDF 再走电子签章\]/)
  assert.match(file, /### E2 先导出 PDF 再走电子签章\n- 做法：先导出 PDF 再走电子签章，然后继续 S4/)
    assert.deepEqual(validateSop(parseSop(file.split('\n---\n').slice(1).join('\n---\n'))), [])
})

test('简报：命中 SOP 触发词 → 第一段给按情境选好路径的流程', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-sop-brief-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  g.vault.create({ kind: 'procedure', title: '行业软件项目交付', meta: { status: 'active', version: 4, triggers: ['项目交付'] }, body: SAMPLE })
  await g.store.sync(g.vault, null)
  const b = await g.recall.brief('示例行业的项目交付要准备什么', { log: false, stage: '设计' })
  assert.equal(b.sop.title, '行业软件项目交付')
  assert.match(b.text, /# 流程：行业软件项目交付（v4）/)
  assert.match(b.text, /◇ 项目类型 → 示例行业/)
  assert.doesNotMatch(b.text, /S3 按 GB\/T 8567/, '没走的分支不出现')
  const none = await g.recall.brief('今天天气怎么样', { log: false })
  assert.equal(none.sop, undefined)
})

test('开工入口按情境路由；整体验收每任务一次、重复不计数；修订后老任务看旧版、新任务拿新版', async (t) => {
  const { createMcpHandlers } = await import('../lib/galaxy/mcp.js')
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-sop-accept-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  const n = g.vault.create({ kind: 'procedure', title: '行业软件项目交付', meta: { status: 'candidate', version: 1, triggers: ['项目交付'] }, body: SAMPLE })
  const h = createMcpHandlers(g, { client: 'test' })

  const a = await h.brain_workflow_start({ project: 'p/oil', environment: 'windows', query: '项目交付', task_id: 'A', stage: '设计', facts: ['示例行业'] })
  const b = await h.brain_workflow_start({ project: 'p/gov', environment: 'windows', query: '项目交付', task_id: 'B', stage: '设计', facts: ['其他'] })
  const ids = (r) => r.route.path.filter((s) => !s.gateway).map((s) => s.id)
  assert.deepEqual(ids(a), ['S1', 'S2', 'S4'])
  assert.deepEqual(ids(b), ['S1', 'S3', 'S4'])
  assert.equal(a.route.path.find((s) => s.id === 'S2').how, '章节按 SY/T 6227 附录 A', '当前阶段展开做法')
  assert.equal(a.route.path.find((s) => s.id === 'S1').how, undefined, '其他阶段只给标题')
  const c = await h.brain_workflow_start({ project: 'p/x', environment: 'windows', query: '项目交付', task_id: 'C' })
  assert.deepEqual(c.route.pending_gateways, ['G1'], '情境不明的网关交给智能体判断')

  await assert.rejects(() => h.brain_workflow_complete({ run_id: a.run_id, outcome: 'passed', proof: '好了' }), /可回查/)
  const ok = await h.brain_workflow_complete({ run_id: a.run_id, outcome: 'passed', proof: '交付清单 v1.0 与签字页 A-17' })
  assert.equal(ok.sop.runs, 1)
  const dup = await h.brain_workflow_complete({ run_id: a.run_id, outcome: 'passed', proof: '交付清单 v1.0 与签字页 A-17' })
  assert.equal(dup.duplicate, true)
  await assert.rejects(() => h.brain_workflow_complete({ run_id: a.run_id, outcome: 'failed', proof: '交付清单 v1.0 与签字页 A-17' }), /不同的整体验收/)
  await h.brain_workflow_complete({ run_id: b.run_id, outcome: 'passed', proof: '交付清单 v2.0 与签字页 B-03' })
  await g.store.sync(g.vault, null)
  const after = g.store.getNote(n.id)
  assert.equal(after.meta.runs, 2, '重复回报没有多记')
  assert.equal(after.status, 'active', '两个不同任务验收通过 → 转正')

  // 模型修订：S4 改名，直接生效
  saveSopVersion(g, after, { body: after.body.replace('[三方签字验收]', '[三方签字并归档]').replace('### S4 三方签字验收', '### S4 三方签字并归档'), actor: 'model', reason: '归档' })
  const again = await h.brain_workflow_start({ project: 'p/oil', environment: 'windows', query: '项目交付', task_id: 'A', stage: '设计', facts: ['示例行业'] })
  assert.ok(again.route.path.some((s) => s.title === '三方签字验收'), '老任务看到的是它开工时的版本')
  const fresh = await h.brain_workflow_start({ project: 'p/oil', environment: 'windows', query: '项目交付', task_id: 'D', stage: '设计', facts: ['示例行业'] })
  assert.ok(fresh.route.path.some((s) => s.title === '三方签字并归档'), '新任务拿到新版')
  assert.ok(fresh.workflow.version > again.workflow.version)
})
