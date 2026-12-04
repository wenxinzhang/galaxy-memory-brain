import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverHosts, localIps, onboard } from '../lib/galaxy/onboard.js'

const note = (title, meta, body) => ({ id: `ent-${title}`, kind: 'entity', status: 'active', title, path: `实体/${title}.md`, meta: { type: '硬件设备', ...meta }, body })

const NOTES = [
  note('星舟', { aliases: ['xingzhou'] }, '## 怎么进\n\n```bash\nssh xingzhou\n```\n\n`192.168.50.110` 与 `10.0.0.41`'),
  note('家里Mac', {}, '`192.168.50.6`、`10.0.0.2`\n\n```bash\nssh you@192.168.50.6\n```\n'),
  note('办公电脑', {}, 'Windows 系统，位于办公网络，没有地址也没有 ssh 别名'),
  note('星河大脑', { type: '软件项目' }, '```bash\nssh whatever\n```\n`10.9.9.9`'),
]
const store = { allNotes: () => NOTES }
const LOCAL = new Set(['192.168.50.6', '10.0.0.2', '192.168.60.6'])

test('实体卡就是主机注册表：有地址又有 ssh 别名的硬件卡才算', () => {
  const hosts = discoverHosts({ notes: NOTES, local: LOCAL })
  assert.deepEqual(hosts.map((h) => h.alias), ['xingzhou'])
  assert.equal(hosts[0].title, '星舟')
  assert.deepEqual(hosts[0].ips, ['192.168.50.110', '10.0.0.41'])
  assert.ok(localIps() instanceof Set)
})

test('onboard：dry-run 不采集，apply 才探活+采集，并往收件箱留痕', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-onboard-'))
  const calls = []
  const base = {
    store,
    config: { vault: dir, inboxDir: join(dir, '_原始'), remoteSessionsDir: join(dir, '_原始/远程会话') },
    prober: async () => ({ ok: true, detail: '' }),
    collect: async (o) => { calls.push(o); return { saved: ['/x/1.jsonl'], skipped: [{ reason: 'already' }] } },
    install: async () => ({ settings: '/tmp/settings.json', mcp: 'registered' }),
  }
  try {
    const dry = await onboard({ ...base })
    assert.equal(dry.hosts.length, 1)
    assert.equal(dry.saved, 0)
    assert.equal(calls.length, 0)
    assert.match(dry.note, /dry-run/)
    assert.ok(!existsSync(join(dir, '_原始/onboard')), 'dry-run 不该往收件箱写东西')

    const run = await onboard({ ...base, apply: true, days: 5, limit: 3 })
    assert.equal(run.saved, 1)
    assert.equal(calls[0].apply, true)
    assert.equal(calls[0].days, 5)
    assert.equal(calls[0].alias, 'xingzhou')
    assert.match(run.note, /新入库会话 1/)
    const line = readFileSync(join(dir, '_原始/onboard', `${new Date().toISOString().slice(0, 10)}.jsonl`), 'utf8').trim().split('\n').pop()
    assert.match(JSON.parse(line).content, /主机 1 台/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('留痕写不进去时只降级不失败（受限沙箱里的定时会话靠这个跑完）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-onboard-ro-'))
  try {
    const inbox = join(dir, '_原始')
    mkdirSync(inbox, { recursive: true })
    chmodSync(inbox, 0o500) // 只读目录：appendInbox 必然失败
    const r = await onboard({
      store,
      config: { vault: dir, inboxDir: inbox, remoteSessionsDir: join(inbox, '远程会话') },
      prober: async () => ({ ok: true, detail: '' }),
      collect: async () => ({ saved: ['/x/1.jsonl'], skipped: [] }),
      install: async () => ({ mcp: 'registered' }),
      apply: true,
    })
    assert.equal(r.saved, 1, '自接本身要成功')
    assert.match(r.noteError || '', /EACCES|permission/i)
  } finally { chmodSync(join(dir, '_原始'), 0o700); rmSync(dir, { recursive: true, force: true }) }
})

test('机器连不上时不炸，把原因写进留痕给别的智能体看', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-onboard-err-'))
  try {
    const r = await onboard({
      store,
      config: { vault: dir, inboxDir: join(dir, '_原始'), remoteSessionsDir: join(dir, '_原始/远程会话') },
      prober: async () => ({ ok: false, detail: 'Connection timed out' }),
      portProbe: async (ip) => ({ host: ip, open: ip.endsWith('.110'), ms: 30 }),
      collect: async () => { throw new Error('不该被调用') },
      install: async () => ({ mcp: 'registered' }),
      apply: true,
    })
    assert.equal(r.hosts[0].reachable, false)
    assert.match(r.hosts[0].error, /^Connection timed out/)
    assert.match(r.hosts[0].error, /端口还活着的地址：192\.168\.50\.110:30ms/, '要说清是哪条路断了')
    assert.equal(r.saved, 0)
    assert.match(r.note, /待处理/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('探活：第一次失败会隔 3 秒重试，第二次通了就不算掉线', async () => {
  const { probe } = await import('../lib/galaxy/onboard.js')
  const waits = []
  const tries = []
  const r = await probe('xingzhou', {
    runner: async () => { tries.push(1); return tries.length === 1 ? { ok: false, detail: 'No route to host' } : { ok: true, detail: '' } },
    wait: async (ms) => { waits.push(ms) },
  })
  assert.equal(r.ok, true)
  assert.equal(r.attempts, 2)
  assert.deepEqual(waits, [3000])
})

test('探活：两次都不通才算不通，并记下试了几次', async () => {
  const { probe } = await import('../lib/galaxy/onboard.js')
  const r = await probe('xingzhou', { runner: async () => ({ ok: false, detail: 'No route to host' }), wait: async () => {} })
  assert.equal(r.ok, false)
  assert.equal(r.attempts, 2)
})
