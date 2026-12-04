/**
 * 远端会话采集（pull）：把别的机器上智能体的会话拉回大脑。
 *
 * 为什么是拉不是推：Mac 已经持有进入各台机器（星舟、以后还有谁）的密钥，反向却不需要
 * 在远端存任何能回连 Mac 的凭据 —— 远端被 ssh 读到会话文件就够了，提交动作发生在 Mac
 * 这边，入库通道与办公电脑推过来的 `galaxy receive` 完全同一条（`_原始/远程会话/<机器>/`），
 * 之后照常进 distill 提炼成经验。
 *
 * 支持两种落盘格式：Claude Code 的 projects jsonl（原样转发）与 Codex 的 rollout jsonl
 * （转成 Claude 形状：type/uuid/timestamp/sessionId/cwd/message.content）。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const MACHINE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/
const DEFAULT_PATHS = ['~/.claude/projects', '~/.codex/sessions']

/** 会话号：满足 l0 的 SESSION 约束（8–80 位，字母数字开头）。 */
export function sessionId(file) {
  let s = basename(String(file)).replace(/\.jsonl$/, '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^[^A-Za-z0-9]+/, '')
  if (!/^[A-Za-z0-9]/.test(s) || s.length < 8) s = `session-${s}`
  return s.slice(0, 80)
}

const textOf = (content) => (Array.isArray(content) ? content : [])
  .map((b) => (typeof b === 'string' ? b : String(b?.text || b?.input_text || '')))
  .join('\n').trim()

/** Codex rollout → Claude 会话行。只保留 user/assistant 可见正文，命令回显与元事件丢掉。 */
export function convertCodex(raw) {
  let sessionIdValue = ''; let cwd = ''
  const out = []
  for (const line of String(raw).split('\n')) {
    if (!line.trim()) continue
    let d
    try { d = JSON.parse(line) } catch { continue }
    const p = d.payload || {}
    if (d.type === 'session_meta') {
      sessionIdValue = String(p.session_id || p.id || sessionIdValue)
      if (p.cwd && !cwd) cwd = String(p.cwd)
      continue
    }
    if (d.type !== 'response_item' || p.type !== 'message' || !['user', 'assistant'].includes(p.role)) continue
    const content = textOf(p.content)
    if (!content || /^<(command-name|command-message|local-command|system-reminder)>/.test(content)) continue
    out.push(JSON.stringify({
      type: p.role, uuid: `${sessionIdValue || 'codex'}-${out.length}`, timestamp: d.timestamp || null,
      ...(sessionIdValue ? { sessionId: sessionIdValue } : {}), ...(cwd ? { cwd } : {}),
      message: { role: p.role, content: [{ type: 'text', text: content }] },
    }))
  }
  return { text: out.join('\n') + (out.length ? '\n' : ''), messages: out.length }
}

/** 远端列出候选会话：路径、字节数、修改时间。 */
async function remoteList(alias, paths, days) {
  const find = paths.map((p) => `find ${p} -type f -name '*.jsonl' -mtime -${Math.max(1, days)} ! -size +4096k -printf '%p\\t%s\\t%T@\\n' 2>/dev/null`).join('; ')
  const { stdout } = await run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', alias, find])
  return stdout.split('\n').filter(Boolean).map((l) => {
    const [path, size, mtime] = l.split('\t')
    return { path, bytes: Number(size) || 0, mtime: Number(mtime) * 1000 }
  }).sort((a, b) => b.mtime - a.mtime)
}

function run(cmd, args, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args)
    let stdout = ''; let stderr = ''
    child.stdout.on('data', (b) => {
      stdout += b
      if (Buffer.byteLength(stdout) > maxBytes) { child.kill(); reject(new Error('远端输出过大')) }
    })
    child.stderr.on('data', (b) => { stderr += b })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 || stdout ? resolve({ stdout, stderr }) : reject(new Error(stderr.trim() || `${cmd} 退出码 ${code}`))))
  })
}

/**
 * 采集一台机器。`pull` 可注入（测试用），默认 ssh cat。
 * @returns {{machine:string,picked:{},skipped:{},saved:string[],distill:string}}
 */
export async function collectHost({
  alias, machine, destDir, paths = DEFAULT_PATHS, days = 3, limit = 5,
  apply = false, pull = null, list = null,
} = {}) {
  if (!alias) throw Object.assign(new Error('缺少 ssh 别名'), { status: 400 })
  const name = String(machine || alias).replace(/[^A-Za-z0-9_-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 40)
  if (!MACHINE.test(name)) throw Object.assign(new Error(`机器名不合法：${name}`), { status: 400 })
  const read = pull || ((remotePath) => run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', alias, `cat '${remotePath}'`]).then((r) => r.stdout))

  const listed = list ? await list() : await remoteList(alias, paths, days)
  const picked = []; const skipped = []; const saved = []
  for (const f of listed) {
    if (picked.length >= limit) { skipped.push({ ...f, reason: 'limit' }); continue }
    const sid = sessionId(f.path)
    const codex = f.path.includes('/.codex/') || basename(f.path).startsWith('rollout-')
    const target = join(destDir, name, `${sid}.jsonl`)
    if (existsSync(target)) { skipped.push({ ...f, reason: 'already' }); continue }
    const raw = await read(f.path)
    const text = codex ? convertCodex(raw).text : raw
    if (!text.trim() || !text.startsWith('{')) { skipped.push({ ...f, reason: 'empty_or_not_json' }); continue }
    picked.push({ ...f, session: sid, kind: codex ? 'codex' : 'claude' })
    if (!apply) continue
    mkdirSync(join(destDir, name), { recursive: true })
    const tmp = `${target}.part`
    writeFileSync(tmp, text)
    renameSync(tmp, target)
    saved.push(target)
  }
  return { machine: name, alias, found: listed.length, picked, skipped, saved, apply }
}
