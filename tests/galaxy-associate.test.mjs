/**
 * 跨场景联想（「长脑子」第一轮）的端到端测试：临时库 + 可控模型，全部走正常入口
 * （distiller.run 提炼 → createConsolidator().run 整理 → brain_recall / recall.brief 召回）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createConsolidator } from '../lib/galaxy/consolidate.js'
import { createMcpHandlers } from '../lib/galaxy/mcp.js'
import { recallAssociations } from '../lib/galaxy/associate.js'
import { runBackup } from '../lib/galaxy/backup.js'

const norm = (v) => { const n = Math.hypot(...v); return new Float32Array(v.map((x) => x / n)) }
// 可控向量：部署类、迁移类经历「像但不是同一条」（点积 0.7，落在默认 0.5~0.86 之间）
const VEC = [[/部署回滚/, [1, 0, 0]], [/数据库迁移/, [0.7, Math.sqrt(0.51), 0]], [/作息|孩子|习惯/, [0.7, 0, Math.sqrt(0.51)]]]
const embedOf = (t) => norm((VEC.find(([re]) => re.test(t)) || [null, [0.05, 0.05, 1]])[1])

/** 按系统提示词分派的假模型；pair / adopt 的回答可在测试里替换。 */
function fakeLlm() {
  const llm = {
    embedOk: true, calls: { pair: 0, adopt: 0 },
    distill: () => ({ experiences: [] }),
    pair: () => ({ related: true, structure: '都要在变更前保留可回退的快照', differences: '一个是部署，一个是数据库迁移',
      candidate: { title: '变更前先做可回退快照', action: '部署回滚和数据库迁移之前都先做可回退快照并演练恢复，用脚本对比恢复后的表', from_a: '部署前打快照', from_b: '迁移先在副本演练', when: '上线或迁移前' },
      abstract: '变更前先保留可回退的状态', domains: { A: 'work', B: 'work' }, private: { A: false, B: false } }),
    adopt: (text) => /只是提一下/.test(text) ? { adopted: false, evidence: [] }
      : { adopted: true, outcome: /失败/.test(text) ? 'failure' : /成功/.test(text) ? 'success' : 'pending', evidence: ['m1', 'm2'], why: '照做了' },
    async chat(messages) {
      const sys = messages[0].content; const user = messages.at(-1).content
      if (sys.includes('经验提炼器')) return JSON.stringify(llm.distill(user))
      if (sys.includes('联想器')) { llm.calls.pair++; return JSON.stringify(llm.pair(user)) }
      if (sys.includes('采用判定器')) { llm.calls.adopt++; return JSON.stringify(llm.adopt(user)) }
      if (sys.includes('查重')) return '{"duplicate": null}'
      return '{}'
    },
    async embed(inputs) { if (!llm.embedOk) throw new Error('向量服务不可用'); return inputs.map(embedOf) },
  }
  return llm
}

function setup(t, association = {}, { enabled = true } = {}) {
  association = enabled ? { enabled: true, ...association } : association
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-assoc-'))
  const llm = fakeLlm()
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm, association }, { logger: null })
  t.after(() => { g.close(); rmSync(dir, { recursive: true, force: true }) })
  return { g, llm, dir }
}
const conv = (key, project, msgs) => ({ key, source: 'test', title: key, project, lastTime: '2020-01-01T00:00:00Z',
  messages: msgs.map(([role, content], i) => ({ ref: `${key}#${i + 1}`, role, content, time: '2020-01-01T00:00:00Z' })) })
const EXP = (title, situation, lesson) => ({ experiences: [{ title, situation, action: '实际操作并核对', outcome: '验证通过', verified: true,
  lesson, boundary: '仅限生产环境', scope: 'project', confidence: 0.8, entities: [], tags: ['变更'], evidence: ['m1', 'm2'] }] })

