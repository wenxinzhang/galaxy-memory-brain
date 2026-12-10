#!/usr/bin/env node
/**
 * Evo 诊断专用（E4，受保护，Bot 不能改）：在当前目录的代码上、用 GALAXY_VAULT 指向的快照副本，
 * 逐题列出简报召回了什么、相似度多少、为什么进了简报。不写使用日志、不调用回答模型。
 * 输出纯文本给 Bot 看，判对错的口径和 tools/evo-metric.mjs 相同。
 */
import { join } from 'node:path'
import { openGalaxy } from '../lib/galaxy/index.js'
import { covers, loadGold } from '../lib/galaxy/eval.js'

const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(3) : '-')
const g = openGalaxy({}, { logger: null })
try {
  // E1：只诊断公开题。留出题不出现在任何给 Bot 看的地方，只在指标闸里算分
  const gold = loadGold(g.config.vault).filter((x) => x.split === 'public')
  if (!gold.length) throw new Error(`没有公开评测题：${join(g.config.vault, '_系统', '评测', 'gold.json')}`)
  await g.store.sync(g.vault, g.llm)
  // 提示词有篇幅上限：没通过的题放最前面、给全明细；通过的题只留一行，截断时先丢它们
  const failed = []; const passed = []
  let pos = 0; let posHit = 0; let neg = 0; let negQuiet = 0
  for (const [i, item] of gold.entries()) {
    const r = await g.recall.brief(item.q, { normsInjected: true, project: item.project || '', log: false })
    const text = r.text || ''
    const ok = item.negative ? text.length === 0 : covers(text, item.expect)
    if (item.negative) { neg++; if (ok) negQuiet++ } else { pos++; if (ok) posHit++ }
    const head = `${i + 1}. ${item.negative ? '[无关题]' : '[正题]'} ${ok ? '✓' : '✗'} ${item.q}`
    if (ok) { passed.push(`- ${head}（简报 ${text.length} 字）`); continue }
    const lines = [`### ${head}`]
    if (!item.negative) lines.push(`期望关键词：${item.expect.map((grp) => grp.join('/')).join(' + ')}`)
    const anchors = r.meta?.anchors || []
    lines.push(`简报 ${text.length} 字；候选 ${r.meta?.candidates ?? '-'} 条；锚点 ${anchors.length} 个：${anchors.slice(0, 5).join('、') || '无（整份简报为空）'}${anchors.length > 5 ? ' 等' : ''}`)
    for (const h of r.hits || []) {
      const tags = [h.anchor && '锚点', h.lexicalLead && '字面领先', h.actionFit && '适用条件', h.named && '被点名'].filter(Boolean).join(' ')
      lines.push(`- ${h.note.title}（${h.note.kind}）sim=${num(h.sim)} cov=${num(h.coverage)} score=${num(h.score)} via=${(h.via || []).join('+')}${tags ? ` ${tags}` : ''}`)
    }
    for (const n of r.hard || []) lines.push(`- [硬规范] ${n.title}`)
    failed.push(lines.join('\n'))
  }
  console.log([`公开题：正题命中 ${posHit}/${pos}，无关题安静 ${negQuiet}/${neg}（另有留出题只在指标闸里判，不在此列）`, '',
    `## 没通过的题（${failed.length}）`, '', failed.join('\n\n') || '（无）', '',
    `## 已通过的题（${passed.length}）`, ...passed].join('\n'))
} finally {
  g.close()
}