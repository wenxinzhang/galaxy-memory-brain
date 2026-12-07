import { basename } from 'node:path'
import { STATUSES } from './vault.js'

export const values = value => (Array.isArray(value) ? value : value == null || value === '' ? [] : [value])
  .map(v => String(v).trim()).filter(Boolean)
const dimensions = ['environment', 'scene']

export function scopeMatches(scope, project) {
  if (!scope || scope === 'personal') return true
  const m = /^project:(.+)$/.exec(scope)
  if (!m) return true
  if (!project) return false
  const want = m[1].replace(/\/+$/, ''); const have = String(project).replace(/\/+$/, '')
  return want === have || basename(want) === basename(have)
}

export function contextKey(note) {
  return JSON.stringify([note.scope || note.meta?.scope || 'personal',
    ...dimensions.map(d => values(note.meta?.['applies_' + d]).sort())])
}

export function canMergeKnowledge(existing, draft) {
  if (!existing || !['active', 'candidate'].includes(existing.status)) return false
  if (!evaluateKnowledge(existing).eligible) return false
  if ((existing.meta?.valid_from || null) !== (draft.meta?.valid_from || null)
    || (existing.meta?.valid_until || null) !== (draft.meta?.valid_until || null)) return false
  if (contextKey(existing) !== contextKey(draft)) return false
  if (values(existing.meta?.conflicts_with).length || values(draft.meta?.conflicts_with).length) return false
  if ((existing.meta?.conflict_group || '') !== (draft.meta?.conflict_group || '')) return false
  if (draft.meta?.status === 'active' && existing.status !== 'active') return false
  if (existing.kind === 'principle' && draft.kind === 'principle'
    && (existing.meta?.strength || null) !== (draft.meta?.strength || null)) return false
  return true
}

export function evaluateKnowledge(note, context = {}) {
  const meta = note.meta || {}
  const day = (context.now || new Date().toISOString()).slice(0, 10)
  const reasons = []
  if (['archived', 'superseded'].includes(note.status)) return { eligible: false, reason: note.status }
  if ((note.valid_until || meta.valid_until) && (note.valid_until || meta.valid_until) < day) return { eligible: false, reason: 'expired' }
  if (meta.valid_from && meta.valid_from > day) return { eligible: false, reason: 'not_yet_valid' }
  const unknown = []
  let matched = 0
  for (const d of dimensions) {
    const allowed = values(meta['applies_' + d])
    if (!allowed.length) continue
    if (!context[d]) { unknown.push(d); reasons.push(d + '_unknown'); continue }
    if (!allowed.includes(String(context[d]).trim())) return { eligible: false, reason: d + '_mismatch' }
    matched++; reasons.push(d + '_match')
  }
  // 用户亲口说的（stated）和手写的（manual）本身就是证据，和模型核实过的同级；
  // 旧库导入（legacy）无从核实，维持原级
  const fromUser = meta.origin === 'stated' || meta.origin === 'manual'
  const verified = meta.verified === true && values(meta.evidence).length > 0
  const evidence = verified || fromUser ? 2 : 0
  reasons.push(verified ? 'evidence_verified' : fromUser ? 'stated_by_user' : 'verification_unknown', 'state_' + note.status)
  return { eligible: true, reasons, context_unknown: unknown, matched, evidence, verified, conflicts: [] }
}

export function selectionText(selection) {
  const labels = []
  if (selection.context_unknown.length) labels.push('场景信息不足：' + selection.context_unknown.join('/'))
  if (selection.matched) labels.push('适用条件匹配')
  // 标签只看真正核实过的；用户亲口说的不冒充「有验证记录」（旧调用方没有 verified 时按 evidence 判断）
  if (selection.verified ?? selection.evidence) labels.push('有验证记录与出处')
  if (selection.conflicts.length) labels.push('存在未解决冲突')
  if (selection.reasons.includes('latest_applicable_time')) labels.push('同条件下验证/观察时间较新')
  return labels.join('；')
}

export function conflictIds(note, notes, context = {}) {
  if (note.status !== 'active') return []
  const declared = values(note.meta.conflicts_with)
  return notes.filter(other => {
    if (other.id === note.id || other.status !== 'active' || !scopeMatches(other.scope, context.project)) return false
    const check = evaluateKnowledge(other, context)
    if (!check.eligible) return false
    return declared.includes(other.id) || values(other.meta.conflicts_with).includes(note.id)
  }).map(other => other.id)
}

