/**
 * 把大脑接进各个智能体（Claude Code、Codex）。**每一个都先问使用者**，再动它的配置。
 *
 * 规则：
 *   - 先列出检测到的 app、要改的文件和要加的内容（plan），使用者同意了才 apply；
 *   - 只增删大脑自己的条目（命令里含 galaxy.mjs 的 hook / 名为 galaxy-brain 的 MCP），其他 hook 原样保留；
 *   - 改之前把原文件备份成 <文件>.bak-galaxy；
 *   - 非交互环境（hook、定时任务、管道）不问也不装，除非显式 --yes 或 vault 配置 autoConnect: true。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { installClaude } from './install.js'

const MARK = 'galaxy.mjs'
const onPath = (bin) => (process.env.PATH || '').split(delimiter).some((d) => d && existsSync(join(d, bin)))
const nodeBin = () => (process.env.PATH || '').split(delimiter).map((d) => join(d, 'node')).find((p) => existsSync(p)) || process.execPath

function backup(path) {
  if (existsSync(path)) copyFileSync(path, `${path}.bak-galaxy`)
  else mkdirSync(dirname(path), { recursive: true })
}

/** Codex：hooks.json 里的 UserPromptSubmit / SessionEnd + config.toml 里的 [mcp_servers.galaxy-brain]。 */
function codexPaths(home) {
  return { hooks: join(home, '.codex', 'hooks.json'), config: join(home, '.codex', 'config.toml') }
}

function codexWired(home) {
  const p = codexPaths(home)
  const hooks = existsSync(p.hooks) && readFileSync(p.hooks, 'utf8').includes(MARK)
  const mcp = existsSync(p.config) && /^\[mcp_servers\.galaxy-brain\]/m.test(readFileSync(p.config, 'utf8'))
  return hooks && mcp
}

export function installCodex(g, binPath, { home = homedir() } = {}) {
  const p = codexPaths(home)
  const node = nodeBin()
  const cmd = (sub) => `GALAXY_VAULT="${g.config.vault}" "${node}" "${binPath}" hook ${sub}`

  let doc = { hooks: {} }
  if (existsSync(p.hooks)) doc = JSON.parse(readFileSync(p.hooks, 'utf8'))
  backup(p.hooks)
  const hooks = doc.hooks || (doc.hooks = {})
  for (const [event, sub] of [['UserPromptSubmit', 'prompt'], ['SessionEnd', 'session-end']]) {
    const kept = (hooks[event] || []).filter((e) => !(e.hooks || [e]).some((h) => String(h.command || '').includes(MARK)))
    hooks[event] = [...kept, { hooks: [{ type: 'command', command: cmd(sub), timeout: 10 }] }]
  }
  writeFileSync(p.hooks, JSON.stringify(doc, null, 2) + '\n')

  // config.toml：去掉旧的 galaxy-brain 段（含 .env 子表），再在末尾追加新段。其余内容逐字保留。
  const toml = existsSync(p.config) ? readFileSync(p.config, 'utf8') : ''
  backup(p.config)
  const kept = []
  let skipping = false
  for (const line of toml.split('\n')) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (header) skipping = header[1] === 'mcp_servers.galaxy-brain' || header[1].startsWith('mcp_servers.galaxy-brain.')
    if (!skipping) kept.push(line)
  }
  const q = (s) => JSON.stringify(s)
  const block = `[mcp_servers.galaxy-brain]\ncommand = ${q(node)}\nargs = [${q(binPath)}, "mcp"]\n\n[mcp_servers.galaxy-brain.env]\nGALAXY_VAULT = ${q(g.config.vault)}\n`
  writeFileSync(p.config, `${kept.join('\n').replace(/\n+$/, '')}\n\n${block}`)
  return { hooks: p.hooks, config: p.config, mcp: 'registered' }
}

/** 检测本机有哪些可接的 app，以及每个要改什么。只读，不改任何文件。 */
export function plan(g, binPath, { home = homedir(), detect = onPath } = {}) {
  const apps = []
  const claudeSettings = join(home, '.claude', 'settings.json')
  if (detect('claude') || existsSync(join(home, '.claude'))) {
    const wired = existsSync(claudeSettings) && readFileSync(claudeSettings, 'utf8').includes(MARK)
    apps.push({
      id: 'claude', label: 'Claude Code', wired,
      changes: [`${claudeSettings}：加 SessionStart / UserPromptSubmit / SessionEnd 三个 hook`, '用户级 MCP 服务 galaxy-brain（claude mcp add --scope user）'],
      apply: () => installClaude(g, binPath, { settingsPath: claudeSettings }),
    })
  }
  if (detect('codex') || existsSync(join(home, '.codex'))) {
    const p = codexPaths(home)
    apps.push({
      id: 'codex', label: 'Codex', wired: codexWired(home),
      changes: [`${p.hooks}：加 UserPromptSubmit / SessionEnd 两个 hook`, `${p.config}：加 [mcp_servers.galaxy-brain]`],
      apply: () => installCodex(g, binPath, { home }),
    })
  }
  return apps
}

/**
 * 逐个询问并接入。
 * @param ask  (question) => Promise<boolean>；返回 true 才接。
 * @param only 只处理这些 app id（为空 = 全部检测到的）。
 */
export async function connect(g, binPath, { ask, only = [], home, detect, includeWired = false } = {}) {
  const apps = plan(g, binPath, { home, detect }).filter((a) => !only.length || only.includes(a.id))
  const results = []
  for (const app of apps) {
    if (app.wired && !includeWired) { results.push({ id: app.id, label: app.label, status: 'already' }); continue }
    const question = `把大脑接入 ${app.label}？将修改：\n${app.changes.map((c) => `  - ${c}`).join('\n')}\n（原文件会先备份成 .bak-galaxy）`
    if (!(await ask(question, app))) { results.push({ id: app.id, label: app.label, status: 'declined' }); continue }
    try { results.push({ id: app.id, label: app.label, status: 'connected', detail: app.apply() }) }
    catch (e) { results.push({ id: app.id, label: app.label, status: 'failed', error: e.message }) }
  }
  return results
}

/** 是否允许不问就接：只有使用者在 vault 配置里写了 autoConnect: true。 */
export function autoConnectAllowed(config) {
  try { return JSON.parse(readFileSync(join(config.stateDir, 'config.json'), 'utf8')).autoConnect === true } catch { return false }
}

