import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadGold } from '../lib/galaxy/eval.js'
import { acceptCandidates, candidatesPath, goldPath, goldSplit, holdoutPath, splitGold } from '../lib/galaxy/gold-mine.js'
import { goldQuestions } from '../lib/galaxy/admission.js'
import { validateContract } from '../lib/galaxy/evo-contract.js'
import { prune } from '../lib/galaxy/evo-metric.js'

function vault(t, items) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-gold-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, '_系统', '评测'), { recursive: true })
  writeFileSync(goldPath(dir), JSON.stringify(items))
  return dir
}

const QS = Array.from({ length: 20 }, (_, i) => ({ q: `第${i}题：某项目的某个配置怎么改`, expect: [['词']] }))

test('splitGold：按哈希把留出题搬走，可重复执行，原文件先备份', (t) => {
  const dir = vault(t, QS)
  const want = QS.filter((x) => goldSplit(x.q) === 'holdout').length
  assert.ok(want > 0 && want < QS.length, '测试数据两边都有题')
  const r = splitGold(dir)
  assert.equal(r.moved, want)
  assert.equal(r.public + r.holdout, QS.length)
  assert.equal(JSON.parse(readFileSync(r.backup, 'utf8')).length, QS.length, '备份是搬之前的全集')
  assert.ok(JSON.parse(readFileSync(goldPath(dir), 'utf8')).every((x) => goldSplit(x.q) === 'public'))
  assert.equal(JSON.parse(readFileSync(holdoutPath(dir), 'utf8')).length, want)
  assert.equal(splitGold(dir).moved, 0, '再跑一次不重复搬')
  const all = loadGold(dir)
  assert.equal(all.length, QS.length)
  assert.equal(all.filter((x) => x.split === 'holdout').length, want)
})

test('splitGold：题目上显式写的 split 优先于哈希', (t) => {
  const pin = QS.find((x) => goldSplit(x.q) === 'holdout')
  const dir = vault(t, [{ ...pin, split: 'public' }])
  assert.equal(splitGold(dir).moved, 0)
})

test('防泄漏与候选并入：留出题也算在内，候选按划分进各自的文件', (t) => {
  const dir = vault(t, QS)
  splitGold(dir)
  const held = JSON.parse(readFileSync(holdoutPath(dir), 'utf8'))[0].q
  assert.ok(goldQuestions(dir).includes(held), '知识正文里出现留出题也要隐去')
  const fresh = Array.from({ length: 10 }, (_, i) => ({ q: `新无关题${i}：今天适合做什么运动`, negative: true, expect: [] }))
  writeFileSync(candidatesPath(dir), JSON.stringify({ items: [...fresh, { q: held, negative: true, expect: [] }] }))
  const r = acceptCandidates(dir)
  assert.equal(r.added, fresh.length, '已在留出集里的题不重复并入')
  for (const x of fresh) {
    const file = goldSplit(x.q) === 'holdout' ? holdoutPath(dir) : goldPath(dir)
    assert.ok(JSON.parse(readFileSync(file, 'utf8')).some((y) => y.q === x.q), `${x.q} 应进 ${file}`)
  }
})

test('契约 hide_from_agent 与 prune', (t) => {
  const base = { software: 'a/b', editable: ['src/**'], test: { cmd: ['npm', 'test'] }, agent: { cmd: ['x', '{prompt}'] } }
  const metric = (snapshot) => ({ cmd: ['m'], checks: [{ key: 'a', better: 'higher' }], snapshot })
  assert.deepEqual(validateContract({ ...base, metric: metric({ env: 'V', hide_from_agent: ['_系统/评测/gold-留出.json'] }) }).metric.snapshot.hide_from_agent, ['_系统/评测/gold-留出.json'])
  assert.throws(() => validateContract({ ...base, metric: metric({ env: 'V', hide_from_agent: ['/abs'] }) }), /相对路径/)
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-prune-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, '_系统', '评测'), { recursive: true })
  writeFileSync(join(dir, '_系统', '评测', 'gold.json'), '[]')
  writeFileSync(join(dir, '_系统', '评测', 'gold-留出.json'), '[]')
  prune(dir, ['_系统/评测/gold-留出.json'])
  assert.ok(existsSync(join(dir, '_系统', '评测', 'gold.json')))
  assert.ok(!existsSync(join(dir, '_系统', '评测', 'gold-留出.json')))
})