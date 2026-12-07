/**
 * 评测基线：每次改动之后看这个分数，而不是凭感觉。
 *
 * 金标集（默认 <vault>/_系统/评测/gold.json，属于个人数据，不进代码仓库）：
 *   [{ "q": "问题", "expect": [["关键词A","同义词A"], ["关键词B"]], "negative": false, "project": "" }]
 *   expect 的每一组里命中任意一个算这一组命中；所有组都命中才算这一题命中。
 *   negative=true 表示"不该想起任何东西"的题，用来量噪声。
 *
 * 三个指标：
 *   注入命中率  —— 送给模型的上下文里有没有答案（新：经验简报；旧：原闭环的注入文本）
 *   注入字数    —— 为这个命中率付出了多少上下文
 *   回答命中率  —— 同一个模型，带简报 vs 不带，回答里有没有答对（--answer 时才跑）
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const covers = (text, expect) => {
  const t = String(text || '').toLowerCase()
  return expect.every((group) => group.some((kw) => t.includes(String(kw).toLowerCase())))
}

/** 旧系统的注入文本：在 loop.db 的**副本**上跑原来的 buildContext + compileContext，不污染线上库。 */
async function legacyContextFn(config) {
  if (!existsSync(config.loopDb)) return null
  const { createLoopRuntime } = await import('../loop.js')
  const { compileContext } = await import('../context-compiler.js')
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-eval-'))
  mkdirSync(join(dir, 'data'), { recursive: true })
  const { DatabaseSync } = await import('node:sqlite')
  const src = new DatabaseSync(config.loopDb, { readOnly: true })
  src.exec(`VACUUM INTO '${join(dir, 'data', 'loop.db').replace(/'/g, "''")}'`)
  src.close()
  const loop = createLoopRuntime({ root: dir, config: { loopWorker: false, loopEmbedEndpoint: config.embedEndpoint, loopEmbedModel: config.embedModel } })
  const project = loop.db.prepare("SELECT project, COUNT(*) AS n FROM loop_memories WHERE project IS NOT NULL GROUP BY project ORDER BY n DESC LIMIT 1").get()?.project || ''
  return {
    async text(q) {
      const ctx = await loop.buildContext({ owner: 'local-user', project, query: q, task: q })
      if (!ctx?.ok) return ''
      const text = compileContext(ctx, { maxChars: 20_000 }).text
      // 只算知识内容，不算固定的包装说明。
      const body = JSON.parse(text.split('\n')[1])
      delete body.interpretation; delete body.compiler_version; delete body.task_background
      const empty = !body.constraints.length && !body.rules.length && !body.untrusted_reference_data.length
      return empty ? '' : JSON.stringify(body)
    },
    close() { loop.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

export async function runEval(g, { goldPath = join(g.config.vault, '_系统', '评测', 'gold.json'), answer = false, legacy = true } = {}) {
  if (!existsSync(goldPath)) throw new Error(`没有金标集：${goldPath}`)
  const gold = JSON.parse(readFileSync(goldPath, 'utf8'))
  await g.store.sync(g.vault, g.llm)
  const old = legacy ? await legacyContextFn(g.config) : null
  const rows = []
  try {
    for (const item of gold) {
      // 和真实提问钩子一致：会话开头已注入常驻规范
      const brief = (await g.recall.brief(item.q, { normsInjected: true, project: item.project || '', log: false })).text
      const row = { q: item.q, negative: !!item.negative, new_chars: brief.length, new_hit: item.negative ? brief.length === 0 : covers(brief, item.expect) }
      if (old) { const t = await old.text(item.q); row.old_chars = t.length; row.old_hit = item.negative ? t.length === 0 : covers(t, item.expect) }
      if (answer && !item.negative) {
        const ask = async (context) => g.llm.chat([
          { role: 'system', content: `你是用户的个人助手。简明直接地回答，不知道就说不知道，不要编造。${context ? `\n\n${context}` : ''}` },
          { role: 'user', content: item.q },
        ], { maxTokens: 2500 })
        try { row.answer_with = covers(await ask(brief), item.expect); row.answer_without = covers(await ask(''), item.expect) } catch (e) { row.answer_error = e.message }
      }
      rows.push(row)
    }
  } finally { old?.close() }
  const pos = rows.filter((r) => !r.negative); const neg = rows.filter((r) => r.negative)
  const rate = (list, key) => list.length ? Number((list.filter((r) => r[key]).length / list.length).toFixed(3)) : null
  const avg = (list, key) => list.length ? Math.round(list.reduce((s, r) => s + (r[key] || 0), 0) / list.length) : null
  const summary = {
    at: new Date().toISOString(), questions: pos.length, negatives: neg.length,
    new: { hit_rate: rate(pos, 'new_hit'), avg_chars: avg(pos, 'new_chars'), quiet_on_negatives: rate(neg, 'new_hit'), noise_chars: avg(neg, 'new_chars') },
    ...(old ? { old: { hit_rate: rate(pos, 'old_hit'), avg_chars: avg(pos, 'old_chars'), quiet_on_negatives: rate(neg, 'old_hit'), noise_chars: avg(neg, 'old_chars') } } : {}),
    ...(answer ? { answer: { with_brain: rate(pos.filter((r) => 'answer_with' in r), 'answer_with'), without_brain: rate(pos.filter((r) => 'answer_without' in r), 'answer_without') } } : {}),
  }
  const outDir = join(g.config.stateDir, 'eval')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, `${summary.at.replace(/[:.]/g, '-')}.json`), JSON.stringify({ summary, rows }, null, 2))
  return { summary, rows }
}
