/** 把星河大脑装进 Claude Code：用户级 hooks（settings.json）+ 用户级 MCP 服务。幂等，改之前先备份。 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

const MARK = 'galaxy.mjs'

export function installClaude(g, binPath, { settingsPath = join(homedir(), '.claude', 'settings.json'), registerMcp = true } = {}) {
  // 用 PATH 上的 node（如 /opt/homebrew/bin/node），而不是带版本号的真实路径——否则 node 一升级 hook 就失效。
  const node = (process.env.PATH || '').split(delimiter).map((d) => join(d, 'node')).find((p) => existsSync(p)) || process.execPath
  const cmd = (sub) => `GALAXY_VAULT="${g.config.vault}" "${node}" "${binPath}" hook ${sub}`
  let settings = {}
  if (existsSync(settingsPath)) {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
    copyFileSync(settingsPath, `${settingsPath}.bak-galaxy`)
  } else mkdirSync(dirname(settingsPath), { recursive: true })
  settings.hooks = settings.hooks || {}
  const put = (event, sub, timeout) => {
    const kept = (settings.hooks[event] || []).filter((entry) => !(entry.hooks || []).some((h) => String(h.command || '').includes(MARK)))
    settings.hooks[event] = [...kept, { hooks: [{ type: 'command', command: cmd(sub), timeout }] }]
  }
  // 常驻规范在会话开始时加载一次；每句话的简报只带相关经验，与用户经历无关的问题不注入。
  put('SessionStart', 'session-start', 15)
  put('UserPromptSubmit', 'prompt', 10)
  put('SessionEnd', 'session-end', 10)
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n')
  const result = { settings: settingsPath, hooks: ['SessionStart', 'UserPromptSubmit', 'SessionEnd'], mcp: 'skipped' }
  if (registerMcp) {
    try {
      try { execFileSync('claude', ['mcp', 'remove', '--scope', 'user', 'galaxy-brain'], { stdio: 'ignore' }) } catch { /* 之前没装过 */ }
      execFileSync('claude', ['mcp', 'add', '--scope', 'user', 'galaxy-brain', '-e', `GALAXY_VAULT=${g.config.vault}`, '--', node, binPath, 'mcp'], { stdio: 'pipe' })
      result.mcp = 'registered'
    } catch (e) { result.mcp = `failed: ${String(e.stderr || e.message).slice(0, 200)}` }
  }
  return result
}
