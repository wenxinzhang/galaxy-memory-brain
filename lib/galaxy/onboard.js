/**
 * 能力体检：检查同一个 GalaxyVault 下各台机器、各个智能体有没有接好；接入 hook 前先问使用者（见 connect.js）。
 *
 * 做法：把**实体卡当注册表**。凡是 `实体/` 里 status=active、type=硬件设备、正文里给了可连地址
 * 和 `ssh <别名>` 的卡，就当成一台要维护的工作电脑，自动：探活 → 拉它上面的智能体会话 → 入库；
 * 顺带体检本机能力（galaxy 是否在 PATH、大脑是否挂进 DSH、hooks 装了没），缺的能补就补。
 * 每次跑完往 L0 收件箱写一条留痕，别的智能体检索得到，不靠人记得去查。
 */
import { fileURLToPath } from 'node:url'
import { existsSync, lstatSync, readFileSync, symlinkSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { collectHost } from './collect.js'
import { extract, sshAlias, tcpProbe } from './assets.js'
import { appendInbox } from './l0.js'

export function localIps() {
  const out = new Set()
  for (const list of Object.values(networkInterfaces())) for (const a of list || []) if (a.address && a.address.includes('.')) out.add(a.address)
  return out
}

/** 实体卡 → 要维护的主机清单。没有地址或没有 ssh 别名的卡不算。 */
export function discoverHosts({ notes, local = localIps() } = {}) {
  const out = []
  for (const n of notes || []) {
    if (n.kind !== 'entity' || n.status !== 'active') continue
    if (n.meta?.type && n.meta.type !== '硬件设备') continue
    const facts = extract(n.body)
    const ips = facts.ips.filter((ip) => !local.has(ip))
    if (!ips.length) continue // 全是本机地址的卡（"家里 Mac"）不采自己
    const alias = facts.commands.map(sshAlias).find(Boolean)
    if (!alias) continue
    out.push({ title: n.title, alias, ips, path: n.path })
  }
  return out
}

function sh(cmd, args, timeout = 20_000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args)
    let err = ''
    child.stderr.on('data', (b) => { err += b })
    const timer = setTimeout(() => child.kill(), timeout)
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, detail: e.message }) })
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, detail: err.trim().split('\n').slice(-1)[0] || `退出码 ${code}` }) })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 星舟走 Wi-Fi 会瞬断（实测同日 ping 5–264ms，自动任务多次抓到 No route to host），
 *  所以失败后隔 3 秒再试一次；两次都不通才叫不通，并把两次的原因都留下。 */
export async function probe(alias, { tries = 2, runner = sh, wait = sleep } = {}) {
  let last = { ok: false, detail: '未探测' }
  for (let i = 0; i < tries; i++) {
    if (i) await wait(3000)
    last = await runner('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', alias, 'true'], 15_000)
    if (last.ok) return { ...last, attempts: i + 1 }
  }
  return { ...last, attempts: tries }
}

/** 本机能力体检；能自动补的（PATH 软链）在 apply 时补上。 */
/** 本仓库自己的命令行入口：不假设装在哪个目录。 */
const REPO_BIN = fileURLToPath(new URL('../../bin/galaxy.mjs', import.meta.url))

export function checkLocal({ apply = false, home = homedir(), binPath = REPO_BIN } = {}) {
  const rows = []
  const link = join(home, '.local/bin/galaxy')
  const repo = binPath
  if (existsSync(link)) rows.push({ name: 'galaxy 在 PATH', ok: true, detail: link })
  else if (existsSync(repo)) {
    if (apply) { try { symlinkSync(repo, link) } catch { /* 下面复核 */ } }
    rows.push({ name: 'galaxy 在 PATH', ok: apply && existsSync(link), detail: apply ? (existsSync(link) ? `已补软链 ${link}` : '补软链失败') : `缺软链：ln -s ${repo} ${link}` })
  } else rows.push({ name: 'galaxy 在 PATH', ok: false, detail: `找不到大脑仓库 ${repo}` })

  const profile = join(home, '.dsh/profiles/desktop/package.json')
  try {
    const mounted = readFileSync(profile, 'utf8').includes('@fuxing/dsh-brain')
    rows.push({ name: '大脑挂进 DSH', ok: mounted, detail: mounted ? 'bundle 已挂载' : `未挂载：${profile} 里没有 @fuxing/dsh-brain` })
  } catch { rows.push({ name: '大脑挂进 DSH', ok: false, detail: `读不到 ${profile}` }) }

  // Claude Code 在不在 PATH 上决定这条要不要管；没装就跳过，不制造噪音。
  const onPath = (process.env.PATH || '').split(':').some((d) => existsSync(join(d, 'claude')))
  const claudeSettings = join(home, '.claude/settings.json')
  if (!onPath) rows.push({ name: 'Claude Code hooks', ok: true, detail: 'Claude Code 未安装，跳过' })
  const wired = existsSync(claudeSettings) && readFileSync(claudeSettings, 'utf8').includes('galaxy.mjs')
  rows.push({ name: 'Claude Code hooks', ok: wired, detail: wired ? '已接（hooks + MCP）' : '未接：运行 galaxy connect 询问后接入' })
  return rows
}

