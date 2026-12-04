/**
 * 旧库迁移：把 loop.db 里**用户亲口说过、且长期有效**的记忆搬进 vault。
 * 迁移来的一律是软规范（prefer）：旧库的"约束"多是当时的参数设定，不该每次都硬塞给模型。
 * 只搬偏好、约束、决定；事实/事件/待办大多是当时的临时状态，交给新的提炼器从原文重新判断。
 * 幂等：按旧记忆 id 记在 frontmatter 的 legacy_id 里，搬过的不再搬。
 */
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export function importLegacy({ vault, store, config }) {
  if (!existsSync(config.loopDb)) return { imported: 0, skipped: 0 }
  const db = new DatabaseSync(config.loopDb, { readOnly: true })
  const done = new Set(vault.scan().map((n) => n.meta.legacy_id).filter(Boolean))
  const out = { imported: 0, skipped: 0 }
  try {
    const rows = db.prepare(`SELECT m.*, s.platform FROM loop_memories m LEFT JOIN loop_sources s ON s.id=m.source_id
      WHERE m.status='confirmed' AND m.source_category IN ('user_statement','user_confirmation') AND m.sensitive=0
        AND m.type IN ('preference','constraint','decision') AND m.scope_type IN ('personal','project','domain','artifact')
        AND IFNULL(s.platform,'')<>'demo' AND IFNULL(s.source_kind,'')<>'fixture'`).all()
    for (const r of rows) {
      if (done.has(r.id)) { out.skipped++; continue }
      const evidence = db.prepare('SELECT message_id FROM loop_memory_evidence WHERE memory_id=?').all(r.id).map((e) => `loop:${e.message_id}`)
      const text = String(r.text).replace(/^用户(要求|希望|决定|认为)?(以后)?/, '').replace(/[。.]$/, '').trim() || r.text
      const title = text.replace(/[，,；;。：:].*$/, '').slice(0, 24)
      const base = { status: 'active', confidence: 0.8, scope: 'personal', origin: 'legacy', legacy_id: r.id, evidence, created: String(r.created_at).slice(0, 10) }
      if (r.type === 'decision') vault.create({ kind: 'decision', title, meta: base, body: `## 决定\n${text}\n\n## 理由\n（旧库未记录）` })
      else vault.create({ kind: 'principle', title, meta: { ...base, strength: 'prefer' }, body: `## 原则\n${text}\n\n## 适用\n（旧库未记录，请按需补充）` })
      out.imported++
    }
  } finally { db.close() }
  return out
}