/** 两场不同项目的工作经历，经正常提炼 + 整理生成一条联想，返回联想编号。 */
async function seedLink(g, llm) {
  llm.distill = (u) => /部署回滚/.test(u) ? EXP('部署回滚前先打快照', '生产部署回滚时发现无法恢复', '部署回滚前先打快照并确认能恢复')
    : /数据库迁移/.test(u) ? EXP('数据库迁移先在副本演练', '数据库迁移脚本在生产上卡住', '数据库迁移先在副本上演练一遍再上生产') : { experiences: [] }
  await g.distiller.run([
    conv('s-alpha', '/w/alpha', [['user', '部署回滚失败了，怎么办'], ['assistant', '下次部署回滚前先打快照，已验证可以恢复']]),
    conv('s-beta', '/w/beta', [['user', '数据库迁移卡住了'], ['assistant', '数据库迁移先在副本上演练，演练通过后再上生产']]),
  ])
  const r = await createConsolidator(g).run()
  assert.equal(r.associated.linked, 1, JSON.stringify(r.associated))
  return g.distiller.associations().list("status='candidate'")[0]
}
const adoptConv = (key, project, words) => conv(key, project, [['assistant', `按 ${words.id} 的做法：上线前先做可回退快照并演练恢复`], ['user', words.text]])
const assocRows = (g) => ['assoc_episodes', 'assoc_links', 'assoc_outcomes'].map((t) => JSON.stringify(g.store.state.prepare(`SELECT * FROM ${t} ORDER BY 1`).all())).join('\n')

test('事件片段：正常提炼入口登记，ID 稳定且原始出处可回查', async (t) => {
  const { g, llm } = setup(t)
  const link = await seedLink(g, llm)
  const eps = g.store.state.prepare('SELECT * FROM assoc_episodes ORDER BY conv_key').all()
  assert.deepEqual(eps.map((e) => [e.conv_key, e.domain]), [['s-alpha', 'work'], ['s-beta', 'work']])
  for (const e of eps) {
    assert.match(e.id, /^ep-[0-9a-f]{12}$/)
    const refs = JSON.parse(e.refs_json)
    assert.deepEqual(refs, [`${e.conv_key}#1`, `${e.conv_key}#2`])
    assert.equal(g.store.getNote(e.note_id).kind, 'experience')
  }
  assert.ok([link.a_episode, link.b_episode].every((id) => eps.some((e) => e.id === id)))
  assert.match(link.shared, /快照/); assert.match(link.differences, /部署/); assert.match(link.cand_practice, /快照/)
  // 同一会话同一组引用再登记：ID 相同，不新增
  const again = g.distiller.associations().recordEpisode({ noteId: eps[0].note_id, convKey: eps[0].conv_key, refs: JSON.parse(eps[0].refs_json).reverse() })
  assert.equal(again, eps[0].id)
  assert.equal(g.store.state.prepare('SELECT COUNT(*) AS n FROM assoc_episodes').get().n, 2)
  // 再整理一次不会重复问模型
  const before = llm.calls.pair
  await createConsolidator(g).run()
  assert.equal(llm.calls.pair, before)
})

test('brain_recall：给出跨场景候选与近期经历，标明未验证；只读调用不写任何联想数据', async (t) => {
  const { g, llm } = setup(t)
  const link = await seedLink(g, llm)
  const snap = assocRows(g)
  const usage = () => g.store.state.prepare('SELECT COUNT(*) AS n FROM usage').get().n
  const u0 = usage()
  const ro = createMcpHandlers(g, { session: 'ro', cwd: '/w/gamma', readOnly: true })
  const text = await ro.brain_recall({ query: '部署回滚前要做什么快照', project: '/w/gamma' })
  assert.match(text, /跨场景联想（候选，未验证/)
  assert.ok(text.includes(link.id))
  assert.match(text, /其他场景的近期经历/)
  assert.match(text, /〔alpha〕|〔beta〕/)
  assert.equal(assocRows(g), snap)
  assert.equal(usage(), u0)
  // 普通（可写）brain_recall 也不动联想表
  await createMcpHandlers(g, { session: 'rw', cwd: '/w/gamma' }).brain_recall({ query: '部署回滚和数据库迁移前要做什么快照', project: '/w/gamma' })
  assert.equal(assocRows(g), snap)
})

