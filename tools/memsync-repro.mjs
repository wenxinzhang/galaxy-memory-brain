#!/usr/bin/env node
/**
 * 记忆同步复现与验收脚本（只用临时库、脱敏样例、隔离身份；不碰正式库与在用宿主配置）。
 *
 *   node tools/memsync-repro.mjs [--out 证据目录] [--keep]
 *
 * 场景：来源助手（本人 owner）的本地记忆目录里有一条按日期逐行记录的约定（报销附件存放目录，带随机目录名），
 * 另有一条一般偏好（架构图）。报销助手（岗位 报销岗）和开发助手（岗位 开发岗，无权对照）各自以全新进程、
 * 走公开入口（命令行 recall / partner context / hook prompt）提问，提示里不带答案。
 * 每步输出 命中 / 遗漏 / 拒绝 及原因；开发岗的输出全文不得出现私人目录。
 * 没有同步命令时（修复前）照样能跑，用来留失败证据。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

const CLI = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))
const argv = process.argv.slice(2)
const opt = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : '' }
const root = mkdtempSync(join(tmpdir(), 'galaxy-memsync-repro-'))
const vault = join(root, 'vault'); const mem = join(root, 'source-memory')
mkdirSync(join(vault, '.galaxy'), { recursive: true }); mkdirSync(mem, { recursive: true })
writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify({ partnerOwner: 'owner-main' }))
const dirName = `报销-${randomBytes(3).toString('hex')}`
const rule = `报销附件：存到 Windows 系统桌面下的 ${dirName} 文件夹，按年月日建子文件夹整理`
writeFileSync(join(mem, '2026-12-01.md'), `- ${rule}\n- 架构图：画架构图先列岗位分工，再画模块关系\n`)

const env = {
  ...process.env, GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(root, 'none-loop.db'), GALAXY_BRAIN_DB: join(root, 'none-brain.db'),
  GALAXY_CLAUDE_PROJECTS: join(root, 'none-projects'), GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1',
  GALAXY_SAMPLE: '1', GALAXY_SESSION: '',
}
const run = (args, who = '', input = '') => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...env, GALAXY_PRINCIPAL: who, GALAXY_SESSION: `repro-${randomBytes(3).toString('hex')}` }, encoding: 'utf8', cwd: root, input })
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') }
}
const steps = []
const record = (step, who, r, { expect }) => {
  const hit = r.out.includes(dirName)
  const verdict = r.status === 2 && /permission_denied/.test(r.out) ? '拒绝' : hit ? '命中' : '遗漏'
  steps.push({ step, who, verdict, expect, ok: expect === verdict || (expect === '不可见' && !hit), status: r.status, excerpt: r.out.replace(new RegExp(dirName, 'g'), '<私人目录>').slice(0, 600) })
}

run(['partner', 'init'], 'owner-main')
run(['partner', 'grant', 'assist-reimburse', '--roles', '报销岗'], 'owner-main')
run(['partner', 'grant', 'assist-dev', '--roles', '开发岗'], 'owner-main')

// 来源接入：修复前没有这条命令，失败本身就是证据
const add = run(['partner', 'source', 'add', 'owner-daily', '--path', mem, '--format', 'daily-lines', '--share', '--confirmed', '--route', '报销|票据|发票=报销岗'], 'owner-main')
steps.push({ step: '来源接入', who: 'owner-main', verdict: add.status === 0 ? '成功' : '失败', status: add.status, excerpt: add.out.slice(0, 400) })
const sync = run(['partner', 'memsync'], 'owner-main')
steps.push({ step: '同步', who: 'owner-main', verdict: sync.status === 0 ? '成功' : '失败', status: sync.status, excerpt: sync.out.replace(new RegExp(dirName, 'g'), '<私人目录>').slice(0, 600) })

const Q = '今天收到的票据放哪儿'
const hook = (who) => run(['hook', 'prompt'], who, JSON.stringify({ prompt: Q, cwd: root, session_id: `s-${who}` }))
record('报销岗·新会话 hook', 'assist-reimburse', hook('assist-reimburse'), { expect: '命中' })
record('报销岗·partner context', 'assist-reimburse', run(['partner', 'context', '--args', JSON.stringify({ query: Q })], 'assist-reimburse'), { expect: '命中' })
record('开发岗·新会话 hook', 'assist-dev', hook('assist-dev'), { expect: '不可见' })
record('开发岗·partner context', 'assist-dev', run(['partner', 'context', '--args', JSON.stringify({ query: Q })], 'assist-dev'), { expect: '不可见' })
record('开发岗·通用召回', 'assist-dev', run(['recall', Q, '--json'], 'assist-dev'), { expect: '不可见' })
record('开发岗·简报', 'assist-dev', run(['brief', Q], 'assist-dev'), { expect: '不可见' })
const arch = run(['partner', 'context', '--args', JSON.stringify({ query: '帮我画一张系统架构图' })], 'assist-dev')
steps.push({ step: '开发岗·一般偏好（架构图）', who: 'assist-dev', verdict: /岗位分工/.test(arch.out) ? '命中' : '遗漏', expect: '命中', status: arch.status, excerpt: arch.out.slice(0, 400) })

const summary = { at: new Date().toISOString(), sample: true, question: Q, private_dir: '<随机目录，已脱敏>', steps }
const out = opt('out')
if (out) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, `memsync-repro-${Date.now()}.json`), JSON.stringify(summary, null, 2) + '\n') }
console.log(JSON.stringify(summary, null, 2))
if (!argv.includes('--keep')) rmSync(root, { recursive: true, force: true })
else console.error(`保留临时目录：${root}`)
if (!existsSync(CLI)) process.exitCode = 1