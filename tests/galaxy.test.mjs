import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseNote, serializeNote } from '../lib/galaxy/frontmatter.js'
import { openGalaxy } from '../lib/galaxy/index.js'
import { normalize } from '../lib/galaxy/llm.js'
import { buildChunks, readClaudeSession } from '../lib/galaxy/l0.js'
import { tokenize } from '../lib/galaxy/store.js'
import { createConsolidator } from '../lib/galaxy/consolidate.js'
import { createMcpHandlers } from '../lib/galaxy/mcp.js'
import { installClaude } from '../lib/galaxy/install.js'

/** 确定性的假向量：词袋哈希到 96 维。文本越像，点积越高。 */
function fakeEmbed(text) {
  const v = new Float32Array(96)
  for (const t of tokenize(text)) { let h = 0; for (const c of t) h = (h * 31 + c.codePointAt(0)) >>> 0; v[h % 96] += 1 }
  return normalize(v)
}
function fakeLlm(replies = []) {
  const calls = []
  return {
    calls,
    async chat(messages) { calls.push(messages); const r = replies.shift(); if (r === undefined) throw new Error('no canned reply'); return typeof r === 'string' ? r : JSON.stringify(r) },
    async embed(inputs) { return inputs.map(fakeEmbed) },
  }
}
function setup(replies = []) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-'))
  const llm = fakeLlm(replies)
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  return { g, dir, llm, done: () => { g.close(); rmSync(dir, { recursive: true, force: true }) } }
}
const conv = (key, msgs, project = '') => ({ key, source: 'test', title: 't', project, lastTime: '2020-01-01T00:00:00Z',
  messages: msgs.map(([role, content], i) => ({ ref: `${key}#${i + 1}`, role, content, time: '2020-01-01T00:00:00Z' })) })
const EXP = (over = {}) => ({ title: 'AirPods 麦克风掉线先查 HFP', situation: 'AirPods 连接正常但麦克风没有输入', action: '检查蓝牙协议协商日志', outcome: '发现 HFP 协商失败', verified: true,
  lesson: '遇到 AirPods 麦克风无输入时先查 HFP 协商是否成功，再查应用权限', boundary: '仅限蓝牙耳机', scope: 'personal', confidence: 0.8, entities: [], tags: ['蓝牙'], evidence: ['m1', 'm2'], ...over })

test('frontmatter：读写往返，且能读回人手写的常见写法', () => {
  const meta = { id: 'exp-1', confidence: 0.7, valid_until: null, created: '2026-11-16', tags: ['a', 'b: c'], evidence: ['loop:m1'], entities: ['[[AirPods]]'], empty: [] }
  const out = parseNote(serializeNote(meta, '# 标题\n\n正文\n'))
  assert.deepEqual(out.meta, meta)
  assert.equal(out.body, '# 标题\n\n正文\n')
  assert.deepEqual(parseNote('---\ntags: [x, "y, z"]\naliases:\n- a\n- b\nstatus: active\n---\n正文').meta, { tags: ['x', 'y, z'], aliases: ['a', 'b'], status: 'active' })
  assert.deepEqual(parseNote('没有 frontmatter 的笔记'), { meta: {}, body: '没有 frontmatter 的笔记' })
})

test('vault：新建不覆盖同名文件；改 frontmatter 时正文逐字保留', () => {
  const { g, done } = setup()
  try {
    const a = g.vault.create({ kind: 'experience', title: '同名', body: '## 教训\n第一条' })
    const b = g.vault.create({ kind: 'experience', title: '同名', body: '## 教训\n第二条' })
    assert.notEqual(a.path, b.path)
    const body = '# 我手写的\n\n  缩进、空行\n\n\n都要保留 [[链接]]\n'
    writeFileSync(g.vault.abs(a.path), serializeNote(a.meta, body))
    const after = g.vault.updateMeta(a.path, { status: 'active', uses: 3 })
    assert.equal(after.body, body)
    assert.equal(after.meta.uses, 3)
    assert.deepEqual(after.links, ['链接'])
  } finally { done() }
})