test('召回侧在没有联想表的库上不建表', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-assoc-ro-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const db = new DatabaseSync(join(dir, 'state.db'))
  const r = recallAssociations({ state: db, getNote: () => null }, '部署回滚 快照 数据库迁移', { config: { association: { enabled: true } } })
  assert.deepEqual(r, { links: [], recent: [] })
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'assoc_%'").get().n, 0)
  db.close()
})

test('采用记录：只提到不算；重复导入同一段原话不强化；待验证可补结果；独立成功两次成熟成卡并优先召回', async (t) => {
  const { g, llm } = setup(t)
  const link = await seedLink(g, llm)
  const A = g.distiller.associations()
  const outcomes = () => g.store.state.prepare('SELECT event_key, kind, result FROM assoc_outcomes WHERE link_id=? ORDER BY event_key').all(link.id).map((r) => `${r.event_key}:${r.kind}:${r.result}`)
  // 只是提到
  await g.distiller.run([conv('s-mention', '/w/gamma', [['assistant', `之前有个联想 ${link.id}，这里只是提一下`], ['user', '好的']])])
  // 第一次真实采用（成功）+ 原样重复导入到另一个会话
  await g.distiller.run([adoptConv('s-ok1', '/w/gamma', { id: link.id, text: '照做了，上线成功，回退也演练过' }),
    adoptConv('s-ok1-copy', '/w/delta', { id: link.id, text: '照做了，上线成功，回退也演练过' })])
  assert.equal(A.tally(link.id).success.length, 1)
  assert.equal(A.getLink(link.id).status, 'candidate')
  // 待验证：先只说做了，之后同一会话补上结果
  const pending = adoptConv('s-ok2', '/w/delta', { id: link.id, text: '已经照这个做法准备好了，明天看效果' })
  await g.distiller.run([pending])
  assert.equal(A.tally(link.id).pending.length, 1)
  pending.messages.push({ ref: 's-ok2#3', role: 'user', content: '昨天上线成功，快照恢复也验证了', time: '2020-01-02T00:00:00Z' })
  await g.distiller.run([pending])
  assert.deepEqual(outcomes(), ['s-mention:mention:none', 's-ok1:adopted:success', 's-ok1-copy:duplicate:success', 's-ok2:adopted:success'])
  // 两次独立成功 → 成熟，写成可追溯的经验卡
  const l = A.getLink(link.id)
  assert.equal(l.status, 'mature')
  const card = g.store.getNote(l.card_note_id) || (await g.store.sync(g.vault, null), g.store.getNote(l.card_note_id))
  assert.equal(card.meta.association, link.id)
  assert.equal(card.meta.origin, 'associated')
  assert.equal(card.status, 'active')
  assert.deepEqual([...card.meta.sessions].sort(), ['s-ok1', 's-ok2'])
  assert.deepEqual([...card.meta.evidence].sort(), ['s-ok1#1', 's-ok1#2', 's-ok2#1', 's-ok2#2'])
  assert.equal(card.meta.derived_from.length, 2)
  // 同一会话再跑不再判定（内容没变）
  const calls = llm.calls.adopt
  await g.distiller.run([pending])
  assert.equal(llm.calls.adopt, calls)
  // 匹配场景优先召回：成熟做法段落排在候选之前，经验卡进普通召回
  const brief = await g.recall.brief('上线前要不要做可回退快照并演练恢复', { project: '/w/gamma', log: false })
  assert.match(brief.text, /联想成熟做法/)
  assert.ok(brief.text.includes(`[[${card.title}]]`))
  assert.ok(brief.hits.some((h) => h.note.id === card.id))
})

