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
 *   galaxy sop <list|show|check|index|rollback>   SOP 注册中心（流程/ 目录）
 *   galaxy cube <slice|views|dim-add|dim-del> <知识点文件>   多维知识点：按坐标切片、生成视图、增删维度
 *   galaxy delivery <generate|stage|card>   项目交付体系：总纲、阶段文档、交付物说明
 *   galaxy ingest <文件…> [--section 分区]   PDF/Word/PPT/Excel/HTML 摄取进 _参考库
 *   galaxy lint [--okf] [--json]   知识库内容校验：断链、孤立、快到期、漂移、视图落后、评测原题泄漏
 *   galaxy verify <标题或id> [--by human:名字]   人工确认一条知识（内容改写后自动失效）
 *   galaxy correct <标题或id> [--apply]   勘误：其他卡里复述同一说法的标待复核
 *   galaxy clean [--apply] [--no-model]   按入库准则整库清洗（默认只出清单）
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
 *   galaxy self-learn <status|run|reply|report> [--vault 目录]   本地智能体自主学习（默认关闭，只用已核实的本地模型）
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

/**
 * Evo 侦察：收集三类信号并登记。dryRun 时只返回信号，不登记。
 * 目标线来自大脑自己的 evo.json 里的 metric.targets（可选）。
 */
async function runScout(g, evo, { dryRun = false } = {}) {
  const { createScout, contradictedSignals, doctorSignals, metricSignals } = await import('../lib/galaxy/evo-scout.js')
  const { doctor } = await import('../lib/galaxy/doctor.js')
  const { readContract } = await import('../lib/galaxy/evo-contract.js')
  const { runEval } = await import('../lib/galaxy/eval.js')
  const { readdirSync, readFileSync } = await import('node:fs')
  const { join, dirname } = await import('node:path')
  const scout = createScout(g, evo)
  const signals = []
  let checks = []; let targets = {}
  try {
    const { contract, repo } = readContract(join(dirname(fileURLToPath(import.meta.url)), '..'))
    checks = contract.metric?.checks || []
    targets = JSON.parse(readFileSync(join(repo, 'evo.json'), 'utf8')).metric?.targets || {}
  } catch { /* 没有契约就只看体检和反驳 */ }
  if (checks.length) {
    await runEval(g, { legacy: false })
    const dir = join(g.config.stateDir, 'eval')
    const history = readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse().slice(0, 2)
      .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')).summary)
    signals.push(...metricSignals(history, { checks, targets }))
  }
  signals.push(...doctorSignals(await doctor(g)))
  signals.push(...contradictedSignals(scout.recentContradictions(), scout.recentFeedback()))
  if (dryRun) return { signals }
  return scout.run(signals)
}

