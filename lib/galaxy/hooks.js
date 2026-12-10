/**
 * Claude Code hooks：
 *   SessionStart     → 把常驻规范（每次都该遵守的做事规矩 + 名字）注入一次。
 *   UserPromptSubmit → 把与这句话相关的简报注入上下文（没有相关内容就什么都不注入）。
 *   SessionEnd       → 把这场会话送去后台提炼 + 巩固（不阻塞退出）。
 * 任何失败都静默退出 0：记忆是增强，不能因为它坏了就挡住用户干活。
 */
import { spawn } from 'node:child_process'
import { mkdirSync, openSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { environmentOf, sceneOf } from './ontology.js'

/**
 * 提问来自哪台机器（环境表里的规范名）。召回据此排除只适用于别的环境的笔记；认不出就返回空串，按通用处理。
 * 优先级：GALAXY_ENVIRONMENT > hook 输入里的 machine（办公电脑经 SSH 远程取简报时由 galaxy-remote 带上）
 * > 本机主机名。经 SSH 调进来又没带 machine 时不用本机主机名：那是记忆中心的名字，不是提问的那台。
 */
export function currentEnvironment(g, input = {}, env = process.env) {
  if (env.GALAXY_ENVIRONMENT) return environmentOf(g.config, env.GALAXY_ENVIRONMENT) || ''
  const machine = input.machine || (env.SSH_CONNECTION ? '' : hostname())
  return environmentOf(g.config, machine) || ''
}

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
  const r = await g.recall.brief(prompt.slice(0, 1200), { project: input.cwd || process.cwd(), environment: currentEnvironment(g, input), scene: sceneOf(g.config, { prompt, cwd: input.cwd || process.cwd() }) || '', session: input.session_id ? `claude:${input.session_id}` : '', k: 5, normsInjected: true })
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
