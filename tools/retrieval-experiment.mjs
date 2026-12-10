#!/usr/bin/env node
/**
 * 检索实验（第 2 批）：同一份金标集，在不同的 retrieval 开关下各跑一遍，比较命中率与无关题安静度。
 *
 * - 每个变体用自己的临时 stateDir（index.db 从 vault 重建、state.db 是真实库的只读快照副本），绝不碰正在用的索引。
 * - 金标集按题目哈希分成两半：调参看 A 半，B 半留出不看，只在最后用来确认没有对 A 过拟合。
 * 用法：node tools/retrieval-experiment.mjs [变体名…]    结果写到 scratch/retrieval-experiment.json
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openGalaxy } from '../lib/galaxy/index.js'
import { loadGold } from '../lib/galaxy/eval.js'

const VARIANTS = {
  base: {},
  fields: { fieldWeights: true },
  cjk: { cjkSingle: true },
  camel: { camel: true },
  prefix: { queryPrefix: '为这个句子生成表示以用于检索相关文章：' },
  hub05: { hubPenalty: 0.5 },
  hub10: { hubPenalty: 1.0 },
  uncited: { uncitedPenalty: 0.5 },
  all: { fieldWeights: true, camel: true, queryPrefix: '为这个句子生成表示以用于检索相关文章：', hubPenalty: 0.5, uncitedPenalty: 0.5 },
}

const probe = openGalaxy({}, { logger: null })
const vault = probe.config.vault
const goldAll = loadGold(vault) // 公开 + 留出两份都要（A/B 半仍按下面的哈希另分）
probe.close()
const half = (q) => (createHash('sha256').update(q).digest()[0] % 2 ? 'B' : 'A')

const covers = (text, expect) => (expect || []).every((group) => group.some((w) => text.toLowerCase().includes(String(w).toLowerCase())))

async function run(name, retrieval) {
  const state = mkdtempSync(join(tmpdir(), `galaxy-exp-${name}-`))
  try {
    // state.db 只读快照：使用流水（召回/引用）要真实，才能测 R6；用 VACUUM INTO 得一致副本
    const live = new DatabaseSync(join(vault, '.galaxy', 'state.db'), { readOnly: true })
    live.exec(`VACUUM INTO '${join(state, 'state.db').replace(/'/g, "''")}'`); live.close()
    // 向量直接沿用正在用的（同一个嵌入模型），省掉几千条重新嵌入；全文索引按变体重建
    const liveIdx = join(vault, '.galaxy', 'index.db')
    const idx = new DatabaseSync(liveIdx, { readOnly: true }); idx.exec(`VACUUM INTO '${join(state, 'index.db').replace(/'/g, "''")}'`); idx.close()
    const g = openGalaxy({ stateDir: state, retrieval }, { logger: null })
    try {
      await g.store.sync(g.vault, null)
      if (retrieval.hubPenalty) await g.store.ensureHubProbes(g.llm)
      const rows = []
      for (const item of goldAll) {
        const b = await g.recall.brief(item.q, { project: item.project || '', log: false })
        rows.push({ q: item.q, half: half(item.q), negative: !!item.negative, chars: b.text.length, hit: item.negative ? b.text.length === 0 : covers(b.text, item.expect) })
      }
      const sum = (h) => {
        const pos = rows.filter((r) => !r.negative && (!h || r.half === h)); const neg = rows.filter((r) => r.negative && (!h || r.half === h))
        const rate = (l) => (l.length ? Number((l.filter((r) => r.hit).length / l.length).toFixed(3)) : null)
        return { pos: pos.length, neg: neg.length, hit_rate: rate(pos), quiet: rate(neg), avg_chars: pos.length ? Math.round(pos.reduce((a, r) => a + r.chars, 0) / pos.length) : null }
      }
      return { name, retrieval, all: sum(), A: sum('A'), B: sum('B'), misses: rows.filter((r) => !r.hit).map((r) => `${r.negative ? '负' : '正'}:${r.q.slice(0, 24)}`) }
    } finally { g.close() }
  } finally { rmSync(state, { recursive: true, force: true }) }
}

const pick = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(VARIANTS)
const results = []
for (const name of pick) {
  if (!VARIANTS[name]) { console.error(`没有这个变体：${name}`); continue }
  const r = await run(name, VARIANTS[name]); results.push(r)
  console.log(`${name.padEnd(8)} 全部 命中 ${r.all.hit_rate} 安静 ${r.all.quiet} 字数 ${r.all.avg_chars} ｜ A 命中 ${r.A.hit_rate} 安静 ${r.A.quiet} ｜ B 命中 ${r.B.hit_rate} 安静 ${r.B.quiet}`)
}
if (!existsSync('scratch')) mkdirSync('scratch')
writeFileSync('scratch/retrieval-experiment.json', JSON.stringify(results, null, 2))

