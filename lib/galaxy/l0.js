/**
 * L0 原始层：只读。对话原文留在它原来的地方（DSH 的 loop.db、Claude Code 的 jsonl），
 * 这里只负责把它们读成统一的"对话"结构并给每条消息一个稳定引用（ref）。
 * 笔记里的 evidence 存的就是这些 ref —— 不复制、不改写原文。
 *
 *   loop:<message_id>              DSH 会话消息（loop_messages.id）
 *   claude:<sessionId>#<uuid>      Claude Code 会话消息
 *   inbox:<渠道>/<文件>#<id>        智能体自己记下的原话（如语音、飞书对话、学习记账），
 *                                  追加写在 <vault>/_原始/<渠道>/<日期>.jsonl
 *   note:<文件名>                   学习笔记（Markdown 文件，如 fuxing-study/notes/）
 *   brain:<id>                     旧"忆核大脑"归档库里的原话（只读归档）
 *
 * 消息角色：user 用户 / assistant 助手 / note 智能体自己写的笔记或记账（不是用户原话，不能据此立规范）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sha } from './vault.js'
import { resolveExecutionRef } from './learning.js'

const NOISE_USER = /^\s*(<local-command|<command-name>|<command-message>|<task-notification>|<bash-|\[Request interrupted|Caveat:|Follow the heartbeat|System: \[|Conversation info:|⚠️ The AI service)/
const stripReminders = (s) => String(s || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()

function blocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
}

/**
 * 纠错信号：用户打断、拒绝工具调用、工具报错。最终回答只说明"交付了什么"，这些才说明"哪里需要改变"。
 * 只对这个时间之后的消息生效：更早的分块内容不变、hash 不变，不会把历史对话整批重新提炼。
 */
export const TRACE_SINCE = '2026-12-10T00:00:00Z'
const clipSignal = (s, n = 300) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t }
const toolResultText = (b) => typeof b.content === 'string' ? b.content : blocksText(b.content)

export function correctionSignal(d) {
  if (d.type !== 'user' || !d.timestamp || String(d.timestamp) < TRACE_SINCE) return ''
  const raw = d.message?.content
  const text = stripReminders(blocksText(raw))
  if (/^\s*\[Request interrupted by user for tool use\]/.test(text)) return '用户打断了助手正在进行的工具调用'
  if (/^\s*\[Request interrupted/.test(text)) return '用户打断了助手的回答'
  if (!Array.isArray(raw)) return ''
  const failed = raw.filter((b) => b?.type === 'tool_result' && b.is_error === true)
  if (!failed.length) return ''
  const detail = clipSignal(failed.map(toolResultText).join(' / '))
  if (/doesn't want to proceed|tool use was rejected|user rejected/i.test(detail)) return `用户拒绝了助手的工具调用：${detail}`
  return `工具报错：${detail}`
}

/** 解析一份 Claude Code 会话 jsonl。取人和助手说的话，外加纠错信号（role=signal）；不取普通工具输出与思考。 */
export function readClaudeSession(path) {
  const messages = []
  let sessionId = basename(path, '.jsonl'); let cwd = ''; let title = ''
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue
    let d
    try { d = JSON.parse(line) } catch { continue }
    if (d.type === 'ai-title' && d.title) title = String(d.title)
    if (d.type !== 'user' && d.type !== 'assistant') continue
    if (d.isSidechain || d.isMeta || !d.uuid) continue
    if (d.sessionId) sessionId = d.sessionId
    if (d.cwd && !cwd) cwd = d.cwd
    const signal = correctionSignal(d)
    if (signal) { messages.push({ ref: `claude:${sessionId}#${d.uuid}`, role: 'signal', content: signal, time: d.timestamp || null }); continue }
    const content = stripReminders(blocksText(d.message?.content))
    if (!content) continue
    if (d.type === 'user' && NOISE_USER.test(content)) continue
    if (d.type === 'assistant' && /^(Please run \/login|API Error)/.test(content)) continue
    messages.push({ ref: `claude:${sessionId}#${d.uuid}`, role: d.type, content, time: d.timestamp || null })
  }
  return finish({ key: `claude:${sessionId}`, source: 'claude', title, project: cwd, messages, path })
}

function finish(conv) {
  conv.title = conv.title || (conv.messages.find((m) => m.role === 'user')?.content || '').replace(/\s+/g, ' ').slice(0, 60)
  conv.lastTime = conv.messages.reduce((t, m) => (m.time && m.time > t ? m.time : t), '')
  conv.hash = sha(conv.messages.map((m) => `${m.role}:${m.content}`).join('\n'))
  return conv
}

export function listClaudeSessions(projectsDir, { only = null } = {}) {
  const out = []
  if (!existsSync(projectsDir)) return out
  for (const proj of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!proj.isDirectory()) continue
    for (const f of readdirSync(join(projectsDir, proj.name))) {
      if (!f.endsWith('.jsonl')) continue
      if (only && basename(f, '.jsonl') !== only) continue
      const path = join(projectsDir, proj.name, f)
      try {
        const conv = readClaudeSession(path)
        conv.lastTime = conv.lastTime || statSync(path).mtime.toISOString()
        if (conv.messages.some((m) => m.role === 'user')) out.push(conv)
      } catch { /* 读不了的会话跳过 */ }
    }
  }
  return out
}

