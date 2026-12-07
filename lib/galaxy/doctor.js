/**
 * 整套系统体检：一个命令看清"大脑 + 用它的各个智能体"是不是都在。
 * required=false 的项是可选入口（没开不算故障）。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const probe = async (url, ms = 2500) => { try { return (await fetch(url, { signal: AbortSignal.timeout(ms) })).ok } catch { return false } }
/** 各机器最近一次会话回传的时间（天）。推不动的机器（办公电脑）只能靠这个发现它哑了。 */
export function remoteFreshness(dir, now = Date.now()) {
  let machines = []
  try { machines = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return [] }
  return machines.map((d) => {
    let newest = 0
    for (const f of readdirSync(join(dir, d.name))) { try { newest = Math.max(newest, statSync(join(dir, d.name, f)).mtimeMs) } catch { /* 读不到的跳过 */ } }
    return { machine: d.name, days: newest ? Math.floor((now - newest) / 86_400_000) : null }
  }).sort((a, b) => (b.days ?? -1) - (a.days ?? -1))
}

/** 最近一次自动体检/自接的留痕（_原始/onboard 的最后一条）。 */
export function lastOnboardNote(inboxDir) {
  try {
    const dir = join(inboxDir, 'onboard')
    const file = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().pop()
    if (!file) return null
    const lines = readFileSync(join(dir, file), 'utf8').trim().split('\n')
    const last = JSON.parse(lines[lines.length - 1])
    return { at: String(last.time || '').slice(0, 16).replace('T', ' '), content: String(last.content || '') }
  } catch { return null }
}

const running = (pattern) => { try { return execFileSync('pgrep', ['-f', pattern], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length } catch { return 0 } }

export async function doctor(g) {
  await g.store.sync(g.vault, null)
  const notes = g.store.index.prepare("SELECT COUNT(*) AS n, SUM(status='active') AS active FROM notes WHERE kind<>'entity'").get()
  const emb = g.store.index.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n
  const usage = g.store.state.prepare("SELECT COUNT(*) AS n FROM usage WHERE event='recalled' AND ts > ?").get(new Date(Date.now() - 86400_000).toISOString()).n
  const last = g.store.state.prepare('SELECT MAX(ts) AS t FROM ledger').get().t
  const llm = await probe(`${g.config.llmEndpoint}/models`)
  const embed = await probe(g.config.embedEndpoint.replace(/\/v1\/embeddings$/, '/health'))
  let claude = false
  try { claude = /galaxy\.mjs/.test(JSON.stringify(JSON.parse((await import('node:fs')).readFileSync(`${process.env.HOME}/.claude/settings.json`, 'utf8')).hooks || {})) } catch { claude = false }
  let lintRow = null
  try { const { lint } = await import('./lint.js'); const r = await lint(g); lintRow = { name: '内容校验', ok: r.errors === 0, required: false, detail: `${r.issues} 个问题（error ${r.errors}）：${Object.entries(r.summary).map(([k, v]) => `${k} ${v}`).join('，') || '无'}；详情 galaxy lint` } } catch (e) { lintRow = { name: '内容校验', ok: false, required: false, detail: e.message } }
  return [
    lintRow,
    { name: '知识库', ok: existsSync(g.config.vault), required: true, detail: `${g.config.vault} · ${notes.n} 条（生效 ${notes.active || 0}），向量 ${emb}` },
    { name: '提炼模型', ok: llm, required: true, detail: `${g.config.llmModel} @ ${g.config.llmEndpoint}${llm ? '' : '（连不上：新对话暂时不会被提炼，已有知识照常可用）'}` },
    { name: '向量服务', ok: embed, required: true, detail: `${g.config.embedEndpoint}${embed ? '' : '（连不上：检索退回纯关键词）'}` },
    { name: '最近提炼', ok: !!last, required: false, detail: last ? last.slice(0, 16).replace('T', ' ') + ' UTC' : '还没跑过' },
    { name: '近24小时被想起', ok: usage > 0, required: false, detail: `${usage} 次` },
    { name: 'DSH 桌面', ok: running('DeepSeek Harness.app/Contents/MacOS') > 0, required: false, detail: '经验简报并入 DSH 上下文（改代码后需重启 DSH）' },
    { name: 'Claude Code', ok: claude, required: false, detail: claude ? 'hooks 已安装' : '未安装（galaxy install-claude）' },
    // 使用者自己的附属进程：在 <vault>/.galaxy/config.json 的 doctorProcesses 里登记 [{ "name": "…", "match": "进程命令行片段" }]
    ...(Array.isArray(g.config.doctorProcesses) ? g.config.doctorProcesses : [])
      .filter((p) => p && typeof p.name === 'string' && typeof p.match === 'string' && p.match)
      .map((p) => ({ name: p.name, ok: running(p.match) > 0, required: false, detail: p.match })),
    { name: '能力自接', ok: !!lastOnboardNote(g.config.inboxDir), required: false, detail: (() => { const n = lastOnboardNote(g.config.inboxDir); return n ? `${n.at} UTC · ${n.content}` : '还没跑过 galaxy onboard（LaunchAgent com.fuxing.galaxy-onboard 每小时一次）' })() },
    { name: '远端回传新鲜度', ok: remoteFreshness(join(g.config.vault, '_原始', '远程会话')).every((r) => r.days === null || r.days <= 3), required: false, detail: (() => { const rows = remoteFreshness(join(g.config.vault, '_原始', '远程会话')); return rows.length ? rows.map((r) => `${r.machine} ${r.days}天前`).join(' · ') + (rows.some((r) => r.days > 3) ? '（超过 3 天没回传的机器：去那台跑一次 galaxy-remote test）' : '') : '还没有机器回传过会话' })() },

  ]
}
