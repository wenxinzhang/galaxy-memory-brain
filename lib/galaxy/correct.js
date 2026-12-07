/**
 * 勘误扫描（借鉴 knowledge-compiler 的 vault-correct「三态」）：
 *   权威卡     被反驳、已降为 needs_review 的那张（或人指定的那张）
 *   复述卡     仍在使用的其他卡里，说的是同一件事 → 标 needs_review，并记 relations.restates 指向权威卡
 *   历史       _原始/、已归档、被替代的卡、交付体系生成的视图 → 一律不动
 *
 * 先 plan（只读），再 apply。复述的判定：向量相似 ≥ 阈值且教训/原则段的词重合 ≥ 0.5；拿不准的不标。
 *
 * 关系类型（借鉴 x-kc-corroborates/contradicts/supersedes，存在前言 relations 里，持久化）：
 *   relations: { contradicted_by: [标题], restates: [标题], supersedes: [标题] }
 */
import { dot } from './llm.js'
import { lifecyclePatch } from './lifecycle.js'

const KEEP_OUT = new Set(['archived', 'superseded'])
const SKIP_KINDS = new Set(['view', 'cube', 'vocab', 'lifecycle', 'phase', 'entity'])

export function addRelation(meta, type, title) {
  const rel = meta.relations && typeof meta.relations === 'object' ? { ...meta.relations } : {}
  const list = Array.isArray(rel[type]) ? rel[type] : []
  if (!list.includes(title)) rel[type] = [...list, title]
  return rel
}

const core = (n) => String(n.sections?.['教训'] || n.sections?.['原则'] || n.sections?.['决定'] || n.sections?._lead || n.title)

export function createCorrector(g, { simThreshold = 0.82, overlap = 0.5 } = {}) {
  const { store, vault } = g

  async function plan(ref) {
    await store.sync(vault, g.llm || null)
    const target = store.getNote(ref) || store.getByTitle(ref)
    if (!target) throw new Error(`没有这条知识：${ref}`)
    const vecs = store.vectors(); const tv = vecs.get(target.id)
    const words = (s) => new Set(String(s).replace(/[^\p{L}\p{N}]+/gu, ' ').split(/\s+/).filter((w) => w.length >= 2).flatMap((w) => (/[一-鿿]/.test(w) ? [...w].slice(0, -1).map((_, i) => w.slice(i, i + 2)) : [w])))
    const tw = words(core(target))
    const restates = []
    for (const n of store.allNotes()) {
      if (n.id === target.id || KEEP_OUT.has(n.status) || SKIP_KINDS.has(n.kind) || n.path.startsWith('_')) continue
      if (n.meta.origin === 'manual' || n.meta.locked === true) continue
      const v = vecs.get(n.id); const sim = tv && v ? dot(tv, v) : 0
      if (sim < simThreshold) continue
      const nw = words(core(n)); let inter = 0; for (const w of tw) if (nw.has(w)) inter++
      const o = tw.size ? inter / Math.min(tw.size, nw.size || 1) : 0
      if (o >= overlap) restates.push({ id: n.id, title: n.title, path: n.path, status: n.status, sim: Number(sim.toFixed(3)), overlap: Number(o.toFixed(2)) })
    }
    return { target: { id: target.id, title: target.title, status: target.status }, restates, untouched: 'raw (_原始)、archived、superseded、视图与生成物' }
  }

  async function apply(p, { reason = '同一说法的权威卡被反驳，等待复核', actor = 'process:correct' } = {}) {
    const t = store.getNote(p.target.id)
    if (!t) throw new Error('权威卡已不存在')
    let marked = 0
    for (const r of p.restates) {
      const n = store.getNote(r.id)
      if (!n || KEEP_OUT.has(n.status)) continue
      const patch = { relations: addRelation(n.meta, 'restates', t.title) }
      if (n.status !== 'needs_review') Object.assign(patch, lifecyclePatch(n, 'needs_review', { actor, reason: `${reason}：「${t.title}」` }))
      vault.updateMeta(n.path, patch); marked++
    }
    await store.sync(vault, null)
    return { target: t.title, marked }
  }

  return { plan, apply }
}
