/**
 * 经验本体的几处补齐：适用场景/环境词表、实体类型新建即归一、原则与决策链接实体、
 * 纠错信号进入提炼材料、旧库 principle 类型映射。全部走临时库 + 可控模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openGalaxy } from '../lib/galaxy/index.js'
import { canonicalOf, ensureVocabTables, readVocab } from '../lib/galaxy/ontology.js'
import { evaluateKnowledge } from '../lib/galaxy/lifecycle.js'
import { buildChunks, readClaudeSession, TRACE_SINCE } from '../lib/galaxy/l0.js'
import { createLoopRuntime } from '../lib/loop.js'

function fakeLlm() {
  const llm = {
    prompts: [], distill: () => ({}),
    async chat(messages) {
      const sys = messages[0].content; const user = messages.at(-1).content
      if (sys.includes('经验提炼器')) { llm.prompts.push(user); return JSON.stringify(llm.distill(user)) }
      if (sys.includes('查重')) return '{"duplicate": null}'
      return '{}'
    },
    async embed(inputs) { return inputs.map((_, i) => { const v = new Float32Array(8); v[i % 8] = 1; return v }) },
  }
  return llm
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-vocab-'))
  const llm = fakeLlm()
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  t.after(() => { g.close(); rmSync(dir, { recursive: true, force: true }) })
  return { g, llm, dir }
}
const table = (dir, name, rows) => {
  mkdirSync(join(dir, '_本体'), { recursive: true })
  writeFileSync(join(dir, '_本体', `${name}.md`), `# ${name}\n\n| 名称 | 定义 | 别名 | 备注 |\n|---|---|---|---|\n${rows.map((r) => `| ${r.join(' | ')} |`).join('\n')}\n`)
}
const conv = (key, msgs) => ({ key, source: 'test', title: key, project: '/w/demo', lastTime: '2020-01-01T00:00:00Z',
  messages: msgs.map(([role, content], i) => ({ ref: `${key}#${i + 1}`, role, content, time: '2020-01-01T00:00:00Z' })) })
const rejected = (dir) => {
  const d = join(dir, '_系统', '入库记录')
  return existsSync(d) ? readdirSync(d).map((f) => readFileSync(join(d, f), 'utf8')).join('') : ''
}

test('词表：名称和别名都能归一，忽略大小写；没有表时返回空；模板不覆盖已有表', (t) => {
  const { g, dir } = setup(t)
  assert.deepEqual(readVocab(g.config, '环境'), [])
  table(dir, '环境', [['星舟', '智能体工作电脑', 'xingzhou、agent-box', '']])
  const env = readVocab(g.config, '环境')
  assert.equal(canonicalOf(env, 'XingZhou'), '星舟')
  assert.equal(canonicalOf(env, '星舟'), '星舟')
  assert.equal(canonicalOf(env, '办公电脑'), null)
  assert.deepEqual(ensureVocabTables(g.config), ['场景'])
  assert.equal(readVocab(g.config, '环境').length, 1, '已有的环境表不能被模板覆盖')
  assert.deepEqual(readVocab(g.config, '场景'), [], '新模板只有表头')
})

test('提炼：适用条件只收词表内的值，原则/决策链接实体，实体类型新建即归一，表外叫法留记录', async (t) => {
  const { g, llm, dir } = setup(t)
  table(dir, '场景', [['代码修改', '改仓库里的代码', '改代码、修改代码', '']])
  table(dir, '环境', [['星舟', '智能体工作电脑', 'xingzhou', '']])
  mkdirSync(join(dir, '_本体'), { recursive: true })
  writeFileSync(join(dir, '_本体', '类型.md'), '# 类型\n\n| 类型 | 定义 | 归并的叫法 | 实体数 |\n|---|---|---|---|\n| 软件项目 | 代码仓库或应用 | 工具/应用 | 0 |\n')
  llm.distill = () => ({
    experiences: [{ title: '星舟上改代码前先读项目说明', situation: '在星舟上修改仓库代码时漏看了项目约定', action: '先读 CLAUDE.md 再改', outcome: '改动符合约定',
      verified: true, lesson: '在星舟上改代码前先读项目根目录的 CLAUDE.md 和相关测试', boundary: '有 CLAUDE.md 的仓库', scope: 'personal', confidence: 0.8,
      entities: ['星河大脑', '小九服务'], tags: ['代码修改'], applies_scene: ['改代码', '部署'], applies_environment: 'xingzhou', evidence: ['m1', 'm2'] }],
    principles: [{ title: '星河大脑不自动提交', statement: '修改星河大脑仓库后不自动提交或推送', strength: 'must_not', applies_when: '代码修改收尾',
      applies_environment: ['星舟'], entities: ['星河大脑'], evidence: ['m1'] }],
    decisions: [{ title: '旧闭环库冻结', decision: '旧闭环数据库只读保留，不再扩展', reason: '经验已迁到经验库', entities: ['星河大脑'], evidence: ['m1'] }],
    entities: [
      { name: '星河大脑', type: '工具/应用', description: '用户自己的经验库项目，部署在本机' },
      { name: '小九服务', type: '奇怪类型', description: '用户自己搭的后端服务，跑在星舟上，给经验库提供接口' },
    ],
  })
  await g.distiller.run([conv('s1', [['user', '以后在星舟上改星河大脑代码前先读 CLAUDE.md，改完不要自动提交'], ['assistant', '明白，已按约定执行并通过测试']])])
  assert.match(llm.prompts[0], /适用场景（applies_scene 只能填这里的名称）\n代码修改/)
  await g.store.sync(g.vault, null)
  const [exp] = g.store.allNotes("kind='experience'")
  assert.deepEqual(exp.meta.applies_scene, ['代码修改'])
  assert.deepEqual(exp.meta.applies_environment, ['星舟'])
  const [pr] = g.store.allNotes("kind='principle'")
  assert.deepEqual(pr.meta.applies_environment, ['星舟'])
  assert.match(pr.body, /\[\[星河大脑\]\]/)
  const links = g.store.index.prepare('SELECT dst_title FROM links WHERE src_id=?').all(pr.id).map((r) => r.dst_title)
  assert.ok(links.includes('星河大脑'), '原则的实体链接要进索引表 links，按实体召回才找得到它')
  const [dec] = g.store.allNotes("kind='decision'")
  assert.match(dec.body, /\[\[星河大脑\]\]/)
  const ent = new Map(g.store.allNotes("kind='entity'").map((n) => [n.title, n]))
  assert.equal(ent.get('星河大脑').meta.type, '软件项目', '别名在新建时就归到规范类型')
  assert.equal(ent.get('小九服务').meta.type, '奇怪类型', '表外类型照写，不丢实体')
  const log = rejected(dir)
  assert.match(log, /不在场景表：部署/)
  assert.match(log, /类型不在类型表：奇怪类型/)
})

test('提炼：没有词表时不写适用条件，也不产生记录', (t) => {
  const { g, dir } = setup(t)
  const chunk = { map: new Map([['m1', { ref: 'r1', role: 'user', content: '以后都这样' }]]) }
  const out = g.distiller.gate({ principles: [{ title: '测试原则', statement: '改完要跑测试', strength: 'must', applies_scene: ['代码修改'], evidence: ['m1'] }] }, chunk, conv('s2', []))
  assert.equal(out.drafts[0].meta.applies_scene, undefined)
  assert.deepEqual(out.unlisted, [])
  assert.equal(rejected(dir), '')
})

test('召回：环境不符的笔记被排除，没给环境时照常可用', () => {
  const note = { status: 'active', meta: { applies_environment: ['星舟'] } }
  assert.equal(evaluateKnowledge(note, { environment: '办公电脑' }).eligible, false)
  assert.equal(evaluateKnowledge(note, { environment: '星舟' }).eligible, true)
  assert.equal(evaluateKnowledge(note, {}).eligible, true)
})
test('轨迹：打断、拒绝工具、工具报错记为纠错信号；起点之前的消息保持原样', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-trace-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const before = '2020-01-01T00:00:00Z'
  const after = new Date(Date.parse(TRACE_SINCE) + 3600_000).toISOString()
  const line = (uuid, type, content, timestamp) => JSON.stringify({ type, uuid, sessionId: 'S', cwd: '/w/demo', timestamp, message: { role: type, content } })
  const tr = (text, isError) => [{ type: 'tool_result', tool_use_id: 't1', is_error: isError, content: text }]
  const file = join(dir, 'S.jsonl')
  writeFileSync(file, [
    line('u0', 'user', '帮我改一下配置', before),
    line('u1', 'user', '[Request interrupted by user]', before),
    line('a1', 'assistant', [{ type: 'text', text: '好的，开始改' }], after),
    line('u2', 'user', [{ type: 'text', text: '[Request interrupted by user for tool use]' }], after),
    line('u3', 'user', tr("The user doesn't want to proceed with this tool use. The tool use was rejected.", true), after),
    line('u4', 'user', tr('ENOENT: no such file', true), after),
    line('u5', 'user', tr('正常输出', false), after),
    line('u6', 'user', '[Request interrupted by user]', before),
  ].join('\n'))
  const c = readClaudeSession(file)
  const signals = c.messages.filter((m) => m.role === 'signal').map((m) => m.content)
  assert.deepEqual(signals.map((s) => s.split('：')[0]), ['用户打断了助手正在进行的工具调用', '用户拒绝了助手的工具调用', '工具报错'])
  assert.match(signals[2], /ENOENT/)
  assert.equal(c.messages.length, 5, '起点之前的打断和普通工具输出都不进来')
  const [chunk] = buildChunks(c)
  assert.match(chunk.text, /\[m3\] 纠错信号: 用户打断了助手正在进行的工具调用/)
  assert.equal(chunk.map.get('m3').role, 'signal')
})

test('提炼：纠错信号不能单独作为原则的证据', (t) => {
  const { g } = setup(t)
  const chunk = { map: new Map([['m1', { ref: 'r1', role: 'signal', content: '用户打断了助手的回答' }]]) }
  const out = g.distiller.gate({ principles: [{ title: '别乱改', statement: '不要擅自改配置', strength: 'must_not', evidence: ['m1'] }] }, chunk, conv('s3', []))
  assert.equal(out.drafts.length, 0)
  assert.equal(out.dropped[0].reason, '规范必须出自用户原话')
})

test('提问上下文：主机名认出环境，提问点名或工作目录认出场景，认不出返回空', async (t) => {
  const { g, dir } = setup(t)
  const { environmentOf, sceneOf } = await import('../lib/galaxy/ontology.js')
  const { currentEnvironment } = await import('../lib/galaxy/hooks.js')
  table(dir, '环境', [['家里Mac', '记忆中心', 'you', ''], ['办公电脑', 'Windows', 'fuxing', '']])
  table(dir, '场景', [['科技树项目开发', '科技树', '科技树、onto-tech-tree', '']])
  assert.equal(environmentOf(g.config, 'you.local'), '家里Mac', '去掉 .local 后再认')
  assert.equal(environmentOf(g.config, 'unknown-box'), null)
  assert.equal(currentEnvironment(g, { machine: 'fuxing' }, {}), '办公电脑')
  assert.equal(currentEnvironment(g, {}, { SSH_CONNECTION: '1 2 3 4' }), '', '经 SSH 调进来又没带机器名：不用记忆中心自己的主机名')
  assert.equal(currentEnvironment(g, { machine: 'fuxing' }, { GALAXY_ENVIRONMENT: 'you' }), '家里Mac')
  assert.equal(sceneOf(g.config, { prompt: '科技树发版怎么走', cwd: '/w/memory-brain' }), '科技树项目开发')
  assert.equal(sceneOf(g.config, { prompt: '这个端口是多少', cwd: 'E:\\gongsixiangmu\\huanqingyuan\\onto-tech-tree' }), '科技树项目开发')
  assert.equal(sceneOf(g.config, { prompt: '这个端口是多少', cwd: '/w/memory-brain' }), null)
})

test('合并：通用旧卡吸收带适用条件的新草稿，窄旧卡不吸收通用草稿，条件不同不合并', async () => {
  const { canMergeKnowledge } = await import('../lib/galaxy/lifecycle.js')
  const note = (meta) => ({ kind: 'experience', status: 'active', scope: 'personal', meta: { status: 'active', scope: 'personal', ...meta } })
  const draft = (meta) => ({ kind: 'experience', meta: { status: 'active', scope: 'personal', ...meta } })
  assert.equal(canMergeKnowledge(note({}), draft({ applies_scene: ['科技树项目开发'] })), true)
  assert.equal(canMergeKnowledge(note({ applies_scene: ['科技树项目开发'] }), draft({})), false)
  assert.equal(canMergeKnowledge(note({ applies_environment: ['星舟'] }), draft({ applies_environment: ['家里Mac'] })), false)
  assert.equal(canMergeKnowledge(note({ applies_environment: ['星舟'] }), draft({ applies_environment: ['星舟'] })), true)
  assert.equal(canMergeKnowledge(note({}), { kind: 'experience', meta: { status: 'active', scope: 'project:x' } }), false, '范围不同仍不合并')
})

test('范围：主目录不算项目，Windows 路径按目录名比较，新旧写法能互相合并', async () => {
  const { projectName, scopeMatches, normScope } = await import('../lib/galaxy/lifecycle.js')
  assert.equal(projectName('/Users/you'), '')
  assert.equal(projectName('C:\\Users\\you'), '')
  assert.equal(projectName('/home/agent/'), '')
  assert.equal(projectName('E:\\gongsixiangmu\\huanqingyuan\\onto-tech-tree'), 'onto-tech-tree')
  assert.equal(projectName('/path/to/memory-brain'), 'memory-brain')
  assert.equal(scopeMatches('project:E:\\gongsixiangmu\\huanqingyuan\\onto-tech-tree', '/x/onto-tech-tree'), true)
  assert.equal(scopeMatches('project:E:\\gongsixiangmu\\huanqingyuan\\onto-tech-tree', '/x/memory-brain'), false)
  assert.equal(normScope('project:E:\\a\\onto-tech-tree'), normScope('project:onto-tech-tree'))
})

test('排序：用户参与拍板的生效决策和已核实经验同级，候选决策不算', async () => {
  const { evaluateKnowledge } = await import('../lib/galaxy/lifecycle.js')
  const dec = (status, origin = 'distilled') => ({ kind: 'decision', status, meta: { origin, evidence: ['claude:s#1'] } })
  assert.equal(evaluateKnowledge(dec('active')).evidence, 2)
  assert.ok(evaluateKnowledge(dec('active')).reasons.includes('decided_with_user'))
  assert.equal(evaluateKnowledge(dec('candidate')).evidence, 0)
  assert.equal(evaluateKnowledge(dec('active', 'legacy')).evidence, 0, '旧库导入的决策无从核实，维持原级')
})

test('召回：提问点名的场景能把对应项目范围的笔记带进来，没点名时照旧按目录隔离', async (t) => {
  const { g, dir } = setup(t)
  table(dir, '场景', [['科技树项目开发', '科技树', '科技树、onto-tech-tree', '']])
  g.vault.create({ kind: 'experience', title: '科技树部署后看版本页', meta: { status: 'active', verified: true, evidence: ['r1'], scope: 'project:E:\\w\\onto-tech-tree' },
    body: '## 情境\n科技树部署到测试机后确认生效\n\n## 教训\n科技树部署后打开版本页核对版本号，健康检查通过不代表跑的是新代码' })
  await g.store.sync(g.vault, null)
  const titles = async (opts) => (await g.recall.recall('科技树部署后怎么确认生效', { log: false, ...opts })).hits.map((h) => h.note.title)
  assert.ok((await titles({ project: '/w/memory-brain', scene: '科技树项目开发' })).includes('科技树部署后看版本页'))
  assert.ok(!(await titles({ project: '/w/memory-brain' })).includes('科技树部署后看版本页'))
})

test('召回：点名登记过别名的专有名时，别的项目里链到它的经验也能想起，并带上做法；原则和没登记别名的名字不放宽', async (t) => {
  const { g } = setup(t)
  g.vault.create({ kind: 'entity', title: 'Orca', meta: { status: 'active', type: '软件项目', aliases: ['ORCA'] }, body: '工作流平台' })
  g.vault.create({ kind: 'entity', title: 'Foo', meta: { status: 'active', type: '软件项目' }, body: '通用名' })
  g.vault.create({ kind: 'experience', title: 'Orca工作流更新先预览请求', meta: { status: 'active', verified: true, evidence: ['r1'], scope: 'project:E:\\w\\fde' },
    body: '## 情境\n修改 Orca 工作流的触发时间\n\n## 行动\n先写完整定义，用 --dry-run 预览请求体，再执行更新\n\n## 教训\nOrca 工作流更新是整体替换，改单个字段前先拿完整定义\n\n## 相关\n[[Orca]]' })
  g.vault.create({ kind: 'principle', title: 'Orca工作流必须走审批', meta: { status: 'active', strength: 'must', origin: 'manual', scope: 'project:E:\\w\\fde' },
    body: '## 原则\nOrca 工作流修改必须走审批\n\n## 相关\n[[Orca]]' })
  g.vault.create({ kind: 'experience', title: 'Foo工作流更新先预览', meta: { status: 'active', verified: true, evidence: ['r2'], scope: 'project:E:\\w\\fde' },
    body: '## 情境\n修改 Foo 工作流\n\n## 教训\nFoo 工作流更新前先预览\n\n## 相关\n[[Foo]]' })
  await g.store.sync(g.vault, null)
  const r = await g.recall.recall('改 Orca 工作流前怎么预览请求', { project: '/w/memory-brain', log: false })
  const titles = r.hits.map((h) => h.note.title)
  assert.ok(titles.includes('Orca工作流更新先预览请求'))
  assert.ok(!titles.includes('Orca工作流必须走审批'))
  assert.ok(!r.hard.some((n) => n.title === 'Orca工作流必须走审批'))
  const text = (await g.recall.brief('改 Orca 工作流前怎么预览请求', { project: '/w/memory-brain', log: false })).text
  assert.match(text, /做法：先写完整定义，用 --dry-run 预览请求体/)
  const foo = (await g.recall.recall('改 Foo 工作流前怎么预览', { project: '/w/memory-brain', log: false })).hits.map((h) => h.note.title)
  assert.ok(!foo.includes('Foo工作流更新先预览'))
})

test('旧库：principle 类型按 constraint 存，不写出合法类型之外的记忆', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-principle-'))
  const loop = createLoopRuntime({ root: dir, config: { loopDb: join(dir, 'loop.db') }, logger: null })
  t.after(() => { loop.close(); rmSync(dir, { recursive: true, force: true }) })
  const r = await loop.rememberText({ text: '写入大脑的记忆必须保留来源归因', type: 'principle' })
  assert.equal(r.ok, true)
  const row = loop.db.prepare('SELECT type FROM loop_memories WHERE id=?').get(r.id)
  assert.equal(row.type, 'constraint')
})