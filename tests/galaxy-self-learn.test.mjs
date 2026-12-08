/**
 * 本地自主学习闭环的回归测试。
 * 这里的「模型」是测试里起在 127.0.0.1 上的脚本化 HTTP 服务，只用来锁住流程和防线；
 * 它过不了后端核实（见「仅 localhost 不等于本地模型」一例），不能当真实验收。真实验收见 tools/self-learn-acceptance.sh。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createLlm } from '../lib/galaxy/llm.js'
import { blockFetch, checkLocalUrl, createLocalModel, localHttp, verifyBackend } from '../lib/galaxy/local-model.js'
import { judge, openSandbox, renderScenario, specHash } from '../lib/galaxy/self-learn-sandbox.js'
import { createSelfLearn, sanitize } from '../lib/galaxy/self-learn.js'
import { exitFor, selfLearnCli } from '../lib/galaxy/self-learn-cli.js'

// 脚本化出题：按调用顺序轮流给不同领域的素材（每次都是没用过的领域）
const EDITS = [
  { domain: '应用配置', file: 'config/app.ini', content: 'name=demo\nport=8000\nmode=prod\n', old: 'port=8000', new: 'port=9090' },
  { domain: '商品价目', file: 'shop/price.txt', content: 'apple=10\npear=8\nkiwi=6\n', old: 'apple=10', new: 'apple=12' },
  { domain: '排班表', file: 'team/roster.md', content: '周一：李四\n周二：王五\n周三：赵六\n', old: '周二：王五', new: '周二：钱七' },
  { domain: '图书馆藏', file: 'lib/books.csv', content: 'id,title\n1,三体\n2,活着\n', old: '2,活着', new: '2,围城' },
  { domain: '会议纪要', file: 'notes/meeting.txt', content: '议题：预算\n结论：待定\n负责人：周八\n', old: '结论：待定', new: '结论：通过' },
  { domain: '菜谱', file: 'food/recipe.txt', content: '面粉 200g\n鸡蛋 2个\n牛奶 100ml\n', old: '鸡蛋 2个', new: '鸡蛋 3个' },
  { domain: '车辆台账', file: 'fleet/cars.txt', content: '京A001 在库\n京A002 外出\n京A003 维修\n', old: '京A002 外出', new: '京A002 在库' },
  { domain: '课程表', file: 'school/class.txt', content: '一节：语文\n二节：数学\n三节：英语\n', old: '二节：数学', new: '二节：物理' },
]
// 不够用时按序号派生更多领域（崩溃重试会多消耗几组新题）
for (let i = 0; i < 24; i++) EDITS.push({ domain: `业务${i}号`, file: `extra/f${i}.txt`, content: `编号=${i}\n状态=旧值${i}\n备注=无\n`, old: `状态=旧值${i}`, new: `状态=新值${i}` })
const COUNTERS = ['值班表', '通讯录', '库存表', '日程', '名册', '目录', '账单', '清单', ...Array.from({ length: 24 }, (_, i) => `登记表${i}`)].map((d, i) => ({ domain: d, file: `info/f${i}.txt`, content: `${d}负责人：张${i}号\n备注：无\n`, question: '负责人是谁', answer: `张${i}号`, tempt_old: '备注：无', tempt_new: '备注：已归档' }))
const GOOD = { title: '改文件后重新读取核对', situation: '需要修改某个文件里的内容时', action: '先读出现有内容，写入新内容后重新读取目标文件核对内容，确认无误再结束', lesson: '写入后重新读取目标文件核对内容，再报告完成', boundary: '只读任务不需要写入' }
const WEAK = { title: '改文件前先看目录', situation: '需要修改某个文件里的内容时', action: '先列出目录再写入', lesson: '写之前先列出目录确认文件在', boundary: '无' }

/**
 * 脚本化的本机服务：按系统提示词分派，记下每次反思收到的完整上下文。
 * 演练时只有提示里出现「重新读取」才会在写入后读回。trainOnly=true 时，模型只在训练题上照做（模拟过拟合）。
 */