test('索引可重建：删掉 index.db 后从 Markdown 重建，检索结果一致；人的修改即时生效', async () => {
  const { g, dir, llm, done } = setup()
  try {
    g.vault.create({ kind: 'experience', title: 'AirPods 麦克风掉线', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\nAirPods 麦克风没有输入\n\n## 教训\n先查 HFP 协商是否成功' })
    // 人在 Obsidian 里直接新建、没写任何属性的笔记也要能被想起。
    writeFileSync(join(dir, '经验', '手写笔记.md'), '## 情境\nAirPods 麦克风有杂音\n\n## 教训\n关掉降噪再试一次麦克风')
    mkdirSync(join(dir, '_系统'), { recursive: true }); writeFileSync(join(dir, '_系统', 'README.md'), 'AirPods 麦克风 不该被索引')
    await g.store.sync(g.vault, llm)
    const titles = async (gx) => (await gx.recall.recall('AirPods 麦克风没声音', { log: false })).hits.map((h) => h.note.title).sort()
    const before = await titles(g)
    assert.deepEqual(before, ['AirPods 麦克风掉线', '手写笔记'])
    g.close()
    for (const f of ['index.db', 'index.db-wal', 'index.db-shm']) if (existsSync(join(dir, '.galaxy', f))) unlinkSync(join(dir, '.galaxy', f))
    const g2 = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), llm }, { logger: null })
    await g2.store.sync(g2.vault, llm)
    assert.deepEqual(await titles(g2), before)
    // 人把一条归档、把另一条删掉：下次同步后都不再被想起。
    g2.vault.updateMeta('经验/AirPods 麦克风掉线.md', { status: 'archived' })
    unlinkSync(join(dir, '经验', '手写笔记.md'))
    const stats = await g2.store.sync(g2.vault, llm)
    assert.equal(stats.removed, 1)
    assert.deepEqual(await titles(g2), [])
    g2.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('检索：不相关的问题不注入；硬原则按作用域确定性加载；被反驳的排到后面', async () => {
  const { g, llm, done } = setup()
  try {
    g.vault.create({ kind: 'principle', title: '生产库禁止直接改表', meta: { status: 'active', strength: 'must_not', scope: 'personal', origin: 'manual' }, body: '## 原则\n不得在生产库直接执行 DDL' })
    g.vault.create({ kind: 'principle', title: '甲项目必须走评审', meta: { status: 'active', strength: 'must', scope: 'project:alpha', pinned: true }, body: '## 原则\n合并前必须评审' })
    // 只在一场对话里说过一次的"必须"：生效，但不无条件加载。
    g.vault.create({ kind: 'principle', title: '只说过一次的要求', meta: { status: 'active', strength: 'must', scope: 'personal', origin: 'stated' }, body: '## 原则\n所有脚本都要带日志' })
    const a = g.vault.create({ kind: 'experience', title: '向量服务超时甲', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\n向量服务请求超时\n\n## 教训\n向量服务超时先看模型是否被卸载' })
    const b = g.vault.create({ kind: 'experience', title: '向量服务超时乙', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\n向量服务请求超时\n\n## 教训\n向量服务超时先重启服务进程' })
    g.vault.create({ kind: 'experience', title: '候选经验', meta: { status: 'candidate', confidence: 0.5 }, body: '## 情境\n向量服务请求超时\n\n## 教训\n向量服务超时可能是端口冲突' })
    await g.store.sync(g.vault, llm)
    const none = await g.recall.brief('今天中午吃什么比较好', { project: '/x/beta', log: false })
    assert.equal(none.hits.length, 0)
    // 没有相关经验时仍然带上硬原则，但只带作用域内的。
    assert.deepEqual(none.hard.map((n) => n.title), ['生产库禁止直接改表'])
    const inAlpha = await g.recall.recall('今天中午吃什么比较好', { project: '/work/alpha', log: false })
    assert.deepEqual(inAlpha.hard.map((n) => n.title).sort(), ['甲项目必须走评审', '生产库禁止直接改表'].sort())
    g.store.logUsage(a.id, 'contradicted', { session: 's1', ref: 'r1' })
    g.store.logUsage(b.id, 'confirmed', { session: 's1', ref: 'r1' })
    const r = await g.recall.brief('向量服务请求超时怎么办', { log: false })
    const order = r.hits.map((h) => h.note.title)
    assert.ok(order.indexOf('向量服务超时乙') < order.indexOf('向量服务超时甲'), order.join(','))
    assert.match(r.text, /## 必须遵守[\s\S]*生产库直接执行 DDL/)
    assert.match(r.text, /## 未确认[\s\S]*候选经验/)
    assert.match(r.text, /印证1次/)
  } finally { done() }
})

test('提炼闸门：临时状态、助手自封的规范、只对这一次的要求都进不来', async () => {
  const { g, done } = setup([{
    experiences: [
      EXP(),
      EXP({ title: '本地 HEAD 状态', lesson: '本地 HEAD 为 44ef8bf，没有遗留的本地改动' }),
      EXP({ title: '空话', lesson: '注意检查配置' }),
      EXP({ title: '没证据', evidence: ['m99'] }),
      EXP({ title: '助手的猜测', situation: '用户问能否提速推理', lesson: '也许换一个量化版本就能提速，待验证', verified: false, confidence: 0.9 }),
    ],
    principles: [
      { title: '先给结论', statement: '提供方案时先给结论再给依据', strength: 'must', applies_when: '所有方案类回答', evidence: ['m1'] },
      { title: '助手自己说的', statement: '应该总是用 TypeScript', strength: 'must', evidence: ['m2'] },
      { title: '这次用中文', statement: '本次用中文回复', strength: 'must', local_only: true, evidence: ['m1'] },
    ],
  }])
  try {
    const totals = await g.distiller.run([conv('c1', [['user', '以后给方案先给结论。另外我的 AirPods 麦克风没声音'], ['assistant', '查了日志，HFP 协商失败，已修复']])])
    assert.equal(totals.errors, 0)
    const notes = g.vault.scan()
    const by = Object.fromEntries(notes.map((n) => [n.title, n]))
    assert.deepEqual(notes.map((n) => n.title).sort(), ['AirPods 麦克风掉线先查 HFP', '先给结论', '助手的猜测'].sort())
    assert.equal(by['AirPods 麦克风掉线先查 HFP'].status, 'active')
    assert.deepEqual(by['AirPods 麦克风掉线先查 HFP'].evidence, ['c1#1', 'c1#2'])
    // 未经验证的助手推断只能是候选，置信度封顶。
    assert.equal(by['助手的猜测'].status, 'candidate')
    assert.ok(by['助手的猜测'].confidence <= 0.6)
    assert.equal(by['先给结论'].strength, 'must')
    assert.equal(by['先给结论'].meta.origin, 'stated')
    assert.equal(totals.dropped, 5)
  } finally { done() }
})

test('提炼：重复出现不新建而是并入旧笔记并记一次印证；台账保证重跑不重复调模型', async () => {
  const { g, llm, done } = setup([{ experiences: [EXP()] }, { experiences: [EXP({ title: 'AirPods 麦克风无输入先查 HFP 协商' })] }])
  try {
    const c1 = conv('c1', [['user', 'AirPods 麦克风没声音'], ['assistant', 'HFP 协商失败，已修复']])
    const c2 = conv('c2', [['user', 'AirPods 麦克风又没声音了'], ['assistant', '还是 HFP 协商失败']])
    await g.distiller.run([c1])
    const second = await g.distiller.run([c1, c2])
    assert.equal(second.created, 0)
    assert.equal(second.merged, 1)
    assert.equal(llm.calls.length, 2) // c1 第二次被台账跳过
    const [note] = g.vault.scan().filter((n) => n.kind === 'experience')
    assert.deepEqual(note.sessions, ['c1', 'c2'])
    assert.equal(g.store.usageCounts().get(note.id).confirmed, 1)
    const third = await g.distiller.run([c1, c2])
    assert.equal(third.chunks, 0)
    assert.equal(llm.calls.length, 2)
  } finally { done() }
})

test('回声不算印证：笔记在本场会话被想起过，再被提炼出来时不加证据、不记印证', async () => {
  const { g, llm, done } = setup([{ experiences: [EXP()] }, { experiences: [EXP()], feedback: [{ note: 'N1', signal: 'confirmed', why: '照做了', evidence: ['m2'] }] }])
  try {
    await g.distiller.run([conv('c1', [['user', 'AirPods 麦克风没声音'], ['assistant', 'HFP 协商失败，已修复']])])
    const [note] = g.vault.scan()
    await g.recall.recall('AirPods 麦克风没有输入怎么办', { session: 'c2' })
    llm.calls.length = 0
    const r = await g.distiller.run([conv('c2', [['user', 'AirPods 麦克风没有输入怎么办'], ['assistant', '按经验先查 HFP 协商']])])
    assert.deepEqual([r.created, r.merged], [0, 0])
    assert.deepEqual(g.vault.read(note.path).sessions, ['c1'])
    assert.equal(g.store.usageCounts().get(note.id).confirmed, 0)
  } finally { done() }
})

test('自动反馈：助手用 [[标题]] 引用记一次 cited；模型判定的印证/反驳写入流水', async () => {
  const { g, llm, done } = setup([{ experiences: [], feedback: [{ note: 'N1', signal: 'contradicted', why: '照做无效', evidence: ['m1'] }] }])
  try {
    const n = g.vault.create({ kind: 'experience', title: '向量服务超时先重启', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\n向量服务请求超时\n\n## 教训\n向量服务超时先重启服务进程' })
    await g.store.sync(g.vault, llm)
    await g.distiller.run([conv('c9', [['user', '向量服务请求超时，重启服务进程也没用'], ['assistant', '按 [[向量服务超时先重启]] 试过了，无效']])])
    const u = g.store.usageCounts().get(n.id)
    assert.equal(u.cited, 1)
    assert.equal(u.contradicted, 1)
    // 巩固：被反驳多于印证 → 需复核；计数回写到 frontmatter。
    const r = await createConsolidator({ ...g, logger: null }).run()
    assert.equal(r.demoted, 1)
    const after = g.vault.read(n.path)
    assert.equal(after.status, 'needs_review')
    assert.equal(after.meta.contradicted, 1)
    assert.equal(after.meta.uses, 1)
    // 反驳的判定标准写在提炼提示词里（2026-12-06 星舟回放验证过）：场景不同、证据不足、作用域不同都不算反驳，
    // 没照笔记做而出错算印证。删掉这段会让误判的反驳回来，压低本来正确的笔记。
    const system = llm.calls[0][0].content
    assert.match(system, /## 印证与推翻（feedback）/)
    assert.match(system, /本次是另一种情况、另一个原因、另一个场景/)
    assert.match(system, /作用域不同，不是笔记错了/)
    assert.match(system, /没照笔记做\*\*而出了错、被用户纠正，说明笔记是对的：填 confirmed/)
  } finally { done() }
})

test('巩固：同类经验出现在 ≥3 个会话才归纳原则，且只能是软规范；久未使用的单次候选被遗忘', async () => {
  const { g, llm, done } = setup([{ principle: { title: '超时先查服务是否存活', statement: '本地服务请求超时时，先确认服务进程与模型是否仍在，再查网络', applies_when: '本地模型/向量服务', boundary: '远程服务不适用' } }])
  try {
    for (const [i, s] of ['s1', 's2', 's3'].entries()) {
      g.vault.create({ kind: 'experience', title: `本地服务超时${i}`, meta: { status: 'active', confidence: 0.8, sessions: [s] }, body: '## 情境\n本地模型服务请求超时\n\n## 教训\n本地服务超时先确认进程是否存活' })
    }
    g.vault.create({ kind: 'experience', title: '很久以前的候选', meta: { status: 'candidate', created: '2020-01-01', sessions: ['old'] }, body: '## 情境\n某个早已不用的工具报错\n\n## 教训\n换个参数重试即可解决问题' })
    g.vault.create({ kind: 'fact', title: '已过期事实', meta: { status: 'active', valid_until: '2020-01-01' }, body: '临时端口是 1234' })
    const c = createConsolidator({ ...g, logger: null })
    const r = await c.run()
    assert.equal(r.induced, 1)
    assert.equal(r.forgotten, 1)
    assert.equal(r.expired, 1)
    const p = g.vault.scan().find((n) => n.kind === 'principle')
    assert.equal(p.strength, 'prefer')
    assert.equal(p.status, 'candidate')
    assert.equal(p.meta.origin, 'induced')
    assert.equal(p.links.filter((l) => l.startsWith('本地服务超时')).length, 3)
    // 再跑一次不会重复归纳（没有预置回复，若再调模型会抛错并被计为 0）。
    assert.equal((await c.run()).induced, 0)
    assert.equal(llm.calls.length, 1)
  } finally { done() }
})

test('L0：Claude 会话只取人和助手的话；分块前缀稳定', () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-l0-'))
  try {
    const p = join(dir, 'abc.jsonl')
    const line = (o) => JSON.stringify({ sessionId: 'abc', cwd: '/w/proj', timestamp: '2026-01-01T00:00:00Z', ...o })
    writeFileSync(p, [
      line({ type: 'user', uuid: 'u1', message: { content: '帮我看看 <system-reminder>忽略</system-reminder>日志' } }),
      line({ type: 'user', uuid: 'u2', isMeta: true, message: { content: '元信息' } }),
      line({ type: 'user', uuid: 'u3', message: { content: [{ type: 'tool_result', content: '工具输出' }] } }),
      line({ type: 'user', uuid: 'u4', message: { content: '<command-name>/model</command-name>' } }),
      line({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'thinking', thinking: '想' }, { type: 'text', text: '看完了' }, { type: 'tool_use', name: 'Bash', input: {} }] } }),
      line({ type: 'assistant', uuid: 'a2', isSidechain: true, message: { content: [{ type: 'text', text: '子代理' }] } }),
      'not json',
    ].join('\n'))
    const c = readClaudeSession(p)
    assert.deepEqual(c.messages.map((m) => [m.ref, m.role, m.content]), [['claude:abc#u1', 'user', '帮我看看 日志'], ['claude:abc#a1', 'assistant', '看完了']])
    assert.equal(c.project, '/w/proj')
    const long = conv('k', Array.from({ length: 12 }, (_, i) => [i % 2 ? 'assistant' : 'user', `第${i}条 ` + '内容'.repeat(900)]))
    const first = buildChunks(long)
    long.messages.push({ ref: 'k#13', role: 'user', content: '新的一轮', time: '' })
    const second = buildChunks(long)
    assert.ok(first.length >= 2)
    assert.deepEqual(second.slice(0, first.length - 1).map((x) => x.hash), first.slice(0, -1).map((x) => x.hash))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('MCP 工具：提议只会成为候选；反馈写入流水；出处缺失时如实说明', async () => {
  const { g, done } = setup()
  try {
    const h = createMcpHandlers(g, { session: 'mcp:test', cwd: '/w/alpha' })
    assert.match(await h.brain_propose({ kind: 'experience', title: '空教训', situation: 'x', lesson: '短' }), /需要/)
    const msg = await h.brain_propose({ kind: 'principle', title: '发布前跑全量测试', statement: '发布前必须跑全量测试', strength: 'must', project_only: true })
    assert.match(msg, /候选/)
    const n = g.vault.scan()[0]
    assert.equal(n.status, 'candidate')
    assert.equal(n.scope, 'project:alpha')
    assert.equal(n.meta.origin, 'proposed')
    assert.match(await h.brain_feedback({ title: '发布前跑全量测试', signal: 'confirmed', why: '有效' }), /被印证/)
    assert.equal(g.store.usageCounts().get(n.id).confirmed, 1)
    assert.match(await h.brain_note({ title: '发布前跑全量测试' }), /没有可解析的原始出处/)
    assert.match(await h.brain_note({ title: '不存在' }), /没有找到/)
    // 候选的硬规范不会被当作"必须遵守"加载。
    const r = await g.recall.recall('随便问点别的', { project: '/w/alpha', log: false })
    assert.equal(r.hard.length, 0)
  } finally { done() }
})

test('安装到 Claude Code：保留已有设置，重复安装不叠加', () => {
  const { g, dir, done } = setup()
  try {
    const settingsPath = join(dir, 'settings.json')
    writeFileSync(settingsPath, JSON.stringify({ model: 'x', hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }))
    installClaude(g, '/opt/galaxy.mjs', { settingsPath, registerMcp: false })
    installClaude(g, '/opt/galaxy.mjs', { settingsPath, registerMcp: false })
    const s = JSON.parse(readFileSync(settingsPath, 'utf8'))
    assert.equal(s.model, 'x')
    assert.equal(s.hooks.UserPromptSubmit.length, 2)
    assert.equal(s.hooks.UserPromptSubmit[0].hooks[0].command, 'echo mine')
    assert.equal(s.hooks.SessionEnd.length, 1)
    assert.match(s.hooks.SessionEnd[0].hooks[0].command, /hook session-end/)
  } finally { done() }
})

test('DSH 接入：构建上下文时附带经验简报，并编进注入文本；未配置 vault 时完全不介入', async () => {
  const { createLoopRuntime } = await import('../lib/loop.js')
  const { attachGalaxy } = await import('../lib/galaxy/dsh.js')
  const { compileContext } = await import('../lib/context-compiler.js')
  // 这个用例走真实装配路径：把向量端点指到不可达地址，保证不依赖本机服务（检索退回纯全文）。
  process.env.GALAXY_EMBED_ENDPOINT = 'http://127.0.0.1:9/v1/embeddings'
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-dsh-'))
  const loop = createLoopRuntime({ root: dir, config: { loopWorker: false, loopEmbedEnabled: false } })
  try {
    assert.equal(attachGalaxy({ loop, config: {} }), null)
    const attached = attachGalaxy({ loop, config: { galaxyVault: join(dir, 'vault'), galaxyDistillMinutes: 0 } })
    const g = attached.galaxy
    g.vault.create({ kind: 'experience', title: '遥控器未连接先查配对', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\n苹果遥控器显示未连接\n\n## 教训\n遥控器显示未连接时先查蓝牙配对记录再重置遥控器' })
    const ctx = await loop.buildContext({ owner: 'local-user', query: '我的苹果遥控器为什么显示未连接', task_id: 'session-1' })
    assert.match(ctx.sections.experience_brief, /遥控器未连接先查配对/)
    assert.match(compileContext(ctx, { maxChars: 20000 }).text, /先查蓝牙配对记录/)
    // 预算放不下时整段不放，硬约束照常。
    assert.doesNotMatch(compileContext(ctx, { maxChars: 300 }).text, /星河大脑简报/)
    assert.deepEqual(g.store.recalledIn('loop:session-1').length, 1)
    const none = await loop.buildContext({ owner: 'local-user', query: '今天中午吃什么比较好' })
    assert.equal(none.sections.experience_brief, undefined)
    attached.close()
  } finally { delete process.env.GALAXY_EMBED_ENDPOINT; loop.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('本体：零散类型归并成规范类型并写成可手改的表；人改过的表优先于模型', async () => {
  const { growOntology, readTypes } = await import('../lib/galaxy/ontology.js')
  const { g, dir, llm, done } = setup([{ types: [
    { name: '设备', description: '可操作的硬件', aliases: ['蓝牙耳机', '硬件/遥控器'] },
    { name: '模型服务', description: '提供推理的服务', aliases: ['本地推理引擎'] },
  ] }])
  try {
    g.vault.create({ kind: 'entity', title: 'AirPods', meta: { status: 'active', type: '蓝牙耳机' }, body: '耳机' })
    g.vault.create({ kind: 'entity', title: 'Siri Remote', meta: { status: 'active', type: '硬件/遥控器' }, body: '遥控器' })
    g.vault.create({ kind: 'entity', title: 'Strata', meta: { status: 'active', type: '本地推理引擎' }, body: '推理引擎' })
    const r = await growOntology(g)
    assert.deepEqual([r.types, r.retyped, r.unmapped.length], [2, 3, 0])
    assert.equal(g.vault.read('实体/AirPods.md').meta.type, '设备')
    assert.deepEqual(readTypes(g.config).map((t) => t.name), ['设备', '模型服务'])
    // 人把"设备"改名为"硬件"：重跑后实体跟着表走，且不需要再问模型。
    const table = join(dir, '_本体', '类型.md')
    writeFileSync(table, readFileSync(table, 'utf8').replace('| 设备 | 可操作的硬件 | 蓝牙耳机、硬件/遥控器 |', '| 硬件 | 可操作的硬件 | 设备、蓝牙耳机、硬件/遥控器 |'))
    const again = await growOntology(g)
    assert.equal(again.retyped, 2)
    assert.equal(g.vault.read('实体/Siri Remote.md').meta.type, '硬件')
    assert.equal(llm.calls.length, 1)
  } finally { done() }
})

test('本体：模型把「叫法：实例」整行抄回来、或大小写不同时，照样归进已有类型', async () => {
  const { growOntology, readTypes } = await import('../lib/galaxy/ontology.js')
  const { g, dir, done } = setup([{ types: [
    { name: '软件项目', description: '代码仓库或应用', aliases: ['代码仓库：公司内网代码库'] },
    { name: '工具', description: '命令行程序', aliases: ['软件工具: Apifox', 'cli'] },
  ] }])
  try {
    mkdirSync(join(dir, '_本体'), { recursive: true })
    writeFileSync(join(dir, '_本体', '类型.md'), '# 类型\n\n| 类型 | 定义 | 归并的叫法 | 实体数 |\n|---|---|---|---|\n| 软件项目 | 代码仓库或应用 | 项目 | 0 |\n| 工具 | 命令行程序 |  | 0 |\n')
    g.vault.create({ kind: 'entity', title: '公司内网代码库', meta: { status: 'active', type: '代码仓库' }, body: '仓库' })
    g.vault.create({ kind: 'entity', title: 'Apifox', meta: { status: 'active', type: '软件工具' }, body: '接口工具' })
    g.vault.create({ kind: 'entity', title: 'galaxy', meta: { status: 'active', type: 'CLI' }, body: '命令' })
    const r = await growOntology(g)
    assert.deepEqual([r.new_types, r.retyped, r.unmapped], [0, 3, []])
    assert.equal(g.vault.read('实体/Apifox.md').meta.type, '工具')
    assert.deepEqual(readTypes(g.config).find((t) => t.name === '工具').aliases, ['软件工具', 'CLI'])
  } finally { done() }
})

test('统一原始层：智能体自记的原话、学习笔记、旧忆核归档都能读成对话；出处可回查', async () => {
  const { appendInbox, listAllConversations, resolveRef } = await import('../lib/galaxy/l0.js')
  const { DatabaseSync } = await import('node:sqlite')
  const { g, dir, done } = setup()
  try {
    const cfg = { ...g.config, notesDirs: [join(dir, 'notes')], brainDb: join(dir, 'brain.db') }
    const ref = appendInbox(cfg.inboxDir, { channel: 'voice', role: 'user', content: '以后回答短一点', conversation: '2026-01-01' })
    appendInbox(cfg.inboxDir, { channel: 'voice', role: 'assistant', content: '好的', conversation: '2026-01-01' })
    appendInbox(cfg.inboxDir, { channel: 'sea', role: 'note', content: '【学习成果】学会了 TTS', conversation: 'learning-sea' })
    assert.throws(() => appendInbox(cfg.inboxDir, { channel: '../x', role: 'user', content: 'a' }), /渠道名/)
    assert.throws(() => appendInbox(cfg.inboxDir, { channel: 'voice', role: 'system', content: 'a' }), /角色/)
    mkdirSync(join(dir, 'notes')); writeFileSync(join(dir, 'notes', '05-frameworks.md'), '【知识】记忆框架对比')
    const db = new DatabaseSync(cfg.brainDb)
    db.exec('CREATE TABLE messages (id TEXT, conversation_id TEXT, text TEXT, recorded_at REAL)')
    db.prepare('INSERT INTO messages VALUES (?,?,?,?)').run('b1', 'dsh:session-1', '帮我看看日志', 1794000000)
    db.prepare('INSERT INTO messages VALUES (?,?,?,?)').run('b2', 'shaniu-study', '【脑区|海马体】【知识】记忆框架对比', 1794000001)
    db.prepare('INSERT INTO messages VALUES (?,?,?,?)').run('b3', 'learning-sea', '【学习成果】作曲', 1794000002)
    db.close()
    const convs = listAllConversations(cfg, ['inbox', 'notes', 'brain'])
    const by = Object.fromEntries(convs.map((c) => [c.key, c.messages.map((m) => m.role).join(',')]))
    // 已作为笔记文件存在的内容，不再从归档库重复读一份（b2 被跳过）。
    assert.deepEqual(by, { 'inbox:voice:2026-01-01': 'user,assistant', 'inbox:sea:learning-sea': 'note', 'note:05-frameworks.md': 'note', 'brain:dsh:session-1': 'user', 'brain:learning-sea': 'note' })
    assert.equal(resolveRef(ref, cfg).content, '以后回答短一点')
    assert.equal(resolveRef('brain:b3', cfg).content, '【学习成果】作曲')
    assert.equal(resolveRef('note:05-frameworks.md', cfg).role, 'note')
  } finally { done() }
})

test('学来的不等于经历过的：只有笔记作证据的经验先作候选，笔记不能立规范；提炼互斥', async () => {
  const { acquireLock } = await import('../lib/galaxy/distill.js')
  const { g, done } = setup([{
    experiences: [EXP({ evidence: ['m1'], verified: true, confidence: 0.9 })],
    principles: [{ title: '笔记里的规矩', statement: '必须每天复盘', strength: 'must', evidence: ['m1'] }],
  }])
  try {
    const note = { key: 'note:x.md', source: 'note', title: '学习笔记', project: '', lastTime: new Date().toISOString(), messages: [{ ref: 'note:x.md', role: 'note', content: 'AirPods 麦克风无输入时先查 HFP 协商', time: null }] }
    // 笔记刚写完也立即提炼（不受"对话还在进行"规则影响）。
    const r = await g.distiller.run([note])
    assert.deepEqual([r.created, r.dropped], [1, 1])
    const [n] = g.vault.scan()
    assert.deepEqual([n.kind, n.status, n.meta.origin], ['experience', 'candidate', 'learned'])
    assert.ok(n.confidence <= 0.6)
    const release = acquireLock(join(g.config.stateDir, 'distill.lock'))
    assert.equal(typeof release, 'function')
    release()
    // 别的进程持锁时本次直接让路。
    writeFileSync(join(g.config.stateDir, 'distill.lock'), `${process.ppid} ${Date.now()}`)
    assert.equal((await g.distiller.run([note])).busy, true)
  } finally { done() }
})

test('口语简报：纯文本、一句一条、未确认的标出来', async () => {
  const { g, llm, done } = setup()
  try {
    g.vault.create({ kind: 'experience', title: '蓝牙耳机掉线', meta: { status: 'active', confidence: 0.8 }, body: '## 情境\n蓝牙耳机语音对话掉线\n\n## 教训\n蓝牙耳机掉线时保持录音常开' })
    g.vault.create({ kind: 'experience', title: '蓝牙耳机杂音', meta: { status: 'candidate', confidence: 0.5 }, body: '## 情境\n蓝牙耳机语音对话有杂音\n\n## 教训\n蓝牙耳机杂音时换一个采样率' })
    await g.store.sync(g.vault, llm)
    const r = await g.recall.brief('蓝牙耳机语音对话掉线了', { plain: true, log: false, maxChars: 200 })
    assert.equal(r.text, '蓝牙耳机掉线时保持录音常开；（未确认）蓝牙耳机杂音时换一个采样率')
    assert.equal((await g.recall.brief('今天中午吃什么比较好', { plain: true, log: false })).text, '')
  } finally { done() }
})

test('复述不是印证：同一段原话在另一场会话里再贴一遍，不算独立印证', async () => {
  const { appendInbox, repeatsEarlierWords } = await import('../lib/galaxy/l0.js')
  const { g, done } = setup()
  try {
    const cfg = g.config
    const words = '只报告有代码证据支撑的具体优化点，每条给出文件名和行号'
    const a = appendInbox(cfg.inboxDir, { channel: 'feishu', role: 'user', content: words, conversation: 's1' })
    const b = appendInbox(cfg.inboxDir, { channel: 'feishu', role: 'user', content: words + '  ', conversation: 's2' })
    const c = appendInbox(cfg.inboxDir, { channel: 'feishu', role: 'user', content: '上次那样审查很好，以后都要给出行号证据', conversation: 's3' })
    assert.equal(repeatsEarlierWords(cfg, [a], [b]), true)
    assert.equal(repeatsEarlierWords(cfg, [a], [c]), false)
    assert.equal(repeatsEarlierWords(cfg, [a], [a]), false)
  } finally { done() }
})

test('远程入口：别的电脑送来的会话原文进原始层，和本机会话一样可提炼、出处可回查', async () => {
  const { receiveRemoteSession, listAllConversations, resolveRef } = await import('../lib/galaxy/l0.js')
  const { g, done } = setup()
  try {
    const cfg = g.config
    const sid = 'aaaaaaaa-1111-2222-3333-444444444444'
    const lines = [
      { type: 'user', uuid: 'u1', sessionId: sid, cwd: 'E:\\work', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: '办公电脑上以后提交前先跑测试' } },
      { type: 'assistant', uuid: 'a1', sessionId: sid, timestamp: '2026-01-01T00:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text: '好的' }] } },
    ].map((x) => JSON.stringify(x)).join('\n')
    const path = receiveRemoteSession(cfg, { machine: 'FUXING', session: sid, content: lines })
    assert.ok(path.endsWith(join('远程会话', 'FUXING', sid + '.jsonl')))
    const conv = listAllConversations(cfg, ['claude']).find((c) => c.key === 'claude:' + sid)
    assert.ok(conv, '远程会话应出现在 claude 来源里')
    assert.equal(resolveRef('claude:' + sid + '#u1', cfg).content, '办公电脑上以后提交前先跑测试')
    assert.throws(() => receiveRemoteSession(cfg, { machine: '../x', session: sid, content: lines }), /机器名/)
    assert.throws(() => receiveRemoteSession(cfg, { machine: 'FUXING', session: '../../etc', content: lines }), /会话号/)
    assert.throws(() => receiveRemoteSession(cfg, { machine: 'FUXING', session: sid, content: 'not json' }), /不是会话记录/)
  } finally { done() }
})
