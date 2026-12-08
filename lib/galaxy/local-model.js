/**
 * 自主学习专用的本地模型客户端（与 llm.js 的模型链完全分开）。
 *
 * 只做一件事：把请求送到「已核实是本机部署」的模型，别的一概拒绝。
 * - 地址白名单：只认 http://127.0.0.1 / ::1 / localhost，且必须写端口；https、域名、内网别的机器都拒。
 * - 不走代理：用 node:http 直连，不读 HTTP(S)_PROXY；不跟随重定向（3xx 直接报错）；没有回退链。
 * - 只在 localhost 不够：监听端口的进程要在 backend.command 登记的程序里，模型权重要在本机磁盘上，
 *   监听进程（含子进程）不能有正在进行的对外连接（否则可能是转发到云端的代理）。
 * - 回包里的 model 必须等于请求的模型；缺模型、核实不过都如实报错（code=LOCAL_MODEL_UNAVAILABLE），留给续行。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { request } from 'node:http'
import { isAbsolute, join, resolve } from 'node:path'
import { normalize } from './llm.js'

export const LOCAL_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

export class LocalModelError extends Error {
  constructor(message, code = 'LOCAL_MODEL_UNAVAILABLE', detail = {}) { super(message); this.code = code; this.detail = detail }
}

/** 读 <vault>/.galaxy/config.json 里的 selfLearn 段（不改共享的 config.js）。环境变量 GALAXY_SELF_LEARN=1 可临时打开。 */
export function loadSelfLearnConfig(config) {
  let file = {}
  const p = join(config.stateDir, 'config.json')
  if (existsSync(p)) { try { file = JSON.parse(readFileSync(p, 'utf8')).selfLearn || {} } catch { file = {} } }
  return {
    enabled: file.enabled === true || process.env.GALAXY_SELF_LEARN === '1',
    chat: { endpoint: '', model: '', extraBody: { chat_template_kwargs: { enable_thinking: false } }, timeoutMs: 600_000, maxTokens: 4000, backend: null, ...(file.chat || {}) },
    embed: { endpoint: '', model: '', timeoutMs: 30_000, backend: null, ...(file.embed || {}) },
    maxReflections: Number(file.maxReflections ?? 2),
    maxOps: Number(file.maxOps ?? 12),
  }
}

/** 地址白名单：协议、主机、端口逐项核对。返回 { host, port, path }。 */
export function checkLocalUrl(raw) {
  let u
  try { u = new URL(String(raw || '')) } catch { throw new LocalModelError(`模型地址无效：${raw}`, 'CLOUD_BLOCKED') }
  if (u.protocol !== 'http:') throw new LocalModelError(`只允许本机 http 地址，拒绝 ${u.protocol}//${u.hostname}`, 'CLOUD_BLOCKED')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (!LOCAL_HOSTS.has(host)) throw new LocalModelError(`只允许本机地址，拒绝 ${host}`, 'CLOUD_BLOCKED')
  if (!u.port) throw new LocalModelError('本机模型地址必须写明端口', 'CLOUD_BLOCKED')
  if (u.username || u.password) throw new LocalModelError('本机模型地址不能带账号', 'CLOUD_BLOCKED')
  return { host: host === 'localhost' ? '127.0.0.1' : host, port: Number(u.port), path: u.pathname.replace(/\/+$/, '') }
}

/** 直连本机的一次 HTTP 请求：不走代理、不跟随重定向。 */
export function localHttp(url, { method = 'GET', body = null, timeoutMs = 30_000, path = '' } = {}) {
  const t = checkLocalUrl(url)
  return new Promise((ok, fail) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body))
    const req = request({ host: t.host, port: t.port, path: `${t.path}${path}` || '/', method, agent: false,
      headers: { 'Content-Type': 'application/json', ...(data ? { 'Content-Length': data.length } : {}) } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        if (res.statusCode >= 300 && res.statusCode < 400) return fail(new LocalModelError(`本机模型返回重定向 ${res.statusCode}（${res.headers.location || ''}），拒绝跟随`, 'CLOUD_BLOCKED'))
        if (res.statusCode >= 400) return fail(new LocalModelError(`本机模型 HTTP ${res.statusCode}`, 'LOCAL_MODEL_UNAVAILABLE', { status: res.statusCode }))
        try { ok(JSON.parse(text)) } catch { fail(new LocalModelError('本机模型返回的不是 JSON', 'LOCAL_MODEL_UNAVAILABLE')) }
      })
    })
    req.setTimeout(timeoutMs, () => req.destroy(new LocalModelError(`本机模型超时（${timeoutMs}ms）`, 'LOCAL_MODEL_UNAVAILABLE')))
    req.on('error', (e) => fail(e instanceof LocalModelError ? e : new LocalModelError(`连不上本机模型：${e.code || e.message}`, 'LOCAL_MODEL_UNAVAILABLE')))
    if (data) req.write(data)
    req.end()
  })
}