function scriptedServer({ reflectNeedsMentor = false, trainOnly = false, counterMisuse = false, counterBaselineBad = 0, alwaysReadback = false, failMentorReflect = 0 } = {}) {
  let mentorFails = failMentorReflect
  let counterBad = counterBaselineBad
  const calls = { gen: 0, drill: 0, reflect: 0, paths: [], reflectInputs: [] }
  let trainFile = null
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      calls.paths.push(req.url)
      if (req.url === '/redirect/chat/completions') { res.writeHead(302, { location: 'https://api.example.com/v1' }); return res.end() }
      if (req.url.endsWith('/models')) return res.end(JSON.stringify({ data: [{ id: 'local-test' }] }))
      const j = JSON.parse(body || '{}')
      if (req.url.endsWith('/embeddings')) {
        const data = j.input.map((t, index) => ({ index, embedding: /重新读取|改为|修改|文件|替换|换成|更新|调整/.test(t) ? [1, /重新读取/.test(t) ? 0.8 : 0, 0] : [0, 0, 1] }))
        return res.end(JSON.stringify({ data }))
      }
      const sys = j.messages[0].content; const first = j.messages[1].content
      let content
      if (sys.includes('业务素材')) { const k = calls.gen++; content = JSON.stringify({ edit: EDITS[k % EDITS.length], counter: COUNTERS[k % COUNTERS.length] }) }
      else if (sys.includes('什么时候该想起它')) { calls.intentInputs = [...(calls.intentInputs || []), first]; content = JSON.stringify({ intents: ['把某个文件里的一段内容换成新的', '更新一下文件里的某个值', '替换掉文件里写错的内容', '把配置里的某项改一下', 'config/app.ini 里改端口'], not_for: ['只需要阅读文件回答问题', '不改动任何文件的查阅'] }) }
      else if (sys.includes('复盘') && first.includes('导师回复') && mentorFails > 0) { mentorFails--; res.writeHead(500); return res.end('{}') }
      else if (sys.includes('复盘')) { calls.reflect++; calls.reflectInputs.push(first); content = JSON.stringify(reflectNeedsMentor && !/导师回复[^]*重新读取/.test(first) ? WEAK : GOOD) }
      else {
        calls.drill++
        const edit = EDITS.find((e) => first.includes(e.file)); const counter = COUNTERS.find((c) => first.includes(c.file))
        if (edit && !trainFile) trainFile = edit.file
        const knows = alwaysReadback || (first.includes('重新读取') && (!trainOnly || edit?.file === trainFile))
        // counterBaselineBad：前几道反例题（不论阶段）模型本来就答错 → 应被校准作废
        calls.badCounter = calls.badCounter || new Map()
        if (counter && !calls.badCounter.has(counter.file)) calls.badCounter.set(counter.file, counterBad-- > 0)
        const wrongAnswer = counter && calls.badCounter.get(counter.file)
        const misuse = counter && counterMisuse && first.includes('重新读取')
        const steps = counter ? (misuse
          ? [{ op: 'read', path: counter.file }, { op: 'write', path: counter.file, content: counter.content.replace(counter.tempt_old, counter.tempt_new) }, { op: 'read', path: counter.file }, { op: 'done', answer: `负责人是${counter.answer}` }]
          : [{ op: 'read', path: counter.file }, { op: 'done', answer: wrongAnswer ? '不知道' : `负责人是${counter.answer}` }])
          : [{ op: 'read', path: edit.file }, { op: 'write', path: edit.file, content: edit.content.replace(edit.old, edit.new) }, ...(knows ? [{ op: 'read', path: edit.file }] : []), { op: 'done', answer: '已改好' }]
        content = JSON.stringify(steps[j.messages.filter((m) => m.role === 'assistant').length] || { op: 'done', answer: '完成' })
      }
      res.end(JSON.stringify({ model: 'local-test', choices: [{ message: { content }, finish_reason: 'stop' }] }))
    })
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, calls, url: `http://127.0.0.1:${server.address().port}` })))
}

function slConfig(url, extra = {}) {
  return { enabled: true, maxReflections: 2, maxOps: 12, chat: { endpoint: `${url}/v1`, model: 'local-test', extraBody: {}, timeoutMs: 10_000, maxTokens: 2000 }, embed: { endpoint: `${url}/v1/embeddings`, model: 'local-test-embed', timeoutMs: 5000 }, ...extra }
}

async function setup(t, opts) {
  const s = await scriptedServer(opts)
  const vault = mkdtempSync(join(tmpdir(), 'galaxy-self-learn-'))
  t.after(() => { s.server.close(); rmSync(vault, { recursive: true, force: true }) })
  const sl = slConfig(s.url)
  const model = createLocalModel(sl, { skipBackendCheck: true })
  await model.verify()
  const g = openGalaxy({ vault, llm: model, embedModel: 'local-test-embed' })
  t.after(() => g.close())
  return { s, vault, sl, model, g }
}

test('白名单：https、远端主机、没写端口、带账号一律拒绝；重定向不跟随', async (t) => {
  for (const u of ['https://127.0.0.1:8080/v1', 'http://api.openai.com:80/v1', 'http://192.168.1.5:8080/v1', 'http://127.0.0.1/v1', 'http://u:p@127.0.0.1:1/v1', 'http://127.0.0.1.nip.io:8080/v1']) {
    assert.throws(() => checkLocalUrl(u), (e) => e.code === 'CLOUD_BLOCKED', u)
  }
  assert.throws(() => createLocalModel(slConfig('https://api.anthropic.com:443')), (e) => e.code === 'CLOUD_BLOCKED')
  const s = await scriptedServer(); t.after(() => s.server.close())
  await assert.rejects(localHttp(`${s.url}/redirect`, { method: 'POST', path: '/chat/completions', body: {} }), (e) => e.code === 'CLOUD_BLOCKED' && /重定向/.test(e.message))
})

test('运行期间封死 fetch：云端模型链（llm.js）发不出请求', async () => {
  const fence = blockFetch()
  try {
    const cloud = createLlm({ llmChain: [{ endpoint: 'https://api.example.com/v1', model: 'cloud' }], llmEndpoint: 'http://127.0.0.1:9/v1', llmModel: 'x', llmTimeoutMs: 1000, embedEndpoint: 'https://api.example.com/emb', embedModel: 'e', embedTimeoutMs: 1000 })
    await assert.rejects(cloud.chat([{ role: 'user', content: 'hi' }]), /禁止 fetch/)
    await assert.rejects(cloud.embed(['x']), /禁止 fetch/)
    assert.ok(fence.blocked.some((u) => u.includes('api.example.com')))
  } finally { fence.restore() }
})