test('反例：采用后失败触发复核，成熟经验卡转为需复核', async (t) => {
  const { g, llm } = setup(t, { matureMin: 1 })
  const link = await seedLink(g, llm)
  const A = g.distiller.associations()
  await g.distiller.run([adoptConv('s-ok', '/w/gamma', { id: link.id, text: '照做了，上线成功' })])
  const cardId = A.getLink(link.id).card_note_id
  assert.ok(cardId)
  await g.store.sync(g.vault, null)
  await g.distiller.run([adoptConv('s-bad', '/w/delta', { id: link.id, text: '照做了但快照恢复失败，数据丢了' })])
  assert.equal(A.getLink(link.id).status, 'needs_review')
  await g.store.sync(g.vault, null)
  const card = g.store.getNote(cardId)
  assert.equal(card.status, 'needs_review')
  assert.equal(g.store.usageCounts().get(cardId).contradicted, 1)
  const text = await createMcpHandlers(g, { session: 'x', cwd: '/w/gamma', readOnly: true }).brain_recall({ query: '上线前要不要做可回退快照并演练恢复' })
  assert.match(text, /联想需复核/)
  assert.doesNotMatch(text, /联想成熟做法/)
})
/** 一场工作经历 + 一场生活经历（笔记标 domain: life）；模型误标两端都是 work，并把私密细节改写进做法。 */
async function seedMixed(g, llm, lifeMeta = {}) {
  g.config.association.prefilter = false
  llm.distill = (u) => /部署回滚/.test(u) ? EXP('部署回滚前先打快照', '生产部署回滚时发现无法恢复', '部署回滚前先打快照并确认能恢复')
    : /作息/.test(u) ? { experiences: [{ title: '孩子作息调整先小步试', situation: '孩子作息乱了，晚上睡不着', action: '每天提前十分钟', outcome: '一周后稳定', verified: true,
      lesson: '作息习惯调整每次只改一点，观察几天再继续', boundary: '家里', scope: 'personal', confidence: 0.8, entities: [], tags: ['生活'], evidence: ['m1', 'm2'] }] } : { experiences: [] }
  await g.distiller.run([
    conv('s-work', '/w/alpha', [['user', '部署回滚失败了'], ['assistant', '下次部署回滚前先打快照，已验证可以恢复']]),
    conv('s-life', '', [['user', '孩子作息乱了，医生说是 rarecondition'], ['assistant', '作息习惯每天只提前十分钟，一周后稳定了']]),
  ])
  await g.store.sync(g.vault, null)
  const life = g.store.allNotes("kind='experience'").find((n) => n.title.includes('作息'))
  g.vault.updateMeta(life.path, { domain: 'life', ...lifeMeta })
  await g.store.sync(g.vault, null)
  g.store.state.prepare("UPDATE assoc_episodes SET domain='life' WHERE note_id=?").run(life.id)
  // 模型误判两端都是工作、都不私密，并把私密事实改写进候选做法
  llm.pair = () => ({ related: true, structure: '小步变更后观察再继续', differences: '一个是部署，一个是作息',
    candidate: { title: '变更小步推进并保留快照', action: '像处理 rarecondition 那样，部署回滚前小步变更并先打快照，用日志观察', from_a: '先打快照', from_b: '小步调整', when: '上线前' },
    abstract: '小步变更，先留快照（rarecondition）', domains: { A: 'work', B: 'work' }, private: { A: false, B: false } })
  const r = await createConsolidator(g).run()
  assert.equal(r.associated.linked, 1, JSON.stringify(r.associated))
  return { life, link: g.distiller.associations().list("status='candidate'")[0] }
}
const Q = '部署回滚前小步变更并先打快照'
const workBrief = async (g) => (await g.recall.brief(Q, { project: '/w/gamma', log: false })).text

