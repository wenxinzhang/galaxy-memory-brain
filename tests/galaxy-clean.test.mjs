import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createCleaner } from '../lib/galaxy/clean.js'
import { judgeEntity } from '../lib/galaxy/admission.js'
import { dedupeByKey } from '../lib/galaxy/l0.js'

/** 假模型：向量按标题前两个字决定（同主题 → 同向量）；chat 按预设回答判"通用/个人"。 */
function fakeLlm(generic = []) {
  const vecFor = (t) => { const v = new Float32Array(8); const c = String(t).charCodeAt(0) % 8; v[c] = 1; return v }
  return {
    async embed(inputs) { return inputs.map((t) => vecFor(t)) },
    async chat(messages) {
      const lines = messages[1].content.split('\n')
      return JSON.stringify({ items: lines.map((l, i) => ({ i: i + 1, verdict: generic.some((g) => l.includes(`. ${g}（`)) ? 'generic' : 'personal', why: 't' })) })
    },
  }
}

function setup(t, generic) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-clean-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: dir, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: fakeLlm(generic) }, { logger: null })
  t.after(() => g.close())
  const exp = (title, created, ev, extra = '') => g.vault.create({ kind: 'experience', title, meta: { status: 'active', created, sessions: ['s1'], evidence: ev }, body: `## 情境\n在 Windows 上查妙控电量\n\n## 教训\n先找本地脚本再下结论${extra}` })
  return { g, dir, exp }
}

test('入库准则：文件名、文档版本、孤立实体不留；带个人线索的保留', () => {
  assert.equal(judgeEntity({ title: 'node-actions.js', body: '前端动作脚本', meta: {} }, { inbound: 3 }).keep, false)
  assert.equal(judgeEntity({ title: '接口设计_v0.6.md', body: '接口文档', meta: {} }, { inbound: 3 }).keep, false)
  assert.equal(judgeEntity({ title: 'Strata', body: '一个推理引擎，用于什么什么', meta: {} }, { inbound: 0 }).keep, false)
  assert.equal(judgeEntity({ title: '星舟', body: '智能体专用工作电脑，ssh xingzhou', meta: {} }, { inbound: 0 }).keep, true)
  assert.equal(judgeEntity({ title: 'Docker', body: '容器运行时，用来跑数据库', meta: {} }, { inbound: 2 }).needsModel, true)
})

test('同一会话多份副本：只留消息最多的那份，台账不会来回翻转', () => {
  const a = { key: 'claude:x', messages: [1, 2, 3], lastTime: '2026-11-22' }
  const b = { key: 'claude:x', messages: [1, 2, 3, 4], lastTime: '2026-11-21' }
  const c = { key: 'claude:y', messages: [1], lastTime: '' }
  assert.deepEqual(dedupeByKey([a, b, c]), [b, c])
})

test('清洗：重复卡并入最早一张，通用实体与文件名实体删掉，链接改成纯文本，拒收有记录', async (t) => {
  const { g, dir } = setup(t, ['Docker'])
  const ent = (title, body) => g.vault.create({ kind: 'entity', title, meta: { status: 'active', origin: 'distilled' }, body })
  ent('Docker', '容器运行时，很多项目都会用到')
  ent('check.ps1', '查电量脚本')
  ent('家里 Mac', '用户家里的 Mac，ssh you@10.0.0.2')
  const mk = (title, created, ev) => g.vault.create({ kind: 'experience', title, meta: { status: 'active', created, sessions: ['s1'], evidence: ev },
    body: `## 情境\nWindows 下查妙控电量\n\n## 教训\n先找本地脚本再下结论\n\n## 相关\n[[Docker]] [[check.ps1]] [[家里 Mac]]` })
  mk('Windows查妙控电量先找本地脚本', '2026-11-20', ['s1#a'])
  mk('Windows查妙控电量需优先检索本地脚本', '2026-11-21', ['s1#a', 's1#b'])
  mk('Windows妙控电量读取需专用脚本', '2026-11-22', ['s1#a', 's1#c'])

  const cleaner = createCleaner(g)
  const p = await cleaner.plan()
  assert.equal(p.by_reason['experience:重复卡'], 2, '后两张是第一张的重复')
  assert.ok(p.rows.some((r) => r.title === 'check.ps1'))
  assert.ok(p.rows.some((r) => r.title === 'Docker' && /通用常识/.test(r.reason)))
  assert.ok(!p.rows.some((r) => r.title === '家里 Mac'), '用户自己的设备保留')
  assert.ok(existsSync(join(dir, '实体', 'Docker.md')), 'plan 只读不写')

  const done = await cleaner.apply(p)
  assert.equal(done.deleted, 4)
  assert.ok(existsSync(join(done.backup, '经验')), '执行前整库备份')
  const keptFile = readdirSync(join(dir, '经验'))
  assert.equal(keptFile.length, 1)
  const kept = readFileSync(join(dir, '经验', keptFile[0]), 'utf8')
  assert.match(kept, /s1#b/, '重复卡的证据并进保留卡')
  assert.match(kept, /s1#c/)
  assert.match(kept, /\[\[家里 Mac\]\]/)
  assert.doesNotMatch(kept, /\[\[Docker\]\]|\[\[check\.ps1\]\]/, '被删实体的链接改成纯文本')
  const logDir = join(dir, '_系统', '入库记录')
  const log = readdirSync(logDir).filter((f) => f.startsWith('拒收-')).map((f) => readFileSync(join(logDir, f), 'utf8')).join('')
  assert.equal(log.trim().split('\n').length, 4)
  assert.match(log, /"source":"clean"/)
  assert.match(log, /"reason":"重复卡/)
})

test('清洗：原则卡不动；模型不可用时实体一律保留', async (t) => {
  const { g } = setup(t)
  g.llm.chat = async () => { throw new Error('down') }
  g.vault.create({ kind: 'principle', title: '不自动提交', meta: { status: 'active', strength: 'must_not' }, body: '## 原则\n不要自动 git commit\n\n## 相关\n[[Docker]]' })
  g.vault.create({ kind: 'entity', title: 'Docker', meta: { status: 'active' }, body: '容器运行时，很多项目都会用到' })
  const p = await createCleaner(g).plan()
  assert.equal(p.rows.length, 0)
})