export const settled = hit => hit.note.status === 'active'
  && !(hit.selection?.context_unknown.length || hit.selection?.conflicts.length)

export function lifecyclePatch(note, status, { reason, actor, replacement, proof } = {}) {
  if (!STATUSES.includes(status) || !String(reason || '').trim() || !String(actor || '').trim()) {
    throw new Error('State changes require a valid status, reason and actor')
  }
  const history = JSON.parse(note.meta.lifecycle_history_json || '[]')
  if (!Array.isArray(history)) throw new Error('Invalid lifecycle history')
  const event = { from: note.status, to: status, at: new Date().toISOString(), reason, actor,
    evidence: values(note.meta.evidence), ...(replacement && { replacement }), ...(proof && { proof }) }
  return { status, updated: event.at.slice(0, 10), lifecycle_history_json: JSON.stringify([...history, event]),
    ...(status === 'needs_review' && { review_required: true, review_baseline_evidence: values(note.meta.evidence) }),
    ...(status === 'active' && { review_required: false }) }
}

export function createKnowledgeLifecycle({ vault, store }) {
  async function transition({ id, status, reason, actor, replacement, proof }) {
    await store.sync(vault, null)
    const note = store.getNote(id)
    if (!note) throw new Error('Unknown knowledge ID')
    if (note.status === status) return vault.read(note.path)
    if (['superseded', 'archived'].includes(note.status)) throw new Error('Historical records cannot be reactivated; create a new candidate')
    if (status === 'active') {
      if (!proof || note.meta.verified !== true || !values(note.meta.evidence).includes(proof)) {
        throw new Error('Activation requires a recorded verification proof')
      }
      if (values(note.meta.review_baseline_evidence).includes(proof)) {
        throw new Error('Review requires fresh verification evidence')
      }
    }
    if (status === 'superseded') {
      const target = store.getNote(replacement)
      if (!target || target.id === note.id || target.status !== 'active' || !evaluateKnowledge(target).eligible
        || target.meta.verified !== true || !values(target.meta.evidence).length) throw new Error('Replacement must be active and verified')
      if (target.kind !== note.kind || !note.meta.conflict_group || note.meta.conflict_group !== target.meta.conflict_group
        || contextKey(note) !== contextKey(target)) throw new Error('Replacement context/适用条件 must match')
    }
    const patch = lifecyclePatch(note, status, { reason, actor, replacement, proof })
    if (status === 'superseded') patch.superseded_by = replacement
    const changed = vault.updateMeta(note.path, patch)
    await store.sync(vault, null)
    return changed
  }
  return { transition }
}

export function orderKnowledge(hits) {
  const state = h => h.note.status === 'active' ? 2 : h.note.status === 'needs_review' ? 0 : 1
  hits.sort((a, b) => state(b) - state(a) || b.selection.evidence - a.selection.evidence
    || b.selection.matched - a.selection.matched || b.score - a.score || a.note.id.localeCompare(b.note.id))
  // Reorder only slots belonging to one explicit topic/context/evidence tier.
  // This preserves relevance between unrelated topics and avoids a non-transitive comparator.
  const groups = new Map()
  hits.forEach((hit, i) => {
    const topic = hit.note.meta.conflict_group
    if (!topic || hit.selection.context_unknown.length || hit.selection.conflicts.length) return
    const key = JSON.stringify([topic, contextKey(hit.note), state(hit), hit.selection.evidence, hit.selection.matched])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(i)
  })
  for (const positions of groups.values()) {
    if (positions.length < 2) continue
    const members = positions.map(i => hits[i])
    for (const h of members) {
      const meta = h.note.meta
      const source = h.selection.evidence && meta.verified_at ? 'verified_at' : meta.observed_at ? 'observed_at' : null
      const time = source ? Date.parse(meta[source]) : NaN
      h.selection.time = Number.isFinite(time) && time <= Date.now() ? time : 0
      h.selection.time_source = h.selection.time ? source : 'unknown'
    }
    members.sort((a, b) => b.selection.time - a.selection.time || b.score - a.score || a.note.id.localeCompare(b.note.id))
    if (members[0].selection.time > members.at(-1).selection.time) members[0].selection.reasons.push('latest_applicable_time')
    positions.forEach((position, i) => { hits[position] = members[i] })
  }
  return hits
}
