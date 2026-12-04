#!/usr/bin/env node
/**
 * 星河大脑命令行。
 *   galaxy init [--name 名字]       建 vault 目录与说明，并让使用者给大脑起名字
 *   galaxy name [名字]              查看或修改大脑的名字
 *   galaxy connect [app…] [--yes]   逐个询问后，把大脑接进 Claude Code / Codex 等智能体
 *   galaxy sync                     让索引追上 vault（你在 Obsidian 里改完后跑它；hook 也会自动跑）
 *   galaxy distill [--source all|loop,claude,inbox,notes,brain] [--session ID] [--limit N] [--force]
 *   galaxy cycle                    定时任务：提炼所有来源 + 巩固
 *   galaxy log --channel voice --role user "内容"   智能体把一句原话记进原始层
 *   galaxy list                     所有笔记及其分量（JSON）
 *   galaxy doctor                   整套系统体检：大脑、模型、向量，以及 config.json 里登记的附属进程
 *   galaxy import-legacy           把旧库里用户亲口说的长期偏好/约束/决定搬进 vault
 *   galaxy consolidate             回写计数、升降级、归纳原则、遗忘
 *   galaxy norms [--audience agent|voice] [--project P] [--chars N] [--json]   编译常驻规范（每次会话整段加载的做事规矩）
 *   galaxy norms --classify        给还没标受众的生效原则补标（agent/voice/product/task）
 *   galaxy recall "问题" [--project P] [--json]
 *   galaxy brief  "问题" [--project P] [--plain --k 3 --chars 400 --session ID]
 *   galaxy ontology                把实体类型归并成规范类型，写入 _本体/类型.md（可手改）
 *   galaxy eval [--answer] [--verbose]   跑金标集：注入命中率 / 注入字数 /（可选）回答命中率
 *   galaxy mcp [--read-only]       MCP stdio 服务（可仅开放经验和出处查询）
 *   galaxy workflow-register       从 stdin 的 JSON 登记已验证的成熟流程
 *   galaxy hook prompt|session-end Claude Code hooks
 *   galaxy receive --machine 名 --session ID   收下另一台电脑的会话原文（stdin），存入原始层并提炼
 *   galaxy install-claude          把 MCP 与 hooks 装进 Claude Code
 *   galaxy status
 *   galaxy knowledge-state          从 stdin JSON 显式变更知识状态并留痕
 *   galaxy evo <register|submit|triage|run|propose|decide|pr|merged|learn|abandon|tick|replay|status>   软件进化闭环
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, openGalaxy } from '../lib/galaxy/index.js'
import { appendInbox, listAllConversations } from '../lib/galaxy/l0.js'

const argv = process.argv.slice(2)
const cmd = argv[0]
const flag = (name, fallback = null) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) }
const positional = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && !(all[i - 1]?.startsWith('--') && !['--json', '--force', '--verbose', '--answer', '--no-legacy', '--plain'].includes(all[i - 1])))

/** 在终端里问一句话；非终端（管道、hook、定时任务）直接返回空串，绝不阻塞。 */
async function askLine(question) {
  if (!process.stdin.isTTY) return ''
  const { createInterface } = await import('node:readline/promises')
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  try { return await rl.question(question) } finally { rl.close() }
}

