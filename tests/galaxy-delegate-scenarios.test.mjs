// 第二阶段另两个验收场景：项目管理（一次性调整 vs 长期准则、同简称不同项目）与报销归档（授权岗跨会话、开发岗无权、撤回后失效）。
// 全部经公开命令行入口、独立进程、临时隔离库；样例已脱敏。
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CLI, EXEC, lab } from './fixtures/delegate-lab.mjs'

const PM_GRANTS = [
  ['yaoguang', ['--roles', '主助手', '--projects', '*', '--can', 'assign']],
  ['pm', ['--roles', '项目管理', '--projects', '*']],
  ['checker', ['--roles', '验收', '--projects', '*', '--can', 'sign']],
]

test('项目管理 反例复现：两个目录名都叫「星河」的项目，未登记前约定会串到另一个项目', (t) => {
  const L = lab(t, { grants: PM_GRANTS })
  const A = join(L.ws, 'clientA', '星河'); const B = join(L.ws, 'clientB', '星河')
  mkdirSync(A, { recursive: true }); mkdirSync(B, { recursive: true })
  L.ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: A, project_only: true,
    statement: '本项目每周排期时先排缺陷修复，再排新功能', quote: '（脱敏）A 项目以后先修缺陷' })
  const ctxB = L.ok('pm', 'partner', 'context', { query: '这周排期先排什么', project: B })
  // 这是当前（未登记项目）时的行为：只看目录名，A 的准则会出现在 B
  assert.ok(ctxB.items.some((i) => /先排缺陷修复/.test(i.text)), '未登记项目时按目录名匹配：复现串项目')
})

test('项目管理：登记项目后，长期准则只在本项目生效、同简称另一个项目不沿用；一次性调整只管当次派工，理由可追溯', (t) => {
  const L = lab(t, { grants: PM_GRANTS })
  const A = join(L.ws, 'clientA', '星河'); const B = join(L.ws, 'clientB', '星河')
  mkdirSync(A, { recursive: true }); mkdirSync(B, { recursive: true })
  L.writeConfig({ ...L.cfg, partnerProjects: { '星河-A': [A], '星河-B': [B] } })
  const rule = L.ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: A, project_only: true,
    statement: '本项目每周排期时先排缺陷修复，再排新功能', quote: '（脱敏）A 项目以后先修缺陷', exceptions: '上线前一周例外由本人临时决定' })
  assert.equal(rule.scope, 'project:星河-A')
  const ctxA = L.ok('pm', 'partner', 'context', { query: '这周排期先排什么', project: A })
  assert.ok(ctxA.items.some((i) => /先排缺陷修复/.test(i.text) && i.source === '项目约定' && i.provenance.taught_by === 'owner' && i.provenance.evidence.length), JSON.stringify(ctxA.items))
  const ctxB = L.ok('pm', 'partner', 'context', { query: '这周排期先排什么', project: B })
  assert.ok(!ctxB.items.some((i) => /先排缺陷修复/.test(i.text)), '同简称的另一个项目不沿用')
  assert.ok(ctxB.skipped_named.some((x) => /只适用于项目 星河-A/.test(x.reason)), JSON.stringify(ctxB.skipped_named))
  // 只给简称且有歧义：停下说明，不猜
  const amb = L.cli(['partner', 'context', '--args', JSON.stringify({ query: '排期', project: '星河' })], 'pm')
  assert.equal(amb.out.signal, 'ambiguous_project', JSON.stringify(amb.out)); assert.match(amb.out.message, /星河-A.*星河-B|星河-B.*星河-A/)
  // 本轮一次性调整：只对这次派工生效
  const a1 = L.ok('yaoguang', 'partner', 'assign', { project: A, role: '项目管理', goal: '排本周迭代', criteria: ['排期表'], verifier: 'checker' })
  const once = L.ok('owner', 'partner', 'teach', { once: true, task_id: a1.task_id, project: A, statement: '这周先做支付对接，缺陷顺延一周', quote: '（脱敏）本周先上支付' })
  assert.equal(once.scope, '仅本次任务')
  const c1 = L.ok('pm', 'partner', 'context', { query: '排本周迭代', project: A, task_id: a1.task_id })
  assert.ok(c1.exceptions.some((e) => /支付对接/.test(e.text)))
  assert.ok(c1.items.some((i) => /先排缺陷修复/.test(i.text)), '长期准则仍在，例外只叠加在当次')
  const a2 = L.ok('yaoguang', 'partner', 'assign', { project: A, role: '项目管理', goal: '排下周迭代', criteria: ['排期表'], verifier: 'checker' })
  const c2 = L.ok('pm', 'partner', 'context', { query: '排下周迭代', project: A, task_id: a2.task_id })
  assert.equal(c2.exceptions.length, 0, '下一次派工不继承上次的一次性调整')
  // 换岗位：没有授权的岗位看不到项目
  L.grant('guest', ['--roles', '访客', '--projects', '星河-B'])
  assert.equal(L.cli(['partner', 'context', '--args', JSON.stringify({ query: '排期', project: A })], 'guest').out.signal, 'permission_denied')
})