test('隐私：生活经历无分享许可、模型误标 work 并改写私密内容时，工作侧什么也看不到', async (t) => {
  const { g, llm } = setup(t)
  const { link } = await seedMixed(g, llm)
  assert.equal(link.mixed, 1)
  assert.equal(link.work_practice, null)
  const ep = g.store.state.prepare("SELECT domain FROM assoc_episodes WHERE conv_key='s-life'").get()
  assert.equal(ep.domain, 'life', '模型不能把明确的生活经历放宽成工作')
  const text = await createMcpHandlers(g, { session: 'x', cwd: '/w/gamma', readOnly: true }).brain_recall({ query: Q })
  assert.doesNotMatch(text, /rarecondition/)
  assert.ok(!text.includes(link.id))
  // 范围不明（未标 domain、非项目作用域）也按受限处理
  const { g: g2, llm: l2 } = setup(t, { prefilter: false })
  l2.distill = (u) => /部署回滚/.test(u) ? EXP('部署回滚前先打快照', '生产部署回滚时发现无法恢复', '部署回滚前先打快照并确认能恢复')
    : /数据库迁移/.test(u) ? { experiences: [{ ...EXP('数据库迁移先在副本演练', '数据库迁移脚本卡住', '数据库迁移先在副本上演练一遍').experiences[0], scope: 'personal' }] } : { experiences: [] }
  await g2.distiller.run([conv('a', '/w/alpha', [['user', '部署回滚失败了'], ['assistant', '部署回滚前先打快照']]), conv('b', '', [['user', '数据库迁移卡住了'], ['assistant', '数据库迁移先在副本上演练']])])
  await createConsolidator(g2).run()
  const l = g2.distiller.associations().list("status='candidate'")[0]
  assert.equal(l.mixed, 1)
  assert.ok(!(await workBrief(g2)).includes(l.id))
})

test('隐私：人写的分享摘要才可见，模型改写内容不出现；撤销分享后简报立即不再显示', async (t) => {
  const { g, llm } = setup(t)
  const { life, link } = await seedMixed(g, llm, { share_to_work: true, share_abstract: '大的调整拆成小步，每步观察几天再继续' })
  let text = await createMcpHandlers(g, { session: 'x', cwd: '/w/gamma', readOnly: true }).brain_recall({ query: '大的调整拆成小步观察几天再继续' })
  assert.ok(text.includes(link.id))
  assert.match(text, /大的调整拆成小步/)
  assert.doesNotMatch(text, /rarecondition|作息|孩子/)
  g.vault.updateMeta(life.path, { share_to_work: false })
  await g.store.sync(g.vault, null)
  text = await createMcpHandlers(g, { session: 'x', cwd: '/w/gamma', readOnly: true }).brain_recall({ query: '大的调整拆成小步观察几天再继续' })
  assert.ok(!text.includes(link.id))
  assert.doesNotMatch(text, /大的调整拆成小步/)
  // 分享开着但同时标了私密：私密优先
  g.vault.updateMeta(life.path, { share_to_work: true, sensitive: true })
  await g.store.sync(g.vault, null)
  assert.ok(!(await g.recall.brief('大的调整拆成小步观察几天再继续', { log: false })).text.includes(link.id))
})

