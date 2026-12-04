/**
 * 命名资产解析器：把「用户嘴里的名字」直接变成「可执行的进入方式」。
 *
 * 为什么存在：设备与工作环境的配置散在各个智能体的私有目录里（Codex 的
 * `~/.codex/work-computers/<别名>/`、`~/.ssh/config`、Obsidian 实体卡），共享大脑
 * 只知道自己写进去的那部分。靠全盘 grep 或向量检索能"碰巧"找到，但每个智能体每轮都
 * 要重新碰一次。这里把那一步固化成一条确定性命令，任何智能体一条命令拿到同一个答案。
 *
 * 凭据只报告**位置**，永不读取或输出内容。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import net from 'node:net'
import { spawnSync } from 'node:child_process'

/** 各智能体登记命名主机的位置。接进新智能体时在这里加一行。 */
export const AGENT_SITES = [
  { agent: 'codex', path: '~/.codex/work-computers', kind: 'dir' },
  { agent: 'ssh', path: '~/.ssh/config', kind: 'ssh_config' },
  { agent: 'dsh', path: '~/.dsh/profiles', kind: 'dir' },
]

const IP = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g
const expand = (p) => String(p || '').replace(/^~(?=$|\/)/, homedir())
const lower = (s) => String(s || '').toLowerCase()

/** 递归解析 ssh_config（含 Include），返回 Host 别名 → 连接参数。 */
export function sshHosts(file, { depth = 0, seen = new Set() } = {}) {
  const path = expand(file)
  if (depth > 3 || seen.has(path) || !existsSync(path)) return []
  seen.add(path)
  let text = ''
  try { text = readFileSync(path, 'utf8') } catch { return [] }
  const out = []
  let cur = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const inc = /^Include\s+(.+)$/i.exec(line)
    if (inc) {
      for (const f of inc[1].trim().split(/\s+/)) out.push(...sshHosts(f, { depth: depth + 1, seen }))
      continue
    }
    const host = /^Host\s+(.+)$/i.exec(line)
    if (host) {
      cur = { file: path, aliases: host[1].trim().split(/\s+/).filter((a) => a !== '*') }
      out.push(cur)
      continue
    }
    if (!cur) continue
    const kv = /^(\w+)\s+(.+)$/i.exec(line)
    if (kv) cur[kv[1].toLowerCase()] = expand(kv[2].replace(/^"|"$/g, ''))
  }
  return out.filter((h) => h.aliases?.length)
}

/** 扫描各智能体的登记处，返回"谁在哪里登记了这个名字"。 */
export function scanSites(name, sites = AGENT_SITES) {
  const needle = lower(name)
  const found = []
  for (const site of sites) {
    const root = expand(site.path)
    if (site.kind === 'dir') {
      let entries = []
      try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        if (!e.isDirectory() || !lower(e.name).includes(needle)) continue
        const dir = join(root, e.name)
        const files = readdirSync(dir).filter((f) => !f.startsWith('.'))
        found.push({ agent: site.agent, where: join(dir, files[0] ? '' : ''), detail: files.join(', ') })
      }
      continue
    }
    for (const h of sshHosts(root)) {
      const hit = h.aliases.find((a) => lower(a).includes(needle))
      if (!hit) continue
      found.push({
        agent: `ssh:${h.file.replace(homedir(), '~')}`, where: `Host ${hit}`,
        detail: [h.hostname && `HostName ${h.hostname}`, h.user && `User ${h.user}`,
          h.port && `Port ${h.port}`, h.identityfile && `IdentityFile ${h.identityfile.replace(homedir(), '~')}`]
          .filter(Boolean).join(' · '),
      })
    }
  }
  return found
}

/**
 * 只取属于这台资产的主机地址：
 * 跳过网关/DNS/路由所在行、网段地址，以及**别的实体**被提到的那一行
 * （卡里写「家里 Mac 192.168.50.6 同网段」不该把人家也探一遍）。
 */
function ipsOf(text, foreign = []) {
  const keep = []
  for (const line of String(text).split(/\r?\n/)) {
    if (/网关|DNS|路由|\bvia\b/i.test(line)) continue
    // 卡里写「不能进 / 不推荐 / 只记录」的地址，只作为知识存在，绝不探测连接。
    if (/不能进|不推荐|别连|不要连|仅记录|勿连/.test(line)) continue
    if (foreign.some((name) => name && line.includes(name))) continue
    for (const ip of line.match(IP) || []) if (!/^(0\.|127\.|255\.)/.test(ip) && !ip.endsWith('.0')) keep.push(ip)
  }
  return [...new Set(keep)]
}