const COMMANDS = {
  /**
   * 初始化 vault，并让使用者给大脑起名字（程序不预设名字）。
   *   galaxy init [--name 名字]   不给 --name 且在终端里运行时会询问；已命名的不再问。
   */
  async init(g) {
    const { writeSeedFiles } = await import('../lib/galaxy/seed.js')
    const { readPersona, writePersona } = await import('../lib/galaxy/persona.js')
    const written = writeSeedFiles(g)
    let persona = readPersona(g.config)
    const given = typeof flag('name') === 'string' ? flag('name') : null
    if (given) persona = writePersona(g.config, given)
    else if (!persona && process.stdin.isTTY) {
      const name = (await askLine('给你的大脑起个名字（直接回车跳过，以后用 galaxy name <名字> 再起）：')).trim()
      if (name) persona = writePersona(g.config, name)
    }
    console.log(JSON.stringify({ vault: g.config.vault, written, name: persona?.name || null }, null, 2))
    if (!persona) console.error('还没命名：运行 galaxy name <名字> 给大脑起名字。')
  },
  /** 查看或修改大脑的名字：galaxy name [新名字] */
  async name(g) {
    const { readPersona, writePersona } = await import('../lib/galaxy/persona.js')
    const next = positional[0]
    const persona = next ? writePersona(g.config, next) : readPersona(g.config)
    console.log(JSON.stringify({ name: persona?.name || null, named_at: persona?.named_at || null }, null, 2))
    if (!persona) console.error('还没命名：运行 galaxy name <名字>。')
  },
  async sync(g) { console.log(JSON.stringify(await g.store.sync(g.vault, g.llm), null, 2)) },
  async distill(g) {
    const source = flag('source', 'all'); const session = flag('session')
    let convs = listAllConversations(g.config, source === 'all' ? null : String(source).split(','))
    if (session) convs = convs.filter((c) => c.key.includes(session))
    const totals = await g.distiller.run(convs, {
      force: !!flag('force') || !!session, limit: Number(flag('limit', Infinity)),
      onProgress: (p) => {
        console.error(`· ${p.key.slice(0, 44)}  新建 ${p.created}  并入 ${p.merged}  丢弃 ${p.dropped}  反馈 ${p.feedback}`)
        if (flag('verbose')) for (const d of p.dropped_detail) console.error(`    ✗ [${d.kind}] ${d.title} —— ${d.reason}`)
      },
    })
    console.log(JSON.stringify(totals, null, 2))
  },
  /** 定时任务用：提炼所有来源的新内容，有变化就巩固一次。 */
  async cycle(g) {
    const totals = await g.distiller.run(listAllConversations(g.config))
    let consolidated = null
    if (!totals.busy && (totals.created || totals.merged || totals.feedback || totals.cited)) {
      const { createConsolidator } = await import('../lib/galaxy/consolidate.js')
      consolidated = await createConsolidator(g).run()
    }
    let norms = null
    if (!totals.busy) {
      try { const { createNorms } = await import('../lib/galaxy/norms.js'); await g.store.sync(g.vault, null); norms = await createNorms(g).classify() } catch (e) { norms = { error: e.message } }
    }
    let evo = null
    try { const { openEvo } = await import('../lib/galaxy/evo.js'); evo = await openEvo(g).tick() } catch (e) { evo = { error: e.message } }
    console.log(JSON.stringify({ at: new Date().toISOString(), ...totals, consolidated, norms, evo }))
  },
  /**
   * 软件进化闭环（docs/evo.md）。
   *   galaxy evo register <仓库目录>
   *   galaxy evo register-external <software> --executor <窗口 app 名>   由外部执行器（如看板）修复的软件
   *   galaxy evo submit <software> --feedback "…" [--kind code|business|flow] [--source user|runtime] [--context '{json}'] [--regression-of ID]
   *   galaxy evo triage <id> [--kind K]        不给 kind 时让模型分类
   *   galaxy evo run <id>                      code 类：在隔离 worktree 里让 Bot 改，确定性验收
   *   galaxy evo propose <id>                  business/flow 类：生成提案
   *   galaxy evo decide <id> accept|reject [--note "…"]
   *   galaxy evo pr <id> [--remote origin]     人显式推送分支并建 PR（不合并）
   *   galaxy evo merged <id> [--commit SHA]    判定是否已合并；squash 合并时指明基线分支上的提交
   *   galaxy evo learn <id> [--force]          沉淀经验卡与回放用例（force 跳过观察期）
   *   galaxy evo abandon <id> [--note "…"]
   *   galaxy evo tick                          检查合并、到期沉淀（cycle 也会跑）
   *   galaxy evo replay [--software S]         回放历史问题，输出解决率
   *   galaxy evo status [id] [--software S] [--status S]
   */
  async evo(g) {
    const { openEvo } = await import('../lib/galaxy/evo.js')
    const evo = openEvo(g)
    const [sub, a, b] = positional
    const opt = (name) => { const v = flag(name); return typeof v === 'string' ? v : undefined }
    const need = (v, what) => { if (!v) throw new Error(`缺少${what}`); return v }
    const out = (v) => console.log(JSON.stringify(v, null, 2))
    const actions = {
      register: () => evo.register(need(a, '仓库目录')),
      'register-external': () => evo.registerExternal({ software: need(a, ' software'), executor: need(opt('executor'), ' --executor') }),
      submit: () => evo.submit({ software: need(a, ' software'), feedback: need(opt('feedback'), ' --feedback'), kind: opt('kind'), source: opt('source') || 'user', context: opt('context') ? JSON.parse(opt('context')) : {}, regression_of: opt('regression-of') }),
      triage: () => evo.triage(need(a, '请求 id'), { kind: opt('kind') }),
      run: () => evo.run(need(a, '请求 id')),
      propose: () => evo.propose(need(a, '请求 id')),
      decide: () => evo.decide(need(a, '请求 id'), need(b, ' accept|reject'), { note: opt('note') || '' }),
      pr: () => evo.pr(need(a, '请求 id'), { remote: opt('remote') || 'origin' }),
      merged: () => evo.checkMerged(need(a, '请求 id'), { commit: opt('commit') }),
      learn: () => evo.learn(need(a, '请求 id'), { force: !!flag('force'), actor: 'human' }),
      abandon: () => evo.abandon(need(a, '请求 id'), { note: opt('note') || '' }),
      tick: () => evo.tick(),
      replay: () => evo.replay({ software: opt('software') }),
      status: () => (a ? evo.show(a) : { software: evo.listSoftware(), requests: evo.list({ software: opt('software'), status: opt('status') }) }),
    }
    if (!actions[sub]) throw new Error(`用法：galaxy evo <${Object.keys(actions).join('|')}> …`)
    out(await actions[sub]())
  },
  /** 追加一条原话到原始层：galaxy log --channel voice --role user|assistant|note [--conversation ID] "内容" */
  async log(g) {
    const ref = appendInbox(g.config.inboxDir, { channel: flag('channel'), role: flag('role', 'user'), conversation: flag('conversation', '') === true ? '' : flag('conversation', ''), content: positional.join(' ') })
    console.log(JSON.stringify({ ok: true, ref }))
  },
  /** 列出知识库里的笔记及其"分量"（给自定义助手的注意力/沉底清单用）。 */
  async list(g) {
    await g.store.sync(g.vault, null)
    const usage = g.store.usageCounts()
    const rows = g.store.allNotes("status IN ('candidate','active') AND kind<>'entity'").map((n) => {
      const u = usage.get(n.id) || { cited: 0, confirmed: 0, contradicted: 0 }
      const standing = (n.status === 'active' ? 1 : 0.6) * (0.5 + 0.5 * n.confidence) * (1 + 0.08 * Math.min(10, u.cited + 2 * u.confirmed)) / (1 + 0.5 * u.contradicted)
      const s = n.sections
      return { id: n.id, title: n.title, kind: n.kind, status: n.status, confidence: n.confidence, standing: Number(standing.toFixed(3)), uses: u.cited, confirmed: u.confirmed, contradicted: u.contradicted, created: n.meta.created || '', text: (s['教训'] || s['原则'] || s['决定'] || s._lead || n.title).replace(/\s+/g, ' ').slice(0, 200) }
    }).sort((a, b) => a.standing - b.standing)
    console.log(JSON.stringify(rows))
  },
  async doctor(g) {
    const { doctor } = await import('../lib/galaxy/doctor.js')
    const rows = await doctor(g)
    for (const r of rows) console.log(`${r.ok ? '✓' : r.required ? '✗' : '–'} ${r.name.padEnd(14, '　')} ${r.detail}`)
    if (rows.some((r) => !r.ok && r.required)) process.exitCode = 1
  },
  async 'import-legacy'(g) {
    const { importLegacy } = await import('../lib/galaxy/legacy.js')
    const r = importLegacy(g); await g.store.sync(g.vault, g.llm)
    console.log(JSON.stringify(r, null, 2))
  },
  async consolidate(g) {
    const { createConsolidator } = await import('../lib/galaxy/consolidate.js')
    console.log(JSON.stringify(await createConsolidator(g).run(), null, 2))
  },
  async onboard(g) {
    const { onboard } = await import('../lib/galaxy/onboard.js')
    await g.store.sync(g.vault, null)
    const { autoConnectAllowed, installCodex } = await import('../lib/galaxy/connect.js')
    const { installClaude } = await import('../lib/galaxy/install.js')
    const bin = fileURLToPath(import.meta.url)
    // 只有使用者在 vault 配置里写了 autoConnect: true，onboard 才会不问就接 hook；否则只报告"未接"。
    const install = autoConnectAllowed(g.config) ? async () => installClaude(g, bin) : null
    const r = await onboard({
      store: g.store, config: g.config, days: Number(flag('days', 3)), limit: Number(flag('limit', 20)),
      apply: !!flag('apply'), install,
    })
    for (const h of r.hosts) console.log(`${h.reachable ? '✓' : '✗'} ${h.title.padEnd(10, ' ')} ssh ${h.alias}  ${h.apply === false ? '' : `新入库 ${h.saved} 场${h.skipped ? `（跳过 ${h.skipped}）` : ''}`}${h.error ? ` ${h.error}` : ''}`.replace(/\s+$/, ''))
    for (const l of r.local) console.log(`${l.ok ? '✓' : '✗'} ${l.name}：${l.detail}`)
    console.log(`\n${r.note}${r.apply ? '' : '\n（dry-run：加 --apply 才真的探活、采集和修复）'}`)
    if (r.apply && r.saved) {
      const { listAllConversations } = await import('../lib/galaxy/l0.js')
      console.log(JSON.stringify({ distill: await g.distiller.run(listAllConversations(g.config, ['claude'])) }))
    }
  },
  async collect(g) {
    const { collectHost } = await import('../lib/galaxy/collect.js')
    const alias = positional[0]
    const r = await collectHost({
      alias, ...(flag('machine') ? { machine: String(flag('machine')) } : {}),
      destDir: g.config.remoteSessionsDir,
      days: Number(flag('days', 3)), limit: Number(flag('limit', 5)), apply: !!flag('apply'),
    })
    console.log(JSON.stringify(r, null, 2))
    if (!r.apply) { console.error('（dry-run：加 --apply 才落盘并提炼）'); return }
    if (r.saved.length && !flag('no-distill')) {
      const { listAllConversations } = await import('../lib/galaxy/l0.js')
      console.log(JSON.stringify({ distill: await g.distiller.run(listAllConversations(g.config, ['claude'])) }, null, 2))
    }
  },
  async asset(g) {
    await g.store.sync(g.vault, null)
    const { resolveAsset, render } = await import('../lib/galaxy/assets.js')
    const r = resolveAsset({ store: g.store, name: positional.join(' '), connect: !!flag('connect') })
    if (r.probePromise) r.probe = await r.probePromise
    delete r.probePromise
    if (flag('json')) return console.log(JSON.stringify(r, null, 2))
    console.log(render(r))
    if (!r.matches.length) process.exitCode = 1
  },
  async recall(g) {
    await g.store.sync(g.vault, null)
    const r = await g.recall.recall(positional.join(' '), { project: flag('project', process.cwd()), environment: flag('environment', ''), scene: flag('scene', ''), k: Number(flag('k', 6)), log: false })
    if (flag('json')) return console.log(JSON.stringify({ meta: r.meta, hits: r.hits.map((h) => ({ id: h.note.id, title: h.note.title, kind: h.note.kind, status: h.note.status, score: +h.score.toFixed(4), sim: +h.sim.toFixed(3), coverage: +h.coverage.toFixed(2), via: h.via, selection: h.selection })), hard: r.hard.map((n) => n.title) }, null, 2))
    for (const h of r.hits) console.log(`${h.score.toFixed(4)}  sim=${h.sim.toFixed(2)} cov=${h.coverage.toFixed(2)}  [${h.note.kind}/${h.note.status}] ${h.note.title}`)
    if (r.hard.length) console.log(`硬规则：${r.hard.map((n) => n.title).join('、')}`)
    if (r.meta.vector_error) console.error(`（向量不可用：${r.meta.vector_error}）`)
  },
  async brief(g) {
    await g.store.sync(g.vault, null)
    const session = flag('session', ''); const chars = Number(flag('chars', 0))
    const r = await g.recall.brief(positional.join(' '), {
      project: flag('project', process.cwd()), environment: flag('environment', ''), scene: flag('scene', ''), k: Number(flag('k', 6)), plain: !!flag('plain'),
      session: session === true ? '' : session, log: !!session && session !== true, ...(chars ? { maxChars: chars } : {}),
    })
    // --plain 给程序调用：没有内容就输出空，不输出占位文字。
    console.log(r.text || (flag('plain') ? '' : '（没有相关内容）'))
  },
  async ontology(g) {
    const { growOntology } = await import('../lib/galaxy/ontology.js')
    console.log(JSON.stringify(await growOntology(g), null, 2))
  },
  async 'knowledge-state'(g) {
    const { readFileSync } = await import('node:fs')
    const note = await g.knowledge.transition(JSON.parse(readFileSync(0, 'utf8')))
    console.log(JSON.stringify({ id: note.id, status: note.status, meta: note.meta }))
  },
  async eval(g) {
    const { runEval } = await import('../lib/galaxy/eval.js')
    const { summary, rows } = await runEval(g, { answer: !!flag('answer'), legacy: !flag('no-legacy'), ...(flag('gold') ? { goldPath: flag('gold') } : {}) })
    if (flag('verbose')) for (const r of rows) console.error(`${r.new_hit ? '✓' : '✗'}${'old_hit' in r ? (r.old_hit ? '✓' : '✗') : ' '}${'answer_with' in r ? ` 答:${r.answer_with ? '✓' : '✗'}/${r.answer_without ? '✓' : '✗'}` : ''}  ${r.negative ? '[反例] ' : ''}${r.q}`)
    console.log(JSON.stringify(summary, null, 2))
  },
  async mcp(g) {
    const { serveMcp } = await import('../lib/galaxy/mcp.js')
    await serveMcp(g, { readOnly: flag('read-only') === true })
  },
  async 'workflow-register'(g) {
    const { createWorkflows } = await import('../lib/galaxy/workflows.js')
    process.stdin.setEncoding('utf8')
    let input = ''
    for await (const chunk of process.stdin) {
      input += chunk
      if (input.length > 100_000) throw new Error('流程定义不能超过 100000 字。')
    }
    console.log(JSON.stringify(createWorkflows(g.store.state).register(JSON.parse(input.replace(/^\uFEFF/, ''))), null, 2))
  },
  /** Claude Code hook 入口：galaxy hook prompt | galaxy hook session-end（从 stdin 读 hook JSON）。 */
  async hook(g) {
    const { readStdinJson, onPrompt, onSessionEnd } = await import('../lib/galaxy/hooks.js')
    try {
      const input = await readStdinJson()
      if (positional[0] === 'prompt') {
        const text = await onPrompt(g, input)
        if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }))
      } else if (positional[0] === 'session-end') onSessionEnd(g, input, fileURLToPath(import.meta.url))
    } catch { /* hook 永不挡路 */ }
  },
  /** 收下另一台电脑的会话原文（从 stdin 读），存进原始层后在后台提炼。给办公电脑的 SessionEnd hook 通过 SSH 调用。 */
  async receive(g) {
    const { receiveRemoteSession } = await import('../lib/galaxy/l0.js')
    const { onSessionEnd } = await import('../lib/galaxy/hooks.js')
    let content = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) content += chunk
    const session = String(flag('session', ''))
    const path = receiveRemoteSession(g.config, { machine: String(flag('machine', '')), session, content })
    const pid = flag('no-distill') ? null : onSessionEnd(g, { session_id: session }, fileURLToPath(import.meta.url))
    console.log(JSON.stringify({ ok: true, path, bytes: content.length, distill_pid: pid }))
  },
  /** 常驻规范：不看问题、每次会话整段加载的做事规矩。给各入口在会话开始时取。 */
  async norms(g) {
    const { createNorms } = await import('../lib/galaxy/norms.js')
    const norms = createNorms(g)
    await g.store.sync(g.vault, null)
    if (flag('classify')) { console.log(JSON.stringify(await norms.classify(), null, 2)); return }
    const chars = Number(flag('chars', 0))
    const r = norms.compile({ audience: String(flag('audience', 'agent')), project: flag('project') ? String(flag('project')) : '', environment: flag('environment', ''), scene: flag('scene', ''), tier: flag('tier', ''), ...(chars > 0 ? { maxChars: chars } : {}) })
    if (flag('json')) console.log(JSON.stringify({ chars: r.text.length, total: r.total, included: r.included.length, dropped: r.dropped }, null, 2))
    else process.stdout.write(r.text)
    return r.text.length
  },
  /** 身份：soul.md + user.md 全文（去掉「## 来源」小节），给各入口在会话开始时整段加载。只读，不写 identity_versions。 */
  async identity(g) {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const dir = join(g.config.vault, '_系统')
    const strip = (t) => t.replace(/\n## 来源[\s\S]*$/, '').trim()
    const soul = strip(readFileSync(join(dir, 'soul.md'), 'utf8'))
    const user = strip(readFileSync(join(dir, 'user.md'), 'utf8'))
    const text = `${soul}\n\n${user}\n`
    process.stdout.write(text)
    return text.length
  },
  /**
   * 把大脑接进本机的智能体：逐个询问，同意了才改配置（先备份）。
   *   galaxy connect                 检测并逐个询问
   *   galaxy connect claude codex    只处理指定的
   *   galaxy connect --yes           不问，全部接（脚本用）
   *   galaxy connect --list          只列出检测结果和将要改的文件
   */
  async connect(g) {
    const { connect, plan } = await import('../lib/galaxy/connect.js')
    const bin = fileURLToPath(import.meta.url)
    if (flag('list')) {
      console.log(JSON.stringify(plan(g, bin).map(({ id, label, wired, changes }) => ({ id, label, wired, changes })), null, 2))
      return
    }
    const yes = !!flag('yes')
    if (!yes && !process.stdin.isTTY) throw new Error('需要在终端里运行以便逐个确认；脚本里请加 --yes')
    const ask = async (question) => {
      if (yes) return true
      const answer = (await askLine(`${question}\n接入？[y/N] `)).trim().toLowerCase()
      return answer === 'y' || answer === 'yes' || answer === '是'
    }
    const results = await connect(g, bin, { ask, only: positional })
    if (!results.length) console.error('没有检测到可接入的智能体（Claude Code / Codex）。')
    console.log(JSON.stringify(results.map(({ detail, ...r }) => r), null, 2))
  },
  async 'install-claude'(g) {
    const { installClaude } = await import('../lib/galaxy/install.js')
    console.log(JSON.stringify(installClaude(g, fileURLToPath(import.meta.url)), null, 2))
  },
  async status(g) {
    await g.store.sync(g.vault, null)
    const rows = g.store.index.prepare('SELECT kind, status, COUNT(*) AS n FROM notes GROUP BY kind, status ORDER BY kind, status').all()
    const usage = g.store.state.prepare('SELECT event, COUNT(*) AS n FROM usage GROUP BY event').all()
    const ledger = g.store.state.prepare('SELECT status, COUNT(*) AS n, SUM(created) AS created, SUM(merged) AS merged, SUM(dropped) AS dropped FROM ledger GROUP BY status').all()
    const emb = g.store.index.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n
    console.log(JSON.stringify({ vault: g.config.vault, notes: rows, embeddings: emb, usage, ledger }, null, 2))
  },
}

