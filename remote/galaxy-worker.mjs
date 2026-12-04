#!/usr/bin/env node
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const maxText = 48_000
const hash = value => createHash('sha256').update(value).digest('hex')
const badDeviceName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i

function machineLocation(path) {
  if (typeof path !== 'string') throw new Error('invalid_machine_path')
  if (process.platform !== 'win32') {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('invalid_machine_path')
    return ['/', path.slice(1)]
  }
  const parts = /^([A-Za-z]:)[\\/](.+)$/.exec(path)
  if (!parts) throw new Error('invalid_machine_path')
  const drive = parts[1].toUpperCase() + '\\'
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const list = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -eq 3 -and $_.IsReady } | ForEach-Object { $_.Name }'],
  { encoding: 'utf8', windowsHide: true, timeout: 2500 })
  if (list.status !== 0 || !list.stdout.split(/\r?\n/).some(line => line.trim().toUpperCase() === drive)) {
    throw new Error('local_fixed_drive_required')
  }
  return [drive, parts[2].replaceAll('\\', '/')]
}

async function locate(workspace, path) {
  const parts = typeof path === 'string' ? path.split('/') : []
  if (!parts.length || parts.length > 30 || parts.some(part => !part || part.startsWith('.')
    || /[\\:<>"|?*\x00-\x1f]|[. ]$/.test(part) || badDeviceName.test(part))) {
    throw new Error('outside_workspace')
  }
  let current = workspace
  let parent
  for (const item of [null, ...parts.slice(0, -1)]) {
    if (item !== null) current = join(current, item)
    parent = await lstat(current)
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('unsafe_workspace_path')
  }
  const file = join(current, parts.at(-1))
  try {
    const entry = await lstat(file)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1) throw new Error('unsafe_workspace_file')
    return { file, entry, parent }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { file, entry: null, parent }
  }
}

async function readText(file, entry) {
  if (!entry) throw new Error('file_missing')
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const actual = await fd.stat()
    if (!actual.isFile() || actual.nlink !== 1 || actual.ino !== entry.ino || actual.dev !== entry.dev) {
      throw new Error('file_changed')
    }
    const buffer = Buffer.alloc(maxText + 1)
    let bytesRead = 0
    while (bytesRead < buffer.length) {
      const chunk = await fd.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead)
      if (!chunk.bytesRead) break
      bytesRead += chunk.bytesRead
    }
    if (bytesRead > maxText) throw new Error('file_too_large')
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead))
  } finally {
    await fd.close()
  }
}

export async function execute(workspace, task, scope = 'workspace') {
  try {
    if (!['file.read', 'file.write'].includes(task.action)) throw new Error('unsupported_action')
    const [root, path] = scope === 'machine' ? machineLocation(task.path) : [workspace, task.path]
    const { file, entry, parent } = await locate(root, path)
    if (task.action === 'file.read') {
      const text = await readText(file, entry)
      return task.digest_only ? { ok: true, digest: hash(text) } : { ok: true, digest: hash(text), text }
    }
    if (typeof task.text !== 'string' || Buffer.byteLength(task.text) > maxText) throw new Error('invalid_text')
    if (!entry && task.previous !== undefined) throw new Error('version_mismatch')
    if (entry && (typeof task.previous !== 'string' || hash(await readText(file, entry)) !== task.previous)) {
      throw new Error('version_mismatch')
    }
    const staging = join(dirname(file), '.galaxy-write-' + randomUUID())
    await writeFile(staging, task.text, { flag: 'wx', mode: entry ? entry.mode & 0o777 : 0o600 })
    try {
      const current = await locate(root, path)
      if (current.parent.dev !== parent.dev || current.parent.ino !== parent.ino) throw new Error('file_changed')
      if (entry) {
        if (hash(await readText(current.file, current.entry)) !== task.previous) throw new Error('version_mismatch')
        await rename(staging, file)
      } else {
        if (current.entry) throw new Error('version_mismatch')
        await link(staging, file)
      }
    } finally {
      await unlink(staging).catch(() => {})
    }
    const current = await locate(root, path)
    return { ok: true, digest: hash(await readText(current.file, current.entry)) }
  } catch (error) {
    const allowed = ['outside_workspace', 'unsafe_workspace_path', 'unsafe_workspace_file', 'file_missing',
      'file_changed', 'file_too_large', 'version_mismatch', 'invalid_text', 'unsupported_action',
      'invalid_machine_path', 'local_fixed_drive_required']
    return { ok: false, error: allowed.includes(error.message) ? error.message : 'local_file_error' }
  }
}

