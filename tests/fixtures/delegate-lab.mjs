// 委托测试的隔离实验台：临时库、临时工作区、本机可信配置；每次调用都是独立进程，经公开命令行入口。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

export const CLI = fileURLToPath(new URL('../../bin/galaxy.mjs', import.meta.url))
export const EXEC = fileURLToPath(new URL('./delegate-executor.mjs', import.meta.url))
export const SUITE = fileURLToPath(new URL('./delegate-suite.mjs', import.meta.url))
export const SINK = fileURLToPath(new URL('./delegate-notify-sink.mjs', import.meta.url))

export function baseEnv(vault) {
  return {
    ...process.env, GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(vault, 'none-loop.db'), GALAXY_BRAIN_DB: join(vault, 'none-brain.db'),
    GALAXY_CLAUDE_PROJECTS: join(vault, 'none-projects'), GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1',
    GALAXY_SAMPLE: '1', GALAXY_PRINCIPAL: '', GALAXY_SESSION: '',
  }
}

export function lab(t, { mode = 'learner', agents = null, verifier = 'checker', extraConfig = {}, grants = null } = {}) {
  const vault = mkdtempSync(join(tmpdir(), 'galaxy-delegate-'))
  const ws = mkdtempSync(join(tmpdir(), 'galaxy-delegate-ws-'))
  t.after(() => { rmSync(vault, { recursive: true, force: true }); rmSync(ws, { recursive: true, force: true }) })
  const env = baseEnv(vault)
  const cfg = { partnerOwner: 'owner', partnerVerifier: verifier,
    partnerAgents: agents || { dev: { cmd: process.execPath, args: [EXEC, CLI, mode], host: 'fixture' } }, ...extraConfig }
  mkdirSync(join(vault, '.galaxy'), { recursive: true })
  const writeConfig = (c) => writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify(c))
  writeConfig(cfg)
  let n = 0
  const cli = (argv, who = '', extra = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...argv], { env: { ...env, GALAXY_PRINCIPAL: who, GALAXY_SESSION: `proc-${++n}`, ...extra }, encoding: 'utf8', timeout: 120e3 })
    let out = null
    try { out = JSON.parse(r.stdout) } catch { /* 留给断言报错 */ }
    return { code: r.status, out, stdout: r.stdout, stderr: r.stderr }
  }
  const ok = (who, cmd, sub, args = {}) => {
    const r = cli([cmd, sub, '--args', JSON.stringify(args)], who)
    assert.ok(r.out, `${cmd} ${sub} 输出不是 JSON：${r.stdout}\n${r.stderr}`)
    return r.out
  }
  assert.equal(cli(['partner', 'init'], 'owner').code, 0)
  const grant = (id, flags) => { const r = cli(['partner', 'grant', id, ...flags], 'owner'); assert.equal(r.code, 0, r.stdout + r.stderr) }
  for (const [id, flags] of grants || [
    ['yaoguang', ['--roles', '主助手', '--projects', '星河', '--can', 'assign']],
    ['dev', ['--roles', '开发', '--projects', '星河']],
    ['checker', ['--roles', '验收', '--projects', '星河', '--can', 'sign']],
  ]) grant(id, flags)
  const db = () => new DatabaseSync(join(vault, '.galaxy', 'state.db'), { readOnly: true })
  const events = (task_id, kind) => { const d = db(); try { return d.prepare('SELECT * FROM partner_events WHERE task_id=? AND kind=? ORDER BY seq').all(task_id, kind) } finally { d.close() } }
  return { vault, ws, env, cli, ok, grant, db, events, cfg, writeConfig }
}