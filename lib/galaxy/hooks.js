/**
 * Claude Code hooks：
 *   SessionStart     → 把常驻规范（每次都该遵守的做事规矩 + 名字）注入一次。
 *   UserPromptSubmit → 把与这句话相关的简报注入上下文（没有相关内容就什么都不注入）。
 *   SessionEnd       → 把这场会话送去后台提炼 + 巩固（不阻塞退出）。
 * 任何失败都静默退出 0：记忆是增强，不能因为它坏了就挡住用户干活。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'

export async function readStdinJson() {
  let data = ''
  for await (const chunk of process.stdin) data += chunk
  try { return JSON.parse(data.replace(/^\uFEFF/, '') || '{}') } catch { return {} }
}

/** 会话开始时整段加载常驻规范。拿不到就返回空串，不挡会话启动。 */
export async function onSessionStart(g) {
  const { createNorms } = await import('./norms.js')
  await g.store.sync(g.vault, null)
  return createNorms(g).compile({ audience: 'agent' }).text || ''
}

export async function onPrompt(g, input) {
  // 只对人说的话检索：系统提醒、后台任务通知之类的机器文本不是提问，拿去检索只会带回噪声。
  const prompt = String(input.prompt || '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  if (/^\s*<|<task-notification>|\[SYSTEM NOTIFICATION/.test(prompt)) return ''
  // 斜杠命令和极短的应答不值得检索。
  if (prompt.length < 4 || prompt.startsWith('/')) return ''
  await g.store.sync(g.vault, null)
  const r = await g.recall.brief(prompt.slice(0, 1200), { project: input.cwd || process.cwd(), session: input.session_id ? `claude:${input.session_id}` : '', k: 5, normsInjected: true })
  return r.text
}

export function onSessionEnd(g, input, binPath) {
  if (!input.session_id) return null
  const logDir = join(g.config.stateDir, 'logs')
  mkdirSync(logDir, { recursive: true })
  const log = openSync(join(logDir, 'session-end.log'), 'a')
  const script = `"${process.execPath}" "${binPath}" distill --source claude --session "${input.session_id}" && "${process.execPath}" "${binPath}" consolidate`
  const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: ['ignore', log, log], env: { ...process.env, GALAXY_VAULT: g.config.vault } })
  child.unref()
  return child.pid
}
