/**
 * 项目交付体系：总纲（总的脉络）+ 交付物说明（每份文档一张）。
 *
 *   流程/<体系>/知识点.md   唯一存储（cube.js）
 *   流程/<体系>/词表.md     受控词表：交付物标准名、别名、阶段、类型、上游、下游、说明；岗位与情境的规范值
 *   流程/<体系>/总纲.md     自动生成：每阶段做什么、出哪些文档（链接到说明）、依据哪些标准、进入下一步的条件
 *   流程/<体系>/交付物/*.md 自动生成：每份文档的专门说明
 *
 * 总纲和说明都由 AI 改知识点或词表、再重新生成，不直接手改（手改的版本会先备份再覆盖）。
 * 渐进加载：开工时只给当前阶段的那一段总纲 + 该阶段文档说明的摘要；要写某份文档时再取它的完整说明。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseNote, serializeNote } from './frontmatter.js'
import { parseTable } from './lifecycle-model.js'
import { createCube } from './cube.js'
import { sameStage } from './sop.js'

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
const list = (cell) => String(cell || '').split(/[、,，]/).map((s) => s.trim()).filter(Boolean)
const esc = (s) => String(s ?? '').replace(/\|/g, '／').replace(/\n/g, ' ').trim()
const section = (body, name) => (new RegExp(`\\n## ${name}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`).exec(`\n${body}`) || [])[1] || ''

export function parseVocab(text) {
  const { meta, body } = parseNote(text)
  const docs = parseTable(section(body, '交付物')).map((r) => ({
    name: r['标准名称'], aliases: list(r['别名']), phase: r['阶段'] || '', kind: r['类型'] || '文档',
    upstream: list(r['上游']), downstream: list(r['下游']), summary: r['说明'] || '',
  })).filter((d) => d.name)
  const pairs = (name) => parseTable(section(body, name)).map((r) => ({ name: r['规范值'], aliases: list(r['别名']), meaning: r['含义'] || '' })).filter((x) => x.name)
  return { meta, docs, roles: pairs('岗位'), contexts: pairs('情境') }
}

export function renderVocab(meta, { docs, roles, contexts }) {
  const t = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(esc).join(' | ')} |`)].join('\n')
  return serializeNote({ kind: 'vocab', status: 'active', ...meta }, `# ${meta.title || '词表'}

知识点、总纲、交付物说明里的名称都以这里的「标准名称 / 规范值」为准；别名在入库和查询时自动换成标准名称。
多个值用「、」分隔，所以名称本身不含「、」。

## 交付物
${t(['标准名称', '别名', '阶段', '类型', '上游', '下游', '说明'], docs.map((d) => [d.name, d.aliases.join('、'), d.phase, d.kind, d.upstream.join('、'), d.downstream.join('、'), d.summary]))}

## 岗位
${t(['规范值', '别名'], roles.map((r) => [r.name, r.aliases.join('、')]))}

## 情境
${t(['规范值', '别名', '含义'], contexts.map((r) => [r.name, r.aliases.join('、'), r.meaning]))}
`)
}

/** 别名 → 标准名的映射函数。 */
export function aliasMap(vocab) {
  const maps = { 交付物: new Map(), 岗位: new Map(), 情境: new Map() }
  for (const d of vocab.docs) for (const a of [d.name, ...d.aliases]) maps['交付物'].set(a, d.name)
  for (const r of vocab.roles) for (const a of [r.name, ...r.aliases]) maps['岗位'].set(a, r.name)
  for (const r of vocab.contexts) for (const a of [r.name, ...r.aliases]) maps['情境'].set(a, r.name)
  return (dim, v) => maps[dim]?.get(v) ?? v
}

