import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addVerification, stampGenerated, trustTier } from '../lib/galaxy/trust.js'

test('信任分级：旧卡 verified:true 算机器确认；人工核对算人工审核；内容改写后旧核对失效', () => {
  assert.equal(trustTier({ verified: true }), 'machine', '旧卡兼容')
  assert.equal(trustTier({ verified: false }), 'none')
  const a = stampGenerated({ verified: true, evidence: ['c#m1'] }, { by: 'model:claude-sonnet-5-5', at: '2026-12-05T01:00:00Z' })
  assert.equal(a.generated.by, 'model:claude-sonnet-5-5')
  assert.equal(trustTier(a), 'machine', '提炼时已验证 → 记一次机器核对')
  const b = addVerification(a, { by: 'human:owner', at: '2026-12-05T02:00:00Z' })
  assert.equal(trustTier(b), 'human')
  const rewritten = { ...b, generated: { by: 'model:x', at: '2026-12-06T00:00:00Z' } }
  assert.equal(trustTier(rewritten), 'none', '改写之后，之前的人工和机器核对都不算当前的')
  assert.throws(() => addVerification(a, { by: 'owner' }), /human:/)
  assert.equal(trustTier(stampGenerated({ verified: false }, { by: 'model:x' })), 'none', '未验证的新卡不自动加核对')
})

test('前言读写：嵌套对象与对象列表往返一致（之前会被写成 [object Object]）', async () => {
  const { parseNote, serializeNote } = await import('../lib/galaxy/frontmatter.js')
  const meta = { generated: { by: 'model:x', at: '2026-12-05T01:00:00Z' }, verifications: [{ by: 'human:a', at: '2026-12-05T02:00:00Z' }], relations: { restates: ['A'] }, title: '{像对象的字符串}' }
  assert.deepEqual(parseNote(serializeNote(meta, 'b')).meta, meta)
  assert.doesNotMatch(serializeNote(meta, 'b'), /object Object/)
})
