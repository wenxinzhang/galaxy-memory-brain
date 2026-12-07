/**
 * 定时备份：vault 的知识目录 + state.db（不可重建的流水）。
 *
 *   <stateDir>/backups/daily-YYYYMMDD/
 *     state.db      用 SQLite 的 VACUUM INTO 得到一致副本（库可能正在被写，不能直接拷 WAL 库的主文件）
 *     vault/…       知识目录与 _系统、_参考库（不含 _原始：原始层只追加、体积大，另行保管）
 *
 * 每天最多一份，保留 keepDays 天；旧的按日期删除。index.db 可以从 Markdown 重建，不备份。
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

export const BACKUP_DIRS = ['经验', '原则', '决策', '实体', '事实', '流程', '_系统', '_参考库', '_本体']

export function runBackup(g, { now = new Date(), keepDays = 14 } = {}) {
  const root = join(g.config.stateDir, 'backups')
  const day = now.toISOString().slice(0, 10).replace(/-/g, '')
  const dir = join(root, `daily-${day}`)
  const out = { dir, created: false, removed: [] }
  if (!existsSync(dir)) {
    mkdirSync(join(dir, 'vault'), { recursive: true })
    for (const d of BACKUP_DIRS) {
      const src = join(g.config.vault, d)
      if (existsSync(src)) cpSync(src, join(dir, 'vault', d), { recursive: true })
    }
    g.store.state.exec(`VACUUM INTO '${join(dir, 'state.db').replace(/'/g, "''")}'`)
    out.created = true
  }
  const cutoff = new Date(now.getTime() - keepDays * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '')
  for (const name of existsSync(root) ? readdirSync(root) : []) {
    const m = /^daily-(\d{8})$/.exec(name)
    if (m && m[1] < cutoff) { rmSync(join(root, name), { recursive: true, force: true }); out.removed.push(name) }
  }
  return out
}
