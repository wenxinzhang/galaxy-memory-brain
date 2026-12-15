// 本地记忆同步：来源只由本人登记；按变化同步；修订、撤回使旧版本和派生卡失效且不能复活；不可达不误删；
// 并发与重试只写一次；多源冲突待确认；接收端按宿主身份、岗位、项目取用，开发岗全程看不到私人目录。
// 全部走命令行公开入口，每次调用都是新进程；临时库、脱敏样例、随机目录名。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const CLI = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))
const rnd = () => `报销-${randomBytes(3).toString('hex')}`
const Q = '今天收到的票据放哪儿'

function lab(t) {
  const root = mkdtempSync(join(tmpdir(), 'galaxy-memsync-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const vault = join(root, 'vault'); const mem = join(root, 'mem')
  mkdirSync(join(vault, '.galaxy'), { recursive: true }); mkdirSync(mem, { recursive: true })
  writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify({ partnerOwner: 'owner' }))
  const env = { ...process.env, GALAXY_VAULT: vault, GALAXY_LOOP_DB: join(root, 'n1.db'), GALAXY_BRAIN_DB: join(root, 'n2.db'), GALAXY_CLAUDE_PROJECTS: join(root, 'np'),
    GALAXY_EMBED_ENDPOINT: 'http://127.0.0.1:9/v1/embeddings', GALAXY_LLM_ENDPOINT: 'http://127.0.0.1:9/v1', GALAXY_SAMPLE: '1', GALAXY_SESSION: '' }
  const envOf = (who) => ({ ...env, GALAXY_PRINCIPAL: who })
  const cli = (argv, who = '', input = '') => {
    const r = spawnSync(process.execPath, [CLI, ...argv], { env: envOf(who), encoding: 'utf8', cwd: root, input })
    return { status: r.status, out: r.stdout + r.stderr, json: () => JSON.parse(r.stdout) }
  }
  const cliAsync = (argv, who) => new Promise((res) => { const c = spawn(process.execPath, [CLI, ...argv], { env: envOf(who), cwd: root }); let o = ''; let e = ''; c.stdout.on('data', (b) => { o += b }); c.stderr.on('data', (b) => { e += b }); c.on('close', (code) => res({ status: code, out: o, err: e })) })
  assert.equal(cli(['partner', 'init'], 'owner').status, 0)
  assert.equal(cli(['partner', 'grant', 'reimb', '--roles', '报销岗'], 'owner').status, 0)
  assert.equal(cli(['partner', 'grant', 'dev', '--roles', '开发岗'], 'owner').status, 0)
  const day = (d, lines) => writeFileSync(join(mem, `${d}.md`), lines.map((l) => `- ${l}`).join('\n') + '\n')
  const rule = (dir) => `报销附件：存到 Windows 系统桌面下的 ${dir} 文件夹，按年月日建子文件夹整理`
  const addSource = (extra = [], name = 'daily', path = mem) => cli(['partner', 'source', 'add', name, '--path', path, '--share', '--confirmed', '--route', '报销|票据|发票=报销岗', ...extra], 'owner')
  const sync = (who = 'owner', extra = []) => cli(['partner', 'memsync', ...extra], who)
  const ask = (who, q = Q, extra = {}) => cli(['partner', 'context', '--args', JSON.stringify({ query: q, ...extra })], who)
  const hook = (who, q = Q, cwd = root) => cli(['hook', 'prompt'], who, JSON.stringify({ prompt: q, cwd, session_id: `s-${randomBytes(4).toString('hex')}` }))
  const vaultText = () => { const out = []; const walk = (d) => { for (const f of readdirSync(d, { withFileTypes: true })) { if (f.name.startsWith('.')) continue; const p = join(d, f.name); if (f.isDirectory()) walk(p); else if (f.name.endsWith('.md')) out.push(readFileSync(p, 'utf8')) } }; walk(vault); return out.join('\n') }
  return { root, vault, mem, cli, cliAsync, day, rule, addSource, sync, ask, hook, vaultText }
}
const plan = (r) => r.json().sources.flatMap((s) => s.plan)
const actions = (r) => plan(r).map((x) => x.action).sort()

test('首次预览不写入；同步后报销岗新会话自动拿到；开发岗所有入口看不到私人目录；一般偏好照常共享；重复同步不多写', (t) => {
  const L = lab(t); const dir = rnd()
  L.day('2026-12-01', [L.rule(dir), '架构图：画架构图先列岗位分工，再画模块关系'])
  assert.equal(L.addSource().status, 0)
  const pre = L.sync('owner', ['--dry-run'])
  assert.deepEqual(actions(pre), ['create', 'create'])
  const target = plan(pre).find((x) => x.topic === '报销附件')
  assert.deepEqual(target.audience, ['报销岗']); assert.equal(target.status, 'active')
  assert.ok(!pre.out.includes(dir), '预览不输出正文')
  assert.ok(!L.vaultText().includes(dir), '预览不写库')
  assert.deepEqual(actions(L.sync()), ['created', 'created'])
  assert.ok(L.hook('reimb').out.includes(dir), '报销岗新会话的提示里没带答案，也应自动拿到')
  assert.ok(L.ask('reimb').out.includes(dir))
  for (const out of [L.hook('dev').out, L.ask('dev').out, L.cli(['recall', Q, '--json'], 'dev').out, L.cli(['brief', Q], 'dev').out, L.cli(['norms'], 'dev').out, L.hook('').out])
    assert.ok(!out.includes(dir), '开发岗和无身份入口不得看到私人目录')
  const devCtx = L.ask('dev').json()
  assert.ok(devCtx.skipped_named.every((x) => !/报销/.test(x.title || '')), '诊断详情不列开发岗看不到的条目')
  assert.ok(devCtx.skipped['限定其他岗位'] >= 1, '只按原因计数')
  assert.ok(/岗位分工/.test(L.ask('dev', '帮我画一张系统架构图').out), '一般偏好对开发岗可见')
  const files = L.vaultText().length
  assert.deepEqual(actions(L.sync()), ['unchanged', 'unchanged'])
  assert.equal(L.vaultText().length, files, '重复同步不写文件')
})

test('修订：随机换目录后以新版为准，旧版及派生卡失效；撤回后不再给；旧客户端带旧副本重连不能复活', (t) => {
  const L = lab(t); const d1 = rnd(); const d2 = rnd()
  L.day('2026-12-01', [L.rule(d1)])
  L.addSource(); L.sync()
  // 一张从旧约定派生的卡（例如提炼时原样带着那句话）
  const owner = L.ask('owner').json()
  const oldId = owner.items[0].id
  const vaultDir = join(L.vault, '原则'); mkdirSync(vaultDir, { recursive: true })
  writeFileSync(join(vaultDir, '派生-报销整理.md'), `---\nid: der-1\nkind: principle\nstatus: active\naudience: [报销岗]\nderived_from: [${oldId}]\n---\n# 派生\n\n## 原则\n${L.rule(d1)}；每周五清点一次\n`)
  L.day('2026-12-02', [L.rule(d2)])
  const rev = plan(L.sync()).find((x) => x.action === 'revised')
  assert.equal(rev.version, 2)
  const out = L.hook('reimb').out
  assert.ok(out.includes(d2) && !out.includes(d1), '以最新版为准')
  const st = L.cli(['partner', 'memsync-status'], 'owner').json().daily
  assert.equal(st.tombstones.length, 1)
  assert.match(L.vaultText(), /id: der-1[\s\S]*?status: needs_review/, '派生卡打回复核')
  // 撤回：两天的记录都删掉这条
  L.day('2026-12-01', ['架构图：先列岗位分工']); L.day('2026-12-02', ['架构图：先列岗位分工'])
  assert.ok(actions(L.sync()).includes('withdrawn'))
  assert.ok(!L.hook('reimb').out.includes(d2), '撤回后不再给')
  assert.ok(!actions(L.sync()).includes('withdrawn'), '重试不重复撤回')
  // 旧客户端带着旧副本重连：两版旧内容都不能重新发布
  L.day('2026-12-02', [L.rule(d2)])
  assert.deepEqual(plan(L.sync()).filter((x) => x.topic === '报销附件').map((x) => x.action), ['refused'])
  L.day('2026-12-02', [L.rule(d1)])
  assert.deepEqual(plan(L.sync()).filter((x) => x.topic === '报销附件').map((x) => x.action), ['refused'])
  const final = L.hook('reimb').out
  assert.ok(!final.includes(d1) && !final.includes(d2), '旧内容不复活')
  // 停用的受限条目也不能经诊断名单把标题漏给开发岗
  assert.ok(L.ask('dev').json().skipped_named.every((x) => !/报销/.test(x.title || '')))
})

test('暂时不可达不误删；恢复后补上离线期间的变化', (t) => {
  const L = lab(t); const d1 = rnd(); const d2 = rnd()
  L.day('2026-12-01', [L.rule(d1)]); L.addSource(); L.sync()
  renameSync(L.mem, L.mem + '-offline')
  const off = L.sync().json().sources[0]
  assert.equal(off.reachable, false); assert.ok(off.pending_since)
  assert.ok(L.hook('reimb').out.includes(d1), '不可达时已同步的约定照常可用')
  writeFileSync(join(L.mem + '-offline', '2026-12-03.md'), `- ${L.rule(d2)}\n`)
  renameSync(L.mem + '-offline', L.mem)
  assert.ok(actions(L.sync()).includes('revised'))
  assert.ok(L.hook('reimb').out.includes(d2))
  // 目录还在但一条都读不到（没挂载、被清空）：同样按不可达，不撤回
  for (const f of readdirSync(L.mem)) unlinkSync(join(L.mem, f))
  assert.equal(L.sync().json().sources[0].reachable, false)
  assert.ok(L.hook('reimb').out.includes(d2))
})

test('同源并发与重试：同一变化只写一个版本', async (t) => {
  const L = lab(t); const d1 = rnd()
  L.day('2026-12-01', [L.rule(d1)]); L.addSource()
  const rs = await Promise.all([1, 2, 3].map(() => L.cliAsync(['partner', 'memsync'], 'owner')))
  assert.ok(rs.every((r) => r.status === 0), rs.map((r) => `status=${r.status}\n${r.out}\n${r.err.slice(0, 1500)}`).join('\n'))
  const created = rs.flatMap((r) => JSON.parse(r.out).sources[0].plan).filter((x) => x.action === 'created')
  assert.equal(created.length, 1)
  assert.equal(L.vaultText().split('\n---\nid: ').filter((x) => x.includes(d1)).length, 1, '库里只有一张卡')
})

test('多源冲突待确认、不自动采用；凭据不写入；私人、单次、推断按标记收窄；文件里自报岗位不能扩大范围', (t) => {
  const L = lab(t); const d1 = rnd(); const d2 = rnd()
  const cred = ['pass', 'word=', randomBytes(6).toString('hex')].join('')
  L.day('2026-12-01', [L.rule(d1), `数据库：测试库的 ${cred}`, '[私人] 体检：体检报告放在家里抽屉', '[本次] 会议：今天的会改到下午', '命名：变量名用驼峰？', '[岗位:开发岗] 报销流程：报销单先给财务岗签字'])
  L.addSource()
  const r = plan(L.sync())
  assert.ok(!L.vaultText().includes(cred), '凭据不写入库')
  assert.equal(r.find((x) => x.topic === '数据库').action, 'skipped')
  assert.equal(r.find((x) => x.topic === '会议').action, 'skipped')
  assert.equal(r.find((x) => x.topic === '命名').status, 'candidate')
  assert.equal(r.find((x) => x.topic === '体检').visibility, 'private')
  assert.ok(!L.ask('reimb', '体检报告放哪').out.includes('抽屉') && !L.ask('dev', '体检报告放哪').out.includes('抽屉'))
  assert.ok(L.ask('owner', '体检报告放哪').out.includes('抽屉'), '私人条目只给本人')
  assert.ok(!L.ask('dev', '报销流程怎么走').out.includes('财务岗签字'), '文件里写的岗位不算授权：仍按本人配置只给报销岗')
  // 第二个来源对同一主题给出不同目录
  const other = join(L.root, 'mem2'); mkdirSync(other)
  writeFileSync(join(other, '2026-12-05.md'), `- ${L.rule(d2)}\n`)
  L.addSource([], 'other', other)
  const c = plan(L.sync()).find((x) => x.topic === '报销附件' && x.action === 'created')
  assert.equal(c.status, 'candidate'); assert.match(c.reason, /冲突/)
  const ctx = L.ask('reimb').json()
  assert.ok(ctx.items.every((i) => !i.adoptable || (!i.text.includes(d1) && !i.text.includes(d2))), '冲突的两条都不能直接采用')
  const h = L.hook('reimb').out
  assert.ok(!h.includes(d1) && !h.includes(d2), '冲突待确认时不自动注入')
})

test('Claude Code auto-memory 目录也能接：每个文件一条，索引文件不算；删文件即撤回', (t) => {
  const L = lab(t); const d1 = rnd()
  const cm = join(L.root, 'claude-memory'); mkdirSync(cm)
  writeFileSync(join(cm, 'MEMORY.md'), '- [报销](reimburse.md) — 报销附件放哪\n')
  writeFileSync(join(cm, 'reimburse.md'), `---\nname: 报销附件\n---\n存到 Windows 系统桌面下的 ${d1} 文件夹，按年月日整理\n`)
  assert.equal(L.cli(['partner', 'source', 'add', 'cc', '--path', cm, '--format', 'claude-memory', '--share', '--confirmed', '--route', '报销|票据|发票=报销岗'], 'owner').status, 0)
  assert.deepEqual(actions(L.sync()), ['created'])
  assert.ok(L.hook('reimb').out.includes(d1)); assert.ok(!L.hook('dev').out.includes(d1))
  writeFileSync(join(cm, 'arch.md'), '---\nname: 架构图\n---\n先列岗位分工\n'); unlinkSync(join(cm, 'reimburse.md'))
  assert.deepEqual(actions(L.sync()), ['created', 'withdrawn'])
  assert.ok(!L.hook('reimb').out.includes(d1))
})

test('只有本人能登记来源、同步和看诊断；换项目隔离；会话开始自动同步', (t) => {
  const L = lab(t); const d1 = rnd()
  L.day('2026-12-01', [L.rule(d1)])
  for (const who of ['', 'reimb', 'dev', 'nobody']) {
    assert.equal(L.cli(['partner', 'source', 'add', 'x', '--path', L.mem, '--share', '--confirmed'], who).status, 2)
    assert.equal(L.sync(who).status, 2)
    assert.equal(L.cli(['partner', 'memsync-status'], who).status, 2)
  }
  assert.equal(L.addSource(['--project', 'projA']).status, 0)
  // 会话开始的 hook：本人会话自动同步一次（不用手工跑 memsync）
  L.cli(['hook', 'session-start'], 'owner', '{}')
  const pa = join(L.root, 'projA'); const pb = join(L.root, 'projB'); mkdirSync(pa); mkdirSync(pb)
  assert.ok(L.hook('reimb', Q, pa).out.includes(d1), '项目匹配时给')
  assert.ok(!L.hook('reimb', Q, pb).out.includes(d1), '换项目不给')
  // 只授权了 projA 的岗位，在 projB 取依据被拒，hook 什么都不注入
  L.cli(['partner', 'grant', 'reimb', '--roles', '报销岗', '--projects', 'projA'], 'owner')
  assert.equal(L.ask('reimb', Q, { project: pb }).status, 2)
  assert.ok(!L.hook('reimb', Q, pb).out.includes(d1))
})