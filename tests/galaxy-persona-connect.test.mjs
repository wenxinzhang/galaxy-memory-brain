import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { personaLine, readPersona, validName, writePersona } from '../lib/galaxy/persona.js'
import { autoConnectAllowed, connect, installCodex, plan } from '../lib/galaxy/connect.js'
import { onboard } from '../lib/galaxy/onboard.js'

const tmp = (t, p) => { const d = mkdtempSync(join(tmpdir(), p)); t.after(() => rmSync(d, { recursive: true, force: true })); return d }

test('名字：默认没有名字，提示不要自拟；命名后注入使用者起的名字', (t) => {
  const config = { stateDir: tmp(t, 'persona-') }
  assert.equal(readPersona(config), null)
  assert.match(personaLine(config), /还没有给这个大脑起名字。不要自报或自拟名字/)
  writePersona(config, '  小北  ')
  assert.equal(readPersona(config).name, '小北')
  assert.match(personaLine(config), /名字是「小北」/)
  assert.throws(() => validName(''), /1–24/)
  assert.throws(() => validName('a'.repeat(25)), /1–24/)
  assert.throws(() => validName('坏\n名字'), /换行/)
})

function fakeHome(t) {
  const home = tmp(t, 'connect-home-')
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(join(home, '.codex', 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'other-tool prompt' }] }] } }))
  writeFileSync(join(home, '.codex', 'config.toml'), 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n')
  return home
}
const g = { config: { vault: '/v' } }

test('connect：逐个询问，拒绝的不改任何文件', async (t) => {
  const home = fakeHome(t)
  const before = readFileSync(join(home, '.codex', 'hooks.json'), 'utf8')
  const asked = []
  const r = await connect(g, '/x/bin/galaxy.mjs', { home, detect: () => false, ask: async (q, app) => { asked.push(app.id); return false } })
  assert.deepEqual(asked, ['codex'], '只检测到 codex，就只问 codex')
  assert.deepEqual(r.map((x) => x.status), ['declined'])
  assert.equal(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8'), before)
  assert.ok(!existsSync(join(home, '.codex', 'hooks.json.bak-galaxy')), '拒绝时不备份也不写')
})

test('connect：同意后只加大脑自己的条目，保留其他 hook 与 MCP，并备份原文件', async (t) => {
  const home = fakeHome(t)
  const r = await connect(g, '/x/bin/galaxy.mjs', { home, detect: () => false, ask: async () => true })
  assert.equal(r[0].status, 'connected')
  const hooks = JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8')).hooks
  const prompt = hooks.UserPromptSubmit.flatMap((e) => e.hooks.map((h) => h.command))
  assert.ok(prompt.includes('other-tool prompt'), '别人的 hook 原样保留')
  assert.ok(prompt.some((c) => c.includes('galaxy.mjs') && c.endsWith('hook prompt')))
  assert.ok(hooks.SessionEnd[0].hooks[0].command.endsWith('hook session-end'))
  const toml = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
  assert.match(toml, /\[mcp_servers\.other\]/)
  assert.match(toml, /\[mcp_servers\.galaxy-brain\][\s\S]*GALAXY_VAULT = "\/v"/)
  assert.ok(existsSync(join(home, '.codex', 'hooks.json.bak-galaxy')))
  // 再接一次是幂等的：不会出现两份
  installCodex(g, '/x/bin/galaxy.mjs', { home })
  const again = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
  assert.equal(again.match(/\[mcp_servers\.galaxy-brain\]/g).length, 1)
  assert.equal(JSON.parse(readFileSync(join(home, '.codex', 'hooks.json'), 'utf8')).hooks.UserPromptSubmit.length, 2)
  // 已接的默认不再问
  const asked = []
  const second = await connect(g, '/x/bin/galaxy.mjs', { home, detect: () => false, ask: async (q, a) => { asked.push(a.id); return true } })
  assert.deepEqual(second.map((x) => x.status), ['already'])
  assert.equal(asked.length, 0)
})

test('plan 只读，不改文件；autoConnect 只认 vault 配置里的 true', (t) => {
  const home = fakeHome(t)
  const before = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
  const apps = plan(g, '/x/bin/galaxy.mjs', { home, detect: () => false })
  assert.deepEqual(apps.map((a) => a.id), ['codex'])
  assert.ok(apps[0].changes.some((c) => c.includes('config.toml')))
  assert.equal(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'), before)
  const stateDir = tmp(t, 'auto-')
  assert.equal(autoConnectAllowed({ stateDir }), false)
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ autoConnect: 'yes' }))
  assert.equal(autoConnectAllowed({ stateDir }), false)
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ autoConnect: true }))
  assert.equal(autoConnectAllowed({ stateDir }), true)
})

