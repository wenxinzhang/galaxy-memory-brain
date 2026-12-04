/** 大脑宿主可选的向量服务和网关。智能体应用由自己的启动入口管理。 */
import { spawn } from 'node:child_process'
import { mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const expandHome = (p) => { const s = String(p || '').trim(); return s.startsWith('~') ? join(homedir(), s.slice(1)) : s }

/** 向量服务常驻：DSH 桌面是长活进程，插件启动时探活 8781，不在就拉起 embed_server.py。 */
function ensureEmbedServer(config, logger) {
  const dir = expandHome(config.embedAutostartDir)
  if (!dir) return
  let started = false
  const start = () => {
    if (started) return
    started = true
    try {
      const log = openSync(join(dir, 'logs-embed.log'), 'a')
      const child = spawn(join(dir, '.venv-embed/bin/python'), ['embed_server.py', '8781'], {
        cwd: dir,
        env: { ...process.env, HF_HOME: join(dir, 'hf-cache') },
        stdio: ['ignore', log, log],
      })
      child.on('error', (e) => logger?.warn?.('embed autostart failed: ' + e.message))
      child.unref()
      logger?.info?.('embed server autostart spawned pid=' + child.pid)
    } catch (e) {
      logger?.warn?.('embed autostart error: ' + e.message)
    }
  }
  fetch('http://127.0.0.1:8781/health', { signal: AbortSignal.timeout(1500) })
    .then((r) => { if (!r.ok) start() })
    .catch(() => start())
}

/** ChatGPT Action 网关常驻：:8783 探活不在就拉起 brain_gateway.py；cloudflared quick tunnel
 *  用 pidfile 防重复——隧道进程 detached 存活时重启 DSH 不会换 trycloudflare URL。 */
function ensureGateway(config, logger) {
  if (config.gatewayEnabled === false) return
  const dir = expandHome(config.embedAutostartDir)
  if (!dir) return
  let started = false
  const start = () => {
    if (started) return
    started = true
    try {
      const log = openSync(join(dir, 'logs-gateway.log'), 'a')
      const child = spawn('/usr/bin/python3', ['brain_gateway.py'], {
        cwd: dir, stdio: ['ignore', log, log], detached: true,
      })
      child.on('error', (e) => logger?.warn?.('gateway autostart failed: ' + e.message))
      child.unref()
      logger?.info?.('brain gateway autostart spawned pid=' + child.pid)
    } catch (e) { logger?.warn?.('gateway autostart error: ' + e.message) }
  }
  fetch('http://127.0.0.1:8783/health', { signal: AbortSignal.timeout(1500) })
    .then((r) => { if (!r.ok) start() })
    .catch(() => start())
  try {
    const brainDir = join(dir, 'brain')
    mkdirSync(brainDir, { recursive: true })
    const pidFile = join(brainDir, 'tunnel.pid')
    let alive = false
    try {
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      if (pid > 0) { process.kill(pid, 0); alive = true }
    } catch { /* 无 pidfile 或进程已退出 */ }
    if (!alive) {
      const log = openSync(join(dir, 'logs-tunnel.log'), 'a')
      const child = spawn(join(dir, 'bin', 'cloudflared'), ['tunnel', '--url', 'http://127.0.0.1:8783', '--no-autoupdate'], {
        cwd: dir, stdio: ['ignore', log, log], detached: true,
      })
      child.on('error', (e) => logger?.warn?.('tunnel autostart failed: ' + e.message))
      child.unref()
      try { writeFileSync(pidFile, String(child.pid)) } catch (e) { logger?.warn?.('tunnel pidfile write failed: ' + e.message) }
      logger?.info?.('cloudflared tunnel autostart spawned pid=' + child.pid)
    }
  } catch (e) { logger?.warn?.('tunnel autostart error: ' + e.message) }
}

export function startHostServices(config, logger) {
  if (config.embedAutostart !== false) ensureEmbedServer(config, logger)
  ensureGateway(config, logger)
}
