// 神经层行为测试：联想召回、场景、习惯路径、反馈强化，以及它不能越过的边界。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLoopRuntime } from '../lib/loop.js'
import { regionOf, retention } from '../lib/neural.js'
import { compileContext } from '../lib/context-compiler.js'
import { createDshIntegration } from '../lib/dsh-integration.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'neural-test-'))
  const rt = createLoopRuntime({ root, config: { loopDb: join(root, 'loop.db'), loopWorker: false, loopEmbedEnabled: false } })
  t.after(() => { rt.close(); rmSync(root, { recursive: true, force: true }) })
  return rt
}

let serial = 0
function memory(rt, text, over = {}) {
  const at = new Date(Date.UTC(2026, 0, 1, 0, 0, serial++)).toISOString()
  const m = { id: `mem_${serial}`, type: 'fact', text, normalized_key: `key_${serial}`, scope_type: 'personal', owner: 'local-user',
    source_category: 'user_statement', confirmation: 'stated', status: 'confirmed', recorded_at: at, created_at: at, updated_at: at, ...over }
  rt.db.prepare(`INSERT INTO loop_memories(${Object.keys(m).join(',')}) VALUES(${Object.keys(m).map(() => '?').join(',')})`).run(...Object.values(m))
  return m.id
}

const factIds = (context) => context.sections.facts.map((m) => m.id)
const selected = (context, ids) => ({ memories: ids.map((id) => ({ id })), rules: [] })

test('知识按类型归入脑区，硬规则始终归前额叶', () => {
  assert.equal(regionOf('memory', { type: 'method' }), 'basal_ganglia')
  assert.equal(regionOf('memory', { type: 'event' }), 'hippocampus')
  assert.equal(regionOf('memory', { type: 'preference' }), 'amygdala')
  assert.equal(regionOf('rule', { category: 'workflow', strength: 'prefer' }), 'basal_ganglia')
  assert.equal(regionOf('rule', { category: 'workflow', strength: 'must' }), 'prefrontal')
  assert.equal(regionOf('object'), 'temporal')
})

test('遗忘曲线：越久越淡，用得越多忘得越慢', () => {
  const at = Date.parse('2026-06-01T00:00:00Z')
  const weekAgo = '2026-05-25T00:00:00.000Z'
  assert.equal(retention(null, 3, 7, at), 0)
  assert.ok(retention(weekAgo, 1, 7, at) < retention('2026-05-31T00:00:00.000Z', 1, 7, at))
  assert.ok(retention(weekAgo, 10, 7, at) > retention(weekAgo, 1, 7, at))
})

test('一起用过的记忆之后会被联想起来，没学过时排序不变', async (t) => {
  const rt = fixture(t)
  const direct = memory(rt, 'WELL_001 检修前必须先停机')
  const linked = memory(rt, '停机之前要通知调度中心')
  const unrelated = memory(rt, '周报每周五下午提交')

  const before = await rt.buildContext({ query: 'WELL_001 检修怎么安排' })
  assert.ok(factIds(before).indexOf(unrelated) < factIds(before).indexOf(linked), '未学习时较新的无关记忆排在前面')
  assert.equal(before.sections.retrieval.neural.boosted, 0)

  const together = await rt.buildContext({ query: 'WELL_001 检修 停机 通知调度' })
  const learned = rt.reinforce({ run_id: together.run_id, selected: selected(together, [direct, linked]) })
  assert.equal(learned.fired, 2)
  assert.equal(rt.reinforce({ run_id: together.run_id, selected: selected(together, [direct, linked]) }), null, '同一次运行只学习一次')

  const after = await rt.buildContext({ query: 'WELL_001 检修怎么安排' })
  assert.ok(factIds(after).indexOf(linked) < factIds(after).indexOf(unrelated), '联想到的记忆排到无关记忆前面')
  const hit = after.sections.retrieval.top.find((x) => x.memory_id === linked)
  assert.match(hit.matched[0], /^神经:.*联想/)
})

test('联想不会把范围外的记忆带进上下文', async (t) => {
  const rt = fixture(t)
  const shared = memory(rt, 'WELL_001 检修前必须先停机')
  const secret = memory(rt, '停机审批口令只在甲项目使用', { project: 'project-a' })
  const inside = await rt.buildContext({ project: 'project-a', query: 'WELL_001 检修 停机 审批口令' })
  rt.reinforce({ run_id: inside.run_id, selected: selected(inside, [shared, secret]) })

  const outside = await rt.buildContext({ query: 'WELL_001 检修 停机 审批口令' })
  assert.ok(factIds(outside).includes(shared))
  assert.ok(!JSON.stringify(outside.sections).includes(secret))
})

