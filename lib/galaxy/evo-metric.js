/**
 * Evo 指标闸：测试只能证明"没改坏"，指标闸证明"没变差"。
 *
 * 流程（全部确定性，不问模型）：
 *   1. Bot 动手之前，把指标依赖的外部数据拍成快照（只拍一次，基线和所有候选共用这一份起点）；
 *   2. 在基线提交上跑一次指标命令，得到基线分数；
 *   3. 每个通过测试的候选，在一份新的快照副本上跑同一条命令；
 *   4. 按 checks 逐项比较，任何一项退步超过 max_regression 就判失败。
 * 指标命令在只读副本上跑：候选代码即使写坏了也碰不到真实数据。
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, relative } from 'node:path'
import { matchesAny } from './evo-contract.js'

/** 取点分路径上的数值；取不到或不是有限数返回 null。 */
export function pick(obj, key) {
  let v = obj
  for (const k of key.split('.')) v = v && typeof v === 'object' ? v[k] : undefined
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

/** 比较基线与候选。返回 { ok, rows }，rows 里每项带 base / candidate / delta / ok。 */
export function compare(base, candidate, checks) {
  const rows = checks.map((c) => {
    const b = pick(base, c.key); const n = pick(candidate, c.key)
    if (b === null || n === null) return { ...c, base: b, candidate: n, delta: null, ok: false, why: '指标缺失' }
    const delta = Number((n - b).toFixed(6))
    const regression = c.better === 'higher' ? b - n : n - b
    return { ...c, base: b, candidate: n, delta, ok: regression <= c.max_regression + 1e-12 }
  })
  return { ok: rows.every((r) => r.ok), rows }
}

/** 把一个目录复制成快照：.db 用 VACUUM INTO 得到一致副本（源库可能正在被写），其余文件直接复制。 */
export function snapshotDir(src, dest, exclude = []) {
  mkdirSync(dest, { recursive: true })
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, ent.name)
      const rel = relative(src, abs).split('\\').join('/')
      if (matchesAny(rel, exclude)) continue
      const out = join(dest, rel)
      if (ent.isDirectory()) { mkdirSync(out, { recursive: true }); walk(abs); continue }
      if (!ent.isFile()) continue
      if (/\.db-(wal|shm)$/.test(ent.name)) continue // VACUUM INTO 的副本自带完整内容
      if (ent.name.endsWith('.db')) {
        const db = new DatabaseSync(abs, { readOnly: true })
        try { db.exec(`VACUUM INTO '${out.replaceAll("'", "''")}'`) } finally { db.close() }
      } else cpSync(abs, out)
    }
  }
  walk(src)
  return dest
}

/** 在 cwd（某个提交的 worktree）里跑指标命令，环境变量指向一份新的快照副本。 */
export function runMetric(metric, { cwd, snapshot, scratch, logPath, env = process.env }) {
  const workEnv = { ...env }
  let copy = null
  if (metric.snapshot) {
    copy = join(scratch, `data-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    cpSync(snapshot, copy, { recursive: true })
    workEnv[metric.snapshot.env] = copy
  }
  try {
    const r = spawnSync(metric.cmd[0], metric.cmd.slice(1), { cwd, env: workEnv, encoding: 'utf8', timeout: metric.timeout_s * 1000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024 })
    if (logPath) {
      try { mkdirSync(dirname(logPath), { recursive: true }); appendFileSync(logPath, `$ exit ${r.status}\n--- stdout\n${r.stdout || ''}\n--- stderr\n${r.stderr || ''}\n`) } catch { /* 日志写不进不影响判定 */ }
    }
    if (r.error && r.error.code === 'ETIMEDOUT') return { ok: false, reason: '指标命令超时' }
    if (r.error) return { ok: false, reason: `指标命令无法启动：${r.error.message}` }
    if (r.status !== 0) return { ok: false, reason: `指标命令失败（退出码 ${r.status}）` }
    const last = String(r.stdout).trim().split('\n').filter(Boolean).pop() || ''
    try {
      const value = JSON.parse(last)
      if (!value || typeof value !== 'object') throw new Error('not object')
      return { ok: true, value }
    } catch { return { ok: false, reason: '指标命令最后一行不是 JSON 对象' } }
  } finally {
    if (copy) rmSync(copy, { recursive: true, force: true })
  }
}

/** 拍一次快照供整个请求使用；没有配置快照时返回 null。 */
export function prepareSnapshot(metric, { scratch, env = process.env }) {
  if (!metric?.snapshot) return null
  const src = env[metric.snapshot.env]
  if (!src || !existsSync(src) || !statSync(src).isDirectory()) throw new Error(`指标快照的数据目录不存在：环境变量 ${metric.snapshot.env}`)
  return snapshotDir(src, join(scratch, 'snapshot'), metric.snapshot.exclude)
}

/** 把比较结果写成一段给人看的文字（进 PR 描述和经验卡）。 */
export function describe(rows) {
  return rows.map((r) => `${r.ok ? '✓' : '✗'} ${r.key}：${r.base ?? '缺失'} → ${r.candidate ?? '缺失'}${r.delta === null ? '' : `（${r.delta >= 0 ? '+' : ''}${r.delta}）`}${r.why ? ` ${r.why}` : ''}`).join('\n')
}
