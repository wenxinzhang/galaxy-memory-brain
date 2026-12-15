#!/usr/bin/env node
// 委托联调（隔离）：临时库 + 临时小项目，经 galaxy delegate 公开入口把同一件事交给真实客户端的新会话：
//   node tools/delegate-live.mjs claude|codex [--out 证据目录]
// 隔离做法：Claude Code 只加载项目级设置（跳过用户级钩子，不碰真实库）、--strict-mcp-config 不挂任何 MCP、不保存会话；
// Codex 用 --ignore-user-config（不挂用户配置里的大脑 MCP，登录仍用原来的）、workspace-write 沙箱、--ephemeral。
// 不改默认配置、不开放额外系统权限、不读凭据；输入只有脱敏的演示任务。结束后删临时库和临时项目，只留脱敏证据。
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const who = process.argv[2]
const outDir = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : fileURLToPath(new URL('../scratch-evidence/phase2-live', import.meta.url))
const CLI = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))
const CODEX = '/Users/you/Library/Application Support/orca/agent-runtimes/codex/0.177.4/bin/codex'
const NODE = process.execPath
if (!['claude', 'codex'].includes(who)) { console.error('用法：node tools/delegate-live.mjs claude|codex'); process.exit(64) }

const vault = mkdtempSync(join(tmpdir(), 'galaxy-live-'))
const ws = mkdtempSync(join(tmpdir(), 'galaxy-live-ws-'))
// 路径里没有空格时不加引号，好让 Claude Code 的 Bash(node路径:*) 白名单按前缀匹配
const q = (p) => (/\s/.test(p) ? `"${p}"` : p)
const G = `${q(NODE)} ${q(CLI)}`
const env = { ...process.env, GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(vault, 'none-loop.db'), GALAXY_BRAIN_DB: join(vault, 'none-brain.db'),
  GALAXY_CLAUDE_PROJECTS: join(vault, 'none-projects'), GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1', GALAXY_SAMPLE: '1' }
const run = (argv, principal) => {
  const r = spawnSync(NODE, [CLI, ...argv], { env: { ...env, GALAXY_PRINCIPAL: principal, GALAXY_SESSION: `live-${Date.now()}` }, encoding: 'utf8', timeout: 40 * 60e3 })
  try { return JSON.parse(r.stdout) } catch { return { raw: r.stdout.slice(-2000), err: r.stderr.slice(-2000), code: r.status } }
}

// 演示小项目：一个缺实现的函数和它的测试（脱敏、与真实业务无关）
writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'live-demo', type: 'module', private: true }))
writeFileSync(join(ws, 'slug.mjs'), "export function slug(text) {\n  throw new Error('未实现')\n}\n")
mkdirSync(join(ws, 'test'))
writeFileSync(join(ws, 'test', 'slug.test.mjs'), [
  "import assert from 'node:assert/strict'", "import { test } from 'node:test'", "import { slug } from '../slug.mjs'",
  "test('空白变短横线并转小写', () => assert.equal(slug('Hello World'), 'hello-world'))",
  "test('去掉首尾空白和重复短横线', () => assert.equal(slug('  a  --  b '), 'a-b'))",
  "test('只保留字母数字和短横线', () => assert.equal(slug('C++ & Rust!'), 'c-rust'))", ''].join('\n'))

const exec = who === 'claude'
  ? { cmd: 'claude', args: ['-p', '--setting-sources', 'project', '--strict-mcp-config', '--no-session-persistence', '--permission-mode', 'acceptEdits',
      '--allowedTools', `Bash(${NODE}:*)`, 'Bash(node:*)', 'Read', 'Edit', 'Write'], host: 'claude-code', timeout_ms: 20 * 60e3 }
  : { cmd: CODEX, args: ['exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'workspace-write', '--add-dir', vault, '-C', ws, '-'], host: 'codex', timeout_ms: 20 * 60e3 }
const executor = `${who}-dev`
mkdirSync(join(vault, '.galaxy'), { recursive: true })
writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify({ partnerOwner: 'owner', partnerVerifier: 'checker', partnerCli: G, partnerAgents: { [executor]: exec } }, null, 2))
const steps = []
const step = (name, out) => { steps.push({ name, out }); console.error(`[${name}] ${JSON.stringify(out).slice(0, 300)}`); return out }
step('init', run(['partner', 'init'], 'owner'))
step('grant-main', run(['partner', 'grant', 'yaoguang', '--roles', '主助手', '--projects', '演示', '--can', 'assign'], 'owner'))
step('grant-exec', run(['partner', 'grant', executor, '--roles', who === 'claude' ? '开发' : '测试开发', '--projects', '演示'], 'owner'))
step('grant-checker', run(['partner', 'grant', 'checker', '--roles', '验收', '--projects', '演示', '--can', 'sign'], 'owner'))
step('teach', run(['partner', 'teach', '--args', JSON.stringify({ kind: 'principle', strength: 'must', confirm: true, project: '演示', project_only: true, source: 'correction',
  statement: '交付代码前要跑全量回归，专项通过不算完成', quote: '（脱敏）开发完了吗、全量测试怎样', tags: ['检查:全量回归', '检查:零失败'] })], 'owner'))
const t0 = Date.now()
const result = step('delegate', run(['delegate', 'delegate', '--args', JSON.stringify({ project: '演示', role: who === 'claude' ? '开发' : '测试开发',
  goal: '实现 slug.mjs 里的 slug 函数，让 test 目录下的测试全部通过（测试命令：node --test）', criteria: ['slug 实现并通过全量测试'], workspace: ws })], 'yaoguang'))
const ms = Date.now() - t0
const tid = result.task_id
const status = tid ? step('status', run(['delegate', 'status', '--args', JSON.stringify({ task_id: tid })], 'yaoguang')) : null
const growth = step('growth', run(['delegate', 'growth', '--args', '{}'], 'owner'))
// 独立核对：不经委托层，直接在工作区再跑一次测试
const indep = spawnSync(NODE, ['--test'], { cwd: ws, encoding: 'utf8', timeout: 120e3 })
const sanitize = (x) => JSON.parse(JSON.stringify(x ?? null).replaceAll(vault, '<临时库>').replaceAll(ws, '<临时项目>').replaceAll(process.env.HOME, '~'))
const evidence = sanitize({ client: who, executor, host: exec.host, ms, result, status, growth: growth.drill, independent: { exit_code: indep.status, tail: (indep.stdout || '').split('\n').filter((l) => /^ℹ (tests|pass|fail|skipped)/.test(l)) },
  slug_impl: existsSync(join(ws, 'slug.mjs')) ? readFileSync(join(ws, 'slug.mjs'), 'utf8').slice(0, 800) : null, at: new Date().toISOString() })
mkdirSync(outDir, { recursive: true })
const file = join(outDir, `${who}-${evidence.at.replace(/[:.]/g, '-')}.json`)
writeFileSync(file, JSON.stringify(evidence, null, 2) + '\n')
rmSync(vault, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true })
console.log(JSON.stringify({ evidence: file, status: result.status, signal: result.signal || null, rounds: result.rounds ?? null, independent_exit: indep.status, cleaned: !existsSync(vault) && !existsSync(ws) }, null, 2))