/**
 * 跑一轮自接。`collect` 与 `probe` 可注入（测试用）。
 * @returns {{hosts:{}, local:{}, saved:number, note:string}}
 */
export async function onboard({
  store, config, days = 3, limit = 20, apply = false, pull = null, prober = probe, portProbe = tcpProbe, collect = collectHost,
  // 接入智能体的 hook 必须先问使用者：默认不装，只有调用方显式传入 install（galaxy connect 或 autoConnect）才装。
  install = null,
} = {}) {
  if (!store) throw Object.assign(new Error('缺少 store'), { status: 400 })
  const notes = store.allNotes("kind='entity' AND status='active'")
  const hosts = discoverHosts({ notes })
  const local = checkLocal({ apply })
  // 能自己装的就自己装：Claude Code 的 hooks + MCP（幂等，装前自动备份）。
  const claudeRow = local.find((r) => r.name === 'Claude Code hooks')
  if (apply && claudeRow && !claudeRow.ok && install) {
    try {
      const res = await install()
      claudeRow.ok = !String(res.mcp).startsWith('failed')
      claudeRow.detail = `已装 hooks（${res.settings}）+ MCP：${res.mcp}`
    } catch (e) { claudeRow.detail = `自动安装失败：${e.message}` }
  }
  const results = []
  let saved = 0
  for (const host of hosts) {
    const row = { ...host, reachable: false, saved: 0, skipped: 0, error: '' }
    const p = apply ? await prober(host.alias) : { ok: true, detail: 'dry-run 未探活' }
    row.reachable = !!p.ok
    if (!p.ok) {
      const ports = await Promise.all(host.ips.map((ip) => portProbe(ip, 22, 1200)))
      const alive = ports.filter((x) => x.open).map((x) => `${x.host}:${x.ms}ms`)
      row.error = `${p.detail}（已重试 ${p.attempts || 1} 次）${alive.length ? `；端口还活着的地址：${alive.join(' ')}` : '；所有地址 22 端口都不通（机器掉线或不在网）'}`
    }
    else if (apply) {
      try {
        const r = await collect({ alias: host.alias, machine: host.alias, destDir: config.remoteSessionsDir, days, limit, apply: true, ...(pull ? { pull } : {}) })
        row.saved = r.saved.length; row.skipped = r.skipped.length
      } catch (e) { row.error = e.message }
      saved += row.saved
    } else row.collected = 'dry-run'
    results.push(row)
  }

  const bad = [...results.filter((r) => r.error), ...local.filter((r) => !r.ok)]
  const note = `${apply ? '自接' : '自接体检(dry-run)'}：主机 ${results.length} 台（可达 ${results.filter((r) => r.reachable).length}，新入库会话 ${saved}）；本机能力 ${local.filter((r) => r.ok).length}/${local.length} 通过`
    + (bad.length ? `；待处理：${bad.map((b) => b.error || b.detail).join(' / ')}` : '')
  // 只把真跑过的结果写进收件箱；dry-run 不落痕，免得污染检索。
  // 留痕写不进就降级：体检结论照常返回，不让沙箱把整轮自接弄成失败。
  // （定时会话默认是受限沙箱，写 GalaxyVault 会要求提权 —— 写留痕这件事交给 launchd 那条无沙箱的任务。）
  let noteError = ''
  if (config?.inboxDir && apply) {
    try { appendInbox(config.inboxDir, { channel: 'onboard', role: 'note', content: note, conversation: `onboard:${new Date().toISOString().slice(0, 10)}` }) }
    catch (e) { noteError = e.message }
  }
  return { hosts: results, local, saved, apply, note, ...(noteError ? { noteError } : {}) }
}