/** 标准号 → 参考库目录名（SY/T 6227—2005 → SY-T-6227-2005）。 */
export const stdDir = (s) => {
  const m = /(GB\/?T|GB|SY\/?T|DA\/?T|Q\/?SY)\s*([\d.]+)\s*[—–-]\s*(\d{4})/.exec(String(s).replace(/\s+/g, ' '))
  if (!m) return null
  return `${m[1].replace('/', '-').replace(/^(GB|SY|DA)T$/, '$1-T').replace(/^QSY$/, 'Q-SY')}-${m[2]}-${m[3]}`
}

export function createDelivery(g, dirRel) {
  const root = g.vault.abs(dirRel)
  const cubePath = `${dirRel}/知识点.md`
  const vocabFile = join(root, '词表.md')
  const cube = createCube(g, cubePath)
  const vocab = () => parseVocab(readFileSync(vocabFile, 'utf8'))
  const link = (name) => `[[${dirRel}/交付物/${name}|${name}]]`
  const stdLink = (s) => { const d = stdDir(s); return d && existsSync(join(g.config.vault, '_参考库', '标准规范', d)) ? `[[_参考库/标准规范/${d}/来源|${s}]]` : s }

  /** 把知识点里的别名统一成标准名（交付物、岗位、情境）。 */
  function normalize() {
    const to = aliasMap(vocab()); const c = cube.read(); const ops = []
    for (const r of c.rows) {
      const coord = {}; let changed = false
      for (const d of ['交付物', '岗位', '情境']) {
        if (!c.dims.includes(d)) continue
        const next = [...new Set((r.coord[d] || []).map((v) => to(d, v)))]
        if (next.join('、') !== (r.coord[d] || []).join('、')) changed = true
        coord[d] = next
      }
      if (changed) ops.push({ op: 'update', id: r.id, text: r.text, coord })
    }
    return cube.applyOps(ops, { actor: 'rule', reason: '按词表统一名称' })
  }

  const role = (r) => (/^编写《/.test(r.text) ? 'R' : /^批准\/签字《/.test(r.text) ? 'A' : /^参与评审《/.test(r.text) ? 'C' : '')

  function docModel(d, c) {
    const rows = c.rows.filter((r) => (r.coord['交付物'] || []).includes(d.name))
    const raci = { R: [], A: [], C: [] }
    for (const r of rows) { const k = role(r); if (k) raci[k].push(...(r.coord['岗位'] || [])) }
    // 同一标准既有带条款的也有不带的，只留带条款的
    const allBasis = [...new Set(rows.flatMap((r) => r.coord['依据'] || []))]
    const basis = allBasis.filter((b) => !allBasis.some((o) => o !== b && o.startsWith(b)))
    const content = rows.filter((r) => !role(r))
    const write = rows.find((r) => role(r) === 'R')
    return {
      ...d, rows, raci: Object.fromEntries(Object.entries(raci).map(([k, v]) => [k, [...new Set(v)]])), basis,
      done: write ? (/完成标准：(.*)$/.exec(write.text) || [])[1] || '' : '',
      template: write ? (/用模板 ([^；]+)/.exec(write.text) || [])[1] || '' : '',
      team: content.filter((r) => r.source === 'team' && !(r.coord['情境'] || []).length),
      standard: content.filter((r) => r.source === 'standard' && !/^〔与团队/.test(r.text) && !(r.coord['情境'] || []).length),
      differs: content.filter((r) => /^〔与团队/.test(r.text)),
      tailoring: rows.filter((r) => (r.coord['情境'] || []).length && !role(r)),
      condition: [...new Set(rows.filter((r) => role(r) === 'R').flatMap((r) => r.coord['情境'] || []))],
      refs: [...new Set(rows.map((r) => r.ref).filter(Boolean))],
    }
  }

  function renderCard(m, c) {
    const item = (r) => `- ${r.text.replace(/^〔与团队做法不同〕/, '')}${(r.coord['岗位'] || []).length ? `（${r.coord['岗位'].join('、')}）` : ''} 〔${r.id}〕`
    const L = [`# ${m.name}`, '', m.summary ? `${m.summary}` : '', '',
      `| 项目 | 内容 |`, `|---|---|`,
      `| 所属阶段 | ${m.phase} |`, `| 类型 | ${m.kind} |`, ...(m.condition.length ? [`| 什么时候需要 | 仅${m.condition.join('、')} |`] : []),
      `| 编写 | ${m.raci.R.join('、') || '—'} |`, `| 批准/签字 | ${m.raci.A.join('、') || '—'} |`, `| 参与评审 | ${m.raci.C.join('、') || '—'} |`,
      `| 上游输入 | ${m.upstream.map(link).join('、') || '—'} |`, `| 下游用途 | ${m.downstream.map(link).join('、') || '—'} |`,
      `| 编制依据 | ${m.basis.map(stdLink).join('；') || '（九份标准未覆盖，按团队做法）'} |`,
      `| 模板 | ${m.template || '—'} |`, `| 完成条件 | ${esc(m.done) || '—'} |`, '']
    if (m.team.length) L.push('## 团队做法', ...m.team.map(item), '')
    if (m.standard.length) L.push('## 标准要求', ...m.standard.map(item), '')
    if (m.differs.length) L.push('## 与标准不一致处（按团队做法执行，标准说法留作提醒）', ...m.differs.map(item), '')
    if (m.tailoring.length) L.push('## 裁剪', ...m.tailoring.map((r) => `- 〔${r.coord['情境'].join('、')}〕${r.text} 〔${r.id}〕`), '')
    if (m.refs.length) L.push('## 出处', ...m.refs.map((x) => `- ${x}`), '')
    return L.join('\n')
  }

  function renderOverview(models, c) {
    const phases = [].concat(c.meta.order_阶段 || [])
    const L = [`# ${c.meta.title?.replace(/ · 知识点$/, '') || '项目交付体系'} · 总纲`, '',
      '总的脉络：每个阶段做什么、出哪些文档、依据哪些标准、什么条件进入下一步。文档名可点开看它的专门说明。', '',
      `阶段：${phases.join(' → ')}`, '']
    phases.forEach((p, i) => {
      const docs = models.filter((m) => m.phase === p)
      const stds = [...new Set(docs.flatMap((m) => m.basis.map((b) => b.split(/\s*[§第《]/)[0].trim())))].filter(Boolean)
      const what = c.rows.filter((r) => (r.coord['阶段'] || []).includes(p) && !(r.coord['交付物'] || []).length && r.source === 'team' && !/^(检查点|规则|遇到)/.test(r.text)).map((r) => r.text.split('：')[0])
      const exit = c.rows.filter((r) => (r.coord['阶段'] || []).includes(p) && /^检查点/.test(r.text)).map((r) => r.text.replace(/^检查点（[^）]*）：/, ''))
      L.push(`## ${String(i + 1).padStart(2, '0')} ${p}`)
      if (what.length) L.push(`- 做什么：${[...new Set(what)].join('；')}`)
      if (docs.length) L.push(`- 出哪些文档：${docs.map((m) => `${link(m.name)}（${m.raci.R.join('、') || '—'}${m.condition.length ? `，仅${m.condition.join('、')}` : m.tailoring.length ? '，有裁剪' : ''}）`).join('、')}`)
      if (stds.length) L.push(`- 依据标准：${stds.map(stdLink).join('、')}`)
      L.push(`- 进入下一步：${exit.length ? exit.join('；') : '本阶段文档都满足各自的完成条件'}`, '')
    })
    return L.join('\n')
  }

  /** 生成总纲和全部交付物说明。被手改过的先备份到 .galaxy/delivery-history/。 */
  function generate() {
    const c = cube.read(); const v = vocab()
    const models = v.docs.map((d) => docModel(d, c))
    const docDir = join(root, '交付物'); mkdirSync(docDir, { recursive: true })
    const backupDir = join(g.config.stateDir, 'delivery-history', new Date().toISOString().replace(/[:.]/g, '-'))
    const out = { cards: 0, backed_up: [] }
    const put = (file, body, meta) => {
      if (existsSync(file)) {
        const old = parseNote(readFileSync(file, 'utf8'))
        if (old.meta.generated_hash && sha(old.body) !== old.meta.generated_hash) {
          mkdirSync(backupDir, { recursive: true }); writeFileSync(join(backupDir, file.split('/').pop()), readFileSync(file)); out.backed_up.push(file.split('/').pop())
        }
      }
      writeFileSync(file, serializeNote({ ...meta, status: 'active', generated_from: cubePath, cube_version: Number(c.meta.version || 1), generated_hash: sha(body) }, body))
    }
    for (const m of models) { put(join(docDir, `${m.name}.md`), renderCard(m, c), { kind: 'view', role: 'deliverable', deliverable: m.name, phase: m.phase }); out.cards++ }
    // 词表里已经没有的旧卡片不删，只在结果里列出，交给 AI 决定
    out.stale = readdirSync(docDir).filter((f) => f.endsWith('.md') && !v.docs.some((d) => `${d.name}.md` === f))
    put(join(root, '总纲.md'), renderOverview(models, c), { kind: 'view', role: 'overview' })
    return out
  }

  /** 渐进加载：当前阶段的总纲段 + 该阶段文档说明摘要（不含正文）。 */
  function forStage(stage, { role: rawRole = '', facts: rawFacts = [] } = {}) {
    const c = cube.read(); const v = vocab()
    // 岗位和情境按词表换成规范值：知识点里存的是规范值，传别名（「后端」「大型项目」）也要能对上
    const to = aliasMap(v)
    const who = rawRole ? to('岗位', String(rawRole).trim()) : ''
    const facts = [...new Set([].concat(rawFacts || []).map((f) => to('情境', String(f).trim())).filter(Boolean))]
    const phases = [].concat(c.meta.order_阶段 || [])
    stage = String(stage || '').trim()
    if (!stage) return { phases, stage: null }
    const p = phases.find((x) => x === stage) || phases.find((x) => sameStage(x, stage))
    if (!p) return { phases, stage: null }
    const docs = v.docs.filter((d) => d.phase === p).map((d) => docModel(d, c))
      .filter((m) => !who || [...m.raci.R, ...m.raci.A, ...m.raci.C].includes(who) || !m.raci.R.length)
      // 只在某些情境才需要的文档：本次任务的事实里有这个情境才列出（没给事实时也列出并标明条件）
      .filter((m) => !m.condition.length || !facts.length || m.condition.some((x) => facts.includes(x)))
    return {
      phases, stage: p, next: phases[phases.indexOf(p) + 1] || null,
      documents: docs.map((m) => ({ name: m.name, write: m.raci.R, approve: m.raci.A, basis: m.basis, done: m.done, upstream: m.upstream, ...(m.condition.length ? { only_when: m.condition } : {}), card: `${dirRel}/交付物/${m.name}.md` })),
    }
  }

  function card(name) {
    const v = vocab(); const n = aliasMap(v)('交付物', String(name || '').trim())
    // 只认词表里登记过的交付物：名字来自 MCP 调用方，不能拿它拼出 交付物/ 目录以外的路径
    if (!v.docs.some((d) => d.name === n)) throw new Error(`没有这份交付物的说明：${name}`)
    const f = join(root, '交付物', `${n}.md`)
    if (!existsSync(f)) throw new Error(`没有这份交付物的说明：${name}（还没生成，先运行 galaxy delivery generate）`)
    return { name: n, text: parseNote(readFileSync(f, 'utf8')).body }
  }

  return { normalize, generate, forStage, card, vocab, cube }
}

export function findDeliverySystems(g) {
  const base = join(g.config.vault, '流程')
  if (!existsSync(base)) return []
  return readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && existsSync(join(base, d.name, '词表.md')) && existsSync(join(base, d.name, '知识点.md'))).map((d) => `流程/${d.name}`)
}
