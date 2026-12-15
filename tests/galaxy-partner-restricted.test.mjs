// 受限条目（岗位限定 / 私有）不能经通用召回、自动简报、常驻规范被无身份读到；提炼合并不跨受限范围。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { canMergeKnowledge, restrictionOf } from '../lib/galaxy/lifecycle.js'
import { openGalaxy } from '../lib/galaxy/index.js'

const CLI = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))

function lab(t) {
  const vault = mkdtempSync(join(tmpdir(), 'galaxy-restricted-'))
  t.after(() => rmSync(vault, { recursive: true, force: true }))
  const env = {
    ...process.env, GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(vault, 'none-loop.db'), GALAXY_BRAIN_DB: join(vault, 'none-brain.db'),
    GALAXY_CLAUDE_PROJECTS: join(vault, 'none-projects'), GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1',
    GALAXY_SAMPLE: '1', GALAXY_PRINCIPAL: '', GALAXY_SESSION: '',
  }
  const cli = (argv, who = '') => spawnSync(process.execPath, [CLI, ...argv], { env: { ...env, GALAXY_PRINCIPAL: who }, encoding: 'utf8', cwd: vault })
  mkdirSync(join(vault, '.galaxy'), { recursive: true })
  writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify({ partnerOwner: 'owner' }))
  assert.equal(cli(['partner', 'init'], 'owner').status, 0)
  const teach = (args) => { const r = cli(['partner', 'teach', '--args', JSON.stringify(args)], 'owner'); assert.equal(r.status, 0, r.stdout + r.stderr); return JSON.parse(r.stdout) }
  return { vault, cli, teach }
}

test('受限条目不进通用召回、自动简报和常驻规范；公开条目照常可读', (t) => {
  const L = lab(t)
  const secret = L.teach({ kind: 'principle', statement: '财务岗专用的付款审批口令放在专用保险箱第三格', audience: ['财务岗'], strength: 'must', confirm: true })
  const priv = L.teach({ kind: 'decision', statement: '本人私有的付款审批口令备忘放在家里抽屉', visibility: 'private', confirm: true })
  const open = L.teach({ kind: 'principle', statement: '付款审批单据统一放在共享盘财务目录', strength: 'must', confirm: true })
  assert.equal(secret.status, 'active')
  const recall = L.cli(['recall', '付款审批口令放在哪里', '--json'])
  assert.equal(recall.status, 0, recall.stderr)
  // excluded 只列被拦截条目的 id 和原因，不算泄露；其余输出里不得出现受限条目
  const stripExcluded = (v) => Array.isArray(v) ? v.map(stripExcluded)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'excluded').map(([k, x]) => [k, stripExcluded(x)])) : v
  const out = JSON.parse(recall.stdout)
  const visible = JSON.stringify(stripExcluded(out))
  assert.ok(!visible.includes(secret.id) && !visible.includes(priv.id), '通用召回不得返回受限条目')
  assert.ok(!/保险箱|抽屉/.test(visible))
  const excludedIds = JSON.stringify(out).match(/role_restricted/g) || []
  assert.ok(excludedIds.length >= 2, '受限条目应以 role_restricted 记入 excluded')
  const brief = L.cli(['brief', '付款审批口令放在哪里'])
  assert.ok(!/保险箱|抽屉/.test(brief.stdout), '自动简报不得带出受限内容')
  const norms = L.cli(['norms'])
  assert.ok(!/保险箱/.test(norms.stdout), '常驻规范不得带出受限内容')
  assert.ok(open.id)
})

test('自动提炼：对话里出现受限条目原话时，派生卡继承岗位限定并保持候选；无关对话不受影响', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-restricted-distill-'))
  const statement = '财务岗专用的付款审批口令放在专用保险箱第三格'
  const llm = {
    async chat(messages) {
      const sys = messages[0].content; const user = messages.at(-1).content
      if (!sys.includes('经验提炼器')) return /查重/.test(sys) ? '{"duplicate": null}' : '{}'
      const title = /保险箱/.test(user) ? '付款审批口令存放位置' : '报销单按月装订'
      return JSON.stringify({ decisions: [{ title, decision: /保险箱/.test(user) ? statement : '报销单每月底统一装订归档', reason: '用户要求', evidence: ['m1'] }] })
    },
    async embed() { throw new Error('向量服务不可用') },
  }
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  t.after(() => { g.close(); rmSync(dir, { recursive: true, force: true }) })
  g.vault.create({ kind: 'decision', title: '财务岗口令', body: `## 决定\n${statement}`, meta: { status: 'active', audience: ['财务岗'], source_quote: statement } })
  await g.store.sync(g.vault, null)
  const conv = (key, text) => ({ key, source: 'test', title: key, project: '', lastTime: '2020-01-01T00:00:00Z',
    messages: [{ ref: `${key}#1`, role: 'user', content: text, time: '2020-01-01T00:00:00Z' }, { ref: `${key}#2`, role: 'assistant', content: '好的，已记下', time: '2020-01-01T00:00:00Z' }] })
  await g.distiller.run([conv('s-leak', `请记下：${statement}`), conv('s-plain', '报销单每月底统一装订归档')], { force: true })
  await g.store.sync(g.vault, null)
  const derived = g.store.allNotes("kind='decision'").filter((n) => n.title !== '财务岗口令')
  const leak = derived.find((n) => n.title === '付款审批口令存放位置')
  const plain = derived.find((n) => n.title === '报销单按月装订')
  assert.ok(leak && plain, JSON.stringify(derived.map((n) => n.title)))
  assert.deepEqual(restrictionOf(leak), { audience: ['财务岗'] }, '派生卡必须继承岗位限定')
  assert.equal(leak.status, 'candidate', '继承限制的派生卡保持候选')
  assert.equal(restrictionOf(plain), null, '无关对话的卡不加限制')
  assert.equal(plain.status, 'active')
})

test('restrictionOf 区分岗位限定与常驻规范受众标签；合并不跨受限范围', () => {
  assert.equal(restrictionOf({ meta: { audience: 'agent' } }), null)
  assert.deepEqual(restrictionOf({ meta: { audience: ['主助手'] } }), { audience: ['主助手'] })
  assert.deepEqual(restrictionOf({ meta: { visibility: 'private' } }), { visibility: 'private', audience: [] })
  const pub = { status: 'active', meta: {}, kind: 'decision' }
  const draftRestricted = { meta: { status: 'candidate', audience: ['主助手'] } }
  assert.equal(canMergeKnowledge(pub, draftRestricted), false, '受限草稿不能并进公开卡')
  assert.equal(canMergeKnowledge({ status: 'candidate', meta: { audience: ['主助手'] } }, { meta: { status: 'candidate' } }), false, '公开草稿不能并进受限卡')
})