/** 从实体卡正文里抽地址、进入命令、凭据位置、最近实测时间。 */
export function extract(body, foreign = [], declared = []) {
  const text = String(body || '')
  const commands = []
  for (const block of text.matchAll(/```[a-z]*\r?\n([\s\S]*?)```/g)) {
    for (const line of block[1].split(/\r?\n/)) {
      const s = line.trim()
      if (/^(ssh|scp|rsync|ping|curl|node|zerotier-cli)\b/.test(s) && s.length <= 200) commands.push(s)
    }
  }
  const verified = [...text.matchAll(/@(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]).sort()
  return {
    // 卡片明说过地址就只信它，避免正文里提到的第三台机器（网关、控制器、别家的主机）被当成本资产探测。
    ips: (() => {
      const declaredIps = (Array.isArray(declared) ? declared : []).map(String).filter((x) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(x))
      return declaredIps.length ? declaredIps : ipsOf(text, foreign)
    })(),
    commands: [...new Set(commands)],
    creds: [...new Set((text.match(/~?[\w./-]*\/(?:id_[\w.-]+|authorized_keys|[\w.-]*token[\w.-]*)/g) || []).map((p) => p.replace(homedir(), '~')))],
    verified: verified.at(-1) || '',
  }
}

export function tcpProbe(host, port = 22, timeout = 900) {
  return new Promise((done) => {
    const t0 = Date.now()
    const sock = net.connect({ host, port })
    const finish = (ok) => { sock.destroy(); done({ host, port, open: ok, ms: Date.now() - t0 }) }
    sock.setTimeout(timeout).on('connect', () => finish(true)).on('error', () => finish(false)).on('timeout', () => finish(false))
  })
}

/** 逐个地址探活；alias 存在时再用 BatchMode 真正登录一次。 */
async function probeConnect({ ips = [], hosts = [] }) {
  const results = []
  for (const ip of ips) results.push(await tcpProbe(ip))
  for (const h of hosts) {
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', h, 'hostname'], { encoding: 'utf8', timeout: 12_000 })
    results.push({ host: h, ssh: r.status === 0, hostname: (r.stdout || '').trim(), ms: undefined })
  }
  return results
}

/** 从 `ssh [-opt …] <别名> [命令]` 里取出别名。 */
export function sshAlias(command) {
  const parts = String(command).trim().split(/\s+/)
  if (parts[0] !== 'ssh') return ''
  for (let i = 1; i < parts.length; i++) {
    const w = parts[i]
    if (w.startsWith('-')) { if (['-F', '-p', '-l', '-i', '-o', '-J', '-b', '-B'].includes(w)) i++; continue }
    if (/^[\w.-]+$/.test(w) && !w.includes('@') && !w.includes('/') && !/^\d/.test(w)) return w
  }
  return ''
}

/**
 * 解析一个名字。返回 { name, matches:[{id,title,path,aliases,score,facts}], sites, hosts }
 * score：3=标题精确，2=别名精确，1=正文包含。
 */
export function resolveAsset({ store, name, connect = false }) {
  const needle = String(name || '').trim()
  if (!needle) throw Object.assign(new Error('缺少资产名'), { status: 400 })
  const notes = store.allNotes("kind='entity' AND status='active'")
  const matches = []
  for (const n of notes) {
    const aliases = Array.isArray(n.meta?.aliases) ? n.meta.aliases.map(String) : []
    const title = lower(n.title)
    const al = aliases.map(lower)
    const q = lower(needle)
    let score = 0
    if (title === q || al.includes(q)) score = 3
    else if (title.includes(q) || al.some((a) => a && (a.includes(q) || q.includes(a)))) score = 2
    else if (lower(n.body).includes(q)) score = 1
    if (!score) continue
    const foreign = notes.filter((o) => o.id !== n.id).map((o) => o.title)
    matches.push({ id: n.id, title: n.title, path: n.path, aliases, score, facts: extract(n.body, foreign, n.meta?.addresses), note: n })
  }
  matches.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
  const top = matches[0]
  const names = top ? [...new Set([top.title, ...top.aliases])] : [needle]
  const hosts = [...new Set((top?.facts.commands || []).map(sshAlias).filter(Boolean))]
  const sites = names.reduce((acc, nm) => acc.concat(scanSites(nm)), [])
  const out = { name: needle, matches: matches.slice(0, 5).map(({ note, ...m }) => m), sites, hosts, probe: [] }
  return { ...out, probePromise: connect ? probeConnect({ ips: top?.facts.ips || [], hosts }) : null }
}

export function render(r) {
  const lines = [`资产：${r.name}`]
  const best = r.matches[0]
  if (!best) {
    lines.push('✗ 实体卡里没有这个名字。先按别的智能体的登记处找：', ...r.sites.map((s) => `  · [${s.agent}] ${s.where} —— ${s.detail}`))
    if (!r.sites.length) lines.push('  · 各智能体登记处也没有，需要人工补实体卡（实体/ 目录，status: active，别名写 aliases）')
    return lines.join('\n')
  }
  lines.push(`权威卡：实体/${best.title}（${best.id}，score=${best.score}）${best.aliases.length ? ' 别名: ' + best.aliases.join('/') : ''}`)
  lines.push(`  文件：${best.path}`)
  if (best.facts.ips.length) lines.push(`  地址：${best.facts.ips.join(' ')}`)
  if (best.facts.commands.length) lines.push('  进入：', ...best.facts.commands.map((c) => `    ${c}`))
  if (best.facts.creds.length) lines.push(`  凭据位置（不读取内容）：${best.facts.creds.join(' ')}`)
  if (best.facts.verified) lines.push(`  最近实测：${best.facts.verified}`)
  lines.push('登记处：', ...(r.sites.length ? r.sites.map((s) => `  · [${s.agent}] ${s.where} —— ${s.detail}`) : ['  ·（只有实体卡，没有本机可执行入口）']))
  if (r.probe.length) {
    lines.push('连通：')
    for (const p of r.probe) {
      lines.push(p.ssh === undefined
        ? `  · ${p.host}:${p.port} TCP ${p.open ? 'OPEN' : 'closed'} ${p.ms}ms`
        : `  · ssh ${p.host} → ${p.ssh ? `OK（${p.hostname}）` : '失败'}`)
    }
  }
  return lines.join('\n')
}