/** DSH 的聊天原文：按会话聚合 loop_sources（每轮一条 source）。归档与演示数据不参与。 */
export function listLoopConversations(dbPath) {
  if (!existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const sources = db.prepare(`SELECT id, source_kind, platform, external_conversation_id, title, project, imported_at
      FROM loop_sources WHERE archived_at IS NULL AND platform<>'demo' AND source_kind<>'fixture' ORDER BY imported_at`).all()
    const msgStmt = db.prepare('SELECT id, role, content, original_time, created_at, content_hash FROM loop_messages WHERE source_id=? ORDER BY ordinal')
    const convs = new Map()
    for (const s of sources) {
      const m = /^dsh-auto:([^:]+):/.exec(s.external_conversation_id || '')
      const key = `loop:${m ? decodeURIComponent(m[1]) : s.id}`
      if (!convs.has(key)) convs.set(key, { key, source: 'loop', title: '', project: s.project || '', messages: [], seen: new Set() })
      const conv = convs.get(key)
      for (const r of msgStmt.all(s.id)) {
        if (!['user', 'assistant'].includes(r.role) || !String(r.content).trim()) continue
        if (conv.seen.has(r.content_hash)) continue
        conv.seen.add(r.content_hash)
        conv.messages.push({ ref: `loop:${r.id}`, role: r.role, content: String(r.content), time: r.original_time || r.created_at || s.imported_at })
      }
    }
    return [...convs.values()].filter((c) => c.messages.some((m) => m.role === 'user')).map((c) => { delete c.seen; return finish(c) })
  } finally { db.close() }
}