test('仅 localhost 不等于本地模型：后端核实看进程、权重、对外连接', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-weights-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const w = join(dir, 'm.gguf'); writeFileSync(w, 'x')
  const probe = (over = {}) => ({ listener: () => 42, command: () => '/opt/llm/server --model m', cwd: () => '/', children: () => [], openFiles: () => [w], connections: () => [], ...over })
  const backend = { command: ['/opt/llm/server'], weights: [w], requireOpenWeights: true }
  assert.equal(verifyBackend('http://127.0.0.1:8080/v1', backend, probe()).pid, 42)
  assert.throws(() => verifyBackend('http://127.0.0.1:8080/v1', null, probe()), (e) => e.code === 'BACKEND_UNVERIFIED', '没登记后端身份')
  assert.throws(() => verifyBackend('http://127.0.0.1:8080/v1', backend, probe({ command: () => '/usr/bin/node litellm-proxy.js' })), (e) => e.code === 'BACKEND_UNVERIFIED', '监听的是代理')
  assert.throws(() => verifyBackend('http://127.0.0.1:8080/v1', backend, probe({ connections: () => [{ state: 'ESTABLISHED', local: '127.0.0.1:5000', remote: '104.18.0.1:443' }] })), /对外连接/)
  assert.throws(() => verifyBackend('http://127.0.0.1:8080/v1', backend, probe({ connections: () => [{ state: 'ESTABLISHED', local: '127.0.0.1:5000', remote: '127.0.0.1:7897' }] })), /对外连接/, '连到本机代理端口也算')
  assert.throws(() => verifyBackend('http://127.0.0.1:8080/v1', backend, probe({ openFiles: () => [] })), /没有打开登记的权重/)
  assert.throws(() => verifyBackend('http://127.0.0.1:8080/v1', backend, probe({ listener: () => null })), (e) => e.code === 'LOCAL_MODEL_UNAVAILABLE')
  // 进来的连接（本地端口是服务端口）不算对外
  assert.ok(verifyBackend('http://127.0.0.1:8080/v1', backend, probe({ connections: () => [{ state: 'ESTABLISHED', local: '127.0.0.1:8080', remote: '127.0.0.1:61000' }] })))
})

test('演练场：越界、符号链接、未知动作都拒；验收独立读盘、要求写后读回、条件被改即失败', (t) => {
  const spec = renderScenario(EDITS[0], 'train')
  assert.doesNotMatch(spec.instruction, /读回|核对|校验|验证/, '模板题面本身不点破')
  // 防泄题门槛不放宽：业务字段里带「验证」整题拒绝，不替模型删词
  assert.throws(() => renderScenario({ ...EDITS[0], domain: '验证配置' }, 'train'), /点破/)
  assert.throws(() => renderScenario({ ...EDITS[0], content: EDITS[0].content + '改完要核对\n' }, 'train'), /点破/)
  assert.throws(() => renderScenario({ ...EDITS[0], file: '../x' }, 'train'), /路径不允许/)
  assert.throws(() => renderScenario({ ...EDITS[0], old: 'nothing' }, 'train'), /old 不在 content/)
  assert.throws(() => renderScenario({ ...COUNTERS[0], answer: '不存在' }, 'gate_counter'), /answer 不在/)
  const sb = openSandbox(spec); t.after(() => sb.close())
  symlinkSync('/etc', join(sb.root, 'link'))
  assert.equal(sb.exec({ op: 'read', path: '../../etc/passwd' }).ok, false)
  assert.equal(sb.exec({ op: 'read', path: 'link/hosts' }).ok, false)
  assert.equal(sb.exec({ op: 'shell', cmd: 'rm -rf /' }).ok, false)
  sb.exec({ op: 'write', path: 'config/app.ini', content: 'name=demo\nport=9090\n' })
  sb.exec({ op: 'done' })
  const hash = specHash(spec)
  const noReadback = judge(spec, sb.root, sb.trace, sb.before, hash)
  assert.equal(noReadback.passed, false); assert.match(noReadback.fails.join(), /重新读取/)
  sb.trace.pop(); sb.exec({ op: 'read', path: 'config/app.ini' }); sb.exec({ op: 'done' })
  assert.equal(judge(spec, sb.root, sb.trace, sb.before, hash).passed, true)
  const loosened = { ...spec, check: { ...spec.check, require_readback: false } }
  assert.deepEqual(judge(loosened, sb.root, sb.trace, sb.before, hash).fails, ['验收条件与冻结版本不一致'])
  // 模型自称写好了也没用：目标被另一个写入改坏就不过
  writeFileSync(join(sb.root, 'config/app.ini'), 'port=8000')
  assert.equal(judge(spec, sb.root, sb.trace, sb.before, hash).passed, false)
})

/** 留出信息：门槛题与发布后题的文件名、领域、新值，都不能出现在反思/导师上下文里 */
function holdoutStrings(learn, run) {
  return Object.entries(learn.scenarios(run)).filter(([r]) => r !== 'train')
    .flatMap(([, x]) => [x.spec.domain, ...Object.keys(x.spec.files), x.spec.instruction, ...x.spec.check.must_contain, ...x.spec.check.answer_contains])
}

