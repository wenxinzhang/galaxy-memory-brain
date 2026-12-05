/**
 * 主动通知：Evo 有结果时告诉使用者，不用他自己去查。
 *
 * 默认关闭。在 <vault>/.galaxy/config.json 里配置才发：
 *   "notify": { "feishu": { "chatId": "oc_xxx", "larkCli": "/path/to/@larksuite/cli/scripts/run.js" } }
 * 发送走 lark-cli 的机器人身份（凭据由 lark-cli 自己保管，大脑不碰）。
 *
 * 只通知这三类事：有候选等审核、实验失败、经验已沉淀。
 * 同一请求的同一类事件只发一次（state.db 去重）；发送失败只记日志，绝不影响 Evo 的状态流转。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

export const EVENTS = {
  awaiting_review: '待审核',
  failed: '试验失败',
  learned: '已沉淀经验',
}

export function notifyConfig(config) {
  const f = config?.notify?.feishu
  if (!f || typeof f.chatId !== 'string' || !/^oc_[A-Za-z0-9]+$/.test(f.chatId)) return null
  if (typeof f.larkCli !== 'string' || !existsSync(f.larkCli)) return null
  return { chatId: f.chatId, larkCli: f.larkCli }
}

/** 把一条 Evo 请求的状态写成给人看的短消息（Markdown）。 */
export function evoMessage(event, r, { name } = {}) {
  const who = name ? `${name} · Evo` : 'Evo'
  const head = `**${who}｜${EVENTS[event]}**　${r.software}`
  const lines = [head, '', `> ${String(r.feedback || '').replace(/\s+/g, ' ').slice(0, 160)}`, '']
  if (event === 'awaiting_review') {
    lines.push(`第 ${r.attempts} 次尝试通过，分支 \`${r.branch}\` 等你审核。`)
    if (r.reason) lines.push('', '```', String(r.reason).slice(0, 800), '```')
    lines.push('', `查看：\`galaxy evo status ${r.id}\`　建 PR：\`galaxy evo pr ${r.id}\``)
  } else if (event === 'failed') {
    lines.push(`${r.attempts} 次尝试都没过：`, '', '```', String(r.reason || '').slice(0, 800), '```')
    lines.push('', `可以补充说明后重新分类：\`galaxy evo triage ${r.id} --kind code\``)
  } else if (event === 'learned') {
    lines.push(`已写成候选经验卡：${r.note_path || '（无）'}，确认后转正。`)
  }
  return lines.join('\n')
}

export function createNotifier(g, { send } = {}) {
  const cfg = notifyConfig(g.config)
  const db = g.store.state
  db.exec(`CREATE TABLE IF NOT EXISTS notify_log (
    key TEXT PRIMARY KEY, channel TEXT NOT NULL, ok INTEGER NOT NULL, at TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
  )`)
  const sendFeishu = send || ((text) => {
    const r = spawnSync(process.execPath, [cfg.larkCli, 'im', '+messages-send', '--as', 'bot', '--chat-id', cfg.chatId, '--markdown', '-', '--json'],
      { input: text, encoding: 'utf8', timeout: 60_000 })
    let ok = false
    try { ok = JSON.parse(r.stdout).ok === true } catch { /* 非 JSON 视为失败 */ }
    return { ok, detail: ok ? '' : String(r.stderr || r.stdout || r.error?.message || '').slice(0, 300) }
  })

  /** 按事件发一次。返回 'sent' | 'duplicate' | 'disabled' | 'failed'。 */
  function evo(event, r, opts = {}) {
    if (!EVENTS[event]) throw new Error(`未知通知事件：${event}`)
    if (!cfg && !send) return 'disabled'
    const key = `evo:${r.id}:${event}`
    if (db.prepare('SELECT 1 FROM notify_log WHERE key=? AND ok=1').get(key)) return 'duplicate'
    let res
    try { res = sendFeishu(evoMessage(event, r, opts)) } catch (e) { res = { ok: false, detail: e.message } }
    db.prepare('INSERT INTO notify_log(key, channel, ok, at, detail) VALUES (?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET ok=excluded.ok, at=excluded.at, detail=excluded.detail')
      .run(key, 'feishu', res.ok ? 1 : 0, new Date().toISOString(), res.detail || '')
    return res.ok ? 'sent' : 'failed'
  }

  return { enabled: !!(cfg || send), evo }
}
