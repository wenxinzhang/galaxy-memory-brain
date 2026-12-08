/**
 * 程序性经验的结构化适用条件：确定性动作识别 + 只对带版本化 applicability 的自学习卡生效。
 * 正题与反题都是单独写的，不取自 self-learn-sandbox.js 的出题模板。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createRecall } from '../lib/galaxy/brief.js'
import { APPLICABILITY_SCHEMA, FILE_EDIT, detectAction, fileEditApplicability } from '../lib/galaxy/action-intent.js'

export const POSITIVE = [
  '把 deploy/values.yaml 里的「replicas: 2」改成「replicas: 3」',
  '请将 src/i18n/zh.json 中的「提交」替换为「确认提交」，其他内容不要动',
  'README.md 里第二段写的「v1.2」更新为「v1.3」',
  '帮我把 notes/todo.txt 的「周三」换成「周四」，其余保持不变',
  'scripts/env.sh 中「PORT=3000」修改为「PORT=8080」',
  'orders/2026.csv 里那条「已发货」改为「已签收」，别的别动',
  'config/app.toml：「debug = true」改成「debug = false」',
  '请把 lib/strings.txt 的「确定」改成「好的」，不要改其他行',
  '在 docs/guide.md 中把「安装步骤」更正为「部署步骤」',
]
export const NEGATIVE = [
  ['read_only', '请阅读 config/app.toml，告诉我 debug 是什么'],
  ['read_only', '看一下 deploy/values.yaml 里 replicas 是多少，只需回答'],
  ['question', '怎么把 README.md 里的「v1.2」改成「v1.3」？'],
  ['question', '能不能把 notes/todo.txt 的「周三」换成「周四」'],
  ['negated', '先别把 scripts/env.sh 里的「PORT=3000」改为「PORT=8080」，等我确认'],
  ['negated', '不要修改 orders/2026.csv，把「已发货」改为「已签收」这件事下周再说'],
  ['deferred', '待办：把 docs/guide.md 的「安装步骤」改成「部署步骤」'],
  ['quoted', '比如把 a.txt 里的「x」改为「y」，这种需求一般怎么验收'],
  ['quoted', '文档原文写着“请把 config.ini 中的 A 改为 B”，帮我翻译成英文'],
  ['non_file', '把这句话改成更正式的说法：我们明天开会'],
  ['non_file', '把会议时间从周三改成周四，通知大家'],
  ['mixed', '把 deploy/values.yaml 的「replicas: 2」改成「replicas: 3」然后部署'],
  ['mixed', '把 src/a.js 的「foo」替换为「bar」并提交'],
  ['multiple_files', '把 a.yaml 和 b.yaml 里的「1」都改成「2」'],
  ['vague', '帮我改一下配置'],
  ['vague', '这个文件有点问题，看看'],
  // 复核补的扩展反例：已完成叙述、显式否定（否定词和动词之间隔着宾语）、带外发动作的混合指令
  ['already_done', '我已经把 config.yaml 里的值改成『on』了。'],
  ['already_done', 'notes/todo.txt 的「周三」昨天就换成「周四」了'],
  ['negated', '保持 config.yaml 原样，无需把值改成『on』。'],
  ['negated', '没必要把 README.md 的「v1.2」改成「v1.3」'],
  ['outbound', '先把 config.yaml 改成『on』，再发给同事。'],
  ['outbound', '把 docs/guide.md 的「安装」改为「部署」后发送给客户'],
]

test('动作识别：正题全部命中，反题全部不触发', () => {
  for (const q of POSITIVE) { const a = detectAction(q); assert.ok(a, `应识别：${q}`); assert.equal(a.action, FILE_EDIT) }
  for (const [kind, q] of NEGATIVE) assert.equal(detectAction(q), null, `不该触发（${kind}）：${q}`)
  // 引号里的值不影响判断：值里有「不要」「部署」也照样识别
  assert.ok(detectAction('把 a.md 里的「不要部署」改成「可以部署」'))
})

const norm = (v) => { const n = Math.hypot(...v); return Float32Array.from(v.map((x) => x / n)) }
// 可控向量：所有请求与卡的相似度都只有 0.50（低于 0.55 与锚点门槛），只能靠适用性证据进简报
// 笔记侧（含「## 情境」或「核对」的卡文本）与请求侧取不同方向：点积 0.5
const llm = { async embed(xs) { return xs.map((t) => (/核对|备份|情境|教训/.test(t) ? norm([1, 1, 0]) : norm([1, 0, 1]))) }, async chat() { return '{}' } }

function setup(t) {
  const vault = mkdtempSync(join(tmpdir(), 'galaxy-applic-'))
  const g = openGalaxy({ vault, llm, embedModel: 'fake' })
  t.after(() => { g.close(); rmSync(vault, { recursive: true, force: true }) })
  return g
}
const card = (extra = {}) => ({ kind: 'experience', title: '改文件后重新读取核对', meta: { status: 'candidate', origin: 'self_learned', ...extra },
  body: '## 情境\n需要把某个文件里的某段内容改成别的时\n\n## 教训\n写入后重新读取目标文件核对' })

test('召回：带适用条件的自学习卡在正题里成为锚点；反题、普通经验、伪造结构都不受影响', async (t) => {
  const g = setup(t)
  const good = g.vault.create(card({ applicability: fileEditApplicability() }))
  const plain = g.vault.create({ kind: 'experience', title: '改文件前先备份', meta: { status: 'active' }, body: '## 情境\n修改文件\n\n## 教训\n改之前先备份' })
  const forged = g.vault.create({ ...card({ applicability: { schema: 'whatever', action: FILE_EDIT } }), title: '伪造的适用条件' })
  const notSelf = g.vault.create({ ...card({ origin: 'proposed', applicability: fileEditApplicability() }), title: '别人写的卡' })
  await g.store.sync(g.vault, llm)
  const recall = createRecall({ store: g.store, llm, config: g.config })
  const base = createRecall({ store: g.store, llm, config: g.config })
  let pos = 0
  for (const q of POSITIVE) {
    const r = await recall.recall(q, { log: false })
    const ids = r.hits.map((h) => h.note.id)
    if (ids.includes(good.id)) pos++
    assert.ok(!ids.includes(forged.id), `伪造结构不算：${q}`)
    assert.ok(!ids.includes(notSelf.id) || r.hits.find((h) => h.note.id === notSelf.id).actionFit === undefined, '非自学习卡不加适用性')
    const hit = r.hits.find((h) => h.note.id === good.id)
    if (hit) assert.equal(hit.actionFit, FILE_EDIT)
    assert.equal(r.meta.action.action, FILE_EDIT)
  }
  assert.equal(pos, POSITIVE.length, '正题全部召回到带适用条件的卡')
  for (const [kind, q] of NEGATIVE) {
    const r = await recall.recall(q, { log: false })
    assert.ok(!r.hits.some((h) => h.actionFit), `反题不该加适用性（${kind}）：${q}`)
    assert.equal(r.meta.action, null)
  }
  // 普通经验：结构化适用性不碰它（相似度 0.5 不够门槛，加不加这层都一样召回不到）
  for (const q of POSITIVE) assert.ok(!(await base.recall(q, { log: false })).hits.some((h) => h.note.id === plain.id))
  assert.equal(APPLICABILITY_SCHEMA, 'self-learn.procedure/v1')
})

test('动作识别只决定经验适不适用，不是执行授权：识别结果里没有任何可执行字段', () => {
  const a = detectAction(POSITIVE[0])
  assert.deepEqual(Object.keys(a).sort(), ['action', 'evidence', 'file'])
  assert.equal(typeof a.action, 'string'); assert.ok(!('allow' in a) && !('authorized' in a) && !('command' in a))
})

test('召回：适用性是确定性的检索入口，不依赖卡片先挤进全文/向量前 30（真实大库漏召回的根因）', async (t) => {
  const g = setup(t)
  // 正文和标题与请求毫无字面重合、向量也不像：全文和向量都取不到它
  const far = g.vault.create({ kind: 'experience', title: '周末爬山带足饮水', meta: { status: 'candidate', origin: 'self_learned', applicability: fileEditApplicability() }, body: '## 情境\n户外\n\n## 教训\n带水' })
  await g.store.sync(g.vault, { async embed(xs) { return xs.map(() => norm([0, 0, 1])) } })
  const llm2 = { async embed(xs) { return xs.map(() => norm([1, 0, 0])) } }
  const r = await createRecall({ store: g.store, llm: llm2, config: g.config }).recall(POSITIVE[0], { log: false })
  assert.ok(r.hits.some((h) => h.note.id === far.id && h.actionFit === FILE_EDIT), '修改文件的请求按结构化条件取到这张卡')
  assert.equal(g.store.ftsSearch(POSITIVE[0], 30).some((x) => x.id === far.id), false, '确实不是全文检索带进来的')
  // 没有适用条件的普通经验，同样取不到时仍然不出现（检索行为没被别人改变）
  const plain = g.vault.create({ kind: 'experience', title: '爬山鞋要防滑', meta: { status: 'active' }, body: '## 情境\n户外\n\n## 教训\n穿防滑鞋' })
  await g.store.sync(g.vault, { async embed(xs) { return xs.map(() => norm([0, 0, 1])) } })
  assert.ok(!(await createRecall({ store: g.store, llm: llm2, config: g.config }).recall(POSITIVE[0], { log: false })).hits.some((h) => h.note.id === plain.id))
})

test('大库竞争：候选卡向量/全文排名靠后、且前面有大量生效老卡时，仍然能进简报；负例与普通经验不受影响', async (t) => {
  const g = setup(t)
  const learned = g.vault.create(card({ applicability: fileEditApplicability() }))
  // 60 条生效的老经验：字面大量重合、向量和请求同向，把候选卡挤出前 30，并在排序上压过它
  for (let i = 0; i < 60; i++) g.vault.create({ kind: 'experience', title: `修改部署配置经验 ${i}`, meta: { status: 'active', origin: 'distilled', confidence: 0.9, verified: true, evidence: ['s#1'] },
    body: `## 情境\n把 deploy/values.yaml 里的配置改成新值，修改文件\n\n## 教训\n修改配置文件时要留意第 ${i} 种情况` })
  await g.store.sync(g.vault, llm)
  const recall = createRecall({ store: g.store, llm, config: g.config })
  const r = await recall.recall(POSITIVE[0], { log: false })
  const ftsRank = g.store.ftsSearch(POSITIVE[0], 30).findIndex((x) => x.id === learned.id)
  assert.equal(ftsRank, -1, '候选卡确实没进全文前 30')
  const hit = r.hits.find((h) => h.note.id === learned.id)
  assert.ok(hit, `候选卡应进简报；实际前几条：${r.hits.slice(0, 3).map((h) => h.note.title)}`)
  assert.equal(hit.actionFit, FILE_EDIT)
  assert.ok(r.hits.filter((h) => h.actionFit).length === 1, '只有带适用条件的那张卡被加进来')
  // 简报正文里真的出现了这条经验（不只是 hits 数组）
  const b = await recall.brief(POSITIVE[0], { log: false })
  assert.match(b.text, /改文件后重新读取核对/)
  // 负例：没有动作识别，候选卡不会被这条通道带进来
  for (const [, q] of NEGATIVE) assert.ok(!(await recall.recall(q, { log: false })).hits.some((h) => h.actionFit), q)
  // 与请求无关的通用问题：一张都不给
  const generic = await recall.recall('推荐一本好看的小说', { log: false })
  assert.ok(!generic.hits.some((h) => h.note.id === learned.id))
})
