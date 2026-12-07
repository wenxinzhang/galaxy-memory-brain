// 2026-12-05：每个会话结束都起一个整理进程，并发时同一簇经验被归纳出 24 份相同原则。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createConsolidator } from '../lib/galaxy/consolidate.js'

// 慢模型：每次归纳都要等 50ms，两个整理同时进入模型调用
const reply = { principle: { title: '超时先查服务', statement: '本地服务超时先确认进程还在' } }
function slowLlm() {
  const calls = []
  return {
    calls,
    async chat() { calls.push(1); await new Promise((r) => setTimeout(r, 50)); return JSON.stringify(reply) },
    async embed(texts) { return texts.map(() => new Float32Array([1, 0, 0])) },
  }
}

test('两个整理并发跑同一簇经验，只归纳出一条原则', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-race-'))
  const llm = slowLlm()
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  try {
    for (const [i, s] of ['s1', 's2', 's3'].entries()) {
      const body = '## 情境\n本地模型服务请求超时\n\n## 教训\n本地服务超时先确认进程是否存活'
      g.vault.create({ kind: 'experience', title: `本地服务超时${i}`, meta: { status: 'active', confidence: 0.8, sessions: [s] }, body })
    }
    const a = createConsolidator({ ...g, logger: null })
    const b = createConsolidator({ ...g, logger: null })
    const [ra, rb] = await Promise.all([a.run(), b.run()])
    const induced = g.vault.scan().filter((n) => n.kind === 'principle' && n.meta.origin === 'induced')
    assert.equal(induced.length, 1, JSON.stringify({ ra, rb }))
  } finally { g.close?.(); rmSync(dir, { recursive: true, force: true }) }
})