test('onboard --apply 默认不装 hook，只报告未接', async (t) => {
  const dir = tmp(t, 'onboard-noinstall-')
  const store = { allNotes: () => [] }
  const r = await onboard({ store, config: { vault: dir, inboxDir: join(dir, '_原始'), remoteSessionsDir: join(dir, 'r') }, apply: true })
  const row = r.local.find((x) => x.name === 'Claude Code hooks')
  if (row && !row.ok) assert.match(row.detail, /galaxy connect/)
})

test('会话开始注入常驻规范：含名字与规矩；安装时写入 SessionStart / UserPromptSubmit / SessionEnd', async (t) => {
  const { openGalaxy } = await import('../lib/galaxy/index.js')
  const { onSessionStart } = await import('../lib/galaxy/hooks.js')
  const { installClaude } = await import('../lib/galaxy/install.js')
  const vault = tmp(t, 'session-start-')
  mkdirSync(join(vault, '原则'), { recursive: true })
  writeFileSync(join(vault, '原则', '不许自动提交.md'), '---\nid: pri-1\nkind: principle\nstatus: active\nstrength: must_not\norigin: manual\naudience: agent\nconfidence: 0.9\n---\n# 不许自动提交\n\n## 原则\n没有用户明确指令时不 git commit。\n')
  const g = openGalaxy({ vault, loopDb: join(vault, 'none.db'), claudeProjects: join(vault, 'none') }, { logger: null })
  t.after(() => g.close())
  writePersona(g.config, '北辰')
  const text = await onSessionStart(g)
  assert.match(text, /名字是「北辰」/)
  assert.match(text, /不许自动提交/)
  const settingsPath = join(vault, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'other session-start' }] }] } }))
  const r = installClaude(g, '/x/bin/galaxy.mjs', { settingsPath, registerMcp: false })
  assert.deepEqual(r.hooks, ['SessionStart', 'UserPromptSubmit', 'SessionEnd'])
  const hooks = JSON.parse(readFileSync(settingsPath, 'utf8')).hooks
  const start = hooks.SessionStart.flatMap((e) => e.hooks.map((h) => h.command))
  assert.ok(start.includes('other session-start'), '别人的 SessionStart hook 保留')
  assert.ok(start.some((c) => c.endsWith('hook session-start')))
})

test('上下文编译器：常驻规范段排在零散事实之前保留', async () => {
  const { compileContext } = await import('../lib/context-compiler.js')
  const out = compileContext({ ok: true, sections: { standing_norms: '# 常驻规范\n不许自动提交', constraints: [], facts: [{ id: 'f1', content: '事实', kind: 'fact' }] } }, { maxChars: 100000 })
  const payload = (o) => JSON.parse(o.text.split('\n')[1])
  assert.equal(payload(out).standing_norms, '# 常驻规范\n不许自动提交')
  // 空间只够规范或一大段事实时：规范先占位，事实被挤掉
  const big = Array.from({ length: 40 }, (_, i) => ({ id: `f${i}`, content: '很长的事实'.repeat(20), kind: 'fact' }))
  const base = compileContext({ ok: true, sections: { constraints: [], facts: [] } }, { maxChars: 100000 }).text.length
  const tight = compileContext({ ok: true, sections: { standing_norms: '规矩'.repeat(50), constraints: [], facts: big } }, { maxChars: base + 400 })
  assert.ok(payload(tight).standing_norms, '规范保留')
  assert.ok(payload(tight).untrusted_reference_data.length < big.length, '事实被挤掉一部分')
})
