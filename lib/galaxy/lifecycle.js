import { homedir } from 'node:os'
import { STATUSES } from './vault.js'

export const values = value => (Array.isArray(value) ? value : value == null || value === '' ? [] : [value])
  .map(v => String(v).trim()).filter(Boolean)

// 受限知识：visibility=private，或 audience 写的是岗位清单。常驻规范的受众标签（agent/voice/product/task）不是岗位限制。
// 通用召回、自动简报、常驻规范都没有调用者身份，一律不给受限条目；按岗位读只走 brain_partner 的 context。
const NORM_AUDIENCE_LABELS = ['agent', 'voice', 'product', 'task']
export function restrictionOf(note) {
  const meta = note?.meta || {}
  const roles = values(meta.audience).map((r) => String(r).trim()).filter((r) => r && !NORM_AUDIENCE_LABELS.includes(r))
  if (meta.visibility === 'private') return { visibility: 'private', audience: roles }
  return roles.length ? { audience: roles } : null
}
const dimensions = ['environment', 'scene']

// 目录名：Windows 路径（E:\a\onto-tech-tree）在 Mac 上用 path.basename 拆不开，这里两种分隔符都认
const crossBase = (p) => String(p || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop()
const HOME_DIR = /^(\/Users\/[^/]+|\/home\/[^/]+|\/root|[A-Za-z]:[\\/]Users[\\/][^\\/]+)$/i

/**
 * 工作目录 → 项目名（目录名）。用户主目录、默认工作区不是项目，返回空串：
 * 在主目录里开的会话提炼出的经验按个人范围存，否则它只在主目录里才想得起来。
 */
export function projectName(path) {
  const p = String(path || '').trim().replace(/[\\/]+$/, '')
  if (!p || HOME_DIR.test(p) || p === homedir().replace(/[\\/]+$/, '')) return ''
  const name = crossBase(p)
  return name === 'default-workspace' ? '' : name
}

/** 范围的规范写法：project:<目录名>。老笔记里存的是 Windows 全路径，比较前先统一。 */
export const normScope = (scope) => {
  const m = /^project:(.+)$/.exec(String(scope || ''))
  return m ? `project:${crossBase(m[1])}` : (scope || 'personal')
}

export function scopeMatches(scope, project) {
  if (!scope || scope === 'personal') return true
  const m = /^project:(.+)$/.exec(scope)
  if (!m) return true
  if (!project) return false
  const want = m[1].replace(/[\\/]+$/, ''); const have = String(project).replace(/[\\/]+$/, '')
  return want === have || crossBase(want) === crossBase(have)
}

export function contextKey(note) {
  return JSON.stringify([note.scope || note.meta?.scope || 'personal',
    ...dimensions.map(d => values(note.meta?.['applies_' + d]).sort())])
}

/**
 * 已有笔记的适用条件能不能盖住草稿：范围相同；每个维度上，已有笔记不限（通用）或与草稿完全相同。
 * 通用的旧卡吸收带适用条件的新草稿，只是多一份证据、不改变旧卡的适用面——否则提炼开始填适用条件后，
 * 每条旧经验都会被重新建出一张只多了标签的重复卡。反过来（旧卡窄、草稿通用）不合并，各自保留。
 */
function contextCovers(existing, draft) {
  if (normScope(existing.scope || existing.meta?.scope) !== normScope(draft.scope || draft.meta?.scope)) return false
  return dimensions.every((d) => {
    const have = values(existing.meta?.['applies_' + d]).sort()
    return !have.length || JSON.stringify(have) === JSON.stringify(values(draft.meta?.['applies_' + d]).sort())
  })
}

export function canMergeKnowledge(existing, draft) {
  if (!existing || !['active', 'candidate'].includes(existing.status)) return false
  if (!evaluateKnowledge(existing).eligible) return false
  if ((existing.meta?.valid_from || null) !== (draft.meta?.valid_from || null)
    || (existing.meta?.valid_until || null) !== (draft.meta?.valid_until || null)) return false
  if (!contextCovers(existing, draft)) return false
  if (values(existing.meta?.conflicts_with).length || values(draft.meta?.conflicts_with).length) return false
  if ((existing.meta?.conflict_group || '') !== (draft.meta?.conflict_group || '')) return false
  if (draft.meta?.status === 'active' && existing.status !== 'active') return false
  // 受限范围不同的不合并：受限内容不能并进公开卡，公开卡也不能被并成受限
  if (JSON.stringify(restrictionOf(existing)) !== JSON.stringify(restrictionOf(draft))) return false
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
  // 提炼出的决策只有证据里有用户消息才会生效（distill.js 的闸门），生效的决策本身就是用户参与拍板的；
  // 它没有 verified 字段，不算这一条的话，所有决策都排在已核实的经验后面，相关度再高也进不了前 k 条
  const decided = !verified && !fromUser && note.kind === 'decision' && note.status === 'active'
    && meta.origin === 'distilled' && values(meta.evidence).length > 0
  const evidence = verified || fromUser || decided ? 2 : 0
  reasons.push(verified ? 'evidence_verified' : fromUser ? 'stated_by_user' : decided ? 'decided_with_user' : 'verification_unknown', 'state_' + note.status)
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
