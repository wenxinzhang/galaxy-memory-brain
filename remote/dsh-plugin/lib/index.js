/**
 * @fuxing/dsh-galaxy-remote — 让这台电脑的 DSH 用家里 Mac 上的星河大脑（唯一的大脑）。
 *
 * 本机不存记忆、不跑模型，只是又一个入口，全部走 SSH：
 *   - 每个会话第一次提问前：向 Mac 要「常驻规范」（大脑从已确认的原则编译出的做事规矩），注入一次；
 *   - 每轮提问前：向 Mac 要一段与问题相关的简报，作为一条插件消息注入本轮上下文；
 *   - 每轮正常结束后：把本轮人和助手说的话追加到本机暂存文件，稍后整份送到 Mac 的
 *     `galaxy receive`，由 Mac 存入原始层并提炼。
 * 主动查/记的工具（brain_recall、brain_note 等）由同一个 bundle 里的 MCP 条目提供。
 *
 * 任何失败只记日志：连不上 Mac 时只是没有记忆，不能挡住对话。
 * 只用 Node 内置模块，不依赖宿主以外的包。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, statSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

export const name = 'galaxy-remote'
export const inject = []

const SOURCE = 'plugin:@fuxing/dsh-galaxy-remote'
const DEFAULTS = {
  host: '',
  remoteCommand: '',
  briefTimeoutMs: 9000,
  uploadDelayMs: 30000,
  inject: true,
  norms: true,
  normsAudience: 'agent',
  normsTtlMs: 600000,
  upload: true,
  spoolDir: '',
  machine: '',
}
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2']

const messageText = (message) => typeof message?.content === 'string'
  ? message.content
  : (message?.content || []).filter((p) => p?.type === 'text').map((p) => p.text).join('\n')
const owned = (message) => message?.source?.kind === SOURCE
const briefMessage = (text) => ({ id: randomUUID(), role: 'user', source: { kind: SOURCE }, content: [{ type: 'text', text }] })
const sessionIdOf = (agent) => agent?.session?.id ?? agent?.sessionId
/** Mac 端 receive 只收 [A-Za-z0-9_-]、8~80 位、字母数字开头的会话号。 */
export const safeSessionId = (id) => {
  const s = String(id || '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 80)
  return s.length >= 8 ? s : ''
}

export function createGalaxyRemote(config = {}, { logger, spawnImpl = spawn } = {}) {
  const cfg = { ...DEFAULTS, ...Object.fromEntries(Object.entries(config || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
  const spoolDir = cfg.spoolDir || join(homedir(), '.dsh', 'galaxy-remote', 'spool')
  const machine = (cfg.machine || `${hostname()}-dsh`).replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+/, '').slice(0, 40) || 'remote-dsh'
  const warn = (text) => logger?.warn?.(`[galaxy-remote] ${text}`)

  const remote = (args, opts) => spawnImpl('ssh', [...SSH_OPTS, cfg.host, `${cfg.remoteCommand} ${args}`], { windowsHide: true, ...opts })

  /** 在 Mac 上跑一条 galaxy 命令并取回标准输出。超时、连不上、退出码非 0 都返回空串。 */
  function run(args, input, timeoutMs) {
    return new Promise((resolve) => {
      let out = ''; let done = false
      const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } }
      let child
      try { child = remote(args, { stdio: ['pipe', 'pipe', 'ignore'] }) } catch { return finish('') }
      const timer = setTimeout(() => { try { child.kill() } catch {} finish('') }, timeoutMs)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (d) => { out += d })
      child.on('error', () => finish(''))
      child.on('close', (code) => finish(code === 0 ? out : ''))
      child.stdin.on('error', () => {})
      child.stdin.end(input || '')
    })
  }

  /** 向 Mac 要简报。没有相关内容时返回空串。 */
  async function brief({ prompt, cwd, session }) {
    const out = await run('hook prompt', JSON.stringify({ prompt, cwd: cwd || '', session_id: session || '' }), cfg.briefTimeoutMs)
    if (!out.trim()) return ''
    try { return String(JSON.parse(out).hookSpecificOutput?.additionalContext || '') } catch { return '' }
  }

  /** 向 Mac 要常驻规范。取到的结果缓存一段时间；取不到时沿用上一次的，一分钟后再试。 */
  let normsCache = { at: 0, text: '' }
  async function norms() {
    if (Date.now() - normsCache.at < cfg.normsTtlMs) return normsCache.text
    const audience = String(cfg.normsAudience).replace(/[^a-z]/g, '') || 'agent'
    const out = (await run(`norms --audience ${audience}`, '', cfg.briefTimeoutMs)).trim()
    normsCache = out.startsWith('#') ? { at: Date.now(), text: out } : { at: Date.now() - cfg.normsTtlMs + 60000, text: normsCache.text }
    return normsCache.text
  }

  /* ---------------------------------------------------------------- 提问前注入 */

  const injected = new Map() // 会话 → { turn, text }
  const normsGiven = new Set() // 已经给过常驻规范的会话
  async function onPreStep(payload, next) {
    const decision = await next()
    if (cfg.inject === false || !decision || typeof decision !== 'object' || decision.kind === 'reject') return decision
    try {
      const id = sessionIdOf(payload.agent)
      if (!id) return decision
      const last = injected.get(id)
      if (last && last.turn === payload.turn) return decision // 一轮只问一次；后续 step 是工具往返
      const query = (payload.messages || [])
        .filter((m) => m.role === 'user' && !owned(m) && (!m.source || m.source.kind === 'user'))
        .map(messageText).join('\n').trim()
      if (!query) return decision // 不是人发起的一轮
      injected.set(id, { turn: payload.turn, text: last?.text || '' })
      // 规范不看问题、一个会话给一次；简报看问题、每轮都问（极短的应答和斜杠命令不值得检索）。两路并行，不叠加等待。
      const wantNorms = cfg.norms !== false && !normsGiven.has(id)
      const wantBrief = query.length >= 4 && !query.startsWith('/')
      const [rules, text] = await Promise.all([
        wantNorms ? norms() : '',
        wantBrief ? brief({ prompt: query.slice(0, 4000), cwd: payload.agent?.session?.header?.cwd, session: safeSessionId(id) }) : '',
      ])
      const extra = []
      if (rules) { normsGiven.add(id); extra.push(briefMessage(rules)) }
      if (text && text !== last?.text) { injected.set(id, { turn: payload.turn, text }); extra.push(briefMessage(text)) } // 和上一轮一样的简报不重复占上下文
      return extra.length ? { ...decision, messages: [...(decision.messages || []), ...extra] } : decision
    } catch (error) {
      warn(`简报不可用：${error?.message || error}`)
      return decision
    }
  }

  /* ---------------------------------------------------------------- 对话回传 */

  const turnStart = new Map() // 会话 → { turn, startSeq }
  const written = new Map() // 会话 → 已写进暂存文件的消息号
  const timers = new Map() // 会话 → 待上传的定时器
  const spoolPath = (sid) => join(spoolDir, `${sid}.jsonl`)

  function writtenSet(sid) {
    if (written.has(sid)) return written.get(sid)
    const set = new Set()
    const path = spoolPath(sid)
    if (existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line) continue
        try { const d = JSON.parse(line); if (d.uuid) set.add(d.uuid) } catch { /* 坏行跳过 */ }
      }
    }
    written.set(sid, set)
    return set
  }

  /** 把一轮里人和助手说的话追加到暂存文件（Claude Code 会话 jsonl 的行格式，Mac 端按它解析）。 */
  function capture(session, startSeq, endSeq, turn) {
    const sid = safeSessionId(session.id)
    if (!sid) return 0
    const at = (seq) => typeof session.eventAt === 'function' ? session.eventAt(seq) : session.events?.find((e) => e.seq === seq)
    const seen = writtenSet(sid)
    const cwd = session.header?.cwd || ''
    const lines = []
    for (let seq = startSeq + 1; seq < endSeq; seq++) {
      const entry = at(seq)
      const message = entry?.type === 'user/message' ? entry.data
        : entry?.type === 'assistant/message' && entry.data?.turn === turn && !entry.data.interrupted ? entry.data.message : null
      if (!message || !['user', 'assistant'].includes(message.role)) continue
      // 只取人亲口说的和助手的回答：插件注入的简报、工具结果、系统消息都不回传。
      if (message.role === 'user' && message.source?.kind !== 'user') continue
      const content = messageText(message).trim()
      if (!content) continue
      const uuid = String(message.id || `${sid}-seq-${seq}`)
      if (seen.has(uuid)) continue
      seen.add(uuid)
      lines.push(JSON.stringify({ type: message.role, uuid, sessionId: sid, cwd, timestamp: new Date().toISOString(), entry: 'dsh', message: { role: message.role, content } }))
    }
    if (!lines.length) return 0
    mkdirSync(spoolDir, { recursive: true })
    appendFileSync(spoolPath(sid), lines.join('\n') + '\n')
    return lines.length
  }

  /** 把暂存的整份会话送到 Mac（覆盖同名会话文件），由 Mac 在后台提炼。 */
  function upload(sid) {
    const path = spoolPath(sid)
    try {
      if (!existsSync(path) || statSync(path).size === 0) return false
      const fd = openSync(path, 'r')
      const child = remote(`receive --machine ${machine} --session ${sid}`, { stdio: [fd, 'ignore', 'ignore'] })
      child.on('error', (error) => warn(`回传失败：${error?.message || error}`))
      child.on('close', (code) => { try { closeSync(fd) } catch {} if (code !== 0) warn(`回传失败：ssh 退出码 ${code}（下一轮结束时会整份重传）`) })
      return true
    } catch (error) { warn(`回传失败：${error?.message || error}`); return false }
  }

  function scheduleUpload(sid, delay = cfg.uploadDelayMs) {
    clearTimeout(timers.get(sid))
    const timer = setTimeout(() => { timers.delete(sid); upload(sid) }, delay)
    timer.unref?.()
    timers.set(sid, timer)
  }

  function onSessionEvent(session, event) {
    if (cfg.upload === false) return
    try {
      if (event.type === 'turn/start') turnStart.set(session.id, { turn: event.data?.turn, startSeq: event.seq })
      if (event.type !== 'turn/end') return
      const current = turnStart.get(session.id)
      turnStart.delete(session.id)
      if (event.data?.reason?.kind !== 'completed') return
      const start = current?.turn === event.data.turn ? current.startSeq : null
      if (!Number.isInteger(start) || !Number.isInteger(event.seq)) return
      if (capture(session, start, event.seq, event.data.turn)) scheduleUpload(safeSessionId(session.id))
    } catch (error) { warn(`本轮对话没有记下：${error?.message || error}`) }
  }

  function onSessionDisposed(session) {
    const id = session?.id ?? session
    injected.delete(id); turnStart.delete(id); normsGiven.delete(id)
    const sid = safeSessionId(id)
    if (sid && timers.has(sid)) { clearTimeout(timers.get(sid)); timers.delete(sid); upload(sid) }
    written.delete(sid)
  }

  /** 卸载或退出时把还没送走的会话立刻送出。 */
  function flush() {
    for (const [sid, timer] of timers) { clearTimeout(timer); upload(sid) }
    timers.clear()
  }

  return { onPreStep, onSessionEvent, onSessionDisposed, flush, brief, norms, upload, capture, machine, spoolDir }
}

export function apply(ctx, config) {
  const merged = { ...DEFAULTS, ...Object.fromEntries(Object.entries(config || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
  if (!merged.host || !merged.remoteCommand) {
    ctx.logger?.warn?.('[galaxy-remote] 未配置 host / remoteCommand，星河大脑远程入口未启用')
    return
  }
  const remote = createGalaxyRemote(config, { logger: ctx.logger })
  ctx.on('agent/pre-step', remote.onPreStep)
  ctx.on('session/event', remote.onSessionEvent)
  ctx.on('session/disposed', remote.onSessionDisposed)
  ctx.effect?.(() => () => remote.flush(), 'galaxy-remote: flush pending uploads')
  ctx.logger?.info?.(`[galaxy-remote] 已接入星河大脑：${{ ...DEFAULTS, ...config }.host}（本机标识 ${remote.machine}）`)
}
