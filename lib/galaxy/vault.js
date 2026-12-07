/**
 * L1 黑曜石层：vault 里的 Markdown 就是真相源。
 *
 * 约定：
 * - 一篇笔记 = 一个 .md 文件，文件名就是标题，也是 [[wikilink]] 的目标。
 * - 机器只做三件事：新建笔记、改 frontmatter、追加证据。**绝不重写人写过的正文。**
 * - 以 `_` 或 `.` 开头的目录不参与知识索引（模板、系统说明、索引库）。
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { parseNote, serializeNote } from './frontmatter.js'

export const KINDS = {
  experience: { dir: '经验', label: '经验', prefix: 'exp' },
  principle: { dir: '原则', label: '原则', prefix: 'pri' },
  decision: { dir: '决策', label: '决策', prefix: 'dec' },
  entity: { dir: '实体', label: '实体', prefix: 'ent' },
  fact: { dir: '事实', label: '事实', prefix: 'fct' },
  procedure: { dir: '流程', label: '流程', prefix: 'sop' },
  lifecycle: { dir: '流程', label: '生命周期', prefix: 'lc' },
  phase: { dir: '流程', label: '阶段', prefix: 'ph' },
  cube: { dir: '流程', label: '知识点', prefix: 'cube' },
  view: { dir: '流程', label: '视图', prefix: 'view' },
  vocab: { dir: '流程', label: '词表', prefix: 'voc' },
}
/** 大脑类型 → OKF type（OKF 不集中登记 type 取值，消费者必须接受未知值） */
export const OKF_TYPE = { experience: 'Experience', principle: 'Principle', decision: 'Decision', entity: 'Entity', fact: 'Fact', procedure: 'Playbook', lifecycle: 'Lifecycle', phase: 'Phase', cube: 'Knowledge Table', view: 'View', vocab: 'Glossary' }
export const STATUSES = ['candidate', 'active', 'needs_review', 'superseded', 'archived']
export const STRENGTHS = ['must', 'must_not', 'prefer']
// 同一目录多种类型时，取先登记的（流程/ 默认是 procedure；lifecycle、phase 要在 frontmatter 写明 kind）
const DIR_TO_KIND = Object.fromEntries(Object.entries(KINDS).reverse().map(([k, v]) => [v.dir, k]))

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
export const today = () => new Date().toISOString().slice(0, 10)
export const newId = (kind) => `${KINDS[kind]?.prefix || 'note'}-${today().replace(/-/g, '')}-${randomBytes(3).toString('hex')}`