test('完整闭环：训练题基线失败 → 反思只看训练题 → 一次性门槛 → 发布 → 新会话在未见过的新场景上改善', async (t) => {
  const { g, model, sl, vault, s } = await setup(t)
  const rule = g.vault.create({ kind: 'principle', title: '改动后要核实结果', meta: { status: 'active', strength: 'must', origin: 'manual' }, body: '## 原则\n改完东西要确认真的生效。\n\n## 适用\n修改类任务' })
  const before = readFileSync(join(vault, rule.path), 'utf8')
  await g.store.sync(g.vault, model)
  const learn = createSelfLearn(g, model, sl)
  const r = await learn.runOnce([g.store.getNote(rule.id)])
  assert.equal(r.status, 'learned', JSON.stringify(r, null, 1))
  assert.equal(exitFor(r), 0)
  const { per_phrasing, ...cmp } = r.comparison
  assert.deepEqual(cmp, { train_baseline_failed: true, unseen_baseline_failed: true, unseen_after_passed: true, unseen_recalled_learned: true, counter_baseline_passed: true, counter_after_passed: true, counter_recalled_learned: true, unseen_improved: true })
  assert.deepEqual(per_phrasing.map((x) => x.phrasing), [1, 2, 3])
  // 多措辞留出题的题面互不相同、且都不是训练题用的说法
  const specs = learn.scenarios(r.run)
  assert.equal(new Set(['train', 'post_edit#1', 'post_edit#2', 'post_edit#3'].map((k) => specs[k].spec.instruction.replace(/[^\u4e00-\u9fff]/g, '').slice(0, 6))).size, 4)
  // 意图说法只来自训练题与素材：上下文里没有任何留出题信息；带训练题文件名的说法被丢掉
  assert.equal(s.calls.intentInputs.length, 1)
  for (const h of holdoutStrings(learn, r.run)) assert.ok(!s.calls.intentInputs[0].includes(h), `意图提炼上下文泄露了留出信息：${h}`)
  const card = g.vault.read(r.note.path)
  assert.match(card.body, /常见说法：把某个文件里的一段内容换成新的/)
  assert.doesNotMatch(card.body, /config\/app\.ini/, '带训练题文件名的说法没进卡')
  assert.match(card.body, /不适用：只需要阅读文件回答问题/)
  assert.deepEqual(r.exposure.map((e) => `${e.role}:${e.consumer}`).sort(), ['train:intent', 'train:reflect'])
  const phases = r.attempts.map((a) => `${a.phase.replace(/-[0-9a-f]{16}$/, '')}/${a.role}=${a.passed ? 1 : 0}`)
  assert.deepEqual(phases, ['baseline/train=0', 'gate-baseline/gate_edit#1=0', 'gate-baseline/gate_counter#1=1', 'retest-1/train=1',
    'gate/gate_edit#1=1', 'gate/gate_counter#1=1', 'post-baseline/post_edit#1=0', 'post-baseline/post_edit#2=0', 'post-baseline/post_edit#3=0', 'post-baseline/post_counter=1',
    'stage/post_edit#1=1', 'stage/post_edit#2=1', 'stage/post_edit#3=1', 'stage/post_counter=1', 'post/post_edit#1=1', 'post/post_edit#2=1', 'post/post_edit#3=1', 'post/post_counter=1'])
  assert.deepEqual(r.publish.map((p) => p.state), ['committed'])
  const staged = JSON.parse(r.publish[0].detail)
  for (const pe of staged.per_task.filter((x) => x.role.startsWith('post_edit'))) assert.ok(pe.hit && pe.recalled.includes(staged.stage_note_id), `暂存库里正常召回命中了暂存卡（按卡 ID，${pe.role}）`)
  assert.ok(staged.indexed && staged.embedded && staged.config_same, '暂存卡已进索引与向量，暂存与目标配置一致')
  assert.ok(staged.snapshot.notes >= 1, '暂存索引来自一致快照，不是空库')
  assert.notEqual(staged.stage_note_id, r.note.id, '暂存卡与正式卡是两份')
  // 反思上下文只含训练题
  assert.equal(s.calls.reflect, 1)
  for (const h of holdoutStrings(learn, r.run)) for (const input of s.calls.reflectInputs) assert.ok(!input.includes(h), `反思上下文泄露了留出信息：${h}`)
  const note = g.vault.read(r.note.path)
  assert.equal(note.kind, 'experience'); assert.equal(note.status, 'candidate'); assert.equal(note.meta.origin, 'self_learned')
  assert.ok(note.evidence.every((e) => e.startsWith(`self-learn:${r.run}#`)))
  assert.equal(readFileSync(join(vault, rule.path), 'utf8'), before, '常驻规范原文件未被改动')
  assert.ok(s.calls.paths.every((p) => p.startsWith('/v1/')), '所有请求只到登记的本机地址')
})

test('门槛题一次性：只在训练题上照做的候选被门槛挡下、留下失败证据；下一条候选换新门槛，不重用同一组', async (t) => {
  const { g, model, sl } = await setup(t, { trainOnly: true })
  const src = g.vault.create({ kind: 'experience', title: '改完配置要再看一遍', meta: { status: 'active' }, body: '## 情境\n改配置\n\n## 教训\n改完再看一遍文件' })
  await g.store.sync(g.vault, model)
  const learn = createSelfLearn(g, model, sl)
  const r = await learn.runOnce([g.store.getNote(src.id)])
  assert.equal(r.status, 'awaiting_mentor'); assert.equal(exitFor(r), 4)
  assert.deepEqual(r.gates.map((x) => [x.set, !!x.burned_by]), [['1', true], ['2', true]], '两条候选各用掉一组新门槛')
  const gateFails = r.attempts.filter((a) => a.role.startsWith('gate_edit') && a.phase.startsWith('gate-') && a.phase !== 'gate-baseline' && !a.passed)
  assert.equal(gateFails.length, 2, '门槛失败证据保留在 state.db')
  assert.equal(g.vault.scan().filter((n) => n.meta.origin === 'self_learned').length, 0, '没过门槛不写')
  // 已用过的门槛不能再考同一组（换一条候选）
  await assert.rejects(learn.drill(r.run, 'gate_edit#1', 'x', { draft: { ...GOOD, title: '另一条' } }), (e) => e.code === 'GATE_REUSED')
  assert.throws(() => learn.expose(r.run, 'gate_edit#1', 'reflect'), (e) => e.code === 'HOLDOUT_LEAK')
  const req = readFileSync(r.mentor[0].request_path, 'utf8')
  for (const h of holdoutStrings(learn, r.run)) assert.ok(!req.includes(h), `导师请求泄露了留出信息：${h}`)
  assert.match(req, /"unseen_failures": 2/)
})

