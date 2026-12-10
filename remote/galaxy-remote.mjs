#!/usr/bin/env node
/**
 * galaxy-remote.mjs — 让这台电脑的 Claude Code 用家里 Mac 上的星河大脑（唯一的大脑）。
 * 本机不存记忆、不跑模型：提问前通过 SSH 向 Mac 要简报；会话结束把原文送到 Mac 去提炼。
 *
 *   node galaxy-remote.mjs prompt        UserPromptSubmit hook（stdin: hook JSON → stdout: 注入内容）
 *   node galaxy-remote.mjs session-end   SessionEnd hook（stdin: hook JSON；后台上传，不阻塞退出）
 *   node galaxy-remote.mjs norms         SessionStart hook：向 Mac 要常驻规范，写到本脚本旁的 norms.md（由 CLAUDE.md 用 @ 导入）
 *   node galaxy-remote.mjs test          自检：能否连上、多久返回
 *
 * 任何失败都静默退出 0：连不上 Mac 时只是没有记忆，不能挡住干活。
 * 必须用环境变量 GALAXY_HOST 指定大脑所在机器（如 user@host），GALAXY_REMOTE 指定远端 galaxy 命令。
 */
import { spawn } from 'node:child_process'
import { existsSync, openSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOST = process.env.GALAXY_HOST || ''
const REMOTE = process.env.GALAXY_REMOTE || 'node /path/to/memory-brain/bin/galaxy.mjs'
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2']

/** 在 Mac 上执行 galaxy 命令。GALAXY_DIRECT=1 时直接在本机执行（只用于在 Mac 上自测这个脚本）。 */
function remote(args, opts) {
  if (process.env.GALAXY_DIRECT) return spawn('/bin/sh', ['-c', `${REMOTE} ${args}`], opts)
  return spawn('ssh', [...SSH_OPTS, HOST, `${REMOTE} ${args}`], { windowsHide: true, ...opts })
}

async function readStdin() {
  let data = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) data += chunk
  return data
}

function ask(args, input, timeoutMs) {
  return new Promise((resolve) => {
    let out = ''; let done = false
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } }
    const child = remote(args, { stdio: ['pipe', 'pipe', 'ignore'] })
    const timer = setTimeout(() => { try { child.kill() } catch {} finish('') }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d) => { out += d })
    child.on('error', () => finish(''))
    child.on('close', (code) => finish(code === 0 ? out : ''))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

async function prompt() {
  let input = await readStdin()
  // 带上本机名：记忆中心据此判断提问来自哪台机器（环境），只适用于别的机器的经验不会被注入
  try { input = JSON.stringify({ ...JSON.parse(String(input).replace(/^﻿/, '') || '{}'), machine: hostname() }) } catch { /* 原样转发 */ }
  const out = await ask('hook prompt', input, 9000)
  if (out.trim()) process.stdout.write(out)
}

async function sessionEnd() {
  let input = {}
  try { input = JSON.parse(await readStdin() || '{}') } catch { return }
  const session = String(input.session_id || '')
  const file = String(input.transcript_path || '')
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{7,79}$/.test(session) || !file || !existsSync(file) || statSync(file).size === 0) return
  const machine = (hostname().replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+/, '') || 'remote').slice(0, 40)
  const extra = process.env.GALAXY_RECEIVE_FLAGS || ''
  // 后台上传：会话原文直接作为 ssh 的标准输入，传完由 Mac 自己提炼。
  const child = remote(`receive --machine ${machine} --session ${session} ${extra}`, { stdio: [openSync(file, 'r'), 'ignore', 'ignore'], detached: true })
  child.on('error', () => {})
  child.unref()
}

/**
 * 常驻规范：每次会话整段加载的做事规矩，由大脑从已确认的原则编译。
 * hook 的输出经某些转发层会丢，所以写成文件、由 CLAUDE.md 导入；本次写入的内容下一个会话生效。
 * 连不上 Mac 或大脑没有规范时保留上一次的文件，不清空。
 */
async function norms() {
  const audience = (process.env.GALAXY_NORMS_AUDIENCE || 'agent').replace(/[^a-z]/g, '') || 'agent'
  const out = await ask(`norms --audience ${audience}`, '', 12000)
  if (!out.trim().startsWith('#')) return
  const file = process.env.GALAXY_NORMS_FILE || join(dirname(fileURLToPath(import.meta.url)), 'norms.md')
  const tmp = `${file}.part`
  writeFileSync(tmp, out)
  renameSync(tmp, file)
}

async function test() {
  const t = Date.now()
  const out = await ask('hook prompt', JSON.stringify({ prompt: '星河大脑是做什么的', cwd: process.cwd(), session_id: '' }), 15000)
  const ms = Date.now() - t
  if (!out.trim()) { console.log(`失败：${ms}ms 内没有拿到简报（连不上 ${HOST}，或大脑没有相关内容）`); process.exitCode = 1; return }
  let text = out
  try { text = JSON.parse(out).hookSpecificOutput.additionalContext } catch {}
  console.log(`成功：${ms}ms，简报 ${text.length} 字\n---\n${text.slice(0, 400)}`)
}

const mode = process.argv[2]
if (!HOST) { console.error('请先设置环境变量 GALAXY_HOST（大脑所在机器，如 user@host）'); process.exit(1) }
if (!HOST) { console.error('请先设置环境变量 GALAXY_HOST（大脑所在机器，如 user@host）'); process.exit(1) }
try {
  if (mode === 'prompt') await prompt()
  else if (mode === 'session-end') await sessionEnd()
  else if (mode === 'norms') await norms()
  else if (mode === 'test') await test()
  else console.log('用法: node galaxy-remote.mjs prompt|session-end|norms|test')
} catch { /* hook 永不挡路 */ }