async function scoutOncePerDay(g) {
  const { openEvo } = await import('../lib/galaxy/evo.js')
  const day = new Date().toISOString().slice(0, 10)
  const db = g.store.state
  db.exec('CREATE TABLE IF NOT EXISTS evo_scout_runs (day TEXT PRIMARY KEY, at TEXT NOT NULL)')
  if (db.prepare('SELECT 1 FROM evo_scout_runs WHERE day=?').get(day)) return { skipped: '今天已侦察过' }
  const r = await runScout(g, openEvo(g))
  db.prepare('INSERT INTO evo_scout_runs(day, at) VALUES (?,?)').run(day, new Date().toISOString())
  return r
}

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
    } else if (!totals.busy) {
      // 没有新知识也推进上轮留下的待配对片段（向量暂缺、额度用完、模型出错）
      try { const { createAssociations } = await import('../lib/galaxy/associate.js'); const a = createAssociations(g); if (a.pending()) { await g.store.sync(g.vault, g.llm); consolidated = { associated: await a.buildLinks() } } } catch (e) { consolidated = { associated: { error: e.message } } }
    }
    let norms = null
    if (!totals.busy) {
      try { const { createNorms } = await import('../lib/galaxy/norms.js'); await g.store.sync(g.vault, null); norms = await createNorms(g).classify() } catch (e) { norms = { error: e.message } }
    }
    let evo = null
    try { const { openEvo } = await import('../lib/galaxy/evo.js'); evo = await openEvo(g).tick() } catch (e) { evo = { error: e.message } }
    // 侦察每天最多跑一次：要跑一遍评测（约 10 秒），没必要每轮 cycle 都跑
    let scout = null
    try { scout = await scoutOncePerDay(g) } catch (e) { scout = { error: e.message } }
    evo = { ...evo, scout }
    let lintResult = null
    try { const { lint } = await import('../lib/galaxy/lint.js'); const r = await lint(g); lintResult = { issues: r.issues, errors: r.errors, summary: r.summary } } catch (e) { lintResult = { error: e.message } }
    try {
      const { appendLog, writeIndex } = await import('../lib/galaxy/okf-index.js')
      appendLog(g.config.vault, { source: 'cycle', summary: { 新建: totals.created, 并入: totals.merged, 丢弃: totals.dropped, 升级: consolidated?.promoted || 0, 降级: consolidated?.demoted || 0, 复述待复核: consolidated?.restated || 0, 遗忘: consolidated?.forgotten || 0 } })
      await g.store.sync(g.vault, null); writeIndex(g)
    } catch { /* 日志和索引是附加产物，出错不挡 cycle */ }
    let backup = null
    try { const { runBackup } = await import('../lib/galaxy/backup.js'); const b = runBackup(g); backup = { created: b.created, removed: b.removed.length } } catch (e) { backup = { error: e.message } }
    console.log(JSON.stringify({ at: new Date().toISOString(), ...totals, consolidated, norms, evo, lint: lintResult, backup }))
  },
  /**
   * 软件进化闭环（docs/evo.md）。
   *   galaxy evo register <仓库目录>
   *   galaxy evo adopt [目录] [--yes|--dry-run]   任何项目接入 Evo：认出项目、起草 evo.json，确认后写入并登记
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
   *   galaxy evo scout [--dry-run]             从评测、体检、被反驳的知识里找问题，登记为进化请求（cycle 每天跑一次）
   *   galaxy evo replay [--software S]         回放历史问题，输出解决率并与上次比较；退步时退出码为 1
   *   galaxy evo replay --runs 3 [--min-pass 2]  每个用例跑多次，达标次数够才算解决（默认过半）
   *   galaxy evo replay --if-due               只在 Evo 源码改过、或还没有基线时才回放
   *   galaxy evo replay --history              列出历次回放结果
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
      adopt: async () => {
        const { adopt, describeDraft, detect } = await import('../lib/galaxy/evo-onboard.js')
        const info = detect(a || process.cwd(), { listSoftware: evo.listSoftware })
        console.error(describeDraft(info))
        if (!info.ok || info.registered || flag('dry-run')) return { ...info, adopted: false }
        if (!flag('yes')) {
          if (!process.stdin.isTTY) throw new Error('需要在终端里确认；脚本里请加 --yes')
          const answer = (await askLine('\n接入？[y/N] ')).trim().toLowerCase()
          if (!['y', 'yes', '是'].includes(answer)) return { ...info, adopted: false, declined: true }
        }
        return adopt(info.root, { evo })
      },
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
      scout: () => runScout(g, evo, { dryRun: !!flag('dry-run') }),
      replay: async () => {
        if (flag('history')) return evo.replayRuns()
        if (flag('if-due')) { const due = evo.replayDue(); if (!due.due) return { skipped: true, ...due } }
        const int = (name) => (opt(name) === undefined ? undefined : Number(opt(name)))
        const r = await evo.replay({ software: opt('software'), runs: int('runs') ?? 1, minPass: int('min-pass') })
        if (r.regressed) process.exitCode = 1
        return r
      },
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
  /**
   * 整库清洗（lib/galaxy/clean.js）：按入库准则删掉没用的笔记，原因与出处写进 _系统/入库记录/。
   *   galaxy clean                 只出清单，不改文件（报告写到 _系统/入库记录/清洗计划-*.json）
   *   galaxy clean --apply         备份后执行
   *   galaxy clean --no-model      不让模型判"通用常识"，只用确定性规则
   */
  async clean(g) {
    const { createCleaner } = await import('../lib/galaxy/clean.js')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const cleaner = createCleaner(g, { useModel: !flag('no-model'), logger: (m) => console.error(m) })
    const p = await cleaner.plan()
    const dir = join(g.config.vault, '_系统', '入库记录'); mkdirSync(dir, { recursive: true })
    const file = join(dir, `清洗计划-${p.at.replace(/[:.]/g, '-')}.json`)
    writeFileSync(file, JSON.stringify(p, null, 2) + '\n')
    const { rows, merge_into, ...summary } = p
    if (!flag('apply')) { console.log(JSON.stringify({ ...summary, plan_file: file, applied: false }, null, 2)); return }
    const done = await cleaner.apply(p)
    const { appendLog } = await import('../lib/galaxy/okf-index.js')
    appendLog(g.config.vault, { source: 'clean', summary: { 删除: done.deleted, 改链接: done.unlinked } })
    console.log(JSON.stringify({ ...summary, plan_file: file, applied: true, ...done }, null, 2))
  },
  /**
   * SOP 注册中心（lib/galaxy/sop.js，docs/procedure-knowledge.md §13）。
   *   galaxy sop list [--domain D]
   *   galaxy sop show <标题或id> [--env E] [--stage S] [--fact 示例行业,…]   按情境给出路径
   *   galaxy sop check                         校验所有流程图结构，有问题退出码 1
   *   galaxy sop index                         重新生成 流程/_索引.md
   *   galaxy sop rollback <标题或id> <版本>     把旧版本恢复成新版本
   */
  async sop(g) {
    const { createSopRegistry } = await import('../lib/galaxy/sop.js')
    await g.store.sync(g.vault, null)
    const reg = createSopRegistry(g)
    const [sub, a, b] = positional
    const opt = (k) => (flag(k) === true ? '' : flag(k) || '')
    if (sub === 'list') { console.log(JSON.stringify(reg.list({ domain: opt('domain') }), null, 2)); return }
    if (sub === 'show') {
      const r = reg.show(a, { env: opt('env'), stage: opt('stage'), facts: opt('fact') ? opt('fact').split(',') : [] })
      console.log(flag('json') ? JSON.stringify(r, null, 2) : r.text); return
    }
    if (sub === 'check') { const bad = reg.list().filter((r) => r.problems.length); console.log(JSON.stringify(bad, null, 2)); if (bad.length) process.exitCode = 1; return }
    if (sub === 'index') { console.log(JSON.stringify(reg.writeIndex())); return }
    if (sub === 'rollback') { console.log(JSON.stringify(reg.rollback(a, Number(b)))); await g.store.sync(g.vault, null); reg.writeIndex(); return }
    throw new Error('用法：galaxy sop <list|show|check|index|rollback> …')
  },
  /**
   * 多维知识点（lib/galaxy/cube.js）。<知识点文件> 是 vault 内相对路径，如 流程/乙方行业软件项目生命周期/知识点.md
   *   galaxy cube slice <知识点文件> --where '{"阶段":"设计","岗位":"后端开发","情境":["大项目"]}'
   *   galaxy cube views <知识点文件>            按已有视图的切面重新生成（手改过的先同步回知识点）
   *   galaxy cube dim-add <知识点文件> <维度> [--after 维度]
   *   galaxy cube dim-del <知识点文件> <维度>
   */
  async cube(g) {
    const { createCube } = await import('../lib/galaxy/cube.js')
    const { existsSync, readdirSync, readFileSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    const { parseNote } = await import('../lib/galaxy/frontmatter.js')
    const [sub, file, arg] = positional
    if (!file) throw new Error('用法：galaxy cube <slice|views|dim-add|dim-del> <知识点文件> …')
    const cube = createCube(g, file)
    if (sub === 'slice') { console.log(JSON.stringify(cube.slice(JSON.parse(flag('where') === true ? '{}' : flag('where') || '{}')), null, 2)); return }
    if (sub === 'dim-add') { console.log(JSON.stringify(cube.addDimension(arg, { after: flag('after') === true ? '' : flag('after') || '' }))); return }
    if (sub === 'dim-del') { console.log(JSON.stringify(cube.removeDimension(arg))); return }
    if (sub === 'views') {
      const dir = join(dirname(g.vault.abs(file)), '视图')
      const specs = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => {
        const { meta, body } = parseNote(readFileSync(join(dir, f), 'utf8'))
        return { name: f.replace(/\.md$/, ''), title: (/^# (.*)$/m.exec(body) || [])[1] || f, where: JSON.parse(meta.where_json || '{}'), groupBy: meta.group_by }
      }) : []
      console.log(JSON.stringify(await cube.views(specs), null, 2)); return
    }
    throw new Error('用法：galaxy cube <slice|views|dim-add|dim-del> <知识点文件> …')
  },
  /**
   * 项目交付体系（lib/galaxy/delivery.js）：总纲 + 每份文档的专门说明，都由知识点和词表生成。
   *   galaxy delivery generate                        统一名称后重新生成总纲和全部交付物说明
   *   galaxy delivery stage <阶段> [--role R] [--fact 大项目]   这一阶段要出哪些文档（渐进加载）
   *   galaxy delivery card <文档名或别名>              一份文档的专门说明
   */
  async delivery(g) {
    const { createDelivery, findDeliverySystems } = await import('../lib/galaxy/delivery.js')
    const sys = findDeliverySystems(g)[0]
    if (!sys) throw new Error('还没有交付体系（流程/<体系>/词表.md + 知识点.md）')
    const d = createDelivery(g, sys)
    const [sub, a] = positional
    const opt = (k) => (flag(k) === true ? '' : flag(k) || '')
    if (sub === 'generate') { console.log(JSON.stringify({ normalized: d.normalize(), ...d.generate() })); return }
    if (sub === 'stage') { console.log(JSON.stringify(d.forStage(a, { role: opt('role'), facts: opt('fact') ? opt('fact').split(',') : [] }), null, 2)); return }
    if (sub === 'card') { console.log(d.card(a).text); return }
    throw new Error('用法：galaxy delivery <generate|stage|card> …')
  },
  /**
   * 资料摄取（lib/galaxy/ingest.js）：PDF、Word、PPT、Excel、HTML、文本 → _参考库/<分区>/<名称>/原文.md + 来源.md
   *   galaxy ingest <文件…> [--section 标准规范|模板|访谈与记录|资料] [--name 名称]
   * 原件不改动；内容没变（SHA-256 相同）就跳过。PDF 需要 pdftotext（brew install poppler）。
   */
  async ingest(g) {
    const { ingestFile } = await import('../lib/galaxy/ingest.js')
    const opt = (k) => (flag(k) === true ? '' : flag(k) || '')
    if (!positional.length) throw new Error('用法：galaxy ingest <文件…> [--section 分区] [--name 名称]')
    const out = []
    for (const f of positional) {
      try { out.push({ file: f, ...ingestFile(g, f, { section: opt('section') || '资料', name: positional.length === 1 ? opt('name') : '' }) }) }
      catch (e) { out.push({ file: f, status: 'error', error: e.message }); process.exitCode = 1 }
    }
    console.log(JSON.stringify(out, null, 2))
  },
  /**
   * 知识库内容校验（lib/galaxy/lint.js），只读：断链、孤立实体、快到期、原则漂移、视图落后、评测原题泄漏。
   *   galaxy lint [--okf] [--json] [--check broken_link]   有 error 级问题时退出码为 1
   */
  async lint(g) {
    const { lint } = await import('../lib/galaxy/lint.js')
    const r = await lint(g, { okf: !!flag('okf') })
    const only = flag('check') === true ? '' : flag('check') || ''
    const items = only ? r.items.filter((i) => i.check === only) : r.items
    if (flag('json')) console.log(JSON.stringify({ ...r, items }, null, 2))
    else {
      console.log(`${r.notes} 条笔记，${r.issues} 个问题（error ${r.errors}）：${Object.entries(r.summary).map(([k, v]) => `${k} ${v}`).join('，') || '无'}`)
      for (const i of items.slice(0, 50)) console.log(`  [${i.level}] ${i.check}  ${i.path}  ${i.detail}`)
      if (items.length > 50) console.log(`  …另有 ${items.length - 50} 条，加 --json 看全部`)
    }
    if (r.errors) process.exitCode = 1
  },
  /**
   * 人工确认一条知识（OKF 信任分级里的 human-reviewed）：galaxy verify <标题或id> [--by human:名字] [--ref 证据]
   * 内容之后被改写，这次确认会自动失效，需要重新确认。
   */
  async verify(g) {
    const { addVerification, trustTier, TIER_LABEL } = await import('../lib/galaxy/trust.js')
    await g.store.sync(g.vault, null)
    const ref = positional.join(' ')
    const n = g.store.getNote(ref) || g.store.getByTitle(ref)
    if (!n) throw new Error(`没有这条知识：${ref}`)
    const by = flag('by') === true || !flag('by') ? `human:${process.env.USER || 'owner'}` : String(flag('by'))
    const meta = addVerification(n.meta, { by, ref: flag('ref') === true ? '' : flag('ref') || '' })
    g.vault.updateMeta(n.path, { verifications: meta.verifications })
    await g.store.sync(g.vault, null)
    console.log(JSON.stringify({ title: n.title, tier: TIER_LABEL[trustTier(g.store.getNote(n.id).meta)], by }))
  },
  /**
   * 勘误（lib/galaxy/correct.js）：一条知识错了，找出其他卡里复述同一说法的，标待复核。
   *   galaxy correct <标题或id>            只出计划
   *   galaxy correct <标题或id> --apply    执行；_原始/、已归档、生成的视图不动
   */
  async correct(g) {
    const { createCorrector } = await import('../lib/galaxy/correct.js')
    const c = createCorrector(g)
    const p = await c.plan(positional.join(' '))
    const applied = flag('apply') ? await c.apply(p) : false
    if (applied) { const { appendLog } = await import('../lib/galaxy/okf-index.js'); appendLog(g.config.vault, { source: 'correct', summary: `「${applied.target}」被纠正，${applied.marked} 张复述卡标待复核` }) }
    console.log(JSON.stringify({ ...p, applied }, null, 2))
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
    // --metric：给 Evo 指标闸用——不跑旧系统对比，最后一行输出一个 JSON 对象
    const metricMode = !!flag('metric')
    const goldPath = typeof flag('gold') === 'string' ? flag('gold') : process.env.EVO_GOLD || undefined
    const { summary, rows } = await runEval(g, { answer: !!flag('answer'), legacy: metricMode ? false : !flag('no-legacy'), ...(goldPath ? { goldPath } : {}) })
    if (flag('verbose')) for (const r of rows) console.error(`${r.new_hit ? '✓' : '✗'}${'old_hit' in r ? (r.old_hit ? '✓' : '✗') : ' '}${'answer_with' in r ? ` 答:${r.answer_with ? '✓' : '✗'}/${r.answer_without ? '✓' : '✗'}` : ''}  ${r.negative ? '[反例] ' : ''}${r.q}`)
    if (metricMode) { console.log(JSON.stringify(summary)); return }
    console.log(JSON.stringify(summary, null, 2))
  },
  /**
   * galaxy gold split    把 gold.json 里按哈希划到留出的题搬进 gold-留出.json（E1，可重复执行，先备份）
   * galaxy gold accept   把 gold-候选.json 里人留下的题并进金标集（已有的题跳过，可重复执行）
   */
  async gold(g) {
    const [sub] = positional
    const { splitGold, acceptCandidates } = await import('../lib/galaxy/gold-mine.js')
    if (sub === 'split') return console.log(JSON.stringify(splitGold(g.config.vault), null, 2))
    if (sub === 'accept') return console.log(JSON.stringify(acceptCandidates(g.config.vault), null, 2))
    throw new Error('用法：galaxy gold split | galaxy gold accept')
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
    const { readStdinJson, onPrompt, onSessionEnd, onSessionStart } = await import('../lib/galaxy/hooks.js')
    try {
      const input = await readStdinJson()
      if (positional[0] === 'prompt') {
        const text = await onPrompt(g, input)
        if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }))
      } else if (positional[0] === 'session-start') {
        const text = await onSessionStart(g)
        if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text } }))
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
  /**
   * 主助手协作（身份取自环境变量 GALAXY_PRINCIPAL，由宿主启动时给出）：
   *   galaxy partner init      首次初始化：所有者取自 <库>/.galaxy/config.json 的 partnerOwner，且 GALAXY_PRINCIPAL 必须与之一致；已有所有者则拒绝
   *   galaxy partner grant <调用者> [--roles a,b] [--projects p1,p2] [--can teach,assign,sign] [--owner] [--revoke]   只有授权表里的所有者能做
   *   galaxy partner <whoami|context|teach|confirm|correct|feedback|assign|receipt|signoff|cancel|tasks|promote|metrics|replay|report> [--args JSON]
   *   不给 --args 时从 stdin 读 JSON 参数。拒绝时输出 {ok:false, signal} 并以 2 退出。
   */
  async partner(g) {
    const { createPartner, writeGrant, initOwner } = await import('../lib/galaxy/partner.js')
    const sub = positional[0]
    const csv = (v) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()).filter(Boolean) : [])
    const refuse = (e) => { if (!e.signal) throw e; console.log(JSON.stringify({ ok: false, signal: e.signal, message: e.message, ...e.extra }, null, 2)); process.exitCode = 2 }
    // 授权写入口：发起者身份只认 GALAXY_PRINCIPAL，未设置、空白、未知、非所有者一律拒绝（退出码 2），授权表不动
    const actor = process.env.GALAXY_PRINCIPAL || ''
    if (sub === 'init') {
      try { console.log(JSON.stringify(initOwner(g.config, actor), null, 2)) } catch (e) { refuse(e) }
      return
    }
    if (sub === 'grant') {
      try {
        console.log(JSON.stringify(writeGrant(g.config, actor, positional[1], { roles: csv(flag('roles')), projects: csv(flag('projects')), can: csv(flag('can')), owner: flag('owner') === true, revoke: flag('revoke') === true }), null, 2))
      } catch (e) { refuse(e) }
      return
    }
    // 本地记忆来源（只有本人能登记）与同步：
    //   galaxy partner source add <名> --path 目录 [--format daily-lines|claude-memory] [--share] [--confirmed] [--route 关键词=岗位|岗位 …] [--audience 岗位,…] [--project 项目]
    //   galaxy partner source remove <名> | list
    //   galaxy partner memsync [--source 名] [--dry-run]     首次先 --dry-run 预览存量；之后按变化同步
    //   galaxy partner memsync-status                        诊断详情（只给本人）
    if (sub === 'source' || sub === 'memsync' || sub === 'memsync-status') {
      const { writeSource, readSources, createMemsync } = await import('../lib/galaxy/memsync.js')
      const multi = (k) => { const i = process.argv.indexOf(`--${k}`); const out = []; for (let j = i; j >= 0 && j < process.argv.length; j++) { if (process.argv[j] === `--${k}` && process.argv[j + 1] && !process.argv[j + 1].startsWith('--')) out.push(process.argv[j + 1]) } return out }
      try {
        if (sub === 'source') {
          const [, op, name] = positional
          if (op === 'list') { const { principalOf } = await import('../lib/galaxy/partner.js'); if (!principalOf(g.config, actor).owner) throw Object.assign(new Error('只有本人能查看来源配置'), { signal: 'permission_denied' }); console.log(JSON.stringify(readSources(g.config), null, 2)); return }
          if (!['add', 'remove'].includes(op)) throw new Error('用法：galaxy partner source <add|remove|list> <名> …')
          console.log(JSON.stringify(writeSource(g.config, actor, name, { path: typeof flag('path') === 'string' ? flag('path') : '', format: typeof flag('format') === 'string' ? flag('format') : 'daily-lines',
            share: flag('share') === true, confirmed: flag('confirmed') === true, routes: multi('route'), audience: csv(flag('audience')), project: typeof flag('project') === 'string' ? flag('project') : '', remove: op === 'remove' }), null, 2))
          return
        }
        const m = createMemsync({ config: g.config, vault: g.vault, store: g.store, llm: g.llm })
        console.log(JSON.stringify(sub === 'memsync' ? await m.sync({ source: typeof flag('source') === 'string' ? flag('source') : '', dry_run: flag('dry-run') === true }) : m.status(), null, 2))
      } catch (e) { refuse(e) }
      return
    }
    let args = {}
    const raw = typeof flag('args') === 'string' ? flag('args') : (!process.stdin.isTTY ? await new Promise((res) => { let t = ''; process.stdin.on('data', (c) => { t += c }); process.stdin.on('end', () => res(t)) }) : '')
    if (raw.trim()) args = JSON.parse(raw)
    const p = createPartner({ config: g.config, vault: g.vault, store: g.store, llm: g.llm })
    if (typeof p[sub] !== 'function') throw new Error(`未知子命令：${sub}`)
    try { console.log(JSON.stringify(await p[sub](args), null, 2)) } catch (e) {
      if (!e.signal) throw e
      console.log(JSON.stringify({ ok: false, signal: e.signal, message: e.message, ...e.extra }, null, 2)); process.exitCode = 2
    }
  },
  /**
   * 主助手委托（第二阶段）：身份同样只认 GALAXY_PRINCIPAL；执行者、验收者、通知通道只认本机 config.json。
   *   galaxy delegate <delegate|testrun|verify|candidates|status|growth> [--args JSON]
   *   拒绝或停下时输出 signal；拒绝以 2 退出。
   */
  async delegate(g) {
    const { createDelegate } = await import('../lib/galaxy/delegate.js')
    const sub = positional[0] || 'delegate'
    let args = {}
    const raw = typeof flag('args') === 'string' ? flag('args') : (!process.stdin.isTTY ? await new Promise((res) => { let t = ''; process.stdin.on('data', (c) => { t += c }); process.stdin.on('end', () => res(t)) }) : '')
    if (raw.trim()) args = JSON.parse(raw)
    const d = createDelegate({ config: g.config, vault: g.vault, store: g.store, llm: g.llm })
    const PUBLIC = ['delegate', 'testrun', 'verify', 'candidates', 'status', 'growth']
    if (!PUBLIC.includes(sub)) throw new Error(`未知子命令：${sub}（可选 ${PUBLIC.join('、')}）`)
    try { console.log(JSON.stringify(await d[sub](args), null, 2)) } catch (e) {
      if (!e.signal) throw e
      console.log(JSON.stringify({ ok: false, signal: e.signal, message: e.message, ...e.extra }, null, 2)); process.exitCode = 2
    }
  },
  /**
   * 个人判断（第三阶段）：身份只认 GALAXY_PRINCIPAL。
   *   galaxy judgment <record|outcome|advise|feedback|list> [--args JSON]
   * 判断结果只是参考，不是用户选择或执行许可；拒绝以 2 退出。
   */
  async judgment(g) {
    const { createJudgment } = await import('../lib/galaxy/judgment.js')
    const sub = positional[0] || 'advise'
    let args = {}
    const raw = typeof flag('args') === 'string' ? flag('args') : (!process.stdin.isTTY ? await new Promise((res) => { let t = ''; process.stdin.on('data', (c) => { t += c }); process.stdin.on('end', () => res(t)) }) : '')
    if (raw.trim()) args = JSON.parse(raw)
    const PUBLIC = ['record', 'outcome', 'advise', 'feedback', 'list']
    if (!PUBLIC.includes(sub)) throw new Error(`未知子命令：${sub}（可选 ${PUBLIC.join('、')}）`)
    const { asRole, policy, ...safe } = args // 参数里的岗位名不算授权；打分开关只认状态库，外部不能注入
    const j = createJudgment({ config: g.config, vault: g.vault, store: g.store, llm: g.llm })
    try { console.log(JSON.stringify(await j[sub](safe), null, 2)) } catch (e) {
      if (!e.signal) throw e
      console.log(JSON.stringify({ ok: false, signal: e.signal, message: e.message, ...e.extra }, null, 2)); process.exitCode = 2
    }
  },
  /**
   * 主动改进（第四阶段）：身份只认 GALAXY_PRINCIPAL。
   *   galaxy improve <discover|propose|trial|review|list> [--args JSON]
   * 试验只在隔离回放里跑；启用、拒绝、停用、回退只有本人能做；拒绝以 2 退出。
   */
  async improve(g) {
    const { createImprove } = await import('../lib/galaxy/improve.js')
    const sub = positional[0] || 'list'
    let args = {}
    const raw = typeof flag('args') === 'string' ? flag('args') : (!process.stdin.isTTY ? await new Promise((res) => { let t = ''; process.stdin.on('data', (c) => { t += c }); process.stdin.on('end', () => res(t)) }) : '')
    if (raw.trim()) args = JSON.parse(raw)
    const PUBLIC = ['discover', 'propose', 'trial', 'review', 'list']
    if (!PUBLIC.includes(sub)) throw new Error(`未知子命令：${sub}（可选 ${PUBLIC.join('、')}）`)
    const { score, scores, ...safe } = args // 调用者自报的分数一律不收
    const im = createImprove({ config: g.config, vault: g.vault, store: g.store, llm: g.llm })
    try { console.log(JSON.stringify(await im[sub](safe), null, 2)) } catch (e) {
      if (!e.signal) throw e
      console.log(JSON.stringify({ ok: false, signal: e.signal, message: e.message, ...e.extra }, null, 2)); process.exitCode = 2
    }
  },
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

// 自主学习：不经下面的 openGalaxy()（那会带上默认库和云端模型链），自己打开目标库并只接本地模型
if (cmd === 'self-learn') {
  try { const { selfLearnCli } = await import('../lib/galaxy/self-learn-cli.js'); const r = await selfLearnCli(argv.slice(1)); if (r && Number.isInteger(r.exit_code)) process.exitCode = r.exit_code }
  catch (error) { console.error(`galaxy self-learn 失败：${error.code ? `[${error.code}] ` : ''}${error.message}`); process.exitCode = 1 }
  process.exit()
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
