/**
 * 本体：从真实领域里长出来，而不是预设（旧库的种子是"油井/设备/项目"，与用户的真实领域对不上）。
 *
 * 做法：实体笔记的 type 起初由提炼器自由填写；这里让模型把这些零散叫法归并成少量规范类型，
 * 写成一张人能改的表（_本体/类型.md）。此后：
 *   - 实体笔记的 type 统一成规范类型（只改 frontmatter）；
 *   - 提炼器新建实体时优先从这张表里选类型。
 * 表是真相源：人改了表，下次 `galaxy ontology` 按表重新归并，不会被模型覆盖。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseJsonObject } from './llm.js'

const PROMPT = `下面是一个个人知识库里"实体"的类型叫法及其实例。请把这些叫法归并成 6~12 个规范类型。
要求：类型名用 2~5 个字的中文名词；按"它是什么"来分（如 设备、模型服务、软件项目、工具、智能体、人物、协议标准），不要按话题分；每个原始叫法必须且只能归入一个规范类型。
只输出 JSON：{"types":[{"name":"规范类型","description":"一句话定义","aliases":["原始叫法1","原始叫法2"]}]}`

const tablePath = (config) => join(config.vault, '_本体', '类型.md')

/** 读类型表：| 类型 | 定义 | 归并的叫法 | */
export function readTypes(config) {
  const p = tablePath(config)
  if (!existsSync(p)) return []
  const out = []
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const cells = line.split('|').map((c) => c.trim())
    if (cells.length < 5 || !cells[1] || cells[1] === '类型' || /^:?-+:?$/.test(cells[1])) continue
    out.push({ name: cells[1], description: cells[2], aliases: cells[3].split(/[、,，]/).map((s) => s.trim()).filter(Boolean) })
  }
  return out
}

function writeTypes(config, types, counts) {
  mkdirSync(join(config.vault, '_本体'), { recursive: true })
  const rows = types.map((t) => `| ${t.name} | ${t.description || ''} | ${t.aliases.join('、')} | ${counts.get(t.name) || 0} |`)
  writeFileSync(tablePath(config), `# 类型\n\n这张表是实体类型的真相源，可以直接改：改名、合并、把某个叫法挪到别的类型下。\n改完运行 \`galaxy ontology\`，实体笔记的 type 会按这张表统一。最后一列是当前实体数（自动更新）。\n\n| 类型 | 定义 | 归并的叫法 | 实体数 |\n|---|---|---|---|\n${rows.join('\n')}\n`)
}

export async function growOntology({ vault, store, llm, config }) {
  await store.sync(vault, null)
  const entities = store.allNotes("kind='entity' AND status<>'archived'")
  let types = readTypes(config)
  const known = new Map()
  for (const t of types) for (const a of [t.name, ...t.aliases]) known.set(a, t.name)
  const raw = new Map()
  for (const e of entities) {
    const t = String(e.meta.type || '对象').trim()
    if (!raw.has(t)) raw.set(t, [])
    raw.get(t).push(e.title)
  }
  const unknown = [...raw.keys()].filter((t) => !known.has(t))
  let proposed = 0
  if (unknown.length) {
    const listing = unknown.map((t) => `- ${t}：${raw.get(t).slice(0, 4).join('、')}`).join('\n')
    const existing = types.length ? `\n\n已有规范类型（优先归入它们，确实不合适才新增）：${types.map((t) => `${t.name}（${t.description}）`).join('；')}` : ''
    const obj = parseJsonObject(await llm.chat([{ role: 'system', content: PROMPT }, { role: 'user', content: listing + existing }], { maxTokens: 4000 }))
    for (const t of Array.isArray(obj.types) ? obj.types : []) {
      const name = String(t.name || '').trim()
      if (!name) continue
      const aliases = (Array.isArray(t.aliases) ? t.aliases : []).map(String).filter((a) => unknown.includes(a) && a !== name)
      let target = types.find((x) => x.name === name)
      if (!target) { target = { name, description: String(t.description || '').trim(), aliases: [] }; types.push(target); proposed++ }
      for (const a of aliases) if (!known.has(a)) { target.aliases.push(a); known.set(a, name) }
      known.set(name, name)
    }
  }
  let retyped = 0
  const counts = new Map()
  for (const e of entities) {
    const canon = known.get(String(e.meta.type || '对象').trim())
    if (!canon) continue
    counts.set(canon, (counts.get(canon) || 0) + 1)
    if (e.meta.type !== canon) { vault.updateMeta(e.path, { type: canon }); retyped++ }
  }
  writeTypes(config, types, counts)
  await store.sync(vault, null)
  return { entities: entities.length, types: types.length, new_types: proposed, retyped, unmapped: [...raw.keys()].filter((t) => !known.has(t)) }
}
