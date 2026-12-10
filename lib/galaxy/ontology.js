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
要求：类型名用 2~5 个字的中文名词；按"它是什么"来分（如 设备、模型服务、软件项目、工具、智能体、人物、协议标准），不要按话题分；每个原始叫法必须且只能归入一个规范类型。aliases 里只写原始叫法本身（每行冒号前的部分），不要带后面的实例。
只输出 JSON：{"types":[{"name":"规范类型","description":"一句话定义","aliases":["原始叫法1","原始叫法2"]}]}`

const tableFile = (config, name) => join(config.vault, '_本体', `${name}.md`)
const tablePath = (config) => tableFile(config, '类型')

/** 读一张本体表：| 名称 | 定义 | 别名 | 第四列 |。表不存在返回空数组。 */
function readTable(p) {
  if (!existsSync(p)) return []
  const out = []
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const cells = line.split('|').map((c) => c.trim())
    if (cells.length < 5 || !cells[1] || ['类型', '名称'].includes(cells[1]) || /^:?-+:?$/.test(cells[1])) continue
    out.push({ name: cells[1], description: cells[2], aliases: cells[3].split(/[、,，]/).map((s) => s.trim()).filter(Boolean) })
  }
  return out
}

/** 读类型表：| 类型 | 定义 | 归并的叫法 | 实体数 | */
export function readTypes(config) {
  return readTable(tablePath(config))
}

/**
 * 适用条件词表：经验、原则在什么场景、什么环境下成立。召回按 applies_scene / applies_environment 过滤，
 * 提炼只收表里有的值。表是人维护的真相源，格式同类型表；没有这张表时提炼不填这两个字段。
 */
export const VOCABS = { scene: '场景', environment: '环境' }
export function readVocab(config, name) {
  return readTable(tableFile(config, name))
}

/** 原始叫法 → 规范名（名称或别名，忽略大小写）；对不上返回 null。 */
export function canonicalOf(table, raw) {
  const v = String(raw ?? '').trim().toLowerCase()
  if (!v) return null
  for (const t of table) if ([t.name, ...t.aliases].some((a) => a.toLowerCase() === v)) return t.name
  return null
}

/** 机器名（主机名、别名、IP）→ 环境表里的规范名；对不上返回 null。主机名去掉 .local/.lan 再试一次。 */
export function environmentOf(config, machine) {
  const m = String(machine ?? '').trim()
  if (!m) return null
  const table = readVocab(config, VOCABS.environment)
  return canonicalOf(table, m) || canonicalOf(table, m.replace(/\.(local|lan)$/i, '')) || null
}

/**
 * 这句提问属于哪个场景：先看提问里点名了哪个场景（名称或别名，取最长的命中），
 * 再看工作目录名是不是某个场景的别名。都对不上返回 null，按通用处理。
 */
export function sceneOf(config, { prompt = '', cwd = '' } = {}) {
  const table = readVocab(config, VOCABS.scene)
  if (!table.length) return null
  const text = String(prompt || '').toLowerCase()
  let best = null; let len = 0
  for (const t of table) for (const a of [t.name, ...t.aliases]) {
    const k = a.toLowerCase()
    if (k.length >= 2 && k.length > len && text.includes(k)) { best = t.name; len = k.length }
  }
  if (best) return best
  const dir = String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop()
  return canonicalOf(table, dir)
}

const VOCAB_HINT = {
  场景: '工作场景：一类工作（如 科技树项目开发）。提问里点名了名称或别名、或工作目录名是别名时，召回就按这个场景过滤。',
  环境: '执行环境：智能体**运行在**哪台机器上（如 家里Mac、办公电脑、星舟）。被操作的目标服务器、测试机不算环境，它们是实体。别名里写主机名，召回时按提问那台机器的主机名认出环境。',
}

/** 词表不存在时写一份空模板（只有表头），不覆盖已有的表。返回新建了哪些。 */
export function ensureVocabTables(config) {
  const created = []
  for (const [d, name] of Object.entries(VOCABS)) {
    const p = tableFile(config, name)
    if (existsSync(p)) continue
    mkdirSync(join(config.vault, '_本体'), { recursive: true })
    writeFileSync(p, `# ${name}\n\n${VOCAB_HINT[name]}\n这张表是适用${name}的真相源，可以直接改。提炼器只把表里有的${name}写进笔记的 applies_${d}；表外的叫法记进 _系统/入库记录。\n\n| 名称 | 定义 | 别名 | 备注 |\n|---|---|---|---|\n`)
    created.push(name)
  }
  return created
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
      // 清单每行是「叫法：实例」，模型常把整行原样抄回来；取冒号前的部分，再按忽略大小写对回原始叫法
      const aliases = (Array.isArray(t.aliases) ? t.aliases : [])
        .map((a) => String(a).split(/[：:]/)[0].trim().toLowerCase())
        .map((a) => unknown.find((u) => u.toLowerCase() === a))
        .filter((a) => a && a !== name)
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
  const vocab_created = ensureVocabTables(config)
  await store.sync(vault, null)
  return { entities: entities.length, types: types.length, new_types: proposed, retyped, unmapped: [...raw.keys()].filter((t) => !known.has(t)), vocab_created }
}
