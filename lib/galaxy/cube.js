/**
 * 多维知识模型（知识立方体）。
 *
 *   流程/<生命周期>/知识点.md   kind: cube   一张 Markdown 表：每行一条知识点，列 = 维度 + 内容 + 来源 + 出处。
 *                                         维度在 frontmatter 的 dimensions 里登记，增删维度 = 增删一列。
 *   流程/<生命周期>/视图/*.md   kind: view   从知识点按某个维度（或几个维度的组合）切出来的文档，自动生成。
 *
 * 规则：
 *   - 知识点是唯一存储；视图只是切面。同一条知识只存一份，改一处所有视图同步。
 *   - 维度单元格为空 = 对该维度不限（通配）；多个值用「、」分隔。
 *   - 视图允许手改：生成时记下 hash，下次生成前发现 hash 变了，就先让模型把改动同步回知识点，再重新生成。
 *   - 来源优先级：team（大脑里的做法）> standard（标准）> model（通识）。同一坐标冲突时排序靠前的为准。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseNote, serializeNote } from './frontmatter.js'
import { parseJsonObject } from './llm.js'
import { parseTable } from './lifecycle-model.js'

export const FIXED = ['编号', '内容', '来源', '出处']
export const SOURCE_RANK = { team: 0, standard: 1, model: 2 }
const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16)
const vals = (cell) => String(cell || '').split(/[、,，]/).map((s) => s.trim()).filter(Boolean)
const esc = (s) => String(s ?? '').replace(/\|/g, '／').replace(/\n/g, ' ').trim()

export function parseCube(text) {
  const { meta, body } = parseNote(text)
  const dims = [].concat(meta.dimensions || [])
  const rows = parseTable(body).map((r) => {
    const coord = Object.fromEntries(dims.map((d) => [d, vals(r[d])]))
    return { id: r['编号'] || '', coord, text: r['内容'] || '', source: SOURCE_RANK[r['来源']] !== undefined ? r['来源'] : 'team', ref: r['出处'] || '' }
  }).filter((r) => r.text)
  return { meta, body, dims, rows }
}

export function renderCube(meta, dims, rows) {
  const head = [...FIXED.slice(0, 1), ...dims, ...FIXED.slice(1)]
  const lines = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`,
    ...rows.map((r) => `| ${[r.id, ...dims.map((d) => (r.coord[d] || []).join('、')), r.text, r.source, r.ref].map(esc).join(' | ')} |`)]
  const title = meta.title || '知识点'
  return serializeNote({ ...meta, dimensions: dims }, `# ${title}\n\n每行一条知识点。维度列为空表示不限；多个值用「、」分隔。来源：team（团队做法）> standard（标准）> model（通识）。\n\n${lines.join('\n')}\n`)
}

/**
 * 切片：where = { 阶段: '设计', 岗位: '后端开发', 情境: ['大项目'] }。
 * 某维度的单元格为空（通配）或与条件有交集即命中。情境类维度：条件给的是"当前事实"，单元格是"适用情境"，
 * 单元格为空或有一个值在事实里才命中。
 */
export function slice(cube, where = {}) {
  const hit = (r) => Object.entries(where).every(([d, want]) => {
    if (!cube.dims.includes(d)) return true
    const cell = r.coord[d] || []
    const w = [].concat(want).filter(Boolean)
    return !cell.length || !w.length || cell.some((c) => w.includes(c))
  })
  return cube.rows.filter(hit).sort((a, b) => SOURCE_RANK[a.source] - SOURCE_RANK[b.source])
}

/** 渲染一个视图：按 groupBy 维度分组，其余维度写在每条后面。 */
export function renderView(cube, rows, { title, where, groupBy }) {
  // 切面里已经固定成单个值的维度不必在每条后面重复
  const fixed = (d) => where && typeof where[d] === 'string' && where[d]
  const others = cube.dims.filter((d) => d !== groupBy && !fixed(d))
  const groups = new Map()
  for (const r of rows) for (const k of (r.coord[groupBy]?.length ? r.coord[groupBy] : ['（不限）'])) { if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r) }
  const order = cube.meta[`order_${groupBy}`] ? [].concat(cube.meta[`order_${groupBy}`]) : []
  const keys = [...groups.keys()].sort((a, b) => (order.indexOf(a) + 1 || 999) - (order.indexOf(b) + 1 || 999))
  const L = [`# ${title}`, '', `切面：${Object.entries(where || {}).map(([k, v]) => `${k}=${[].concat(v).join('、')}`).join('，') || '全部'}；按「${groupBy}」分组。`, '']
  for (const k of keys) {
    L.push(`## ${k}`)
    for (const r of groups.get(k)) {
      const tags = others.map((d) => (r.coord[d]?.length ? `${d}:${r.coord[d].join('、')}` : '')).filter(Boolean)
      L.push(`- [${r.id}] ${r.text}${tags.length ? ` 〔${tags.join('｜')}〕` : ''}${r.source !== 'team' ? `〔${r.source === 'standard' ? '标准' : '通识'}〕` : ''}${r.ref ? ` 出处：${r.ref}` : ''}`)
    }
    L.push('')
  }
  return L.join('\n')
}

