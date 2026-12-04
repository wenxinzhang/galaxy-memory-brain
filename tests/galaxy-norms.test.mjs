import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createNorms } from '../lib/galaxy/norms.js'

/** 临时 vault + 假模型；向量服务不可用时索引照常建立。 */
async function setup(labels = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-norms-'))
  const calls = []
  const llm = {
    chat: async (messages) => { calls.push(messages); return JSON.stringify({ labels }) },
    embed: async () => { throw new Error('no embed in test') },
  }
  const g = openGalaxy({ vault: dir, llm }, { logger: { warn() {}, info() {} } })
  const add = (title, meta, body) => g.vault.create({ kind: 'principle', title, meta: { status: 'active', confidence: 0.8, scope: 'personal', origin: 'manual', strength: 'prefer', ...meta }, body: body || `## 原则\n${title}的具体做法\n\n## 适用\n（未说明）` })
  const sync = () => g.store.sync(g.vault, null)
  return { g, add, sync, calls, norms: createNorms({ ...g, logger: { warn() {} } }), done: () => { g.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('只有受众匹配、已生效的原则进规范；硬规范排在前面', async () => {
  const t = await setup()
  try {
    t.add('先确认再动手', { audience: 'agent' })
    t.add('不自动提交', { audience: 'agent', strength: 'must_not' })
    t.add('录音阈值一秒半', { audience: 'voice' })
    t.add('退出登录回对话页', { audience: 'product', strength: 'must' })
    t.add('这次只读三个文件', { audience: 'task', strength: 'must_not' })
    t.add('还没标受众', {})
    t.add('候选不算数', { audience: 'agent', status: 'candidate' })
    await t.sync()
    const r = t.norms.compile({ audience: 'agent' })
    assert.equal(r.total, 2)
    assert.match(r.text, /## 必须 \/ 禁止\n- 【禁止】不自动提交/)
    assert.match(r.text, /## 做事方式\n- 先确认再动手/)
    for (const word of ['录音阈值', '退出登录', '只读三个文件', '还没标受众', '候选不算数']) assert.ok(!r.text.includes(word), `${word} 不该进 agent 规范`)
    assert.match(t.norms.compile({ audience: 'voice' }).text, /录音阈值一秒半/)
  } finally { t.done() }
})

test('没有可用规范时返回空串，不为注入而注入', async () => {
  const t = await setup()
  try {
    t.add('退出登录回对话页', { audience: 'product' })
    await t.sync()
    assert.deepEqual(t.norms.compile({ audience: 'agent' }), { text: '', included: [], dropped: [], total: 0 })
  } finally { t.done() }
})

test('被反驳多于印证的原则不进规范；项目范围不匹配的不进', async () => {
  const t = await setup()
  try {
    const bad = t.add('过时的做法', { audience: 'agent' })
    t.add('只在甲项目成立', { audience: 'agent', scope: 'project:/work/alpha' })
    t.add('通用做法', { audience: 'agent' })
    await t.sync()
    t.g.store.logUsage(bad.id, 'contradicted', { session: 's1', ref: 'x' })
    const personal = t.norms.compile({ audience: 'agent' })
    assert.ok(!personal.text.includes('过时的做法'))
    assert.ok(!personal.text.includes('只在甲项目成立'))
    assert.ok(personal.text.includes('通用做法'))
    assert.ok(t.norms.compile({ audience: 'agent', project: '/work/alpha' }).text.includes('只在甲项目成立'))
  } finally { t.done() }
})

test('只说过一次的原则不常驻；在别的会话里被印证后才进规范', async () => {
  const t = await setup()
  try {
    const once = t.add('只在一次任务里说过', { audience: 'agent', origin: 'stated', strength: 'must' })
    t.add('旧规范库迁来的', { audience: 'agent', origin: 'legacy' })
    t.add('人钉住的', { audience: 'agent', origin: 'stated', pinned: true })
    await t.sync()
    const before = t.norms.compile({ audience: 'agent' })
    assert.ok(!before.text.includes('只在一次任务里说过'))
    assert.ok(before.text.includes('旧规范库迁来的') && before.text.includes('人钉住的'))
    t.g.store.logUsage(once.id, 'confirmed', { session: 's2', ref: 'x' })
    assert.ok(t.norms.compile({ audience: 'agent' }).text.includes('只在一次任务里说过'))
  } finally { t.done() }
})

test('超出字数预算时按地位取舍并如实说明省略了几条', async () => {
  const t = await setup()
  try {
    for (let i = 0; i < 30; i++) t.add(`普通规范第${String(i).padStart(2, '0')}条`, { audience: 'agent' })
    t.add('最要紧的硬规矩', { audience: 'agent', strength: 'must' })
    await t.sync()
    const r = t.norms.compile({ audience: 'agent', maxChars: 600 })
    assert.ok(r.text.length <= 660, `实际 ${r.text.length} 字`)
    assert.ok(r.text.includes('最要紧的硬规矩'))
    assert.ok(r.dropped.length > 0 && r.included.length + r.dropped.length === 31)
    assert.match(r.text, new RegExp(`另有 ${r.dropped.length} 条因篇幅未列出`))
  } finally { t.done() }
})

test('分组写在 norm_group 时按组展示', async () => {
  const t = await setup()
  try {
    t.add('读之前不宣布结论', { audience: 'agent', norm_group: '取证与断言' })
    t.add('问过不等于拿到授权', { audience: 'agent', norm_group: '确认与授权' })
    await t.sync()
    const r = t.norms.compile({ audience: 'agent' })
    assert.match(r.text, /## 取证与断言\n- 读之前不宣布结论/)
    assert.match(r.text, /## 确认与授权\n- 问过不等于拿到授权/)
  } finally { t.done() }
})

test('classify 只给没标受众的生效原则补标，模型给出非法标签时不写', async () => {
  const t = await setup({ 1: 'agent', 2: 'banana' })
  try {
    const a = t.add('甲原则', {})
    const b = t.add('乙原则', {})
    t.add('已标过', { audience: 'voice' })
    t.add('人锁定的', { locked: true })
    await t.sync()
    const r = await t.norms.classify()
    assert.equal(r.pending, 2)
    assert.equal(r.labeled, 1)
    assert.equal(r.failed, 1)
    assert.equal(t.calls.length, 1)
    const labels = [t.g.vault.read(a.path).meta.audience, t.g.vault.read(b.path).meta.audience]
    assert.deepEqual(labels.filter(Boolean), ['agent'])
  } finally { t.done() }
})

test('Codex session refresh writes a server receipt without changing the CLI output', async () => {
  const t = await setup()
  try {
    t.add('Norm audit fixture', { audience: 'agent' })
    const session = '12345678-1234-4321-8123-123456789abc'
    const cli = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))
    const args = [cli, 'norms', '--audience', 'agent']
    const options = { encoding: 'utf8', env: { ...process.env, GALAXY_VAULT: t.g.config.vault } }
    const expected = execFileSync(process.execPath, args, options)
    const auditFile = join(t.g.config.stateDir, 'logs', 'norms-refresh.jsonl')
    assert.equal(existsSync(auditFile), false)
    const output = execFileSync(process.execPath, [...args, '--refresh-session', session], options)
    assert.equal(output, expected)
    assert.match(output, /Norm audit fixture/)
    assert.ok(existsSync(auditFile), 'refresh must leave a server receipt')
    const records = readFileSync(auditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.deepEqual(records.map(row => row.status), ['received', 'completed'])
    assert.ok(records[0].request_id)
    for (const row of records) {
      assert.equal(row.request_id, records[0].request_id)
      assert.equal(row.session_id, session)
      assert.equal(row.audience, 'agent')
      assert.equal(row.event, 'codex_norms_refresh')
    }
    assert.equal(records[1].chars, output.length)
  } finally { t.done() }
})
