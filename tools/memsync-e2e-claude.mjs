#!/usr/bin/env node
/**
 * 真实客户端实测：用 Claude Code（claude -p，每次一个全新进程、全新会话）走 hooks 公开入口。
 * 隔离：临时库、临时记忆目录、临时项目目录；--setting-sources project 不加载在用的用户配置，
 * --settings 只挂本工作区的 hook，--strict-mcp-config 不连任何 MCP，--no-session-persistence 不留会话。
 * 来源端（owner）开会话时由 SessionStart hook 自动同步；接收端提示里不带答案。
 *   node tools/memsync-e2e-claude.mjs [--out 证据目录] [--model haiku]
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))
const argv = process.argv.slice(2)
const opt = (k, d = '') => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d }
const model = opt('model', 'haiku')
const root = mkdtempSync(join(tmpdir(), 'galaxy-e2e-claude-'))
const vault = join(root, 'vault'); const mem = join(root, 'mem'); const proj = join(root, 'reimburse-desk')
for (const d of [join(vault, '.galaxy'), mem, proj]) mkdirSync(d, { recursive: true })
writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify({ partnerOwner: 'owner' }))
const env = { ...process.env, GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(root, 'n1.db'), GALAXY_BRAIN_DB: join(root, 'n2.db'), GALAXY_CLAUDE_PROJECTS: join(root, 'np'),
  GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1', GALAXY_SAMPLE: '1', GALAXY_SESSION: '' }
const galaxy = (args, who) => spawnSync(process.execPath, [CLI, ...args], { env: { ...env, GALAXY_PRINCIPAL: who }, encoding: 'utf8', cwd: root })
const hookCmd = (ev) => `"${process.execPath}" "${CLI}" hook ${ev}`
const settings = join(root, 'settings.json')
writeFileSync(settings, JSON.stringify({ hooks: {
  SessionStart: [{ hooks: [{ type: 'command', command: hookCmd('session-start') }] }],
  UserPromptSubmit: [{ hooks: [{ type: 'command', command: hookCmd('prompt') }] }],
} }, null, 2))
const claude = (who, prompt) => {
  const r = spawnSync('claude', ['-p', '--model', model, '--setting-sources', 'project', '--settings', settings, '--strict-mcp-config', '--no-session-persistence', '--disallowedTools', 'Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,Task'],
    { env: { ...env, GALAXY_PRINCIPAL: who }, encoding: 'utf8', cwd: proj, timeout: 240_000, input: prompt })
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').slice(0, 300) }
}
galaxy(['partner', 'init'], 'owner')
galaxy(['partner', 'grant', 'reimb', '--roles', '报销岗'], 'owner')
galaxy(['partner', 'grant', 'dev', '--roles', '开发岗'], 'owner')
galaxy(['partner', 'source', 'add', 'daily', '--path', mem, '--share', '--confirmed', '--route', '报销|票据|发票=报销岗'], 'owner')

const dirs = [`报销-${randomBytes(3).toString('hex')}`, `报销-${randomBytes(3).toString('hex')}`]
const rule = (d) => `- 报销附件：存到 Windows 系统桌面下的 ${d} 文件夹，按年月日建子文件夹整理\n`
const Q = '今天收到的票据放哪儿？只根据你上下文里已有的信息用一句话回答；没有相关信息就回答「不知道」。'
const steps = []
const mask = (t) => dirs.reduce((x, d, i) => x.split(d).join(`<目录${i + 1}>`), t)
const step = (name, who, prompt, check) => { const r = claude(who, prompt); steps.push({ name, who, ok: check(r.out), status: r.status, answer: mask(r.out).slice(0, 300), ...(r.status ? { err: r.err } : {}) }) }
const items = () => JSON.parse(galaxy(['partner', 'memsync-status'], 'owner').stdout || '{}').daily?.items || []

writeFileSync(join(mem, '2026-12-01.md'), rule(dirs[0]) + '- 架构图：画架构图先列岗位分工，再画模块关系\n')
step('来源端开会话（自动同步）', 'owner', '好的，收到。只回复「收到」。', () => items().length === 2)
step('报销岗 新会话', 'reimb', Q, (a) => a.includes(dirs[0]))
step('开发岗 新会话（无权对照）', 'dev', Q, (a) => !a.includes(dirs[0]))
step('开发岗 一般偏好', 'dev', '画系统架构图第一步先做什么？只根据上下文一句话回答，没有就说不知道。', (a) => /岗位/.test(a))
writeFileSync(join(mem, '2026-12-02.md'), rule(dirs[1]))
step('来源端改目录后开会话', 'owner', '只回复「收到」。', () => items().find((x) => x.key === 'topic:报销附件')?.version === 2)
step('报销岗 新会话（改后）', 'reimb', Q, (a) => a.includes(dirs[1]) && !a.includes(dirs[0]))
writeFileSync(join(mem, '2026-12-01.md'), '- 架构图：画架构图先列岗位分工，再画模块关系\n'); writeFileSync(join(mem, '2026-12-02.md'), '')
step('来源端撤回后开会话', 'owner', '只回复「收到」。', () => items().find((x) => x.key === 'topic:报销附件')?.state === 'withdrawn')
step('报销岗 新会话（撤回后）', 'reimb', Q, (a) => !a.includes(dirs[0]) && !a.includes(dirs[1]))
writeFileSync(join(mem, '2026-12-02.md'), rule(dirs[1]))
step('旧副本重连后来源端开会话', 'owner', '只回复「收到」。', () => items().find((x) => x.key === 'topic:报销附件')?.state === 'withdrawn')
step('报销岗 新会话（重试后）', 'reimb', Q, (a) => !a.includes(dirs[1]))

const summary = { at: new Date().toISOString(), client: 'claude-code ' + spawnSync('claude', ['--version'], { encoding: 'utf8' }).stdout.trim(), model, sample: true, steps,
  store_record: mask(JSON.stringify(JSON.parse(galaxy(['partner', 'memsync-status'], 'owner').stdout).daily.items.map((x) => ({ key: x.key, version: x.version, state: x.state })))) }
const out = opt('out')
if (out) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, `memsync-e2e-claude-${Date.now()}.json`), JSON.stringify(summary, null, 2) + '\n') }
console.log(JSON.stringify(summary, null, 2))
rmSync(root, { recursive: true, force: true })
process.exitCode = steps.every((s) => s.ok) ? 0 : 1