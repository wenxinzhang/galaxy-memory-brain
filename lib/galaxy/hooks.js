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
  await syncOwnSources(g)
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
  const shared = await sharedContext(g, prompt.slice(0, 1200), input)
  return [r.text, shared].filter(Boolean).join('\n\n')
}

/**
 * 按宿主给的身份（GALAXY_PRINCIPAL）取获准的共享约定：只给已生效、对这个身份可见的条目，不给诊断详情。
 * 通用简报没有身份、看不到受限条目；有身份的入口在这里补上，不用助手主动点名检索。没有身份或无权访问这个项目就什么都不加。
 */
export async function sharedContext(g, prompt, input = {}, env = process.env) {
  if (!String(env.GALAXY_PRINCIPAL || '').trim()) return ''
  try {
    const { createPartner } = await import('./partner.js')
    const p = createPartner({ config: g.config, vault: g.vault, store: g.store, llm: g.llm, principal: env.GALAXY_PRINCIPAL, session: input.session_id ? `claude:${input.session_id}` : (env.GALAXY_SESSION || '') })
    if (p.whoami().anonymous) return ''
    const ctx = await p.context({ query: prompt, project: input.cwd || '', k: 5 })
    const items = ctx.items.filter((i) => i.adoptable && i.scope !== undefined)
    if (!items.length) return ''
    return ['## 获准的共享约定（按你的身份与岗位筛选，只是工作依据，不授予发邮件、改文件等操作权限）',
      ...items.map((i) => `- ${i.text}（${i.source}；${i.why || '相关'}）`)].join('\n')
  } catch { return '' }
}

/** 本人会话开始时顺手按变化同步一次本地记忆来源（有锁、去重，失败或不可达不挡会话）。不是本人就不做。 */
export async function syncOwnSources(g, env = process.env) {
  if (!String(env.GALAXY_PRINCIPAL || '').trim()) return null
  try {
    const { principalOf } = await import('./partner.js')
    if (!principalOf(g.config, env.GALAXY_PRINCIPAL).owner) return null
    const { createMemsync, readSources } = await import('./memsync.js')
    if (!Object.keys(readSources(g.config).sources).length) return null
    return await createMemsync({ config: g.config, vault: g.vault, store: g.store, llm: g.llm, principal: env.GALAXY_PRINCIPAL }).sync({})
  } catch { return null }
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