export function galaxyRequest(config, path, data) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, config.origin)
    const body = data === undefined ? undefined : JSON.stringify(data)
    const headers = body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    if (config.token) headers.Authorization = 'Bearer ' + config.token
    const req = request(url, {
      method: body === undefined ? 'GET' : 'POST', headers, ca: config.certificate, signal: AbortSignal.timeout(10_000),
    }, res => {
      const chunks = []
      let size = 0
      res.on('error', reject)
      res.on('data', chunk => {
        size += chunk.length
        if (size > 320_000) res.destroy(new Error('response too large'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        try {
          const status = res.statusCode
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (status >= 400) reject(Object.assign(new Error(result.error || 'request failed'), { status }))
          else resolve(result)
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

const call = galaxyRequest

async function connect(inviteUrl, workspace, file) {
  const url = new URL(inviteUrl)
  const fields = new URLSearchParams(url.hash.slice(1))
  const invite = fields.get('invite')
  const der = fields.get('certificate')
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/connect'
    || !invite || !der) throw new Error('A complete Galaxy HTTPS invitation URL is required')
  const scope = workspace === '--machine' ? 'machine' : 'workspace'
  const root = scope === 'workspace' ? await realpath(workspace) : undefined
  if (root && !(await lstat(root)).isDirectory()) throw new Error('Workspace must be a directory')
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const handle = await open(file, 'wx', 0o600)
  try {
    const config = { origin: url.origin, certificate: new X509Certificate(Buffer.from(der, 'base64url')).toString(), workspace: root }
    const manifest = await call(config, '/connect')
    if (manifest.protocol !== 'galaxy-link/1' || manifest.endpoints?.pair !== '/v1/pair'
      || manifest.endpoints.claim !== '/v1/claim' || manifest.endpoints.report !== '/v1/report') {
      throw new Error('Unsupported Galaxy worker protocol')
    }
    if (scope === 'machine' && !manifest.scopes?.includes('machine')) throw new Error('Brain does not support machine scope')
    const worker = await call(config, '/v1/pair', {
      invite, name: hostname(), platform: process.platform, capabilities: ['file.read', 'file.write'], scope,
    })
    if (worker.brain_id !== manifest.brain_id) throw new Error('Galaxy identity changed during pairing')
    Object.assign(config, worker)
    config.scope = scope
    await handle.writeFile(JSON.stringify(config))
    return config
  } catch (error) {
    await handle.close()
    await unlink(file).catch(() => {})
    throw error
  } finally {
    await handle.close()
  }
}

async function work(config, once) {
  do {
    let task
    try {
      ({ task } = await call(config, '/v1/claim', {}))
    } catch (error) {
      if (once || error.status === 401 || error.status === 404) throw error
      await delay(1500)
      continue
    }
    if (task) {
      const result = await execute(config.workspace, task, config.scope)
      for (let attempt = 0; ; attempt++) {
        try {
          const report = await call(config, '/v1/report', { id: task.id, result })
          console.log(JSON.stringify({ job: task.id, result: report.status }))
          break
        } catch (error) {
          if (error.status || attempt >= 7) throw new Error('Report not acknowledged. Reconcile the running task before dispatching again.')
          await delay(1000)
        }
      }
    } else if (!once) await delay(1500)
  } while (!once)
}

async function main(args) {
  const [mode, ...tail] = args
  const once = tail.includes('--once')
  const values = tail.filter(value => value !== '--once')
  const fallback = join(homedir(), '.galaxy-link', 'worker.json')
  let config
  if (mode === 'connect' && values.length >= 2 && values.length <= 3) {
    config = await connect(values[0], values[1], resolve(values[2] || fallback))
  } else if (mode === 'run' && values.length <= 1) {
    config = JSON.parse(await readFile(resolve(values[0] || fallback), 'utf8'))
  } else {
    throw new Error('Usage: node galaxy-worker.mjs connect <invite-url> <workspace|--machine> [state-file] [--once] | run [state-file] [--once]')
  }
  console.log(JSON.stringify({ brain: config.brain_id, worker: config.id, status: 'connected', scope: config.scope || 'workspace' }))
  await work(config, once)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
