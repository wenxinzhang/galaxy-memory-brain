/**
 * Evo 侦察：从大脑自己的运行数据里找问题，登记成进化请求。只登记，不运行、不合并。
 *
 * 三类信号（都是确定性的事实，不问模型）：
 *   metric        评测分数比上次退步，或低于契约里写的目标线
 *   doctor        必需项体检失败（知识库、提炼模型、向量服务等）
 *   contradicted  最近 N 天被反驳的知识**数量异常**（≥ threshold 条）——单条被反驳是数据问题，
 *                 由 consolidate 自动降级；只有成批出现才说明召回或提炼有系统性问题，值得交给 Evo
 *
 * 去重：每个信号有稳定的 key，同一 key 有未结请求时不重复登记；已结束的请求在冷却期内也不再登记。
 * 每天最多登记 maxPerDay 条，避免噪声把 Evo 淹没。
 */
const DAY = 86_400_000

/** 比较最近两次评测，挑出退步的指标；还有低于目标线的。 */
export function metricSignals(history, { checks = [], targets = {} } = {}) {
  const out = []
  if (!history.length) return out
  const [last, prev] = history
  const get = (v, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), v)
  for (const c of checks) {
    const now = get(last, c.key)
    if (typeof now !== 'number') continue
    const before = prev ? get(prev, c.key) : undefined
    if (typeof before === 'number') {
      const drop = c.better === 'higher' ? before - now : now - before
      if (drop > (c.max_regression || 0) + 1e-9) out.push({ key: `metric:regress:${c.key}`, title: `评测指标 ${c.key} 退步：${before} → ${now}`, detail: { key: c.key, before, now } })
    }
    const target = targets[c.key]
    if (typeof target === 'number' && (c.better === 'higher' ? now < target : now > target)) {
      out.push({ key: `metric:target:${c.key}`, title: `评测指标 ${c.key} 未达目标：现在 ${now}，目标 ${c.better === 'higher' ? '≥' : '≤'} ${target}`, detail: { key: c.key, now, target } })
    }
  }
  return out
}

export function doctorSignals(rows) {
  return rows.filter((r) => r.required && !r.ok).map((r) => ({ key: `doctor:${r.name}`, title: `体检失败：${r.name}`, detail: { name: r.name, detail: r.detail } }))
}

export function contradictedSignals(rows, { threshold = 5, days = 7 } = {}) {
  if (rows.length < threshold) return []
  return [{
    key: 'contradicted:batch',
    title: `最近 ${days} 天有 ${rows.length} 条知识被反驳，检查召回或提炼是否有系统性问题`,
    detail: { count: rows.length, notes: rows.slice(0, 10).map((r) => r.title) },
  }]
}

export function createScout(g, evo, { clock = Date.now, software = 'galaxy-memory-brain', days = 7, cooldownDays = 7, maxPerDay = 3 } = {}) {
  const db = g.store.state
  db.exec(`CREATE TABLE IF NOT EXISTS evo_scout (
    key TEXT PRIMARY KEY, request TEXT NOT NULL, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL
  )`)

  function recentContradictions() {
    const since = new Date(clock() - days * DAY).toISOString()
    const rows = db.prepare(`SELECT note_id, COUNT(*) AS n, MAX(detail) AS why FROM usage WHERE event='contradicted' AND ts > ? GROUP BY note_id ORDER BY n DESC LIMIT 10`).all(since)
    return rows.map((r) => ({ ...r, title: g.store.getNote?.(r.note_id)?.title || r.note_id }))
  }

  /** 同一指标已经有人手动提交过、还没结束的请求，也算已登记（context.metric 指明了它要改哪个指标）。 */
  function coveredByOpenRequest(sig) {
    const metricKey = sig.detail?.key
    if (!metricKey) return false
    return evo.list({ software }).some((x) => {
      if (['learned', 'abandoned', 'rejected', 'failed'].includes(x.status)) return false
      try { return (evo.show(x.id).context || {}).metric === metricKey } catch { return false }
    })
  }

  /** 已有未结请求，或冷却期内结束过的，都算"已登记"。 */
  function known(key) {
    const row = db.prepare('SELECT request, last_seen FROM evo_scout WHERE key=?').get(key)
    if (!row) return false
    let r
    try { r = evo.show(row.request) } catch { return false }
    if (!['learned', 'abandoned', 'rejected', 'failed'].includes(r.status)) return true
    return clock() - r.updated < cooldownDays * DAY
  }

  const feedbackOf = (sig) => `【Evo 侦察自动登记】${sig.title}\n请定位原因并修复；指标闸会检查改动不让其他评测指标退步。`

  /**
   * 跑一轮侦察。signals 可以注入（测试用）；默认从评测历史、doctor、usage 里取。
   * @returns {{ found: number, submitted: string[], skipped: {key, why}[] }}
   */
  function run(signals) {
    const soft = evo.listSoftware().find((s) => s.software === software)
    if (!soft) return { found: 0, submitted: [], skipped: [{ key: '*', why: `软件 ${software} 未登记` }] }
    const startOfDay = clock() - (clock() % DAY)
    let budget = maxPerDay - db.prepare('SELECT COUNT(*) AS n FROM evo_scout WHERE first_seen >= ?').get(startOfDay).n
    const submitted = []; const skipped = []
    for (const sig of signals) {
      if (coveredByOpenRequest(sig)) { skipped.push({ key: sig.key, why: '已有同一指标的未结请求' }); continue }
      if (known(sig.key)) {
        db.prepare('UPDATE evo_scout SET last_seen=? WHERE key=?').run(clock(), sig.key)
        skipped.push({ key: sig.key, why: '已登记' })
        continue
      }
      if (budget <= 0) { skipped.push({ key: sig.key, why: '今日已达上限' }); continue }
      const r = evo.submit({ software, feedback: feedbackOf(sig), kind: 'code', source: 'runtime', context: { scout: sig.key, ...sig.detail }, actor: 'evo-scout' })
      db.prepare('INSERT INTO evo_scout(key, request, first_seen, last_seen) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET request=excluded.request, first_seen=excluded.first_seen, last_seen=excluded.last_seen')
        .run(sig.key, r.id, clock(), clock())
      submitted.push(r.id); budget--
    }
    return { found: signals.length, submitted, skipped }
  }

  return { run, recentContradictions }
}