/* ------------------------------------------------------------ 后端核实 */

const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }) } catch (e) { return e.stdout || '' } }

/** 真实探针：lsof / ps。测试里换成假的。 */
export const systemProbe = {
  listener(port) {
    const out = run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'])
    const pid = /^p(\d+)/m.exec(out)?.[1]
    return pid ? Number(pid) : null
  },
  command(pid) { return run('ps', ['-o', 'command=', '-p', String(pid)]).trim() },
  cwd(pid) { return /^n(.+)$/m.exec(run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']))?.[1] || '' },
  children(pid) { return run('pgrep', ['-P', String(pid)]).split('\n').filter(Boolean).map(Number) },
  openFiles(pid) { return run('lsof', ['-nP', '-p', String(pid), '-Fn']).split('\n').filter((l) => l.startsWith('n/')).map((l) => l.slice(1)) },
  connections(pid) {
    // 只取 TCP：返回 [{ state, local, remote }]
    const out = run('lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-FnT'])
    const rows = []; let cur = null
    for (const l of out.split('\n')) {
      if (l.startsWith('n')) { cur = { name: l.slice(1), state: '' }; rows.push(cur) } else if (l.startsWith('TST=') && cur) cur.state = l.slice(4)
    }
    return rows.filter((r) => r.name.includes('->')).map((r) => { const [local, remote] = r.name.split('->'); return { state: r.state, local, remote } })
  },
}

const isLoopback = (addr) => /^(127\.|\[::1\]|::1|localhost)/.test(addr)

/**
 * 核实某个本机地址背后真的是本地部署的模型。
 * backend: { command: [可执行文件或脚本绝对路径前缀…], weights: [权重文件或目录…], requireOpenWeights?: bool }
 */
export function verifyBackend(endpoint, backend, probe = systemProbe) {
  const t = checkLocalUrl(endpoint)
  if (!backend || !Array.isArray(backend.command) || !backend.command.length || !Array.isArray(backend.weights) || !backend.weights.length) {
    throw new LocalModelError(`没有登记 ${endpoint} 的后端身份（selfLearn.*.backend.command / weights），无法证明它是本地模型`, 'BACKEND_UNVERIFIED')
  }
  const pid = probe.listener(t.port)
  if (!pid) throw new LocalModelError(`端口 ${t.port} 没有进程在监听：本地模型没启动`, 'LOCAL_MODEL_UNAVAILABLE')
  const command = probe.command(pid)
  const cwd = probe.cwd(pid)
  // 解释器 + 相对脚本（python embed_server.py）：把脚本按 cwd 补成绝对路径再比
  const words = command.split(/\s+/).map((w) => (w && !isAbsolute(w) && /\.(py|mjs|js)$/.test(w) && cwd ? resolve(cwd, w) : w))
  const allowed = backend.command.map((c) => resolve(c))
  const hit = words.find((w) => allowed.some((a) => w === a || w.startsWith(a.endsWith('/') ? a : `${a}/`)))
  if (!hit) throw new LocalModelError(`端口 ${t.port} 的监听进程不是登记的本地模型程序：${command.slice(0, 160)}`, 'BACKEND_UNVERIFIED', { pid, command })
  const tree = [pid]
  for (let i = 0; i < tree.length && tree.length < 64; i++) for (const c of probe.children(tree[i])) if (!tree.includes(c)) tree.push(c)
  const weights = backend.weights.map((w) => resolve(String(w)))
  const missing = weights.filter((w) => !existsSync(w))
  if (missing.length === weights.length) throw new LocalModelError(`登记的模型权重不在本机：${missing.join('、')}`, 'BACKEND_UNVERIFIED')
  const real = [...new Set(weights.filter((w) => existsSync(w)).flatMap((w) => [w, realpathSync(w)]))]
  let open = []
  if (backend.requireOpenWeights) {
    open = [...new Set(tree.flatMap((p) => probe.openFiles(p)).filter((f) => real.some((w) => f === w || f.startsWith(`${w}/`))))]
    if (!open.length) throw new LocalModelError('监听进程没有打开登记的权重文件：推理可能不在本机', 'BACKEND_UNVERIFIED', { pid })
  }
  const conns = tree.flatMap((p) => probe.connections(p).map((c) => ({ ...c, pid: p })))
  const port = `:${t.port}`
  // 别人连进来（本地端口是监听端口）不算；它主动连出去、且连接还活着的才算
  const outbound = conns.filter((c) => !c.local.endsWith(port))
  const live = outbound.filter((c) => c.state === 'ESTABLISHED' || c.state === 'SYN_SENT')
  if (live.length) throw new LocalModelError(`本地模型进程正在对外连接（${live.map((c) => c.remote).join('、')}），可能是转发代理`, 'BACKEND_UNVERIFIED', { pid, live })
  const warnings = outbound.map((c) => `${c.pid} → ${c.remote} ${c.state}${isLoopback(c.remote) ? '（本机端口，可能是代理，已断开）' : ''}`)
  return { endpoint, pid, command: command.slice(0, 300), program: hit, tree, weights: real, open_weights: open.slice(0, 4), warnings, checked_at: new Date().toISOString() }
}

/* ------------------------------------------------------------ 客户端 */

/**
 * @param sl loadSelfLearnConfig 的结果
 * @param opts.probe 后端探针（测试用）；opts.skipBackendCheck 只给单元测试用，结果会标 unverified
 */
export function createLocalModel(sl, { probe = systemProbe, skipBackendCheck = false } = {}) {
  if (!sl.chat.endpoint || !sl.chat.model) throw new LocalModelError('没有配置本地出题/演练模型（selfLearn.chat.endpoint / model）')
  if (!sl.embed.endpoint || !sl.embed.model) throw new LocalModelError('没有配置本地向量模型（selfLearn.embed.endpoint / model）')
  checkLocalUrl(sl.chat.endpoint); checkLocalUrl(sl.embed.endpoint)
  const evidence = { chat: null, embed: null, calls: 0, embeds: 0, models: new Set() }

  async function verify() {
    if (skipBackendCheck) { evidence.chat = { unverified: true }; evidence.embed = { unverified: true }; return evidence }
    evidence.chat = verifyBackend(sl.chat.endpoint, sl.chat.backend, probe)
    evidence.embed = verifyBackend(sl.embed.endpoint, sl.embed.backend, probe)
    // 服务自己报的模型清单里必须有登记的模型
    const list = await localHttp(sl.chat.endpoint, { path: '/models', timeoutMs: 10_000 })
    const ids = (list?.data || []).flatMap((m) => [m.id, ...(m.aliases || [])])
    if (!ids.includes(sl.chat.model)) throw new LocalModelError(`本机服务没有加载模型 ${sl.chat.model}（现有：${ids.join('、') || '无'}）`)
    evidence.chat.served = ids.slice(0, 6)
    return evidence
  }

  async function chat(messages, { maxTokens = sl.chat.maxTokens, temperature = 0.2 } = {}) {
    const data = await localHttp(sl.chat.endpoint, { method: 'POST', path: '/chat/completions', timeoutMs: sl.chat.timeoutMs,
      body: { model: sl.chat.model, messages, temperature, max_tokens: maxTokens, stream: false, ...(sl.chat.extraBody || {}) } })
    if (data?.model && data.model !== sl.chat.model) throw new LocalModelError(`回包模型 ${data.model} 与登记的 ${sl.chat.model} 不符`, 'BACKEND_UNVERIFIED')
    const choice = data?.choices?.[0]
    if (choice?.finish_reason === 'length') throw new LocalModelError('本地模型输出被截断', 'TRUNCATED')
    evidence.calls++; evidence.models.add(data?.model || sl.chat.model)
    return choice?.message?.content ?? ''
  }

  async function embed(inputs, { timeout = sl.embed.timeoutMs } = {}) {
    if (!inputs.length) return []
    const data = await localHttp(sl.embed.endpoint, { method: 'POST', timeoutMs: timeout, body: { model: sl.embed.model, input: inputs } })
    const rows = [...(data?.data || [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    if (rows.length !== inputs.length) throw new LocalModelError('向量数量与输入不一致')
    evidence.embeds += inputs.length
    return rows.map((r) => normalize(Float32Array.from(r.embedding)))
  }

  return {
    chat, embed, verify, evidence,
    chain: [sl.chat.model], get lastModel() { return sl.chat.model },
    summary: () => ({ chat_model: sl.chat.model, chat_endpoint: sl.chat.endpoint, embed_model: sl.embed.model, embed_endpoint: sl.embed.endpoint,
      chat_backend: evidence.chat, embed_backend: evidence.embed, chat_calls: evidence.calls, embed_inputs: evidence.embeds }),
  }
}

/**
 * 运行期间封死进程里的 fetch：自主学习只走上面的 node:http 本机直连，
 * 任何走 fetch 的请求（包括 llm.js 的云端模型链）都直接失败。返回恢复函数。
 */
export function blockFetch() {
  const original = globalThis.fetch
  const blocked = []
  globalThis.fetch = async (url) => {
    blocked.push(String(url?.url || url).slice(0, 120))
    throw new LocalModelError(`自主学习运行期间禁止 fetch：${String(url?.url || url).slice(0, 80)}`, 'CLOUD_BLOCKED')
  }
  return { blocked, restore: () => { globalThis.fetch = original } }
}
