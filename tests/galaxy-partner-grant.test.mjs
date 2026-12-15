// 授权写入口的权限隔离：未设置、空白、未知、非所有者一律拒绝且授权表不变；首次初始化只认可信配置里的本机所有者。
// 信任边界：防的是省略身份、工具参数自填岗位、匿名调用拿到授权；同一系统账户下能改配置文件的进程不在防护范围内。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const CLI = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))

function lab(t, { owner = 'owner-a' } = {}) {
  const vault = mkdtempSync(join(tmpdir(), 'galaxy-grant-'))
  t.after(() => rmSync(vault, { recursive: true, force: true }))
  const state = join(vault, '.galaxy'); mkdirSync(state, { recursive: true })
  if (owner) writeFileSync(join(state, 'config.json'), JSON.stringify({ partnerOwner: owner }))
  const grants = join(state, 'partner-grants.json')
  const env = { ...process.env, GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(vault, 'x.db'), GALAXY_BRAIN_DB: join(vault, 'y.db'), GALAXY_CLAUDE_PROJECTS: join(vault, 'none'),
    GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1', GALAXY_SAMPLE: '1' }
  const cli = (argv, who) => {
    const e = { ...env }; if (who === undefined) delete e.GALAXY_PRINCIPAL; else e.GALAXY_PRINCIPAL = who
    const r = spawnSync(process.execPath, [CLI, ...argv], { env: e, encoding: 'utf8' })
    let out = null; try { out = JSON.parse(r.stdout) } catch { /* 断言里报出原文 */ }
    return { code: r.status, out, raw: r.stdout + r.stderr }
  }
  const snap = () => (existsSync(grants) ? readFileSync(grants, 'utf8') : '<absent>')
  return { vault, state, grants, cli, snap }
}
const denied = (r, signal = 'permission_denied') => {
  assert.equal(r.code, 2, `退出码应为 2：${r.raw}`)
  assert.equal(r.out?.signal, signal, r.raw)
}

test('授权1 空库：未设置、空白、未知身份都不能授权，也不能自封所有者，授权表保持不存在', (t) => {
  const L = lab(t)
  for (const who of [undefined, '', '   ', 'ghost']) {
    denied(L.cli(['partner', 'grant', 'ghost', '--owner'], who))
    denied(L.cli(['partner', 'grant', 'helper', '--roles', '报销岗'], who))
    assert.equal(L.snap(), '<absent>', `身份 ${JSON.stringify(who)} 被拒后授权表不能出现`)
  }
})

test('授权2 首次初始化：只认配置里的本机所有者，且调用者身份必须与之一致；无配置、冒名、匿名都拒绝', (t) => {
  const none = lab(t, { owner: null })
  denied(none.cli(['partner', 'init'], 'owner-a'), 'not_configured')
  assert.equal(none.snap(), '<absent>')
  const L = lab(t)
  denied(L.cli(['partner', 'init'], undefined))
  denied(L.cli(['partner', 'init'], '  '))
  denied(L.cli(['partner', 'init'], 'mallory'))
  denied(L.cli(['partner', 'init', '--owner', 'mallory'], 'mallory'))
  assert.equal(L.snap(), '<absent>')
  const ok = L.cli(['partner', 'init'], 'owner-a')
  assert.equal(ok.code, 0, ok.raw); assert.equal(ok.out.principal, 'owner-a'); assert.equal(ok.out.owner, true)
})

test('授权3 已有所有者的库不可重新初始化，改了配置也不行，授权表不变', (t) => {
  const L = lab(t)
  assert.equal(L.cli(['partner', 'init'], 'owner-a').code, 0)
  const before = L.snap()
  denied(L.cli(['partner', 'init'], 'owner-a'), 'already_initialized')
  writeFileSync(join(L.state, 'config.json'), JSON.stringify({ partnerOwner: 'mallory' }))
  denied(L.cli(['partner', 'init'], 'mallory'), 'already_initialized')
  assert.equal(L.snap(), before)
})

test('授权4 非所有者：不能给自己或他人授权、不能撤销所有者；本人仍可正常授权，跨进程读取一致', (t) => {
  const L = lab(t)
  assert.equal(L.cli(['partner', 'init'], 'owner-a').code, 0)
  const g = L.cli(['partner', 'grant', 'clerk', '--roles', '报销岗', '--projects', '报销', '--can', 'teach'], 'owner-a')
  assert.equal(g.code, 0, g.raw)
  const before = L.snap()
  denied(L.cli(['partner', 'grant', 'clerk', '--owner'], 'clerk'))
  denied(L.cli(['partner', 'grant', 'clerk', '--can', 'assign,sign'], 'clerk'))
  denied(L.cli(['partner', 'grant', 'friend', '--roles', '财务岗'], 'clerk'))
  denied(L.cli(['partner', 'grant', 'owner-a', '--revoke'], 'clerk'))
  denied(L.cli(['partner', 'grant', 'clerk', '--owner'], undefined))
  assert.equal(L.snap(), before, '被拒后授权表逐字节不变')
  const who = L.cli(['partner', 'whoami'], 'clerk')
  assert.equal(who.code, 0); assert.equal(who.out.owner, false); assert.deepEqual(who.out.can.sort(), ['read', 'teach'])
  const more = L.cli(['partner', 'grant', 'clerk', '--roles', '报销岗', '--projects', '报销', '--can', 'teach,assign'], 'owner-a')
  assert.equal(more.code, 0, more.raw)
  assert.ok(L.cli(['partner', 'whoami'], 'clerk').out.can.includes('assign'), '新进程读到本人的新授权')
  denied(L.cli(['partner', 'grant', 'owner-a', '--revoke'], 'owner-a'), 'last_owner')
})

test('授权5 大脑工具入口不开放授权；匿名经工具只能读通用内容，授权表不变', (t) => {
  const L = lab(t)
  assert.equal(L.cli(['partner', 'init'], 'owner-a').code, 0)
  const before = L.snap()
  const msgs = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'brain_partner', arguments: { action: 'grant', id: 'x', owner: true } } },
    { id: 3, method: 'tools/call', params: { name: 'brain_partner', arguments: { action: 'init' } } },
    { id: 4, method: 'tools/call', params: { name: 'brain_partner', arguments: { action: 'whoami', owner: true, roles: ['财务岗'] } } },
  ].map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n'
  const env = { ...process.env, GALAXY_VAULT: L.vault, GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1', GALAXY_LOOP_DB: join(L.vault, 'x.db') }
  delete env.GALAXY_PRINCIPAL
  const r = spawnSync(process.execPath, [CLI, 'mcp'], { input: msgs, env, encoding: 'utf8', timeout: 30000 })
  const res = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const text = (id) => { const m = res.find((x) => x.id === id); return m?.error?.message || m?.result?.content?.[0]?.text || '' }
  for (const id of [2, 3]) {
    const m = res.find((x) => x.id === id)
    assert.ok(m?.error || m?.result?.isError, `工具入口不能授权：${JSON.stringify(m)}`)
  }
  const me = JSON.parse(text(4))
  assert.equal(me.anonymous, true); assert.equal(me.owner, false); assert.deepEqual(me.roles, [])
  assert.equal(L.snap(), before)
})