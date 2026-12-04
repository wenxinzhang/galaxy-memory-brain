/**
 * 隔离自测：不启动 DSH，用假的会话对象驱动插件，对着真实的 Mac 走一遍。
 *   node test/smoke.mjs
 * 回传用 --no-distill，并在结束时删掉 Mac 上的测试会话文件，不往大脑里留测试内容。
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGalaxyRemote, safeSessionId } from '../lib/index.js'

const HOST = process.env.GALAXY_HOST || '<user>@<brain-host>'
const spoolDir = mkdtempSync(join(tmpdir(), 'galaxy-remote-smoke-'))
const warnings = []
const noDistill = (cmd, args, opts) => spawn(cmd, args.map((a) => / receive /.test(a) ? `${a} --no-distill` : a), opts)
const remote = createGalaxyRemote({ spoolDir, machine: 'smoke-test-dsh', uploadDelayMs: 200 }, { logger: { warn: (m) => warnings.push(m) }, spawnImpl: noDistill })

let failed = 0
const check = (label, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  —— ${detail}` : ''}`); if (!ok) failed++ }

const sessionId = `smoke-${Date.now().toString(36)}-0000`
const user = (text, id) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const events = [
  { seq: 0, type: 'turn/start', data: { turn: 1 } },
  { seq: 1, type: 'user/message', data: user('星河大脑是做什么的', 'm-user-1') },
  { seq: 2, type: 'user/message', data: { id: 'm-plugin', role: 'user', source: { kind: 'plugin:@fuxing/dsh-galaxy-remote' }, content: [{ type: 'text', text: '# 星河大脑简报（不应回传）' }] } },
  { seq: 3, type: 'assistant/message', data: { turn: 1, message: { id: 'm-asst-1', role: 'assistant', content: [{ type: 'thinking', text: '不应回传' }, { type: 'text', text: '自测回答：本地助手是入口，星河大脑是记忆。' }] } } },
  { seq: 4, type: 'assistant/message', data: { turn: 1, interrupted: true, message: { id: 'm-asst-x', role: 'assistant', content: [{ type: 'text', text: '被打断的回答（不应回传）' }] } } },
  { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
]
const session = { id: sessionId, header: { cwd: 'E:\\smoke' }, eventAt: (seq) => events[seq] }
const agent = { session }

// 1. 提问前注入
const base = { kind: 'enter', messages: [] }
const t0 = Date.now()
const d1 = await remote.onPreStep({ agent, turn: 1, step: 1, messages: [events[1].data] }, async () => base)
const ms = Date.now() - t0
const textOf = (m) => m?.content?.[0]?.text || ''
const rules = d1.messages.find((m) => /^# 常驻规范/.test(textOf(m)))
const added = d1.messages.find((m) => /星河大脑简报/.test(textOf(m)))
check('会话第一次提问前注入了常驻规范', !!rules && /不自动提交/.test(textOf(rules)), `${textOf(rules).length} 字`)
check('提问前注入了一条简报消息', d1.messages.length === 2 && !!added, `两路并行共 ${ms}ms，简报 ${textOf(added).length} 字`)
check('注入的消息标了插件来源', added?.source?.kind === 'plugin:@fuxing/dsh-galaxy-remote' && added?.role === 'user')
const d2 = await remote.onPreStep({ agent, turn: 1, step: 2, messages: [] }, async () => base)
check('同一轮的后续 step 不重复注入', d2 === base)
const d3 = await remote.onPreStep({ agent, turn: 2, step: 1, messages: [user('好的', 'm-short')] }, async () => base)
check('极短的应答不检索，规范也不重复给', d3 === base)
const fresh = await remote.onPreStep({ agent: { session: { id: 'smoke-second-session-0001' } }, turn: 1, step: 1, messages: [user('好的', 'm-short-2')] }, async () => base)
check('新会话哪怕第一句很短也先给规范', fresh.messages?.length === 1 && /^# 常驻规范/.test(textOf(fresh.messages[0])))
const rej = { kind: 'reject', reason: 'x' }
check('宿主拒绝的 step 原样返回', await remote.onPreStep({ agent, turn: 3, step: 1, messages: [events[1].data] }, async () => rej) === rej)

// 2. 连不上时不挡路
const dead = createGalaxyRemote({ host: 'nobody@127.0.0.1', briefTimeoutMs: 3000, spoolDir }, { logger: { warn() {} } })
const t1 = Date.now()
const d4 = await dead.onPreStep({ agent: { session: { id: 'dead-session-0001' } }, turn: 1, step: 1, messages: [events[1].data] }, async () => base)
check('连不上大脑时原样放行', d4 === base, `${Date.now() - t1}ms`)

// 3. 回合结束 → 暂存 → 回传
for (const e of events) remote.onSessionEvent(session, e)
const sid = safeSessionId(sessionId)
const lines = readFileSync(join(spoolDir, `${sid}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
check('暂存文件只有人说的和助手的回答', lines.length === 2 && lines[0].type === 'user' && lines[1].type === 'assistant', lines.map((l) => l.message.content).join(' | '))
check('没有带上思考、简报和被打断的回答', !lines.some((l) => /不应回传/.test(l.message.content)))
for (const e of events) remote.onSessionEvent(session, e)
check('同一轮事件重放不重复写', readFileSync(join(spoolDir, `${sid}.jsonl`), 'utf8').trim().split('\n').length === 2)

await new Promise((r) => setTimeout(r, 6000))
const probe = `cd ~/dsh-workspace/memory-brain && /opt/homebrew/bin/node --input-type=module -e "import {readClaudeSession} from './lib/galaxy/l0.js'; const c=readClaudeSession(process.env.HOME+'/GalaxyVault/_原始/远程会话/smoke-test-dsh/${sid}.jsonl'); console.log(JSON.stringify({key:c.key,project:c.project,roles:c.messages.map(m=>m.role),n:c.messages.length}))"`
const got = spawnSync('ssh', ['-o', 'BatchMode=yes', HOST, probe], { encoding: 'utf8' })
let parsed = null
try { parsed = JSON.parse(got.stdout.trim().split('\n').at(-1)) } catch { /* 下面报 FAIL */ }
check('Mac 收到了会话并能按会话格式解析', parsed?.n === 2 && parsed.roles.join() === 'user,assistant' && parsed.project === 'E:\\smoke', got.stdout.trim() || got.stderr.trim())

// 清理：Mac 上的测试会话文件与本机暂存
spawnSync('ssh', ['-o', 'BatchMode=yes', HOST, 'rm -rf ~/GalaxyVault/_原始/远程会话/smoke-test-dsh'])
rmSync(spoolDir, { recursive: true, force: true })
if (warnings.length) console.log('日志告警：', warnings)
console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exit(failed ? 1 : 0)
