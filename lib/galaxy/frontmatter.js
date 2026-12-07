/**
 * 极简 YAML frontmatter 读写（零依赖）。
 * 只支持 vault 笔记用到的子集：标量、行内数组 [a, b]、块状字符串列表。
 * 人在 Obsidian 里手改的 frontmatter 只要落在这个子集内就能被原样读回。
 */
const NEEDS_QUOTE = /^[\s\-?:,\[\]{}#&*!|>'"%@`]|: |\s#|[\n\r]|^\s|\s$|^(true|false|null|yes|no|~)$|^[-+]?\d+(\.\d+)?$/i

function parseScalar(raw) {
  const s = raw.trim()
  if (s === '' || s === '~' || s === 'null') return null
  // 嵌套对象：写入时用行内 JSON（YAML 1.2 的流式映射），读回时按 JSON 解析
  if (s.startsWith('{') && s.endsWith('}')) { try { return JSON.parse(s) } catch { /* 不是 JSON 就按字符串读 */ } }
  if (s === 'true') return true
  if (s === 'false') return false
  if (/^[-+]?\d+(\.\d+)?$/.test(s)) return Number(s)
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'")
  return s
}

function splitInline(inner) {
  const out = []
  let cur = ''; let quote = null; let depth = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && quote === '"') { cur += inner[++i] ?? ''; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === '[') depth++
    if (ch === ']') depth--
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (cur.trim()) out.push(cur)
  return out.map(parseScalar)
}

function formatScalar(v) {
  if (v === null || v === undefined) return ''
  if (typeof v === 'boolean' || typeof v === 'number') return String(v)
  if (typeof v === 'object') return JSON.stringify(v)
  const s = String(v)
  return NEEDS_QUOTE.test(s) ? JSON.stringify(s) : s
}

/** @returns {{meta: Record<string, any>, body: string}} */
export function parseNote(raw) {
  const text = String(raw ?? '').replace(/^﻿/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return { meta: {}, body: text }
  const meta = {}
  const pending = new Set()
  let listKey = null
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    const item = /^\s+-\s?(.*)$/.exec(line) || (listKey ? /^-\s?(.*)$/.exec(line) : null)
    if (item && listKey) { meta[listKey].push(parseScalar(item[1])); continue }
    const kv = /^([^\s:#][^:]*):\s*(.*)$/.exec(line)
    if (!kv) continue
    const key = kv[1].trim(); const value = kv[2]
    listKey = null
    if (value.trim() === '') { meta[key] = []; listKey = key; pending.add(key); continue }
    const t = value.trim()
    if (t.startsWith('[') && t.endsWith(']') && !t.startsWith('[[')) meta[key] = splitInline(t.slice(1, -1))
    else meta[key] = parseScalar(value)
  }
  // `key:` 后没有任何条目，其实是空值而不是空列表。
  for (const k of pending) if (Array.isArray(meta[k]) && !meta[k].length) meta[k] = null
  return { meta, body: text.slice(m[0].length) }
}

export function serializeNote(meta, body) {
  const lines = ['---']
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      if (!value.length) { lines.push(`${key}: []`); continue }
      lines.push(`${key}:`)
      for (const v of value) lines.push(`  - ${formatScalar(v)}`)
    } else lines.push(`${key}: ${formatScalar(value)}`.trimEnd())
  }
  lines.push('---', '')
  return lines.join('\n') + String(body ?? '').replace(/^\n+/, '')
}
