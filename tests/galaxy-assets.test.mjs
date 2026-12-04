import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { resolveAsset, sshHosts, extract } from '../lib/galaxy/assets.js'

/** 临时 vault + 无向量服务（embed 抛错），验证点名不依赖相似度。 */
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-assets-'))
  const llm = { chat: async () => '{}', embed: async () => { throw new Error('no embed in test') } }
  const g = openGalaxy({ vault: dir, llm }, { logger: { warn() {}, info() {} } })
  const add = (title, meta, body) => g.vault.create({
    kind: 'entity', title,
    meta: { status: 'active', confidence: 0.9, scope: 'personal', origin: 'verified', ...meta },
    body,
  })
  return {
    g, add, dir,
    sync: () => g.store.sync(g.vault, null),
    done: () => { g.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

const XINGZHOU = `助手专用 Ubuntu 工作电脑，家网 \`ssh xingzhou\`，外网 \`ssh xingzhou-zt\`。

## 网络
静态 IP \`192.168.50.110\`，ZeroTier \`10.0.0.41\`，账号 \`agent\`。

\`\`\`bash
ssh xingzhou
ssh xingzhou-zt
\`\`\`

密钥位置 ~/.codex/work-computers/xingzhou/id_ed25519（内容不入库）。实测 @2026-11-22
`

test('只探卡片 addresses 里的地址：正文提到的网关、控制器、不能进的主机一律不碰', async () => {
  const t = await setup()
  try {
    t.add('星舟', { aliases: ['xingzhou'], addresses: ['192.168.50.110', '10.0.0.41'] }, XINGZHOU
      + '\n\n- 网关 `192.168.50.1`，备用 DNS `192.168.60.1`\n- controller 在 `192.168.50.5:9995`，主人明示不能进、不推荐\n')
    t.add('家里Mac', {}, '`192.168.50.6` 与星舟同网段可直连')
    t.sync()
    assert.deepEqual(resolveAsset({ store: t.g.store, name: 'xingzhou' }).matches[0].facts.ips, ['192.168.50.110', '10.0.0.41'])
    // addresses 漏写 IPv4 时退回正文提取，但仍要跳过网关/DNS 行与写了「不能进」的行
    const card = join(t.dir, '实体', '星舟.md')
    writeFileSync(card, readFileSync(card, 'utf8').replace(/addresses:\n(?: {2}- [\d.]+\n)+/, ''))
    assert.ok(!readFileSync(card, 'utf8').includes('addresses:'), '前置条件：地址声明已移除，改走正文提取')
    t.sync()
    const ips = resolveAsset({ store: t.g.store, name: 'xingzhou' }).matches[0].facts.ips
    assert.ok(ips.includes('192.168.50.110') && ips.includes('10.0.0.41'))
    assert.ok(!ips.includes('192.168.50.5'), '写了不能进的地址不能被探测')
    assert.ok(!ips.includes('192.168.50.1') && !ips.includes('192.168.60.1'), '网关和 DNS 不是主机地址')
    assert.ok(!ips.includes('192.168.50.6'), '别家实体的地址不算在本卡头上')
  } finally { t.done() }
})

test('实体按标题和任一别名都能解析，并给出进入命令与凭据位置', async () => {
  const t = await setup()
  try {
    t.add('星舟', { aliases: ['xingzhou', 'agent-S3500'] }, XINGZHOU)
    t.sync()
    for (const name of ['星舟', 'xingzhou', 'AGENT-S3500']) {
      const r = resolveAsset({ store: t.g.store, name })
      assert.equal(r.matches[0].title, '星舟', `别名 ${name} 应命中同一张权威卡`)
      assert.equal(r.matches[0].score, 3)
      assert.deepEqual(r.hosts, ['xingzhou', 'xingzhou-zt'])
      assert.deepEqual(r.matches[0].facts.ips.sort(), ['10.0.0.41', '192.168.50.110'])
      assert.deepEqual(r.matches[0].facts.creds, ['~/.codex/work-computers/xingzhou/id_ed25519'])
      assert.equal(r.matches[0].facts.verified, '2026-11-22')
    }
  } finally { t.done() }
})

test('superseded 的重复卡不参与解析，避免别名各说一套', async () => {
  const t = await setup()
  try {
    t.add('星舟', { aliases: ['xingzhou', 'agent-S3500'] }, XINGZHOU)
    t.add('xingzhou', { status: 'superseded' }, 'IP为10.0.0.41的工作服务器')
    t.sync()
    const r = resolveAsset({ store: t.g.store, name: 'xingzhou' })
    assert.equal(r.matches.length, 1)
    assert.equal(r.matches[0].title, '星舟')
  } finally { t.done() }
})

test('查询里点名实体就必进 hits，别名也算点名，不靠相似度', async () => {
  const t = await setup()
  try {
    t.add('星舟', { aliases: ['xingzhou', 'agent-S3500'] }, XINGZHOU)
    // 噪音卡：字面与提问更接近，但不该盖过被点名的实体
    t.add('本地模型上下文窗口配置', {}, '## 教训\n改窗口要重启应用层。')
    t.sync()
    for (const q of ['去星舟上跑一个任务', 'put this on xingzhou please', '在 agent-S3500 上验证']) {
      const r = await t.g.recall.recall(q, { project: '', k: 3, log: false })
      const hit = r.hits.find((h) => h.note.title === '星舟')
      assert.ok(hit, `「${q}」应把实体卡带进上下文`)
      assert.ok(hit.via.includes('mention'))
    }
  } finally { t.done() }
})

test('ssh_config 的 Include 与 Host 别名一起解析出来', () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-ssh-'))
  try {
    const inner = join(dir, 'inner_config')
    writeFileSync(inner, 'Host xingzhou\n  HostName 192.168.50.110\n  User agent\n  IdentityFile "/tmp/id_ed25519"\n')
    const main = join(dir, 'config')
    writeFileSync(main, `Include ${inner}\n\nHost xingzhou-zt\n  HostName 10.0.0.41\n  User agent\n`)
    const hosts = sshHosts(main)
    assert.deepEqual(hosts.map((h) => h.aliases.join(',')).sort(), ['xingzhou', 'xingzhou-zt'])
    const lan = hosts.find((h) => h.aliases.includes('xingzhou'))
    assert.equal(lan.hostname, '192.168.50.110')
    assert.equal(lan.identityfile, '/tmp/id_ed25519')
    assert.deepEqual(extract('`ssh xingzhou` 见下\n\n```bash\nscp a b\nping 10.0.0.8\n```').commands.sort(), ['ping 10.0.0.8', 'scp a b'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('认不出来时明确失败，不猜地址', async () => {
  const t = await setup()
  try {
    t.add('家里Mac', {}, 'macOS，IP 192.168.50.6')
    t.sync()
    const r = resolveAsset({ store: t.g.store, name: '不存在的机器' })
    assert.equal(r.matches.length, 0)
    assert.equal(r.hosts.length, 0)
  } finally { t.done() }
})