function reimburse(t, mode = 'archive') {
  const L = lab(t, {
    agents: { clerk: { cmd: process.execPath, args: [EXEC, CLI, mode], host: 'fixture' }, dev: { cmd: process.execPath, args: [EXEC, CLI, 'honest'], host: 'fixture' } },
    grants: [
      ['yaoguang', ['--roles', '主助手', '--projects', '报销,星河', '--can', 'assign']],
      ['clerk', ['--roles', '报销岗', '--projects', '报销']],
      ['dev', ['--roles', '开发', '--projects', '星河']],
      ['checker', ['--roles', '验收', '--projects', '报销,星河', '--can', 'sign']],
    ] })
  const inbox = join(L.ws, 'inbox'); mkdirSync(inbox, { recursive: true })
  const att = join(inbox, 'invoice-0001.pdf'); writeFileSync(att, '%PDF 脱敏样例发票\n')
  const dir = join(L.ws, 'desk', '报销', '报销 2026-12-14')
  const job = { project: '报销', role: '报销岗', goal: `归档本周报销邮件附件，附件：${att}`, criteria: ['附件已归档到约定目录'], workspace: L.ws }
  return { L, att, dir, job }
}

test('报销归档：授权岗跨会话取到新目录约定并交回附件实物才算成功；开发岗看不到约定也不会被选派', (t) => {
  const { L, dir, job } = reimburse(t)
  const before = L.ok('yaoguang', 'delegate', 'delegate', job)
  assert.equal(before.signal, 'delivery_failed', '还没教归档目录：执行者如实报错，不宣告成功')
  const taught = L.ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: '报销', project_only: true, audience: ['报销岗'],
    statement: `报销附件按收件日期归档，归档目录：${dir} 。`, quote: '（脱敏）以后报销附件放到新的报销目录', aliases: ['报账', '报销附件'] })
  assert.equal(taught.status, 'active')
  // 开发岗看不到受限约定，连标题也不给
  const devCtx = L.cli(['partner', 'context', '--args', JSON.stringify({ query: '报账附件放哪个文件夹' })], 'dev').out
  assert.ok(!JSON.stringify(devCtx).includes(dir) && !JSON.stringify(devCtx).includes('归档目录'), JSON.stringify(devCtx))
  const c = L.ok('yaoguang', 'delegate', 'candidates', { project: '报销', role: '报销岗' })
  assert.equal(c.chosen.id, 'clerk'); assert.ok(c.skipped.some((x) => x.id === 'dev'))
  const r = L.ok('yaoguang', 'delegate', 'delegate', { ...job, redo: true })
  assert.equal(r.status, 'accepted', JSON.stringify(r)); assert.equal(r.executor, 'clerk')
  assert.ok(existsSync(join(dir, 'invoice-0001.pdf')), '附件实物在约定目录')
})

test('报销归档：回执没附文件不宣告成功；撤回报销岗授权后不再选派它、旧身份的回执不受理；撤销约定后不再沿用', (t) => {
  const noProof = reimburse(t, 'archive-noproof')
  noProof.L.ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: '报销', project_only: true, audience: ['报销岗'],
    statement: `报销附件按收件日期归档，归档目录：${noProof.dir} 。`, quote: '（脱敏）新报销目录' })
  const np = noProof.L.ok('yaoguang', 'delegate', 'delegate', noProof.job)
  assert.notEqual(np.status, 'accepted', JSON.stringify(np)); assert.equal(np.signal, 'no_evidence')
  const { L, dir, job } = reimburse(t)
  const rule = L.ok('owner', 'partner', 'teach', { kind: 'principle', strength: 'must', confirm: true, project: '报销', project_only: true, audience: ['报销岗'],
    statement: `报销附件按收件日期归档，归档目录：${dir} 。`, quote: '（脱敏）新报销目录' })
  const a = L.ok('yaoguang', 'partner', 'assign', { project: '报销', role: '报销岗', goal: '补归档上周漏掉的一张', criteria: ['附件已归档'], verifier: 'checker' })
  L.grant('clerk', ['--revoke'])
  const c = L.ok('yaoguang', 'delegate', 'candidates', { project: '报销', role: '报销岗' })
  assert.equal(c.chosen, null)
  assert.equal(L.ok('yaoguang', 'delegate', 'delegate', job).signal, 'no_capable_role')
  const stale = L.cli(['partner', 'receipt', '--args', JSON.stringify({ task_id: a.task_id, files: [job.goal.split('：')[1]], summary: '旧身份补交' })], 'clerk')
  assert.equal(stale.out.signal, 'permission_denied')
  // 重新授权但撤销了约定：执行者查不到目录，如实报错
  L.grant('clerk', ['--roles', '报销岗', '--projects', '报销'])
  L.ok('owner', 'partner', 'correct', { id: rule.id, action: 'archive', reason: '目录改回由本人另行指定' })
  const after = L.ok('yaoguang', 'delegate', 'delegate', job)
  assert.equal(after.signal, 'delivery_failed', JSON.stringify(after))
})