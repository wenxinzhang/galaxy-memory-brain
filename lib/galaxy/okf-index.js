/**
 * 变更日志与根索引（借鉴 OKF v0.3 §8–§9 的 index.md / log.md，以及 knowledge-compiler 的渐进式披露）。
 *
 *   _系统/log.md     按日期分节，最新在上；每轮提炼、清洗、勘误、整理追加一行，人能看到每天改了什么
 *   _系统/index.md   根索引：按类型分组，每条一行「标题 — 一句话说明」，只列生效的卡；
 *                    给智能体主动拉取时用（brain_index），也给人在 Obsidian 里浏览
 * 两个文件都在 `_系统/` 下，不进知识索引，也不会被当成知识召回。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const GROUPS = [['principle', '原则'], ['procedure', '流程'], ['decision', '决策'], ['experience', '经验'], ['entity', '实体']]

/** 追加一行变更记录。entry: { source, summary }，summary 为空或全是 0 时不写。 */
export function appendLog(vaultDir, { source, summary }, { now = new Date() } = {}) {
  if (!summary || (typeof summary === 'object' && !Object.values(summary).some((v) => (typeof v === 'number' ? v : v && v.length)))) return false
  const dir = join(vaultDir, '_系统'); mkdirSync(dir, { recursive: true })
  const file = join(dir, 'log.md')
  const date = now.toISOString().slice(0, 10); const time = now.toISOString().slice(11, 16)
  const text = typeof summary === 'string' ? summary : Object.entries(summary).filter(([, v]) => (typeof v === 'number' ? v : v && v.length)).map(([k, v]) => `${k} ${Array.isArray(v) ? v.length : v}`).join('，')
  const line = `- ${time} ${source}：${text}`
  let body = existsSync(file) ? readFileSync(file, 'utf8') : '# 星河大脑变更日志\n\n最新在上。每轮提炼、清洗、勘误、整理各记一行。\n'
  const head = `## ${date}`
  if (body.includes(`\n${head}\n`)) body = body.replace(`\n${head}\n`, `\n${head}\n${line}\n`)
  else body = body.replace(/(\n## |\s*$)/, `\n${head}\n${line}\n$1`)
  writeFileSync(file, body.replace(/\n{3,}/g, '\n\n'))
  return true
}

const oneLine = (n) => String(n.meta.description || n.sections?.['教训'] || n.sections?.['原则'] || n.sections?.['决定'] || n.sections?._lead || '')
  .replace(/\s+/g, ' ').replace(/\[\[([^\]|]+)(\|[^\]]*)?\]\]/g, '$1').trim().slice(0, 60)

/** 生成根索引。只列生效（active）的卡；每组最多 perGroup 条，按被引用/印证次数排序。 */
export function writeIndex(g, { perGroup = 200 } = {}) {
  const usage = g.store.usageCounts()
  const score = (n) => { const u = usage.get(n.id) || {}; return (u.cited || 0) * 2 + (u.confirmed || 0) }
  const L = ['# 星河大脑 · 根索引', '', '按类型分组，每条一行。先看这里，再按需打开具体的卡（智能体用 brain_index / brain_note）。', '']
  let total = 0
  for (const [kind, label] of GROUPS) {
    const rows = g.store.allNotes("kind=? AND status='active'", kind).sort((a, b) => score(b) - score(a) || a.title.localeCompare(b.title))
    if (!rows.length) continue
    L.push(`## ${label}（${rows.length}）`)
    for (const n of rows.slice(0, perGroup)) L.push(`- [[${n.title}]]${oneLine(n) ? ` — ${oneLine(n)}` : ''}`)
    if (rows.length > perGroup) L.push(`- …另有 ${rows.length - perGroup} 条，用 brain_index 按关键词查`)
    L.push(''); total += rows.length
  }
  const dir = join(g.config.vault, '_系统'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.md'), L.join('\n'))
  return { total, path: '_系统/index.md' }
}

/** 给智能体的轻量目录：关键词过滤后的一行摘要列表（不含正文）。 */
export function listIndex(g, { query = '', kind = '', limit = 50, filter = null } = {}) {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean)
  const rows = g.store.allNotes("status='active' AND kind IN ('principle','procedure','decision','experience','entity')")
    .filter((n) => !filter || filter(n))
    .filter((n) => !kind || n.kind === kind)
    .filter((n) => !words.length || words.every((w) => `${n.title} ${oneLine(n)}`.toLowerCase().includes(w)))
  return { total: rows.length, items: rows.slice(0, limit).map((n) => ({ id: n.id, kind: n.kind, title: n.title, summary: oneLine(n) })) }
}
