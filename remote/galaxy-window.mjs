#!/usr/bin/env node
import { X509Certificate, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { galaxyRequest } from './galaxy-worker.mjs'
import { installSkill } from './galaxy-skills.mjs'

async function connect(urlText, app, file) {
  const url = new URL(urlText)
  const params = new URLSearchParams(url.hash.slice(1))
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/connect'
    || params.get('role') !== 'window' || !params.get('invite') || !params.get('certificate')) {
    throw new Error('Use a full Galaxy window invitation URL.')
  }
  const certificate = new X509Certificate(Buffer.from(params.get('certificate'), 'base64url')).toString()
  const config = { origin: url.origin, certificate }
  const manifest = await galaxyRequest(config, '/connect')
  if (manifest.protocol !== 'galaxy-link/1' || manifest.windows?.pair !== '/v1/windows/pair'
    || manifest.windows.tasks !== '/v1/windows/tasks') throw new Error('Window protocol unsupported.')
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const fd = await open(file, 'wx', 0o600)
  try {
    const paired = await galaxyRequest(config, manifest.windows.pair,
      { invite: params.get('invite'), app, name: hostname() })
    if (paired.brain_id !== manifest.brain_id) throw new Error('Brain identity changed.')
    Object.assign(config, paired)
    await fd.writeFile(JSON.stringify(config))
    return { brain: config.brain_id, window: config.id, role: config.role, app }
  } catch (error) {
    await fd.close()
    await unlink(file).catch(() => {})
    throw error
  } finally {
    await fd.close()
  }
}

async function main([mode, ...args]) {
  if (mode === 'connect' && args.length >= 2 && args.length <= 3) {
    const file = resolve(args[2] || join(homedir(), '.galaxy-link', 'window-' + args[1] + '.json'))
    if (!/^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(args[1])) throw new Error('Use a simple application name.')
    console.log(JSON.stringify(await connect(args[0], args[1], file)))
    return
  }
  const [file, ...values] = args
  if (!file || !['create', 'status', 'evidence', 'list', 'assign', 'experiences', 'identity','decide','decision-status','decision-run','decision-continue','decision-assign','decisions','skills','skill','skill-check','skill-install','skill-context','evo-claim', 'evo-intake','evo-report','evo-status'].includes(mode)) {
    throw new Error('Usage: galaxy-window.mjs connect <window-url> <app> [state-file] | create <state-file> <path> [request-key] | status <state-file> <task-id> | evidence <state-file> <task-id> | list <state-file> | assign <state-file> <task-id> <worker-id>')
  }
  const config = JSON.parse(await readFile(resolve(file), 'utf8'))
  if (config.role !== 'window') throw new Error('Use a paired window state file.')
  let input = { operation: mode }
  if(mode==='skill-context') {
    input.query=readFileSync(0,'utf8');input.context=JSON.parse(values[0]||'{}')
  } else if(mode==='skill-install') {
    if(!values[1]) throw new Error('An explicit local skill root is required')
    const context=JSON.parse(values[2]||'{}')
    const bundle=await galaxyRequest(config,'/v1/windows/tasks',{operation:'skill',id:values[0],context})
    const check=await galaxyRequest(config,'/v1/windows/tasks',{operation:'skill-check',id:bundle.id,release:bundle.release,context})
    if(check.status!=='current')throw new Error('Skill source changed; fetch it again')
    console.log(JSON.stringify(await installSkill(values[1],bundle)));return
  } else if(mode==='skills') input.context=JSON.parse(values[0]||'{}')
  else if(mode==='skill') {input.id=values[0];input.context=JSON.parse(values[1]||'{}')}
  else if(mode==='skill-check') {input.id=values[0];input.release=values[1];input.context=JSON.parse(values[2]||'{}')}
  else if(mode.startsWith('evo-')) input={...JSON.parse(readFileSync(0,'utf8')),operation:mode}
  else if(mode==='decide') {
    const request=JSON.parse(readFileSync(0,'utf8'))
    input={...request,operation:mode,request_key:request.request_key||values[0]||randomUUID()}
  } else if(['decision-status','decision-run','decision-continue','decision-assign'].includes(mode)) {
    input.decision=values[0]
    if(mode==='decision-status') input.full=values.includes('--full')
    if(mode==='decision-continue') input.clarification=readFileSync(0,'utf8')
    if(mode==='decision-assign') {input.position=Number(values[1]);input.worker=values[2]}
  } else if (mode === 'create') {
    if (!values[0]) throw new Error('A file path is required.')
    input = { ...input, path: values[0], text: readFileSync(0, 'utf8'), request_key: values[1] || randomUUID() }
  } else if (mode === 'status' || mode === 'evidence' || mode === 'assign') {
    input.task = values[0]
    if (mode === 'assign') input.worker = values[1]
  }
  console.log(JSON.stringify(await galaxyRequest(config, '/v1/windows/tasks', input)))
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
