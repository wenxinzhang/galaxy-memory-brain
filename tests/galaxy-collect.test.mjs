import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { collectHost, convertCodex, sessionId } from '../lib/galaxy/collect.js'
import { readClaudeSession } from '../lib/galaxy/l0.js'

const CODEX = [
  JSON.stringify({ type: 'session_meta', timestamp: '2026-11-22T01:00:00Z', payload: { session_id: '01a1ed17-6b5c-7d33-904c-0c3d6743cf34', cwd: '/home/agent/codex-workspace' } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
  JSON.stringify({ type: 'response_item', timestamp: '2026-11-22T01:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<command-name>/model</command-name>' }] } }),
  JSON.stringify({ type: 'response_item', timestamp: '2026-11-22T01:00:02Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '把 agentpm 的端口分布整理一下' }] } }),
  JSON.stringify({ type: 'response_item', timestamp: '2026-11-22T01:00:05Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'portal 18080、admin 18090、backend 走 loopback 19001。' }] } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {} } }),
].join('\n') + '\n'

test('Codex rollout 转成大脑认的 Claude 形状，命令回显和元事件丢掉', () => {
  const { text, messages } = convertCodex(CODEX)
  assert.equal(messages, 2)
  const lines = text.trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(lines.map((l) => l.type), ['user', 'assistant'])
  assert.equal(lines[0].message.content[0].text, '把 agentpm 的端口分布整理一下')
  assert.equal(lines[0].sessionId, '01a1ed17-6b5c-7d33-904c-0c3d6743cf34')
  assert.equal(lines[0].cwd, '/home/agent/codex-workspace')
  assert.ok(!text.includes('/model'))
  assert.ok(!text.includes('token_count'))
})

test('转换结果能被 readClaudeSession 原样读回（真的能进提炼）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-collect-read-'))
  try {
    const proj = join(dir, 'xingzhou')
    mkdirSync(proj, { recursive: true })
    const path = join(proj, 'rollout-demo.jsonl')
    writeFileSync(path, convertCodex(CODEX).text)
    const conv = readClaudeSession(path)
    assert.deepEqual(conv.messages.map((m) => m.role), ['user', 'assistant'])
    assert.match(conv.messages[0].content, /agentpm/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('会话号满足大脑约束：非法字符换掉、长度补齐、不超 80', () => {
  assert.equal(sessionId('rollout-2026-11-17T23-18-17-01a1ed17.jsonl'), 'rollout-2026-11-17T23-18-17-01a1ed17')
  assert.match(sessionId('  ##.jsonl'), /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/)
  assert.ok(sessionId(`${'a'.repeat(200)}.jsonl`).length <= 80)
})

test('采集：已入库的跳过、dry-run 不落盘、apply 落盘且 Codex 转换后入库', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-collect-'))
  try {
    const files = {
      '/home/agent/.codex/sessions/2026/11/22/rollout-a1.jsonl': CODEX,
      '/home/agent/.claude/projects/p/b1.jsonl': '{"type":"user","uuid":"u1","message":{"role":"user","content":[{"type":"text","text":"星舟上跑个测试"}]},"timestamp":"2026-11-22T02:00:00Z"}\n',
    }
    const list = async () => Object.entries(files).map(([path, body]) => ({ path, bytes: body.length, mtime: Date.now() }))
    const pull = async (p) => files[p]
    const base = { alias: 'xingzhou', destDir: dir, list, pull, limit: 5 }

    const dry = await collectHost({ ...base })
    assert.equal(dry.found, 2)
    assert.equal(dry.picked.length, 2)
    assert.equal(dry.saved.length, 0)
    assert.ok(!existsSync(join(dir, 'xingzhou')))

    const run2 = await collectHost({ ...base, apply: true })
    assert.equal(run2.saved.length, 2)
    const codexFile = join(dir, 'xingzhou', 'rollout-a1.jsonl')
    assert.ok(existsSync(codexFile))
    assert.match(readFileSync(codexFile, 'utf8'), /agentpm/)

    const third = await collectHost({ ...base, apply: true })
    assert.equal(third.picked.length, 0)
    assert.equal(third.skipped.filter((s) => s.reason === 'already').length, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
