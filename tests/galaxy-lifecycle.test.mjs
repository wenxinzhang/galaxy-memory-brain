import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createConsolidator } from '../lib/galaxy/consolidate.js'
import { createNorms } from '../lib/galaxy/norms.js'

function fixture(t, llm = null) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-life-'))
  const g = openGalaxy({ vault: dir, llm }, { logger: null })
  // Deterministic lexical retrieval: no network/model is involved.
  g.recall = null
  t.after(() => { g.close(); rmSync(dir, { recursive: true, force: true }) })
  return g
}
const card = (g, title, meta = {}) => g.vault.create({ kind: 'experience', title,
  meta: { status: 'active', ...meta },
  body: '## 情境\nSSH 连接远端设备\n\n## 教训\nSSH 连接先检查端口再验证身份\n' })

async function recallFor(g) {
  await g.store.sync(g.vault, null)
  const { createRecall } = await import('../lib/galaxy/brief.js')
  return createRecall({ store: g.store, llm: null, config: g.config })
}

test('needs_review knowledge stays distinct and never renders as an active experience', async t => {
  const g = fixture(t)
  const note = card(g, 'SSH 连接需要复核', { status: 'needs_review' })
  assert.equal(note.status, 'needs_review')
  await g.store.sync(g.vault, null)
  const { createRecall } = await import('../lib/galaxy/brief.js')
  const recall = createRecall({ store: g.store, llm: null, config: g.config })
  const result = await recall.brief('SSH 连接远端设备', { log: false })
  assert.match(result.text, /需复核/)
  assert.doesNotMatch(result.text, /## 相关经验/)
  assert.equal((await recall.recall('SSH 连接远端设备', { includeCandidates: false, log: false })).hits.length, 0)
})

test('a reviewed principle with no original evidence cannot bypass review through candidate and old citations', async t => {
  const g = fixture(t)
  const rule = g.vault.create({ kind: 'principle', title: '需复核的归纳原则',
    meta: { status: 'active', origin: 'induced' }, body: '## 原则\nSSH 操作必须核对目标设备' })
  await g.knowledge.transition({ id: rule.id, status: 'needs_review', actor: 'human:owner', reason: 'counterexample' })
  await g.knowledge.transition({ id: rule.id, status: 'candidate', actor: 'human:owner', reason: 'reconsider' })
  for (const session of ['a','b']) g.store.logUsage(rule.id, 'cited', { session, ref: 'citation:' + session })
  createConsolidator(g).adjustStanding()
  assert.equal(g.vault.read(rule.path).status, 'candidate')
  assert.equal(g.vault.read(rule.path).meta.review_required, true)
})

test('standing norms require matching context and exclude explicitly conflicting rules', async t => {
  const g = fixture(t)
  const rule = g.vault.create({ kind: 'principle', title: 'SSH 操作规则', meta: {
    status: 'active', origin: 'manual', audience: 'agent', strength: 'must', verified: true,
    evidence: ['user:rule'], applies_environment: ['windows'] }, body: '## 原则\nSSH 操作先检查现场' })
  await g.store.sync(g.vault, null)
  const norms = createNorms(g)
  assert.deepEqual(norms.compile().included, [])
  assert.deepEqual(norms.compile({ environment: 'macos' }).included, [])
  assert.deepEqual(norms.compile({ environment: 'windows' }).included, [rule.id])
  g.vault.create({ kind: 'principle', title: 'SSH 另一条规则', meta: { status: 'active', origin: 'manual',
    audience: 'agent', strength: 'must', conflicts_with: [rule.id], applies_environment: ['windows'] },
    body: '## 原则\nSSH 操作使用另一种处理顺序' })
  await g.store.sync(g.vault, null)
  assert.deepEqual(norms.compile({ environment: 'windows' }).included, [])
})

test('same-title similar experiences with different procedures are kept separately during distillation', async t => {
  const llm = { embed: async inputs => inputs.map(() => new Float32Array([1, 0])),
    chat: async () => JSON.stringify({ experiences: [{ title: 'SSH 连接做法', situation: 'SSH 连接远端设备',
      lesson: 'SSH 连接改用另一种工具并跳过旧流程', action: 'proposed', outcome: 'unknown',
      verified: false, confidence: 0.9, evidence: ['m1'] }] }) }
  const g = fixture(t, llm)
  const original = card(g, 'SSH 连接做法', { verified: true, evidence: ['execution:old'] })
  await g.store.sync(g.vault, llm)
  const result = await g.distiller.run([{ key: 'new-proposal', source: 'test', title: 'SSH question', project: '',
    lastTime: '2026-11-19T00:00:00Z', messages: [{ role: 'user', content: 'SSH 连接想换一种做法',
      ref: 'proposal#1', time: '2026-11-19T00:00:00Z' }] }])
  assert.equal(result.created, 1)
  assert.equal(result.merged, 0)
  assert.deepEqual(g.vault.read(original.path).evidence, ['execution:old'])
  assert.equal(g.vault.scan().filter(n => n.kind === 'experience').length, 2)
})

test('contradictions require review and mere citations cannot activate an unverified experience', async t => {
  const g = fixture(t)
  const old = card(g, 'SSH 连接反例', { verified: true, evidence: ['execution:old'] })
  const guess = card(g, 'SSH 连接未验证建议', { status: 'candidate', verified: false })
  await g.store.sync(g.vault, null)
  g.store.logUsage(old.id, 'contradicted', { session: 'failure', ref: 'failure:one' })
  for (const session of ['a','b']) g.store.logUsage(guess.id, 'cited', { session, ref: 'citation:' + session })
  const result = createConsolidator(g).adjustStanding()
  assert.equal(result.demoted, 1)
  assert.equal(g.vault.read(old.path).status, 'needs_review')
  assert.equal(g.vault.read(guess.path).status, 'candidate')
  await assert.rejects(g.knowledge.transition({ id: old.id, status: 'active', proof: 'execution:old',
    actor: 'human:owner', reason: 'retry' }), /fresh/)
  await g.knowledge.transition({ id: old.id, status: 'candidate', actor: 'human:owner', reason: 'reconsider' })
  await assert.rejects(g.knowledge.transition({ id: old.id, status: 'active', proof: 'execution:old',
    actor: 'human:owner', reason: 'retry' }), /fresh/)
})

test('explicit replacement retains history and refuses a different environment or unverified target', async t => {
  const g = fixture(t)
  const old = card(g, 'SSH 连接旧经验', { verified: true, evidence: ['execution:old'],
    conflict_group: 'ssh', applies_environment: ['windows'] })
  const mac = card(g, 'SSH 连接其他环境', { verified: true, evidence: ['execution:mac'],
    conflict_group: 'ssh', applies_environment: ['macos'] })
  const next = card(g, 'SSH 连接新经验', { verified: true, evidence: ['execution:next'],
    conflict_group: 'ssh', applies_environment: ['windows'] })
  assert.ok(g.knowledge, 'the lifecycle manager must be available')
  await assert.rejects(g.knowledge.transition({ id: old.id, status: 'superseded', replacement: mac.id,
    reason: 'new method', actor: 'human:owner' }), /context|条件/)
  const after = await g.knowledge.transition({ id: old.id, status: 'superseded', replacement: next.id,
    reason: 'validated replacement', actor: 'human:owner' })
  assert.equal(after.status, 'superseded')
  assert.equal(after.meta.superseded_by, next.id)
  assert.equal(after.body, old.body)
  assert.deepEqual(after.evidence, old.evidence)
  assert.equal(JSON.parse(after.meta.lifecycle_history_json)[0].reason, 'validated replacement')
  const recall = await recallFor(g)
  const result = await recall.recall('SSH 连接远端设备', { environment: 'windows', log: false })
  assert.deepEqual(result.hits.map(h => h.note.id), [next.id])
})

test('explicit conflicting verified claims are flagged even when only one fits the result limit', async t => {
  const g = fixture(t)
  const one = card(g, 'SSH 连接第一种做法', { verified: true, evidence: ['execution:one'] })
  card(g, 'SSH 连接相反做法', { verified: true, evidence: ['execution:two'], conflicts_with: [one.id] })
  const recall = await recallFor(g)
  const result = await recall.brief('SSH 连接远端设备', { k: 1, log: false })
  assert.equal(result.hits[0].selection.conflicts.length, 1)
  assert.match(result.text, /存在未解决冲突/)
  assert.doesNotMatch(result.text, /## 相关经验/)
  assert.match(recall.renderPlain(result), /待核对/)
})

test('same-topic same-context verified methods prefer verification time and ignore later edits', async t => {
  const g = fixture(t)
  const older = card(g, 'SSH 连接旧方法', { verified: true, evidence: ['execution:older'],
    conflict_group: 'ssh', applies_environment: ['windows'], verified_at: '2026-01-01', updated: '2099-01-01' })
  const newer = card(g, 'SSH 连接修订方法', { verified: true, evidence: ['execution:newer'],
    conflict_group: 'ssh', applies_environment: ['windows'], verified_at: '2026-10-01' })
  const recall = await recallFor(g)
  const result = await recall.recall('SSH 连接远端设备', { environment: 'windows', log: false })
  assert.deepEqual(result.hits.map(h => h.note.id), [newer.id, older.id])
  assert.ok(result.hits[0].selection.reasons.includes('latest_applicable_time'))
  assert.equal(result.hits[0].selection.time_source, 'verified_at')
})

test('explicit environments are filtered and verified evidence outranks a newer unverified suggestion', async t => {
  const g = fixture(t)
  const old = card(g, 'SSH 连接验证方法', { verified: true, evidence: ['execution:old'],
    applies_environment: ['windows'], verified_at: '2026-01-01', conflict_group: 'ssh-connect' })
  const fresh = card(g, 'SSH 连接新建议', { status: 'candidate', verified: false,
    applies_environment: ['windows'], observed_at: '2026-11-19', conflict_group: 'ssh-connect' })
  const mac = card(g, 'SSH 连接 Mac 方法', { verified: true, evidence: ['execution:mac'], applies_environment: ['macos'] })
  const otherProject = card(g, 'SSH 连接其他项目方法', { scope: 'project:another-project' })
  const recall = await recallFor(g)
  const result = await recall.recall('SSH 连接远端设备', { environment: 'windows', log: false })
  assert.deepEqual(result.hits.map(h => h.note.id), [old.id, fresh.id])
  assert.ok(result.hits[0].selection.reasons.includes('evidence_verified'))
  assert.ok(result.meta.excluded.some(e => e.id === mac.id && e.reason === 'environment_mismatch'))
  assert.ok(result.meta.excluded.some(e => e.id === otherProject.id && e.reason === 'project_mismatch'))
  const unknown = await recall.brief('SSH 连接远端设备', { log: false })
  assert.match(unknown.text, /场景信息不足/)
})