/** 按 ref 取回原话（给"引用/出处"用）。 */
export function resolveRef(ref, config) {
  if (ref.startsWith("galaxy-link:")) return resolveExecutionRef(ref)
  const loop = /^loop:(.+)$/.exec(ref)
  if (loop && existsSync(config.loopDb)) {
    const db = new DatabaseSync(config.loopDb, { readOnly: true })
    try {
      const r = db.prepare('SELECT m.role, m.content, m.original_time, s.title FROM loop_messages m LEFT JOIN loop_sources s ON s.id=m.source_id WHERE m.id=?').get(loop[1])
      return r ? { ref, role: r.role, content: r.content, time: r.original_time, title: r.title } : null
    } finally { db.close() }
  }
  const cl = /^claude:([^#]+)#(.+)$/.exec(ref)
  if (cl) {
    const conv = listClaudeSessions(config.claudeProjects, { only: cl[1] })[0]
      || (config.remoteSessionsDir ? listClaudeSessions(config.remoteSessionsDir, { only: cl[1] })[0] : null)
    const m = conv?.messages.find((x) => x.ref === ref)
    return m ? { ref, role: m.role, content: m.content, time: m.time, title: conv.title } : null
  }
  const sources = /^inbox:/.test(ref) ? listInboxConversations(config.inboxDir)
    : /^note:/.test(ref) ? listNoteDocs(config.notesDirs)
      : /^brain:/.test(ref) ? listBrainConversations(config.brainDb) : []
  for (const conv of sources) {
    const m = conv.messages.find((x) => x.ref === ref)
    if (m) return { ref, role: m.role, content: m.content, time: m.time, title: conv.title }
  }
  return null
}

/* ------------------------------------------------------------ 智能体自记的原话 */

const CHANNEL = /^[\w一-鿿-]{1,32}$/

/**
 * 往原始层追加一条原话（只追加，从不改写）。给没有自己原话库的入口用：语音、飞书、学习记账。
 * @returns {string} 这条消息的 ref
 */
export function appendInbox(inboxDir, { channel, role = 'user', content, conversation = '', time = new Date().toISOString() }) {
  if (!CHANNEL.test(String(channel || ''))) throw new Error(`渠道名不合法：${channel}`)
  if (!['user', 'assistant', 'note'].includes(role)) throw new Error(`角色只能是 user/assistant/note：${role}`)
  const text = String(content || '').trim()
  if (!text) throw new Error('内容为空')
  const dir = join(inboxDir, channel)
  mkdirSync(dir, { recursive: true })
  const file = `${time.slice(0, 10)}.jsonl`
  const id = `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`
  appendFileSync(join(dir, file), JSON.stringify({ id, conversation: String(conversation || ''), role, content: text, time }) + '\n')
  return `inbox:${channel}/${file}#${id}`
}

export function listInboxConversations(inboxDir) {
  const convs = new Map()
  if (!inboxDir || !existsSync(inboxDir)) return []
  for (const ch of readdirSync(inboxDir, { withFileTypes: true })) {
    if (!ch.isDirectory() || !CHANNEL.test(ch.name)) continue
    for (const f of readdirSync(join(inboxDir, ch.name)).filter((x) => x.endsWith('.jsonl')).sort()) {
      for (const line of readFileSync(join(inboxDir, ch.name, f), 'utf8').split('\n')) {
        if (!line.trim()) continue
        let d
        try { d = JSON.parse(line) } catch { continue }
        if (!d?.id || !['user', 'assistant', 'note'].includes(d.role) || !String(d.content || '').trim()) continue
        // 没指定会话的，按"渠道 + 日期"算一场。
        const key = `inbox:${ch.name}:${d.conversation || basename(f, '.jsonl')}`
        if (!convs.has(key)) convs.set(key, { key, source: 'inbox', channel: ch.name, title: '', project: '', messages: [] })
        convs.get(key).messages.push({ ref: `inbox:${ch.name}/${f}#${d.id}`, role: d.role, content: String(d.content), time: d.time || null })
      }
    }
  }
  return [...convs.values()].map((c) => { c.title = c.title || `${c.channel} · ${c.messages[0].content.replace(/\s+/g, ' ').slice(0, 40)}`; return finish(c) })
}

/** 学习笔记目录：一篇 Markdown 就是一份原始资料。 */
export function listNoteDocs(dirs = []) {
  const out = []
  for (const dir of Array.isArray(dirs) ? dirs : [dirs]) {
    if (!dir || !existsSync(dir)) continue
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.md')).sort()) {
      const path = join(dir, f)
      const content = readFileSync(path, 'utf8').trim()
      if (!content) continue
      const conv = finish({ key: `note:${f}`, source: 'note', title: `学习笔记 · ${basename(f, '.md')}`, project: '', messages: [{ ref: `note:${f}`, role: 'note', content, time: statSync(path).mtime.toISOString() }] })
      out.push(conv)
    }
  }
  return out
}

/**
 * 旧"忆核大脑"（Python 服务）的归档库。只存了用户一侧的原话；
 * 以 dsh: 开头的是当时的 DSH 会话，其余（学习记账、周复盘等）是智能体写的笔记。
 * @param {string[]} skipTexts 已经作为笔记文件存在的内容（避免同一篇笔记从两个来源各提炼一次）
 */
export function listBrainConversations(dbPath, { skipTexts = [] } = {}) {
  if (!dbPath || !existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const strip = (t) => String(t || '').replace(/^(【(脑区|来源)\|[^】]*】)+/, '').replace(/\s+/g, ' ').trim()
  const known = new Set(skipTexts.map((t) => strip(t).slice(0, 80)))
  try {
    const convs = new Map()
    for (const r of db.prepare('SELECT id, conversation_id, text, recorded_at FROM messages ORDER BY recorded_at, id').all()) {
      const text = String(r.text || '').trim()
      if (!text) continue
      const isChat = String(r.conversation_id).startsWith('dsh:')
      if (!isChat && known.has(strip(text).slice(0, 80))) continue
      const key = `brain:${r.conversation_id}`
      if (!convs.has(key)) convs.set(key, { key, source: 'brain', title: isChat ? '' : `忆核归档 · ${r.conversation_id}`, project: '', messages: [] })
      const t = Number(r.recorded_at)
      convs.get(key).messages.push({ ref: `brain:${r.id}`, role: isChat ? 'user' : 'note', content: text, time: Number.isFinite(t) && t > 0 ? new Date(t < 1e12 ? t * 1000 : t).toISOString() : null })
    }
    return [...convs.values()].map(finish)
  } finally { db.close() }
}

/** 把所有 L0 来源读成统一的对话列表。sources 为空 = 全部。 */
export function listAllConversations(config, sources = null) {
  const want = (s) => !sources || sources.includes(s)
  const out = []
  if (want('loop')) out.push(...listLoopConversations(config.loopDb))
  if (want('claude')) out.push(...listClaudeSessions(config.claudeProjects))
  if (want('claude') && config.remoteSessionsDir) out.push(...listClaudeSessions(config.remoteSessionsDir))
  if (want('inbox')) out.push(...listInboxConversations(config.inboxDir))
  const notes = want('notes') || want('brain') ? listNoteDocs(config.notesDirs) : []
  if (want('notes')) out.push(...notes)
  if (want('brain')) out.push(...listBrainConversations(config.brainDb, { skipTexts: notes.map((n) => n.messages[0].content) }))
  return dedupeByKey(out)
}

/**
 * 同一场会话可能有多份副本（本机一份、几台电脑各回传一份），长短不一。
 * 台账按 key 记，若每份都交给提炼，同一个 key 的分块哈希每轮来回翻转，就会被当成新内容反复提炼、反复建卡。
 * 只留消息最多的那份；一样多时留最后修改的。
 */
export function dedupeByKey(convs) {
  const best = new Map()
  for (const c of convs) {
    const prev = best.get(c.key)
    if (!prev || c.messages.length > prev.messages.length
      || (c.messages.length === prev.messages.length && String(c.lastTime || '') > String(prev.lastTime || ''))) best.set(c.key, c)
  }
  return convs.filter((c) => best.get(c.key) === c)
}

const clip = (s, head = 1700, tail = 600) => s.length <= head + tail + 20 ? s : `${s.slice(0, head)}\n…（中间省略 ${s.length - head - tail} 字）…\n${s.slice(-tail)}`

/**
 * 切成带全局 [mN] 编号的提炼分块。分块边界只由前面的内容决定，
 * 所以对话变长时，已提炼过的前几块 hash 不变，不会重复提炼。
 */
export function buildChunks(conv, maxChars = 9000) {
  const chunks = []
  let cur = { index: 0, lines: [], map: new Map(), size: 0 }
  conv.messages.forEach((m, i) => {
    const tag = `m${i + 1}`
    const line = `[${tag}] ${m.role === 'user' ? '用户' : m.role === 'note' ? '笔记' : m.role === 'signal' ? '纠错信号' : '助手'}: ${m.role === 'note' ? clip(m.content, 5200, 1200) : clip(m.content)}`
    if (cur.lines.length && cur.size + line.length > maxChars) {
      chunks.push(cur); cur = { index: chunks.length, lines: [], map: new Map(), size: 0 }
    }
    cur.lines.push(line); cur.map.set(tag, m); cur.size += line.length
  })
  if (cur.lines.length) chunks.push(cur)
  return chunks.map((c) => ({ index: c.index, text: c.lines.join('\n\n'), map: c.map, hash: sha(c.lines.join('\n\n')), hasUser: [...c.map.values()].some((m) => m.role === 'user'), hasNote: [...c.map.values()].some((m) => m.role === 'note') }))
}

/**
 * 新证据是不是只是把旧证据的原话又贴了一遍（同一段提示词/模板在多场会话里复用）。
 * 复述不是印证：同样的字再出现一次，不代表这条经验又被独立验证了一次。
 */
export function repeatsEarlierWords(config, oldRefs = [], newRefs = []) {
  const norm = (ref) => {
    let r = null
    try { r = resolveRef(ref, config) } catch { r = null }
    const t = String(r?.content || '').replace(/\s+/g, '')
    return t.length >= 12 ? t.slice(0, 240) : ''
  }
  const olds = oldRefs.filter((r) => !newRefs.includes(r)).map(norm).filter(Boolean)
  if (!olds.length) return false
  return newRefs.map(norm).filter(Boolean).some((t) => olds.some((o) => o === t || o.startsWith(t) || t.startsWith(o)))
}

const MACHINE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/
const SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/
/**
 * 收下另一台电脑送来的 Claude 会话原文，存到 _原始/远程会话/<机器名>/<会话>.jsonl。
 * 原文照收不改；同一场会话再次送来（会话变长了）就整份替换。
 */
export function receiveRemoteSession(config, { machine, session, content }) {
  if (!MACHINE.test(String(machine || ''))) throw new Error(`机器名不合法：${machine}`)
  if (!SESSION.test(String(session || ''))) throw new Error(`会话号不合法：${session}`)
  const text = String(content || '')
  if (!text.trim()) throw new Error('内容为空')
  if (text.length > 200 * 1024 * 1024) throw new Error('会话太大')
  const first = text.slice(0, text.indexOf('\n') > 0 ? text.indexOf('\n') : text.length)
  try { JSON.parse(first) } catch { throw new Error('不是会话记录（首行不是 JSON）') }
  const dir = join(config.remoteSessionsDir, machine)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${session}.jsonl`)
  const tmp = `${path}.part`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
  return path
}
