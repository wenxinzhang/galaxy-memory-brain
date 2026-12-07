/**
 * 知识库内容校验（借鉴 knowledge-compiler 的 vault-lint，按大脑的结构重写）。
 *
 * 只读，不改文件；结果给体检和 cycle 用。检查项：
 *   broken_link     [[链接]] 指向的笔记不存在（实体、经验、原则、流程…都算；_ 开头的参考库路径和带 | 的显示名都处理）
 *   orphan_entity   实体没有被任何知识引用（清洗准则会删它，这里先报出来）
 *   expiring        valid_until 在 N 天内到期（现在是到期后静默归档，先预警）
 *   drift           原则由经验归纳而来（derived_from），但某条依据经验比原则更新 → 原则需要复核
 *   stale_view      交付体系的视图/说明卡是从旧版本知识点生成的
 *   okf_type        新写入的卡没有 OKF 必填的 type 字段（只在 --okf 时报）
 *   gold_leak       正文里出现评测集原题
 * 每个问题：{ check, level: error|warn|info, path, detail }。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseNote } from './frontmatter.js'
import { goldQuestions } from './admission.js'

const LINK = /\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g
const day = (s) => String(s || '').slice(0, 10)

export async function lint(g, { now = new Date(), expireDays = 30, okf = false } = {}) {
  await g.store.sync(g.vault, null)
  const notes = g.store.allNotes("status NOT IN ('archived','superseded')")
  const all = g.store.allNotes()
  const byTitle = new Map(all.map((n) => [n.title, n]))
  const byPath = new Set(all.map((n) => n.path.replace(/\.md$/, '')))
  const vault = g.config.vault
  const issues = []
  const add = (check, level, path, detail) => issues.push({ check, level, path, detail })

  // 断链：普通标题、相对路径（流程/…/交付物/xx）、参考库路径（_参考库/…）都要能解析
  const resolves = (t) => {
    const target = t.trim()
    if (byTitle.has(target) || byPath.has(target)) return true
    if (target.startsWith('_')) return existsSync(join(vault, `${target}.md`)) || existsSync(join(vault, target))
    return existsSync(join(vault, `${target}.md`))
  }
  const inbound = new Map()
  for (const n of notes) {
    if (['view', 'cube', 'vocab'].includes(n.kind)) continue
    for (const m of n.body.matchAll(LINK)) {
      const t = m[1].trim()
      if (!resolves(t)) add('broken_link', 'warn', n.path, `[[${t}]] 不存在`)
      if (n.kind !== 'entity') inbound.set(t, (inbound.get(t) || 0) + 1)
    }
  }
  for (const n of notes.filter((x) => x.kind === 'entity')) {
    if (!inbound.get(n.title) && !['manual', 'verified'].includes(n.meta.origin)) add('orphan_entity', 'info', n.path, '没有任何知识引用它')
  }

  // 快到期
  const soon = new Date(now.getTime() + expireDays * 86_400_000).toISOString().slice(0, 10)
  const today = now.toISOString().slice(0, 10)
  for (const n of notes) {
    const v = day(n.meta.valid_until)
    if (v && v >= today && v <= soon) add('expiring', 'warn', n.path, `将于 ${v} 到期`)
  }

  // 漂移：原则比它依据的经验旧
  for (const p of notes.filter((x) => x.kind === 'principle' && Array.isArray(x.meta.derived_from))) {
    const pDay = day(p.meta.updated || p.meta.created)
    for (const ref of p.meta.derived_from.map((s) => String(s).replace(/^\[\[|\]\]$/g, ''))) {
      const src = byTitle.get(ref)
      if (src && day(src.meta.updated) > pDay) add('drift', 'warn', p.path, `依据的经验「${ref}」在 ${day(src.meta.updated)} 更新过，原则停在 ${pDay}，需要复核`)
    }
  }

  // 交付体系：视图和说明卡是否落后于知识点
  const flow = join(vault, '流程')
  for (const sys of existsSync(flow) ? readdirSync(flow, { withFileTypes: true }).filter((d) => d.isDirectory()) : []) {
    const cubeFile = join(flow, sys.name, '知识点.md')
    if (!existsSync(cubeFile)) continue
    const version = Number(parseNote(readFileSync(cubeFile, 'utf8')).meta.version || 1)
    for (const sub of ['视图', '交付物', '']) {
      const d = join(flow, sys.name, sub)
      if (!existsSync(d)) continue
      for (const f of readdirSync(d).filter((x) => x.endsWith('.md') && x !== '知识点.md' && x !== '词表.md')) {
        const { meta } = parseNote(readFileSync(join(d, f), 'utf8'))
        if (meta.cube_version !== undefined && Number(meta.cube_version) < version) add('stale_view', 'warn', `流程/${sys.name}/${sub ? `${sub}/` : ''}${f}`, `由知识点 v${meta.cube_version} 生成，当前是 v${version}，需要重新生成`)
      }
    }
  }

  // 评测原题泄漏
  const gold = goldQuestions(vault)
  for (const n of notes) for (const q of gold) if (n.body.includes(q)) add('gold_leak', 'error', n.path, `正文含评测原题「${q.slice(0, 20)}」`)

  // OKF：必填 type
  if (okf) for (const n of notes) if (!n.meta.type) add('okf_type', 'info', n.path, '缺少 OKF 必填字段 type')

  const summary = {}
  for (const i of issues) summary[i.check] = (summary[i.check] || 0) + 1
  return { at: now.toISOString(), notes: notes.length, issues: issues.length, errors: issues.filter((i) => i.level === 'error').length, summary, items: issues }
}
