import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openLinkStore } from '../lib/galaxy/link.js'
import { extractManagedBlock } from '../lib/galaxy/soul.js'

const SOUL = '# 银河大脑\n\n## 身份\n我是银河大脑，主人的统一任务决策中枢。\n\n## 做事方式\n先核对现场，再安排动作。\n'
const BEGIN = '<!-- galaxy:soul:begin 由大脑灵魂提案通路维护；块外正文归主人所有 -->'
const END = '<!-- galaxy:soul:end -->'

function setup(t, soul = SOUL) {
  const root = mkdtempSync(join(tmpdir(), 'galaxy-soul-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const identity = join(root, '_系统')
  const vault = join(root, 'vault')
  mkdirSync(identity, { recursive: true })
  mkdirSync(join(vault, '原则'), { recursive: true })
  writeFileSync(join(identity, 'soul.md'), soul)
  writeFileSync(join(identity, 'user.md'), '# 主人\n用中文交流。')
  const store = openLinkStore(':memory:', { identityDirectory: identity, soulVault: vault })
  t.after(() => store.close())
  const card = ({ id, title, strength = 'must', status = 'active', origin = 'stated', kind = 'principle', extra = '' }) =>
    writeFileSync(join(vault, '原则', `${title}.md`),
      `---\nid: ${id}\nkind: ${kind}\nstatus: ${status}\nstrength: ${strength}\norigin: ${origin}${extra}\n---\n# ${title}\n\n## 原则\n${title}的具体做法。\n`)
  return { store, identity, vault, card, soul: () => readFileSync(join(identity, 'soul.md'), 'utf8') }
}

test('a soul proposal stays off disk until the owner approves it, then only the managed block is written', t => {
  const { store, card, soul } = setup(t)
  card({ id: 'pri-20261119-aaaa01', title: '助手称呼为北辰' })
  card({ id: 'pri-20261119-aaaa02', title: '严格限制文件写入范围', strength: 'must_not' })
  const before = store.identity()
  const proposal = store.soulPropose()
  assert.equal(proposal.status, 'pending')
  assert.deepEqual(proposal.diff.added.map(row => row.card), ['pri-20261119-aaaa01', 'pri-20261119-aaaa02'])
  assert.equal(soul(), SOUL, '提案阶段不得写盘')
  assert.equal(store.identity().version, before.version, '提案阶段不得产生新身份版本')
  assert.equal(store.soulStatus().pending, 1)

  const approved = store.soulApprove(proposal.proposal.id)
  assert.equal(approved.status, 'applied')
  assert.notEqual(approved.identity.version, before.version)
  assert.equal(approved.previous_version, before.version)
  const text = soul()
  assert.match(text, /先核对现场，再安排动作/, '块外正文必须逐字保留')
  assert.ok(text.startsWith('# 银河大脑\n\n## 身份\n我是银河大脑，主人的统一任务决策中枢。'), '手写正文必须原样留在文件开头')
  assert.ok(text.indexOf('# 银河大脑') < text.indexOf('<!-- galaxy:soul:begin'), '标记块追加在手写正文之后')
  const block = extractManagedBlock(text)
  assert.match(block, /必须｜助手称呼为北辰（pri-20261119-aaaa01）/)
  assert.match(block, /不可｜严格限制文件写入范围（pri-20261119-aaaa02）/)
  assert.equal(store.soulPropose().status, 'in_sync', '重复提案应判定已同步')
  assert.equal(store.soulStatus().unapplied.length, 0)
})

test('an approval refuses to overwrite soul.md the owner changed in the meantime', t => {
  const { store, card, soul, identity } = setup(t)
  card({ id: 'pri-20261119-bbbb01', title: '报错先解释后修复' })
  const proposal = store.soulPropose()
  writeFileSync(join(identity, 'soul.md'), SOUL + '\n主人临时补的一条约定。\n')
  assert.throws(() => store.soulApprove(proposal.proposal.id), /propose again/)
  assert.match(soul(), /主人临时补的一条约定/, '主人的修改不能被覆盖')
  assert.equal(store.soulProposals({ status: 'stale' })[0].id, proposal.proposal.id)
  assert.equal(store.soulProposals({ status: 'pending' }).length, 0)
})

test('a hand-edited managed block blocks the next proposal instead of silently taking over', t => {
  const { store, card, soul, identity } = setup(t)
  card({ id: 'pri-20261119-cccc01', title: '必须使用用户自有模型' })
  store.soulApprove(store.soulPropose().proposal.id)
  writeFileSync(join(identity, 'soul.md'),
    soul().replace('必须使用用户自有模型的具体做法。', '主人改过的口径：只走本地模型。'))
  card({ id: 'pri-20261119-cccc02', title: '禁止随意重启宿主服务', strength: 'must_not' })
  const blocked = store.soulPropose()
  assert.equal(blocked.status, 'blocked_manual')
  assert.match(blocked.proposal.note, /人工消歧/)
  assert.match(soul(), /主人改过的口径：只走本地模型/, '人工改过的块内正文不能被机器接管')
  assert.throws(() => store.soulApprove(blocked.proposal.id), /blocked_manual/)
  // 主人删掉整个标记块 = 交还所有权，机器按当前卡片重建，不再永久卡住。
  writeFileSync(join(identity, 'soul.md'), SOUL)
  const rebuilt = store.soulPropose()
  assert.equal(rebuilt.status, 'pending')
  store.soulApprove(rebuilt.proposal.id)
  assert.match(soul(), /禁止随意重启宿主服务/)
  assert.doesNotMatch(soul(), /主人改过的口径/)
})

test('candidate, induced, prefer and local-only cards never enter a proposal; superseded cards drop out', t => {
  const { store, card, soul } = setup(t)
  card({ id: 'pri-20261119-dddd01', title: '已确认的硬约定' })
  card({ id: 'pri-20261119-dddd02', title: '候选约定', status: 'candidate' })
  card({ id: 'pri-20261119-dddd03', title: '归纳出的偏好', origin: 'induced' })
  card({ id: 'pri-20261119-dddd04', title: '软偏好', strength: 'prefer' })
  card({ id: 'pri-20261119-dddd05', title: '本机专属约定', extra: '\nlocal_only: true' })
  const proposal = store.soulPropose()
  assert.deepEqual(proposal.diff.added.map(row => row.card), ['pri-20261119-dddd01'])
  store.soulApprove(proposal.proposal.id)
  assert.match(soul(), /已确认的硬约定/)
  assert.doesNotMatch(soul(), /候选约定|归纳出的偏好|软偏好|本机专属约定/)

  card({ id: 'pri-20261119-dddd01', title: '已确认的硬约定', status: 'superseded' })
  const dropped = store.soulPropose()
  assert.deepEqual(dropped.diff.dropped.map(row => row.card), ['pri-20261119-dddd01'])
  store.soulApprove(dropped.proposal.id)
  assert.doesNotMatch(soul(), /已确认的硬约定/)
  assert.doesNotMatch(soul(), /galaxy:soul:begin/, '最后一条撤走后不得留下空标记块')
  assert.match(soul(), /先核对现场，再安排动作/, '撤块不得伤到手写正文')
  assert.equal(extractManagedBlock(soul()), null)
  assert.equal(store.soulPropose().status, 'in_sync', '撤块后应稳定同步，不再重复提案')
  assert.equal(store.soulStatus().applied_sources.length, 0)
})

test('rejecting keeps soul.md untouched and rollback restores the previously approved soul', t => {
  const { store, card, soul } = setup(t)
  card({ id: 'pri-20261119-eeee01', title: '退出登录直接返回对话页' })
  const rejected = store.soulPropose()
  assert.equal(rejected.status, 'pending')
  assert.equal(store.soulReject(rejected.proposal.id, '这条只适用于 web 项目').status, 'rejected')
  assert.throws(() => store.soulReject(rejected.proposal.id), /pending soul proposal/)
  assert.throws(() => store.soulApprove(rejected.proposal.id), /rejected, only pending/)
  assert.equal(soul(), SOUL, '驳回后 soul.md 必须保持原样')
  assert.equal(store.soulProposals({ status: 'rejected' })[0].reason, '这条只适用于 web 项目')

  const second = store.soulPropose()
  const applied = store.soulApprove(second.proposal.id)
  assert.match(soul(), /退出登录直接返回对话页/)
  const rolled = store.soulRollback()
  assert.equal(soul(), SOUL)
  assert.notEqual(rolled.identity.version, applied.identity.version)
  assert.equal(store.soulStatus().version, store.identity().version)
})

test('a baseline adoption keeps hand-written conventions out of the managed block', t => {
  const { store, card, soul, vault } = setup(t)
  card({ id: 'pri-20261119-ffff01', title: '助手称呼为北辰' })
  assert.throws(() => store.soulAdopt(), /adopt needs a reason/)
  const adopted = store.soulAdopt('2026-11-19 已手写并入 soul.md 身份小节')
  assert.equal(adopted.status, 'baselined')
  assert.equal(adopted.sources, 1)
  assert.equal(soul(), SOUL, '基线认领不得改文件')
  assert.equal(store.soulStatus().hand_covered, 1)
  assert.equal(store.soulPropose().status, 'in_sync')

  card({ id: 'pri-20261119-ffff02', title: '禁止随意重启宿主服务', strength: 'must_not' })
  store.soulApprove(store.soulPropose().proposal.id)
  const block = extractManagedBlock(soul())
  assert.match(block, /禁止随意重启宿主服务/)
  assert.doesNotMatch(block, /助手称呼为北辰/, '已认领的约定不得重复塞进托管块')

  // 已认领的卡片改了内容，仍归手写正文承载，不会被机器抢回托管块。
  writeFileSync(join(vault, '原则', '助手称呼为北辰.md'),
    '---\nid: pri-20261119-ffff01\nkind: principle\nstatus: active\nstrength: must\norigin: stated\n---\n# 助手称呼为北辰\n\n## 原则\n改过的口径：自称北辰。\n')
  const changed = store.soulPropose()
  assert.deepEqual(changed.diff.changed.map(row => row.card), ['pri-20261119-ffff01'])
  store.soulApprove(changed.proposal.id)
  assert.doesNotMatch(soul(), /助手称呼为北辰|改过的口径/, '手写承载的约定改内容后也不得进托管块')
  assert.match(extractManagedBlock(soul()), /禁止随意重启宿主服务/)
})