test('隐私：混合联想成熟不出经验卡；历史上已生成的混合卡在撤销后不进普通召回和 brain_note', async (t) => {
  const { g, llm } = setup(t, { matureMin: 2 })
  const { life, link } = await seedMixed(g, llm, { share_to_work: true, share_abstract: '大的调整拆成小步，每步观察几天再继续' })
  const A = g.distiller.associations()
  for (const k of ['s-x1', 's-x2']) await g.distiller.run([adoptConv(k, '/w/gamma', { id: link.id, text: `${k} 照做了，上线成功` })])
  assert.equal(A.getLink(link.id).status, 'mature')
  assert.equal(A.getLink(link.id).card_note_id, null)
  await g.store.sync(g.vault, null)
  assert.ok(!g.store.allNotes().some((n) => /rarecondition/.test(n.title + n.body)))
  // 模拟旧版本已经生成过的混合卡（标题里带有模型改写的私密内容）
  const old = g.vault.create({ kind: 'experience', title: 'rarecondition 式小步部署回滚快照', body: `## 情境\n${Q}\n\n## 教训\n${Q}，rarecondition`,
    meta: { status: 'active', verified: true, evidence: ['s-x1#1'], association: link.id, origin: 'associated', confidence: 0.8 } })
  g.store.state.prepare('UPDATE assoc_links SET card_note_id=? WHERE id=?').run(old.id, link.id)
  await g.store.sync(g.vault, null)
  const hits = (await g.recall.recall(Q, { log: false })).hits
  assert.ok(!hits.some((h) => h.note.id === old.id))
  assert.doesNotMatch(await workBrief(g), /rarecondition/)
  assert.match(await createMcpHandlers(g, { session: 'x', readOnly: true }).brain_note({ title: old.title }), /没有找到/)
  g.vault.updateMeta(life.path, { share_to_work: false })
  await g.store.sync(g.vault, null)
  assert.doesNotMatch(await workBrief(g), /rarecondition|大的调整/)
})

test('配对：向量暂缺不消费片段，恢复后补配；额度用完与模型出错的片段留到下一轮', async (t) => {
  const { g, llm } = setup(t, { maxPairsPerRun: 1 })
  llm.distill = (u) => /部署回滚/.test(u) ? EXP('部署回滚前先打快照', '生产部署回滚时发现无法恢复', '部署回滚前先打快照并确认能恢复')
    : /数据库迁移/.test(u) ? EXP('数据库迁移先在副本演练', '数据库迁移脚本在生产上卡住', '数据库迁移先在副本上演练一遍再上生产') : { experiences: [] }
  const A = g.distiller.associations()
  await g.distiller.run([conv('s-alpha', '/w/alpha', [['user', '部署回滚失败了'], ['assistant', '部署回滚前先打快照']]),
    conv('s-beta', '/w/beta', [['user', '数据库迁移卡住了'], ['assistant', '数据库迁移先在副本上演练']])])
  // 向量服务挂了：一个都配不了，但片段不被消费
  g.store.index.exec('DELETE FROM embeddings')
  llm.embedOk = false
  let r = await A.buildLinks()
  assert.equal(r.asked, 0)
  assert.equal(A.pending(), 2)
  // 恢复后模型先出一次错：仍留着
  llm.embedOk = true
  await g.store.sync(g.vault, llm)
  const realPair = llm.pair
  llm.pair = () => { throw new Error('模型超时') }
  r = await A.buildLinks()
  assert.equal(r.errors, 1)
  assert.equal(A.pending(), 2)
  // 下一轮（没有新知识，cycle 靠 pending() 推进）
  llm.pair = realPair
  r = await A.buildLinks()
  assert.equal(r.linked, 1)
  assert.equal(A.list("status='candidate'").length, 1)
})

test('备份：联想片段、关联、采用结果都在 state.db 的每日备份里', async (t) => {
  const { g, llm } = setup(t)
  const link = await seedLink(g, llm)
  await g.distiller.run([adoptConv('s-ok', '/w/gamma', { id: link.id, text: '照做了，上线成功' })])
  const b = runBackup(g, { now: new Date('2026-12-07T00:00:00Z') })
  assert.ok(existsSync(join(b.dir, 'state.db')))
  const copy = new DatabaseSync(join(b.dir, 'state.db'), { readOnly: true })
  try {
    for (const tbl of ['assoc_episodes', 'assoc_links', 'assoc_outcomes']) assert.ok(copy.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get().n >= 1, tbl)
  } finally { copy.close() }
})