if (!COMMANDS[cmd]) {
  console.error(`用法：galaxy <${Object.keys(COMMANDS).join('|')}> …`)
  process.exit(cmd ? 1 : 0)
}
const refreshSession = cmd === 'norms' ? flag('refresh-session') : null
if (refreshSession !== null && (typeof refreshSession !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,72}$/.test(refreshSession) ||
    flag('audience', 'agent') !== 'agent' || flag('classify'))) {
  console.error('Invalid --refresh-session for norms --audience agent')
  process.exit(1)
}

const requestId = refreshSession ? randomUUID() : null
const auditDir = refreshSession ? join(loadConfig().stateDir, 'logs') : null

function auditNormsRefresh(status, details = {}) {
  if (!auditDir) return
  const row = {
    at: new Date().toISOString(), event: 'codex_norms_refresh',
    request_id: requestId, session_id: refreshSession, audience: 'agent', status, ...details,
  }
  try {
    mkdirSync(auditDir, { recursive: true, mode: 0o700 })
    appendFileSync(join(auditDir, 'norms-refresh.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 })
  } catch (error) {
    console.error('Could not write norms refresh audit: ' + error.code)
  }
}

let g
const started = Date.now()
auditNormsRefresh('received')
try {
  g = openGalaxy()
  const result = await COMMANDS[cmd](g)
  auditNormsRefresh('completed', { chars: result, elapsed_ms: Date.now() - started })
} catch (error) {
  auditNormsRefresh('failed', { elapsed_ms: Date.now() - started })
  console.error(`galaxy ${cmd} 失败：${error.stack || error.message}`)
  process.exitCode = 1
} finally {
  g?.close()
}