/** 文件名安全的标题：去掉 Obsidian/文件系统不允许的字符，限长。 */
export function safeTitle(title) {
  const s = String(title || '').replace(/[\\/:*?"<>|#^\[\]]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '')
  return [...s].slice(0, 48).join('').trim() || '未命名'
}

export function extractLinks(text) {
  const out = new Set()
  for (const m of String(text || '').matchAll(/\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g)) out.add(m[1].trim())
  return [...out]
}

/** 把 `## 小节` 切成 {小节名: 内容}；标题前的文字放在 `_lead`。 */
export function parseSections(body) {
  const out = {}
  let key = '_lead'
  for (const line of String(body || '').split(/\r?\n/)) {
    const h = /^##\s+(.+?)\s*$/.exec(line)
    if (h) { key = h[1]; out[key] = out[key] || ''; continue }
    if (/^#\s+/.test(line) && key === '_lead') continue
    out[key] = (out[key] || '') + line + '\n'
  }
  for (const k of Object.keys(out)) out[k] = out[k].trim()
  return out
}

const asList = (v) => Array.isArray(v) ? v.filter((x) => x !== null && x !== '') : v == null || v === '' ? [] : [v]

function atomicWrite(path, content) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmp, content)
  renameSync(tmp, path)
}

export function openVault(dir) {
  const abs = (rel) => join(dir, rel)

  function init() {
    for (const k of Object.values(KINDS)) mkdirSync(join(dir, k.dir), { recursive: true })
    mkdirSync(join(dir, '_本体'), { recursive: true })
    mkdirSync(join(dir, '.galaxy'), { recursive: true })
  }

  function loadFile(path) {
    const raw = readFileSync(path, 'utf8')
    const { meta, body } = parseNote(raw)
    const rel = relative(dir, path).split(sep).join('/')
    const top = rel.split('/')[0]
    const kind = KINDS[meta.kind] ? meta.kind : DIR_TO_KIND[top] || 'fact'
    const title = basename(path, '.md')
    const st = statSync(path)
    return {
      path: rel, title, kind, meta, body, hash: sha(raw), mtime: st.mtimeMs,
      // 人手新建、没写 id 的笔记也要有稳定身份：用路径派生。
      id: meta.id ? String(meta.id) : `path-${sha(rel).slice(0, 12)}`,
      status: STATUSES.includes(meta.status) ? meta.status : 'active',
      strength: STRENGTHS.includes(meta.strength) ? meta.strength : null,
      scope: meta.scope ? String(meta.scope) : 'personal',
      confidence: Number.isFinite(Number(meta.confidence)) && meta.confidence !== null ? Math.max(0, Math.min(1, Number(meta.confidence))) : 0.6,
      validUntil: meta.valid_until ? String(meta.valid_until) : null,
      evidence: asList(meta.evidence).map(String),
      sessions: asList(meta.sessions).map(String),
      tags: asList(meta.tags).map(String),
      links: extractLinks(body + '\n' + asList(meta.entities).join(' ') + '\n' + asList(meta.derived_from).join(' ')),
    }
  }

  function scan() {
    const out = []
    const walk = (d) => {
      for (const name of readdirSync(d, { withFileTypes: true })) {
        if (name.name.startsWith('.') || name.name.startsWith('_')) continue
        const p = join(d, name.name)
        if (name.isDirectory()) walk(p)
        else if (name.name.endsWith('.md')) { try { out.push(loadFile(p)) } catch { /* 坏文件不拖垮整个索引 */ } }
      }
    }
    if (existsSync(dir)) walk(dir)
    return out
  }

  const read = (rel) => existsSync(abs(rel)) ? loadFile(abs(rel)) : null

  /** 新建笔记；标题重名时加 id 尾缀，绝不覆盖已有文件。 */
  function create({ kind, title, meta = {}, body = '' }) {
    if (!KINDS[kind]) throw new Error(`未知笔记类型：${kind}`)
    const id = meta.id || newId(kind)
    let name = safeTitle(title)
    let rel = `${KINDS[kind].dir}/${name}.md`
    if (existsSync(abs(rel))) { name = `${name} ${id.slice(-6)}`; rel = `${KINDS[kind].dir}/${name}.md` }
    // OKF v0.3 唯一必填字段 type：没写就按大脑的类型补上（实体的 type 是业务类型，如「硬件设备」，不覆盖）
    const full = { id, kind, ...(meta.type ? {} : { type: OKF_TYPE[kind] || kind }), status: 'candidate', created: today(), updated: today(), ...meta }
    const text = serializeNote(full, body.startsWith('# ') ? body : `# ${name}\n\n${body}`)
    atomicWrite(abs(rel), text)
    return loadFile(abs(rel))
  }

  /** 只改 frontmatter，正文逐字保留。patch 的值为 undefined 时删除该键。 */
  function updateMeta(rel, patch) {
    const path = abs(rel)
    const { meta, body } = parseNote(readFileSync(path, 'utf8'))
    const next = { ...meta }
    for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
    const before = serializeNote(meta, body); const after = serializeNote(next, body)
    if (before !== after) atomicWrite(path, after)
    return loadFile(path)
  }

  /** 给已有笔记追加证据与会话（去重），用于"同一经验再次出现"。 */
  function addEvidence(rel, { evidence = [], sessions = [] } = {}) {
    const note = read(rel)
    if (!note) return null
    const ev = [...new Set([...note.evidence, ...evidence])]
    const ss = [...new Set([...note.sessions, ...sessions])]
    if (ev.length === note.evidence.length && ss.length === note.sessions.length) return note
    return updateMeta(rel, { evidence: ev, sessions: ss, updated: today() })
  }

  return { dir, init, scan, read, create, updateMeta, addEvidence, abs }
}
