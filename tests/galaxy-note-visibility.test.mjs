/**
 * 笔记读取的可见性（事项 59）：brain_note / brain_feedback / brain_index / brain_recall 按宿主给的身份
 * （GALAXY_PRINCIPAL）和既有规则 visibleTo 判断；看不到的条目，回答与「不存在」完全相同。
 * 全部用临时库和虚构数据；授权表按 partner-grants.json 的正常格式直接写入临时库。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createMcpHandlers } from '../lib/galaxy/mcp.js'

const CLI = join(import.meta.dirname, '..', 'bin', 'galaxy.mjs')
const llm = { async chat() { return '{}' }, async embed(xs) { return xs.map(() => new Float32Array([1, 0, 0])) } }

// 虚构卡片：标题即标记，正文里另有一个只在正文出现的标记，用来查正文外漏
const CARDS = {
  私有候选: { status: 'candidate', visibility: 'private', scope: 'personal' },
  私有生效: { status: 'active', visibility: 'private', scope: 'personal' },
  开发岗受众: { status: 'active', audience: ['开发'], scope: 'personal' },
  财务岗受众: { status: 'active', audience: ['财务岗'], scope: 'personal' },
  星河项目: { status: 'active', scope: 'project:星河' },
  别的项目: { status: 'active', scope: 'project:别处' },
  公开对照: { status: 'active', scope: 'personal' },
}
const T = (k) => `合成卡QZV${k}`
const BODY = (k) => `正文标记QZV-${k}-BODY`
const NOT_FOUND = (title) => `没有找到标题为「${title}」的笔记。`

function lab(t, { grants = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-notevis-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (grants) {
    mkdirSync(join(dir, '.galaxy'), { recursive: true })
    writeFileSync(join(dir, '.galaxy', 'partner-grants.json'), JSON.stringify({ principals: {
      owner: { roles: [], projects: ['*'], can: ['read', 'teach', 'assign', 'sign'], owner: true },
      dev: { roles: ['开发'], projects: ['星河'], can: ['read'], owner: false },
    } }))
  }
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm }, { logger: null })
  for (const [k, meta] of Object.entries(CARDS)) {
    g.vault.create({ kind: 'principle', title: T(k), body: `## 原则\n${BODY(k)}\n\n## 适用\n合成测试`, meta: { confidence: 0.8, strength: 'prefer', origin: 'manual', ...meta } })
  }
  return { g, dir }
}

// 期望：本人全见；开发岗见本岗位受众、本项目和公开；匿名（未登记或缺失身份）只见不限岗位的个人通用卡
const SEES = {
  owner: Object.keys(CARDS),
  dev: ['开发岗受众', '星河项目', '公开对照'],
  stranger: ['公开对照'],
  '': ['公开对照'],
}

test('brain_note：按宿主身份校验可见性，看不到的与不存在完全相同（读写、只读都生效）', async (t) => {
  const { g } = lab(t)
  t.after(() => g.close())
  for (const [who, sees] of Object.entries(SEES)) {
    for (const readOnly of [false, true]) {
      const h = createMcpHandlers(g, { session: `t-${who}`, cwd: '/w/星河', readOnly, principal: who })
      for (const k of Object.keys(CARDS)) {
        const out = await h.brain_note({ title: T(k) })
        const tag = `${who || '(缺失)'}/${readOnly ? 'ro' : 'rw'}/${k}`
        if (sees.includes(k)) assert.match(out, new RegExp(BODY(k)), tag)
        else {
          assert.equal(out, NOT_FOUND(T(k)), tag)
          assert.doesNotMatch(out, /QZV-.*-BODY|出处/, tag)
        }
      }
      assert.equal(await h.brain_note({ title: '合成卡QZV不存在' }), NOT_FOUND('合成卡QZV不存在'))
    }
  }
})

test('brain_feedback：看不到的条目回答与不存在相同，也不记流水；可见的照常记录', async (t) => {
  const { g } = lab(t)
  t.after(() => g.close())
  const id = (k) => g.store.getByTitle(T(k)).id
  for (const who of ['dev', 'stranger', '']) {
    const h = createMcpHandlers(g, { session: `fb-${who}`, principal: who })
    for (const k of ['私有候选', '私有生效', '财务岗受众', '别的项目']) {
      assert.equal(await h.brain_feedback({ title: T(k), signal: 'confirmed', why: 'x' }), NOT_FOUND(T(k)), `${who}/${k}`)
      assert.equal(await h.brain_feedback({ title: T(k), signal: 'bogus' }), NOT_FOUND(T(k)), `${who}/${k} 不因参数校验暴露存在性`)
      assert.equal(g.store.usageCounts().get(id(k))?.confirmed || 0, 0)
    }
  }
  assert.match(await createMcpHandlers(g, { session: 'fb-dev2', principal: 'dev' }).brain_feedback({ title: T('开发岗受众'), signal: 'confirmed', why: 'ok' }), /被印证/)
  assert.match(await createMcpHandlers(g, { session: 'fb-owner', principal: 'owner' }).brain_feedback({ title: T('私有生效'), signal: 'confirmed', why: 'ok' }), /被印证/)
  assert.equal(g.store.usageCounts().get(id('私有生效')).confirmed, 1)
})

test('brain_index：目录只列调用者看得到的生效卡，总数也不含看不到的', async (t) => {
  const { g } = lab(t)
  t.after(() => g.close())
  for (const [who, sees] of Object.entries(SEES)) {
    const r = await createMcpHandlers(g, { session: `ix-${who}`, principal: who }).brain_index({ query: 'QZV' })
    const want = sees.filter((k) => CARDS[k].status === 'active').map(T).sort()
    assert.deepEqual(r.items.map((x) => x.title).sort(), want, who || '(缺失)')
    assert.equal(r.total, want.length, who || '(缺失)')
  }
})

test('brain_recall：已生效的私有卡和限定岗位卡不进任何身份的通用召回', async (t) => {
  const { g } = lab(t)
  t.after(() => g.close())
  for (const who of ['owner', 'dev', 'stranger', '']) {
    const text = await createMcpHandlers(g, { session: `rc-${who}`, cwd: '/w/星河', readOnly: true, principal: who }).brain_recall({ query: '合成卡QZV私有生效 合成卡QZV财务岗受众 正文标记' })
    assert.doesNotMatch(text, /QZV私有|QZV-私有|QZV财务|QZV-财务/, who || '(缺失)')
  }
})

test('没有授权表的单人库：行为与原来一致（项目卡照常可读），受限卡仍不外给', async (t) => {
  const { g } = lab(t, { grants: false })
  t.after(() => g.close())
  const h = createMcpHandlers(g, { session: 'solo', principal: '' })
  assert.match(await h.brain_note({ title: T('星河项目') }), new RegExp(BODY('星河项目')))
  assert.match(await h.brain_note({ title: T('公开对照') }), new RegExp(BODY('公开对照')))
  for (const k of ['私有候选', '私有生效', '开发岗受众']) assert.equal(await h.brain_note({ title: T(k) }), NOT_FOUND(T(k)), k)
})

test('真实 MCP 进程：身份只取宿主环境 GALAXY_PRINCIPAL，参数里自填身份无效', async (t) => {
  const { g, dir } = lab(t)
  await g.store.sync(g.vault, null)
  g.close()
  mkdirSync(join(dir, 'home'), { recursive: true })
  const rpc = (who, title, flags = []) => {
    const msgs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'notevis', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'brain_note', arguments: { title, principal: 'owner', role: 'owner' } } },
    ]
    const env = { PATH: process.env.PATH, HOME: join(dir, 'home'), LANG: 'en_US.UTF-8', GALAXY_VAULT: dir,
      GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1', GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', ...(who === null ? {} : { GALAXY_PRINCIPAL: who }) }
    const out = spawnSync(process.execPath, [CLI, 'mcp', ...flags], { input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', env, timeout: 60e3 })
    const res = out.stdout.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).find((m) => m?.id === 2)
    return res?.result?.content?.[0]?.text ?? JSON.stringify(res || out.stderr.slice(0, 300))
  }
  for (const flags of [[], ['--read-only']]) {
    assert.match(rpc('owner', T('私有生效'), flags), new RegExp(BODY('私有生效')))
    assert.equal(rpc('dev', T('私有生效'), flags), NOT_FOUND(T('私有生效')))
    assert.equal(rpc(null, T('私有候选'), flags), NOT_FOUND(T('私有候选')))
    assert.equal(rpc('stranger', T('星河项目'), flags), NOT_FOUND(T('星河项目')))
    assert.match(rpc('dev', T('开发岗受众'), flags), new RegExp(BODY('开发岗受众')))
    assert.match(rpc(null, T('公开对照'), flags), new RegExp(BODY('公开对照')))
  }
})