const RECONCILE = `一份文档是从一张知识点表按某个切面自动生成的，有人手改了这份文档。
请把改动同步回知识点表：
- 改了某条的文字 → update（保留编号）；
- 删掉了某条 → delete；
- 新加的内容 → add，给出它在各维度上的取值（取值尽量沿用表里已有的值；这份文档的切面条件也是它的维度取值），来源写 team；
- 没变的不要输出。
只输出 JSON：{"ops":[{"op":"update|delete|add","id":"编号（add 时留空）","text":"内容","coord":{"维度":["值"]}}]}`

export function createCube(g, cubePath) {
  const abs = g.vault.abs(cubePath)
  const viewDir = join(dirname(abs), '视图')
  const read = () => parseCube(readFileSync(abs, 'utf8'))
  const write = (cube, rows, dims = cube.dims, patch = {}) => {
    const meta = { ...cube.meta, ...patch, version: Number(cube.meta.version || 1) + 1, updated: new Date().toISOString().slice(0, 10) }
    writeFileSync(abs, renderCube(meta, dims, rows))
  }
  const nextId = (rows) => `K${String(Math.max(0, ...rows.map((r) => Number(String(r.id).replace(/\D/g, '')) || 0)) + 1).padStart(3, '0')}`

  function addDimension(name, { after } = {}) {
    const c = read()
    if (c.dims.includes(name)) return { dims: c.dims, changed: false }
    const dims = [...c.dims]; const i = after ? dims.indexOf(after) + 1 : dims.length; dims.splice(i || dims.length, 0, name)
    write(c, c.rows.map((r) => ({ ...r, coord: { ...r.coord, [name]: [] } })), dims)
    return { dims, changed: true }
  }
  function removeDimension(name) {
    const c = read()
    if (!c.dims.includes(name)) return { dims: c.dims, changed: false }
    const dims = c.dims.filter((d) => d !== name)
    write(c, c.rows.map((r) => { const { [name]: _, ...coord } = r.coord; return { ...r, coord } }), dims)
    return { dims, changed: true }
  }

  function applyOps(ops, { actor = 'model', reason = '' } = {}) {
    const c = read(); let rows = [...c.rows]; const done = { update: 0, delete: 0, add: 0 }
    for (const o of Array.isArray(ops) ? ops : []) {
      if (o.op === 'delete') { const n = rows.length; rows = rows.filter((r) => r.id !== o.id); done.delete += n - rows.length }
      else if (o.op === 'update') { const r = rows.find((x) => x.id === o.id); if (r && o.text) { r.text = String(o.text); if (o.coord) for (const [d, v] of Object.entries(o.coord)) if (c.dims.includes(d)) r.coord[d] = [].concat(v).map(String); done.update++ } }
      else if (o.op === 'add' && o.text) { rows.push({ id: nextId(rows), text: String(o.text), source: SOURCE_RANK[o.source] !== undefined ? o.source : 'team', ref: String(o.ref || ''), coord: Object.fromEntries(c.dims.map((d) => [d, [].concat(o.coord?.[d] || []).map(String)])) }); done.add++ }
    }
    if (done.update + done.delete + done.add) {
      const hist = (() => { try { return JSON.parse(c.meta.history_json || '[]') } catch { return [] } })()
      write(c, rows, c.dims, { history_json: JSON.stringify([...hist, { at: new Date().toISOString(), actor, reason, ...done }].slice(-50)) })
    }
    return done
  }

  /** 生成视图。specs: [{ name, where, groupBy }]。先检查手改：hash 不对的视图先同步回知识点。 */
  async function views(specs, { llm = g.llm } = {}) {
    mkdirSync(viewDir, { recursive: true })
    const out = { written: [], reconciled: [] }
    for (const s of specs) {
      const file = join(viewDir, `${s.name}.md`)
      if (existsSync(file)) {
        const { meta, body } = parseNote(readFileSync(file, 'utf8'))
        if (meta.generated_hash && sha(body) !== meta.generated_hash && llm) {
          const c = read()
          const r = parseJsonObject(await llm.chat([{ role: 'system', content: RECONCILE }, { role: 'user', content: `## 维度\n${c.dims.join('、')}\n\n## 切面条件\n${JSON.stringify(s.where)}\n\n## 知识点表（相关部分）\n${slice(c, s.where).map((x) => `${x.id}｜${c.dims.map((d) => `${d}:${(x.coord[d] || []).join('、')}`).join('｜')}｜${x.text}`).join('\n')}\n\n## 手改后的文档\n${body}` }]))
          out.reconciled.push({ view: s.name, model: llm.lastModel || '', ...applyOps(r.ops, { actor: `model:${llm.lastModel || ''}`, reason: `同步视图「${s.name}」的手改` }) })
        }
      }
      const c = read()
      const body = renderView(c, slice(c, s.where), { title: s.title || s.name, where: s.where, groupBy: s.groupBy })
      writeFileSync(file, serializeNote({ kind: 'view', status: 'active', cube: cubePath, where_json: JSON.stringify(s.where || {}), group_by: s.groupBy, cube_version: Number(c.meta.version || 1), generated_hash: sha(body) }, body))
      out.written.push(s.name)
    }
    return out
  }

  return { read, slice: (where) => slice(read(), where), addDimension, removeDimension, applyOps, views }
}
