import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createNorms } from '../lib/galaxy/norms.js'

/** 临时 vault + 假模型，写法同 galaxy-norms.test.mjs。 */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-norms-tier-'))
  const llm = { chat: async () => JSON.stringify({ labels: {} }), embed: async () => { throw new Error('no embed in test') } }
  const g = openGalaxy({ vault: dir, llm }, { logger: { warn() {}, info() {} } })
  const add = (title, meta) => g.vault.create({ kind: 'principle', title, meta: { status: 'active', confidence: 0.8, scope: 'personal', origin: 'manual', strength: 'prefer', audience: 'agent', ...meta }, body: `## 原则\n${title}的具体做法\n\n## 适用\n（未说明）` })
  const sync = () => g.store.sync(g.vault, null)
  return { add, sync, norms: createNorms({ ...g, logger: { warn() {} } }), done: () => { g.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('不传 tier 时不按层过滤，行为和以前一样', async () => {
  const t = await setup()
  try {
    t.add('核心规矩', { tier: 'core' })
    t.add('没标层的规矩', {})
    await t.sync()
    assert.equal(t.norms.compile({ audience: 'agent' }).total, 2)
  } finally { t.done() }
})

test('tier=core 只收标了 core 的原则，没标的和别的层都不进', async () => {
  const t = await setup()
  try {
    t.add('核心规矩', { tier: 'core' })
    t.add('没标层的规矩', {})
    t.add('项目层规矩', { tier: 'project' })
    await t.sync()
    const r = t.norms.compile({ audience: 'agent', tier: 'core' })
    assert.equal(r.total, 1)
    assert.ok(r.text.includes('核心规矩'))
    for (const word of ['没标层的规矩', '项目层规矩']) assert.ok(!r.text.includes(word), `${word} 不该进 core`)
  } finally { t.done() }
})

test('tier 过滤不绕过受众和够格常驻的条件', async () => {
  const t = await setup()
  try {
    t.add('别的受众', { tier: 'core', audience: 'task' })
    t.add('只说过一次', { tier: 'core', origin: 'auto' })
    t.add('合格的核心', { tier: 'core' })
    await t.sync()
    const r = t.norms.compile({ audience: 'agent', tier: 'core' })
    assert.equal(r.total, 1)
    assert.ok(r.text.includes('合格的核心'))
  } finally { t.done() }
})