test('相似场景被认出，重复两次以上的工具顺序成为习惯路径', async (t) => {
  const rt = fixture(t)
  const id = memory(rt, 'WELL_001 检修前必须先停机')
  const query = 'WELL_001 检修 停机 计划'
  const first = await rt.buildContext({ query })
  assert.equal(first.sections.scene, null)
  const learned = rt.reinforce({ run_id: first.run_id, selected: selected(first, [id]) })
  assert.ok(learned.scene_id)

  rt.recordHabit({ scene_id: learned.scene_id, steps: ['read', 'read', 'edit', 'bash'] })
  const once = await rt.buildContext({ query: 'WELL_001 停机 检修 安排' })
  assert.equal(once.sections.scene.id, learned.scene_id)
  assert.deepEqual(once.sections.habits, [], '只出现过一次的顺序不算习惯')

  rt.recordHabit({ scene_id: learned.scene_id, steps: ['read', 'edit', 'bash'] })
  const twice = await rt.buildContext({ query: 'WELL_001 停机 检修 安排' })
  assert.deepEqual(twice.sections.habits[0].steps, ['read', 'edit', 'bash'])
  assert.equal(twice.sections.habits[0].times, 2)
  assert.deepEqual(JSON.parse(compileContext(twice).text.split('\n')[1]).habit_paths[0].steps, ['read', 'edit', 'bash'])

  const other = await rt.buildContext({ query: '周报 模板 格式 要求' })
  assert.equal(other.sections.scene, null)
  assert.equal(rt.recordHabit({ scene_id: learned.scene_id, steps: ['read', 'edit'], owner: 'someone-else' }), null)
})

test('反馈强化或削弱当时放电的神经元，不改记忆内容', async (t) => {
  const rt = fixture(t)
  const id = memory(rt, 'WELL_001 检修前必须先停机')
  const strength = () => rt.db.prepare("SELECT strength FROM loop_neurons WHERE id=?").get(`m:${id}`).strength
  const context = await rt.buildContext({ query: 'WELL_001 检修 停机' })
  rt.reinforce({ run_id: context.run_id, selected: selected(context, [id]) })
  const initial = strength()

  rt.submitFeedback({ run_id: context.run_id, outcome: 'useful' })
  const praised = strength()
  assert.ok(praised > initial)
  rt.submitFeedback({ run_id: context.run_id, outcome: 'problem' })
  assert.ok(strength() < praised)
  rt.submitFeedback({ run_id: context.run_id, outcome: 'tool_failure' })
  assert.ok(strength() < praised)
  assert.equal(rt.db.prepare('SELECT text,status FROM loop_memories WHERE id=?').get(id).status, 'confirmed')
})

test('图谱带脑区和联想连接，神经概览按脑区统计', async (t) => {
  const rt = fixture(t)
  const a = memory(rt, 'WELL_001 检修前必须先停机', { type: 'constraint' })
  const b = memory(rt, '停机之前要通知调度中心', { type: 'method' })
  const context = await rt.buildContext({ query: 'WELL_001 检修 停机 通知调度' })
  // 约束属于始终加载的硬约束，也在检索排名里，可以放电。
  rt.reinforce({ run_id: context.run_id, selected: selected(context, [a, b]) })

  const get = (path) => new Promise((resolve, reject) => {
    const res = { writeHead() {}, end(value) { resolve(JSON.parse(value)) } }
    rt.handle({ method: 'GET' }, res, new URL(`http://test${path}`), path.split('?')[0]).catch(reject)
  })
  const graph = await get('/graph')
  assert.equal(graph.nodes.find((n) => n.id === `m:${a}`).region, 'prefrontal')
  assert.ok(graph.edges.some((e) => e.kind === 'synapse' && [e.src, e.dst].sort().join() === [`m:${a}`, `m:${b}`].sort().join()))

  const overview = await get('/neural')
  const region = (key) => overview.regions.find((r) => r.key === key)
  assert.equal(region('prefrontal').memories, 1)
  assert.equal(region('basal_ganglia').fired, 1)
  assert.equal(overview.counts.synapses, 1)
  assert.equal(overview.scenes.length, 1)
})

test('宿主接入：上下文真正发出后每轮学习一次，正常结束的轮次记录工具顺序', async () => {
  const learned = []; const habits = []
  const api = createDshIntegration({
    runtime: {
      buildContext: () => ({ ok: true, run_id: 'run-1', sections: { facts: [{ id: 'f1', text: 'reference' }] } }),
      reinforce: (input) => { learned.push(input); return { scene_id: 'scene-1' } },
      recordHabit: (input) => habits.push(input),
    },
    executionStore: { scope: () => ({}) },
  })
  const agent = { session: { id: 's' } }
  const signal = new AbortController().signal
  const step = async (n) => {
    const decision = await api.onPreStep({ agent, turn: 1, step: n, messages: [{ role: 'user', content: 'WELL_001 检修' }] }, () => ({ kind: 'enter', messages: [] }))
    api.onAgentRequest({ agent, turn: 1, step: n, signal }, () => ({}))
    await Array.fromAsync(api.onStream({ sessionId: 's', signal, messages: decision.messages }, () => (async function* () {})()))
  }
  await step(1)
  await api.onPostExecute({ name: 'read', callId: 'c1', agent }, {}, () => ({ kind: 'accept' }))
  await step(2)
  await api.onPostExecute({ name: 'edit', callId: 'c2', agent }, {}, () => ({ kind: 'accept' }))
  assert.equal(learned.length, 1)
  assert.equal(learned[0].run_id, 'run-1')
  assert.deepEqual(learned[0].selected.memories, [{ id: 'f1', version: null }])

  api.onSessionEvent({ id: 's' }, { type: 'turn/end', seq: 9, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.deepEqual(habits, [{ scene_id: 'scene-1', steps: ['read', 'edit'] }])

  await step(1)
  await api.onPostExecute({ name: 'bash', callId: 'c3', agent }, {}, () => ({ kind: 'accept' }))
  api.onSessionEvent({ id: 's' }, { type: 'turn/end', seq: 12, data: { turn: 1, reason: { kind: 'aborted' } } })
  assert.equal(habits.length, 1, '被中断的轮次不形成习惯')
})