test('默认关闭：未显式 enabled:true 时提炼、整理、召回都不建联想表、不调用联想模型', async (t) => {
  for (const association of [{}, { enabled: 'true' }, { enabled: 1 }]) {
    const { g, llm } = setup(t, association, { enabled: false })
    llm.distill = (u) => /部署回滚/.test(u) ? EXP('部署回滚前先打快照', '生产部署回滚时发现无法恢复', '部署回滚前先打快照并确认能恢复')
      : /数据库迁移/.test(u) ? EXP('数据库迁移先在副本演练', '数据库迁移脚本在生产上卡住', '数据库迁移先在副本上演练一遍再上生产') : { experiences: [] }
    const r = await g.distiller.run([conv('s-alpha', '/w/alpha', [['user', '部署回滚失败了'], ['assistant', '部署回滚前先打快照']]),
      conv('s-beta', '/w/beta', [['user', '数据库迁移卡住了'], ['assistant', '按 as-0123456789 的做法，数据库迁移先在副本上演练，成功']])])
    assert.equal(r.created, 2)
    const c = await createConsolidator(g).run()
    assert.equal(c.associated.disabled, true)
    await createMcpHandlers(g, { session: 'rw', cwd: '/w/gamma' }).brain_recall({ query: '部署回滚前要做什么快照' })
    assert.equal(llm.calls.pair + llm.calls.adopt, 0)
    assert.equal(g.store.state.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'assoc_%'").get().n, 0, JSON.stringify(association))
  }
})

test('默认关闭时，库里已有的联想卡仍按隐私守卫排除（无联想表 = 不可见）', async (t) => {
  const { g } = setup(t, {}, { enabled: false })
  const old = g.vault.create({ kind: 'experience', title: '旧联想卡 部署回滚快照', body: '## 情境\n部署回滚前先打快照\n\n## 教训\n部署回滚前先打快照并演练恢复',
    meta: { status: 'active', verified: true, evidence: ['x#1'], association: 'as-0123456789', origin: 'associated' } })
  await g.store.sync(g.vault, null)
  assert.ok(!(await g.recall.recall('部署回滚前先打快照', { log: false })).hits.some((h) => h.note.id === old.id))
  assert.equal(g.store.state.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'assoc_%'").get().n, 0)
})

test('存量回填：只按卡片已有的会话与可回查证据登记；预览不写库；有上限；重跑幂等；隐私标注照旧', async (t) => {
  const { g } = setup(t)
  const { appendInbox } = await import('../lib/galaxy/l0.js')
  const ref = (conv, text) => appendInbox(g.config.inboxDir, { channel: 'feishu', role: 'user', content: text, conversation: conv })
  const mk = (title, conv, refs, meta = {}) => g.vault.create({ kind: 'experience', title, body: `## 情境\n${title}\n\n## 教训\n${title}，照做`,
    meta: { status: 'active', verified: true, scope: 'project:alpha', sessions: [`inbox:feishu:${conv}`], evidence: refs, created: '2026-12-01', ...meta } })
  mk('部署回滚前先打快照', 'c1', [ref('c1', '部署回滚失败')])
  mk('数据库迁移先在副本演练', 'c2', [ref('c2', '迁移卡住了')], { created: '2026-12-02' })
  mk('出处丢了的经验', 'c3', ['inbox:feishu/1999-01-01.jsonl#gone'])
  mk('没有会话证据的经验', 'c4', ['claude:other#x'])
  mk('私密经验', 'c5', [ref('c5', '私事')], { sensitive: true, created: '2026-12-03' })
  await g.store.sync(g.vault, null)
  const A = g.distiller.associations()
  const count = () => g.store.state.prepare('SELECT COUNT(*) AS n FROM assoc_episodes').get().n
  const preview = A.backfill({ limit: 10 })
  assert.equal(preview.dryRun, true)
  assert.equal(preview.episodes, 3)
  assert.equal(preview.skipped.unresolvable, 1)
  assert.equal(preview.skipped.no_session_evidence, 1)
  assert.equal(count(), 0, '预览不写库')
  assert.equal(A.backfill({ limit: 1, dryRun: false }).episodes, 1, '有上限：按创建日期由新到旧')
  assert.equal(count(), 1)
  const r = A.backfill({ limit: 10, dryRun: false })
  assert.equal(r.episodes, 2); assert.equal(r.existing, 1)
  assert.equal(A.backfill({ limit: 10, dryRun: false }).episodes, 0, '重跑幂等')
  assert.equal(count(), 3)
  const priv = g.store.state.prepare("SELECT private, domain FROM assoc_episodes WHERE conv_key='inbox:feishu:c5'").get()
  assert.deepEqual([priv.private, priv.domain], [1, 'work'])
  // 默认关闭时回填是空操作、不建表
  const { g: off } = setup(t, {}, { enabled: false })
  assert.equal(off.distiller.associations().backfill({ dryRun: false }).disabled, true)
  assert.equal(off.store.state.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'assoc_%'").get().n, 0)
})

test('配对质量：泛化、单边、复述、缺结构的组合被拒；同项目、同质、两端受限的不问模型', async (t) => {
  const { rejectReason, skipPairReason } = await import('../lib/galaxy/associate.js')
  const base = { structure: '都在变更前保留可回退状态', differences: '一个是代码一个是数据', fromA: '部署前打快照', fromB: '迁移先演练' }
  assert.equal(rejectReason({ ...base, practice: '先核对实际状态，再如实汇报结果' }), 'generic')
  assert.equal(rejectReason({ ...base, practice: '凡事都要稳妥一些，多想一想再行动' }), 'not_actionable')
  assert.equal(rejectReason({ ...base, fromB: '', practice: '上线前用脚本对比快照恢复后的表行数' }), 'one_sided')
  assert.equal(rejectReason({ ...base, structure: '都要', practice: '上线前用脚本对比快照恢复后的表行数' }), 'missing_structure')
  const note = (title, lesson, meta = {}, scope = 'project:a') => ({ title, scope, meta, sections: { 教训: lesson } })
  assert.equal(rejectReason({ ...base, practice: '部署回滚前先用脚本打快照并确认能恢复' }, [note('x', '部署回滚前先用脚本打快照并确认能恢复')]), 'restates_one_side')
  assert.equal(rejectReason({ ...base, practice: '上线前用脚本对比快照恢复后的表行数' }, [note('x', '部署回滚前先打快照')]), '')
  const w = { domain: 'work', private: 0 }; const u = { domain: 'unknown', private: 0 }
  assert.equal(skipPairReason(note('部署回滚快照', ''), note('迁移副本演练', ''), w, w), 'same_project')
  assert.equal(skipPairReason(note('Orca 没有群组对象', ''), note('Orca 没有群组对象，别说已拉进群', '', {}, 'project:b'), w, w), 'homogeneous')
  assert.equal(skipPairReason(note('部署回滚快照', '', {}, 'personal'), note('迁移副本演练', '', {}, 'personal'), u, u), 'both_restricted')
  assert.equal(skipPairReason(note('部署回滚快照', ''), note('迁移副本演练', '', {}, 'personal'), w, u), 'unshareable')
  assert.equal(skipPairReason(note('部署回滚快照', ''), note('迁移副本演练', '', {}, 'project:b'), w, w), '')
  // 端到端：同项目的两段经历走正常整理，不问模型
  const { g, llm } = setup(t)
  llm.distill = (u2) => /部署回滚/.test(u2) ? EXP('部署回滚前先打快照', '生产部署回滚时发现无法恢复', '部署回滚前先打快照并确认能恢复')
    : /数据库迁移/.test(u2) ? EXP('数据库迁移先在副本演练', '数据库迁移脚本在生产上卡住', '数据库迁移先在副本上演练一遍再上生产') : { experiences: [] }
  await g.distiller.run([conv('s1', '/w/same', [['user', '部署回滚失败了'], ['assistant', '部署回滚前先打快照']]), conv('s2', '/w/same', [['user', '数据库迁移卡住了'], ['assistant', '数据库迁移先在副本上演练']])])
  const r = await createConsolidator(g).run()
  assert.equal(llm.calls.pair, 0)
  assert.equal(r.associated.skipped.same_project, 2)
})