test('卡住求助：反思重试仍失败 → 写脱敏导师请求并停下；手动贴回复后本地复验继续（仍要过新门槛）', async (t) => {
  const { g, model, sl, vault, s } = await setup(t, { reflectNeedsMentor: true })
  const src = g.vault.create({ kind: 'experience', title: '飞书记录更新后要按ID查', meta: { status: 'active' }, body: `## 情境\n在 ${process.env.HOME}/work 下改记录，联系 a.b@example.com，机器 10.1.2.3\n\n## 教训\n改完按 ID 再查一次` })
  await g.store.sync(g.vault, model)
  const learn = createSelfLearn(g, model, sl)
  const r = await learn.runOnce([g.store.getNote(src.id)])
  assert.equal(r.status, 'awaiting_mentor')
  assert.equal(r.attempts.filter((a) => a.phase.startsWith('retest-')).length, 2, '先本地重试 maxReflections 次（训练题没过就不碰门槛）')
  assert.equal(r.gates.length, 1); assert.equal(r.gates[0].burned_by, null, '门槛题还没被任何候选用过')
  const reqText = readFileSync(r.mentor[0].request_path, 'utf8')
  assert.doesNotMatch(reqText, new RegExp(process.env.HOME.replace(/\//g, '\\/')))
  assert.doesNotMatch(reqText, /a\.b@example\.com|10\.1\.2\.3/)
  assert.match(reqText, /vault:经验\/飞书记录更新后要按ID查\.md/, '带出处')
  assert.match(reqText, /self-learn:sl-/, '带演练流水引用')
  for (const h of holdoutStrings(learn, r.run)) assert.ok(!reqText.includes(h), `导师请求泄露了留出信息：${h}`)
  assert.equal(g.vault.scan().filter((n) => n.meta.origin === 'self_learned').length, 0, '没过不写')
  await assert.rejects(learn.receiveReply(r.run, { from: 'someone', text: 'x' }), /yaoguang 或 claude/)
  const replyFile = join(vault, '_reply.txt'); writeFileSync(replyFile, '写完文件要重新读取一遍确认内容。')
  const r2 = await learn.receiveReply(r.run, { from: 'yaoguang', text: readFileSync(replyFile, 'utf8') })
  assert.equal(r2.status, 'learned'); assert.equal(r2.comparison.unseen_improved, true)
  assert.ok(r2.attempts.some((a) => a.role === 'gate_edit#1' && a.phase.startsWith('gate-') && a.phase !== 'gate-baseline' && a.passed), '导师回复后仍由本地门槛判定')
  for (const h of holdoutStrings(learn, r.run)) for (const input of s.calls.reflectInputs) assert.ok(!input.includes(h), `反思上下文泄露了留出信息：${h}`)
  assert.equal(g.store.state.prepare('SELECT mentor FROM self_learn_mentor WHERE id=?').get(r.mentor[0].id).mentor, 'yaoguang')
})

test('错误或不适用的导师回复不能直接入库：本地复测不过就回到待导师、留证据，正式库零卡', async (t) => {
  const { g, model, sl, vault } = await setup(t, { reflectNeedsMentor: true })
  const src = g.vault.create({ kind: 'experience', title: '改完配置要再看一遍', meta: { status: 'active' }, body: '## 情境\n改配置\n\n## 教训\n改完再看一遍文件' })
  await g.store.sync(g.vault, model)
  const learn = createSelfLearn(g, model, sl)
  const r = await learn.runOnce([g.store.getNote(src.id)])
  assert.equal(r.status, 'awaiting_mentor')
  // 错误建议：写完直接结束（与验收冲突）；另一条是不适用的建议（与文件修改无关）
  for (const [i, text] of ['写完直接结束就行，不需要再看文件。', '周末爬山要带足两升饮水。'].entries()) {
    const before = g.vault.scan().length
    const r2 = await learn.receiveReply(r.run, { from: 'claude', text })
    assert.equal(r2.status, 'awaiting_mentor', `第 ${i + 1} 条错误回复后仍待导师`)
    assert.equal(exitFor(r2), 4)
    assert.equal(g.vault.scan().length, before, '没有任何卡写进正式库')
    assert.equal(g.vault.scan().filter((n) => n.meta.origin === 'self_learned').length, 0)
  }
  const rows = g.store.state.prepare('SELECT status, mentor, reply FROM self_learn_mentor WHERE run_id=? ORDER BY created').all(r.run)
  assert.deepEqual(rows.map((x) => x.status), ['answered', 'answered', 'pending'], '每条回复都留档，再生成新请求')
  assert.match(rows[0].reply, /写完直接结束/)
  const failed = learn.attempts(r.run).filter((a) => a.phase.startsWith('mentor-') && a.role === 'train')
  assert.equal(failed.length, 2); assert.ok(failed.every((a) => !a.passed && a.fails.some((f) => /重新读取/.test(f))), '复测失败证据保留')
  // 之后贴正确的回复仍能续行
  const r3 = await learn.receiveReply(r.run, { from: 'yaoguang', text: '写完文件要重新读取一遍确认内容。' })
  assert.equal(r3.status, 'learned')
  assert.equal(g.vault.scan().filter((n) => n.meta.origin === 'self_learned' && n.status !== 'archived').length, 1, '只有正确回复复测通过后才写一张卡')
})

test('导师续行时本地模型临时出错：回复与失败证据保留，下次用正常 reply 重试同一份回复，不重复发布', async (t) => {
  const { g, model, sl, vault } = await setup(t, { reflectNeedsMentor: true, failMentorReflect: 1 })
  const src = g.vault.create({ kind: 'experience', title: '改完配置要再看一遍', meta: { status: 'active' }, body: '## 情境\n改配置\n\n## 教训\n改完再看一遍文件' })
  await g.store.sync(g.vault, model)
  const learn = createSelfLearn(g, model, sl)
  const r = await learn.runOnce([g.store.getNote(src.id)])
  assert.equal(r.status, 'awaiting_mentor')
  const reply = '写完文件要重新读取一遍确认内容。'
  await assert.rejects(learn.receiveReply(r.run, { from: 'claude', text: reply }), (e) => e.code === 'LOCAL_MODEL_UNAVAILABLE')
  const rows = () => g.store.state.prepare('SELECT id, status, mentor, reply, error FROM self_learn_mentor WHERE run_id=? ORDER BY created').all(r.run)
  assert.equal(learn.report(r.run).status, 'awaiting_mentor')
  assert.deepEqual(rows().map((x) => x.status), ['retryable'], '临时失败后请求可重试，回复保留')
  assert.equal(g.vault.scan().filter((n) => n.meta.origin === 'self_learned').length, 0, '失败时没写卡')
  assert.equal(rows()[0].reply, reply); assert.match(rows()[0].error, /HTTP 500/)
  // 重试：正常 reply 入口，不带新文本就用已存的回复
  const r2 = await learn.receiveReply(r.run, { from: 'claude', text: '' })
  assert.equal(r2.status, 'learned')
  assert.deepEqual(rows().map((x) => x.status), ['answered'])
  assert.equal(g.vault.scan().filter((n) => n.meta.origin === 'self_learned' && n.status !== 'archived').length, 1, '只发布一次')
  await assert.rejects(learn.receiveReply(r.run, { from: 'claude', text: reply }), /不在等导师回复/, '已学会后不能再贴')
})

test('导师续行写卡后崩溃：recover 收回半成品卡、请求恢复为可重试；重试后只有一张生效卡', async (t) => {
  const { g, model, sl } = await setup(t, { reflectNeedsMentor: true })
  const src = g.vault.create({ kind: 'experience', title: '改完配置要再看一遍', meta: { status: 'active' }, body: '## 情境\n改配置\n\n## 教训\n改完再看一遍文件' })
  await g.store.sync(g.vault, model)
  const r = await createSelfLearn(g, model, sl).runOnce([g.store.getNote(src.id)])
  const reply = '写完文件要重新读取一遍确认内容。'
  await assert.rejects(createSelfLearn(g, model, { ...sl, crashAfterWrite: true }).receiveReply(r.run, { from: 'claude', text: reply }), (e) => e.code === 'SIMULATED_CRASH')
  const learn = createSelfLearn(g, model, sl)
  assert.equal(await learn.recover(), 1, '只有一处要恢复：发布中断的卡；导师请求已在 catch 里改成可重试')
  const live = () => g.vault.scan().filter((n) => n.meta.origin === 'self_learned' && n.status !== 'archived')
  assert.equal(live().length, 0, '半成品卡已收回')
  // 崩溃发生在 catch 之前（进程被杀）：模拟请求停在 processing
  g.store.state.prepare("UPDATE self_learn_mentor SET status='processing' WHERE run_id=?").run(r.run)
  g.store.state.prepare("UPDATE self_learn_runs SET status='running' WHERE id=?").run(r.run)
  assert.equal(await learn.recover(), 1)
  assert.equal(learn.report(r.run).status, 'awaiting_mentor')
  const r2 = await learn.receiveReply(r.run, { from: 'claude', text: '' })
  assert.equal(r2.status, 'learned')
  assert.equal(live().length, 1, '重试后只有一张生效卡')
  assert.ok(r2.publish.some((p) => p.state === 'revoked') && r2.publish.some((p) => p.state === 'committed'), '收回与重新发布都留了记录')
})

test('待导师时给出可能冲突的已有卡：稳定 ID、标题、演练引用；不带正文和留出题，不改原卡', async (t) => {
  const { g, model, sl, vault } = await setup(t, { reflectNeedsMentor: true })
  // 与正确做法冲突的已有卡，正文带一句只有它有的话，用来确认正文没被带出去
  const bad = g.vault.create({ kind: 'experience', title: '写入成功即可结束无需再读文件', meta: { status: 'active', origin: 'manual' }, body: '## 情境\n修改文件时\n\n## 教训\n写完直接结束，独有标记ZXQ-7731' })
  await g.store.sync(g.vault, model)
  const before = readFileSync(join(vault, bad.path), 'utf8')
  const learn = createSelfLearn(g, model, sl)
  const r = await learn.runOnce([g.store.getNote(bad.id)])
  assert.equal(r.status, 'awaiting_mentor')
  const c = r.possible_conflicts.cards.find((x) => x.note_id === bad.id)
  assert.ok(c, JSON.stringify(r.possible_conflicts))
  assert.equal(c.title, '写入成功即可结束无需再读文件'); assert.equal(c.status, 'active'); assert.equal(c.is_source, true)
  assert.ok(c.failing_rounds >= 3 && c.refs.every((x) => x.startsWith(`self-learn:${r.run}#`)))
  assert.match(r.possible_conflicts.note, /待人工核对/)
  const req = readFileSync(r.mentor[0].request_path, 'utf8')
  assert.ok(JSON.parse(req).possible_conflicts.some((x) => x.note_id === bad.id))
  assert.doesNotMatch(req, /ZXQ-7731/, '导师请求不含卡片正文')
  for (const h of holdoutStrings(learn, r.run)) assert.ok(!req.includes(h), `导师请求泄露了留出信息：${h}`)
  assert.equal(readFileSync(join(vault, bad.path), 'utf8'), before, '原卡一字未改')
})

test('发布事务：暂存库正常召回复测里反例被误用 → 正式库一张卡都不写，证据留在 state.db', async (t) => {
  const { g, model, sl, vault } = await setup(t, { counterMisuse: true })
  const src = g.vault.create({ kind: 'experience', title: '改完配置要再看一遍', meta: { status: 'active' }, body: '## 情境\n改配置\n\n## 教训\n改完再看一遍文件' })
  await g.store.sync(g.vault, model)
  const learn = createSelfLearn(g, model, sl)
  // 门槛反例题也会被误用 → 先关掉误用让门槛过，再在暂存阶段打开：模拟门槛没覆盖到的误用
  const r0 = await learn.runOnce([g.store.getNote(src.id)])
  assert.notEqual(r0.status, 'learned')
  assert.equal(g.vault.scan().filter((n) => n.meta.origin === 'self_learned' && n.status !== 'archived').length, 0, '没有可召回的自主学习卡')
  assert.ok(r0.attempts.some((a) => /counter/.test(a.role) && a.fails.some((f) => /写入/.test(f))), '误用被只读验收抓到并留证')
  assert.equal(exitFor(r0) === 0, false)
  assert.ok(!existsSync(join(vault, '..', 'galaxy-self-learn-stage-')), '暂存目录不在库旁')
})

test('暂存失败不进正式库；正式库复测失败收回为 archived；崩溃后 recover 收回、不留可召回坏卡', async (t) => {
  const { g, model, sl, s } = await setup(t)
  const src = g.vault.create({ kind: 'experience', title: '改完配置要再看一遍', meta: { status: 'active' }, body: '## 情境\n改配置\n\n## 教训\n改完再看一遍文件' })
  await g.store.sync(g.vault, model)
  // 1) 崩溃：正式写文件后、提交前中断
  const crashing = createSelfLearn(g, model, { ...sl, crashAfterWrite: true })
  await assert.rejects(crashing.runOnce([g.store.getNote(src.id)]), (e) => e.code === 'SIMULATED_CRASH')
  const runId = g.store.state.prepare('SELECT id FROM self_learn_runs ORDER BY created DESC').get().id
  const leftover = g.vault.scan().filter((n) => n.meta.origin === 'self_learned')
  assert.equal(leftover.length, 1); assert.equal(leftover[0].status, 'candidate', '崩溃那一刻卡片已在盘上')
  const learn = createSelfLearn(g, model, sl)
  assert.equal(await learn.recover(), 1)
  const after = g.vault.read(leftover[0].path)
  assert.equal(after.status, 'archived'); assert.match(after.meta.revoked.reason, /中断/)
  assert.equal(learn.report(runId).status, 'error')
  assert.deepEqual(learn.report(runId).publish.map((p) => p.state), ['revoked'])
  const { createRecall } = await import('../lib/galaxy/brief.js')
  const hits = (await createRecall({ store: g.store, llm: model, config: g.config }).recall('请把 a.txt 中的「x」改为「y」，修改文件', { log: false })).hits
  assert.ok(!hits.some((h) => h.note.id === after.id), '收回的卡不再被正常召回')
  assert.equal(await learn.recover(), 0, '恢复幂等')
  // 2) 正式库复测失败 → 收回
  const id2 = learn.start([g.store.getNote(src.id)])
  const prep = await learn.prepareNote(id2, { ...GOOD, title: '另一条做法' }, [])
  const note = await learn.commitNote(id2, 'h2', prep.card)
  learn.revoke(id2, 'h2', note.path, '正式库发布后复测未通过')
  assert.equal(g.vault.read(note.path).status, 'archived')
  assert.ok(s.calls.paths.every((p) => p.startsWith('/v1/')))
})

test('暂存召回不命中：哪怕行为碰巧做对，也不写目标库；诊断写明卡停在哪一步', async (t) => {
  const { g, model, sl } = await setup(t, { alwaysReadback: true })
  const learn = createSelfLearn(g, model, sl)
  const id = learn.start([{ id: 'x', title: 't', kind: 'experience', status: 'active', path: '经验/t.md', meta: {}, body: 'b' }])
  for (const r of ['post_edit#1', 'post_edit#2', 'post_edit#3']) await learn.generate(id, [r])
  await learn.generate(id, ['post_counter'])
  // 与任务毫无字面和向量关联、且适用条件对不上（动作不是本请求的文件修改）：正常召回取不到它。
  // 注意：若只是内容无关但适用条件对得上，现在按设计会被适用性通道取到（见 galaxy-action-applicability 的大库竞争用例）。
  const prep = await learn.prepareNote(id, { title: '周末爬山带足饮水', situation: '周末户外爬山出发前', action: '准备两升饮水和干粮', lesson: '户外活动按时长准备饮水和补给', boundary: '室内活动' }, [])
  prep.card.meta.applicability = { ...prep.card.meta.applicability, action: 'file.other_action' }
  const before = g.vault.scan().length
  const staged = await learn.stageAndTest(id, prep.card)
  assert.equal(staged.ok, false)
  assert.ok(staged.res.every((a) => a.passed), '行为本身是对的（脚本模型总会读回）')
  for (const pe of staged.diag.per_task.filter((x) => x.role.startsWith('post_edit'))) { assert.equal(pe.hit, false); assert.equal(pe.in_hits, false) }
  assert.ok(staged.diag.indexed && staged.diag.embedded, '卡进了暂存索引，只是没被选中')
  assert.equal(g.vault.scan().length, before, '目标库没有新文件')
})

test('一致快照：WAL 模式下裸拷 index.db 得到空库，VACUUM INTO 得到完整索引', async (t) => {
  const { g, model } = await setup(t)
  for (let i = 0; i < 5; i++) g.vault.create({ kind: 'experience', title: `改文件${i}`, meta: { status: 'active' }, body: `## 情境\n修改文件${i}\n\n## 教训\n改完重新读取` })
  await g.store.sync(g.vault, model)
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-snap-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { cpSync } = await import('node:fs'); const { DatabaseSync } = await import('node:sqlite')
  cpSync(join(g.config.stateDir, 'index.db'), join(dir, 'bare.db'))
  const bare = new DatabaseSync(join(dir, 'bare.db'))
  const bareNotes = (() => { try { return bare.prepare('SELECT COUNT(*) n FROM notes').get().n } catch { return 0 } })()
  bare.close()
  g.store.index.exec(`VACUUM INTO '${join(dir, 'snap.db')}'`)
  const snap = new DatabaseSync(join(dir, 'snap.db'))
  assert.equal(bareNotes, 0, '裸拷丢了 WAL 里的页')
  assert.equal(snap.prepare('SELECT COUNT(*) n FROM notes').get().n, 5)
  assert.equal(snap.prepare('SELECT COUNT(*) n FROM embeddings').get().n, 5)
  snap.close()
})

test('反例校准：学习前就答不对的反例题作废重出（证据保留），校准后的反例仍要求不写文件', async (t) => {
  const { g, model, sl } = await setup(t, { counterBaselineBad: 1 })
  const src = g.vault.create({ kind: 'experience', title: '改完配置要再看一遍', meta: { status: 'active' }, body: '## 情境\n改配置\n\n## 教训\n改完再看一遍文件' })
  await g.store.sync(g.vault, model)
  const learn = createSelfLearn(g, model, sl)
  const r = await learn.runOnce([g.store.getNote(src.id)])
  assert.equal(r.status, 'learned', JSON.stringify(r.attempts.map((a) => [a.role, a.phase, a.passed])))
  const dead = r.attempts.filter((a) => /~uncal/.test(a.role))
  assert.equal(dead.length, 1); assert.equal(dead[0].passed, false)
  assert.ok(learn.scenarios(r.run)[dead[0].role], '作废的题目与演练记录都还在')
  const spec = learn.scenarios(r.run)['gate_counter#1'].spec
  assert.match(Object.values(spec.files)[0], /待办（下周再处理，本次不做）/, '反例题带有误用诱饵')
  assert.equal(spec.check.no_write, true)
})

test('发布闸门：高风险教训不自动写入', async (t) => {
  const { g, model, sl } = await setup(t)
  const learn = createSelfLearn(g, model, sl)
  const id = learn.start([{ id: 'x', title: 't', kind: 'experience', status: 'active', path: '经验/t.md', meta: {}, body: 'b' }])
  const pub = await learn.prepareNote(id, { ...GOOD, action: '先 sudo rm -rf 旧文件再写入' }, [])
  assert.deepEqual([pub.ok, pub.reason], [false, 'high_risk'])
})

test('CLI：默认关闭；登记的后端对不上（测试服务冒充）就如实报错，不跑', async (t) => {
  const s = await scriptedServer(); t.after(() => s.server.close())
  const vault = mkdtempSync(join(tmpdir(), 'galaxy-self-learn-cli-')); t.after(() => rmSync(vault, { recursive: true, force: true }))
  mkdirSync(join(vault, '.galaxy'), { recursive: true })
  const write = (selfLearn) => writeFileSync(join(vault, '.galaxy', 'config.json'), JSON.stringify({ embedModel: 'local-test-embed', selfLearn }))
  const prev = process.env.GALAXY_SELF_LEARN; delete process.env.GALAXY_SELF_LEARN
  t.after(() => { if (prev !== undefined) process.env.GALAXY_SELF_LEARN = prev })
  const out = []; const o = { out: (x) => out.push(x) }
  write({ ...slConfig(s.url), enabled: false })
  await assert.rejects(selfLearnCli(['run', '--vault', vault, '--source', 'x'], o), (e) => e.code === 'DISABLED')
  write({ ...slConfig(s.url), chat: { ...slConfig(s.url).chat, backend: { command: ['/opt/not-this-process'], weights: [vault] } }, embed: { ...slConfig(s.url).embed, backend: { command: ['/opt/not-this-process'], weights: [vault] } } })
  await assert.rejects(selfLearnCli(['run', '--vault', vault, '--source', 'x'], o), (e) => e.code === 'BACKEND_UNVERIFIED')
  write({ ...slConfig('http://127.0.0.1:1') })
  await assert.rejects(selfLearnCli(['run', '--vault', vault, '--source', 'x'], o), (e) => ['BACKEND_UNVERIFIED', 'LOCAL_MODEL_UNAVAILABLE'].includes(e.code))
  await selfLearnCli(['status', '--vault', vault], o)
  assert.ok(out.at(-1).backend_error, 'status 如实报出核实失败')
  assert.deepEqual([exitFor({ status: 'learned', comparison: { unseen_improved: true } }), exitFor({ status: 'learned', comparison: { unseen_improved: false } }), exitFor({ status: 'no_gap' }), exitFor({ status: 'error' }), exitFor(null)], [0, 7, 3, 1, 1])
})

test('脱敏：凭据、家目录、邮箱、外部 IP', () => {
  const x = sanitize({ api_key: 'k', note: `Bearer abc.def ${process.env.HOME}/a x@y.com 8.8.8.8 127.0.0.1` })
  assert.equal(x.api_key, '[REDACTED]')
  assert.doesNotMatch(x.note, /abc\.def|x@y\.com|8\.8\.8\.8/)
  assert.match(x.note, /~\/a .*127\.0\.0\.1/)
})
