// 2026-12-06：两道评测题退步的两个原因
//  1. 简报先列 12 条硬规范，占掉大半篇幅；会话开头已由常驻规范注入过，这里是重复
//  2. 用户亲口说的原则（stated）不算「有证据」，排在模型提炼的经验后面
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { evaluateKnowledge, selectionText } from '../lib/galaxy/lifecycle.js'

test('用户亲口说的原则与核实过的经验同一证据级，但不冒充「有验证记录」', () => {
  const stated = { status: 'active', meta: { origin: 'stated' } }
  const verified = { status: 'active', meta: { verified: true, evidence: ['m1'] } }
  const legacy = { status: 'active', meta: { origin: 'legacy' } }
  const s = evaluateKnowledge(stated)
  assert.equal(s.evidence, evaluateKnowledge(verified).evidence, '证据级相同')
  assert.equal(evaluateKnowledge(legacy).evidence, 0, '旧库导入不提级')
  assert.ok(!selectionText(s).includes('有验证记录'), '标签不冒充')
  assert.ok(selectionText(evaluateKnowledge(verified)).includes('有验证记录'))
})

test('常驻规范已注入时，简报只留与提问相关的硬规范，篇幅让给相关经验', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-budget-'))
  const cfg = { vault: dir, loopDb: join(dir, 'x.db'), claudeProjects: join(dir, 'x') }
  const g = openGalaxy(cfg, { logger: null })
  try {
    // 12 条与提问无关的人工硬规范（每条约 200 字），加 1 张相关经验
    const filler = '这一条和问题无关的规矩写得很长，'.repeat(12)
    for (let i = 0; i < 12; i++) {
      const meta = { id: `pri-${String(i).padStart(2, '0')}`, status: 'active', strength: 'must', origin: 'manual' }
      const body = `## 原则\n规范${i}：${filler}`
      g.vault.create({ kind: 'principle', title: `无关规范${i}`, meta, body })
    }
    const exp = { status: 'active', confidence: 0.9, verified: true, evidence: ['m1'] }
    const eb = '## 情境\n插件管理接口传大写布尔值报错\n\n## 教训\n布尔参数必须写成小写 true'
    g.vault.create({ kind: 'experience', title: '插件布尔参数需小写', meta: exp, body: eb })
    await g.store.sync(g.vault, null)
    const q = '插件接口传大写布尔值报错'
    // 预算故意设小：12 条无关硬规范就能占满
    const opts = { log: false, maxChars: 1200 }
    const plain = (await g.recall.brief(q, opts)).text
    const hooked = (await g.recall.brief(q, { ...opts, normsInjected: true })).text
    assert.ok(hooked.includes('小写'), '常驻规范已注入时，答案经验要放得进简报')
    assert.ok(!hooked.includes('无关规范'), '无关硬规范不再重复')
    assert.ok(plain.includes('无关规范'), '未注入常驻规范的入口照旧列出硬规范')
  } finally { g.close(); rmSync(dir, { recursive: true, force: true }) }
})