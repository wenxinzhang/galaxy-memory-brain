/**
 * galaxy self-learn 子命令（手动入口，默认关闭）。
 *   galaxy self-learn status                       配置、后端核实结果、最近的运行
 *   galaxy self-learn run --source 标题[,标题…]     跑一次闭环（素材：经验 / 原则 / 流程 / 明确点名的知识）
 *   galaxy self-learn reply <运行id> --from yaoguang|claude --file 回复.txt   手动收下导师回复并本地复验
 *   galaxy self-learn report <运行id>               脱敏结果（可交给瑶光复跑核对）
 * 目标库：--vault 或 GALAXY_VAULT；该库 .galaxy/config.json 的 selfLearn 段须 enabled:true 并登记本地模型与后端身份。
 */
import { readFileSync } from 'node:fs'
import { openGalaxy } from './index.js'
import { blockFetch, createLocalModel, loadSelfLearnConfig } from './local-model.js'
import { createSelfLearn } from './self-learn.js'

/** 退出码：只有 learned（且未见过的新场景改善）是 0；其余各有明确的非 0 码，脚本可区分。 */
export const EXIT = { learned: 0, error: 1, no_gap: 3, awaiting_mentor: 4, held: 5, published_unproven: 6, not_improved: 7, stage_failed: 8, revoked: 9 }
export function exitFor(r) {
  if (!r || !r.status) return EXIT.error
  if (r.status === 'learned') return r.comparison?.unseen_improved ? EXIT.learned : EXIT.not_improved
  return EXIT[r.status] ?? EXIT.error
}

const SOURCE_KINDS = ['experience', 'principle', 'procedure', 'decision', 'fact', 'entity']

/** 待导师时在 stderr 提示可能冲突的已有卡（线索，需人核对；不改任何知识）。只给 ID 和标题，不给正文。 */
function hint(r) {
  const cards = r?.possible_conflicts?.cards || []
  if (r?.status !== 'awaiting_mentor') return
  console.error(`自主学习在等导师回复（${r.run}）。${cards.length ? '以下已有卡在没通过的训练轮里被召回，可能与正确做法冲突，请人工核对（系统不会自动修改）：' : ''}`)
  for (const c of cards) console.error(`  - ${c.note_id}  ${c.title || '（已不在库中）'}  [${c.status || '-'}]  出现在 ${c.failing_rounds} 轮失败训练里`)
  if (r.error) console.error(`  上次处理：${r.error}`)
}

export async function selfLearnCli(argv, { out = (o) => { console.log(JSON.stringify(o, null, 2)); return o } } = {}) {
  const flag = (name) => { const i = argv.indexOf(`--${name}`); return i < 0 ? null : argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true }
  const sub = argv[0]
  const vault = typeof flag('vault') === 'string' ? flag('vault') : undefined
  const fence = blockFetch()
  let g
  try {
    // 先用不带模型的方式打开，读 selfLearn 配置；随后换成本地模型客户端
    g = openGalaxy({ vault, llm: { chat: () => { throw new Error('未接本地模型') }, embed: () => { throw new Error('未接本地模型') } } })
    const sl = loadSelfLearnConfig(g.config)
    if (sub === 'status' || !sub) {
      const info = { vault: g.config.vault, enabled: sl.enabled, chat: { endpoint: sl.chat.endpoint, model: sl.chat.model }, embed: { endpoint: sl.embed.endpoint, model: sl.embed.model } }
      try { const m = createLocalModel(sl); await m.verify(); info.backend = m.summary() } catch (e) { info.backend_error = { code: e.code, message: e.message } }
      try { info.runs = createSelfLearn(g, { summary: () => ({}) }, sl).list() } catch { info.runs = [] }
      return out(info)
    }
    if (!sl.enabled) throw Object.assign(new Error(`自主学习默认关闭：在 ${g.config.stateDir}/config.json 里设 selfLearn.enabled=true（或 GALAXY_SELF_LEARN=1）`), { code: 'DISABLED' })
    if (sl.embed.model !== g.config.embedModel) throw new Error(`selfLearn.embed.model（${sl.embed.model}）必须与库的 embedModel（${g.config.embedModel}）一致，否则召回用的向量对不上`)
    const model = createLocalModel(sl)
    await model.verify()
    // 换上本地模型：召回、同步向量都走它
    g.close()
    g = openGalaxy({ vault, llm: model })
    await g.store.sync(g.vault, model)
    const learn = createSelfLearn(g, model, sl)
    const recovered = await learn.recover()
    if (recovered) console.error(`自主学习：收回了 ${recovered} 张中途中断的发布`)
    if (sub === 'report') { const r = out(learn.report(argv[1])); return { ...r, exit_code: exitFor(r) } }
    if (sub === 'run') {
      const titles = String(flag('source') || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean)
      const sources = titles.map((t) => g.store.getByTitle(t) || g.store.getNote(t))
      const missing = titles.filter((t, i) => !sources[i])
      if (!titles.length || missing.length) throw new Error(`素材找不到：${missing.join('、') || '（没给 --source）'}`)
      const bad = sources.filter((n) => !SOURCE_KINDS.includes(n.kind))
      if (bad.length) throw new Error(`这些不是经验/规则/SOP/知识：${bad.map((n) => n.title).join('、')}`)
      const r = await learn.runOnce(sources)
      hint(r)
      out({ ...r, exit_code: exitFor(r), blocked_fetch: fence.blocked })
      return { ...r, exit_code: exitFor(r) }
    }
    if (sub === 'reply') {
      // --file 省略 = 重试上次处理中断的那份回复（只对可重试的请求有效）
      const file = flag('file')
      if (file === true) throw new Error('--file 后面要跟回复文本的路径')
      const r = await learn.receiveReply(argv[1], { from: String(flag('from') || ''), text: typeof file === 'string' ? readFileSync(file, 'utf8') : '' })
      hint(r)
      out({ ...r, exit_code: exitFor(r), blocked_fetch: fence.blocked })
      return { ...r, exit_code: exitFor(r) }
    }
    throw new Error('用法：galaxy self-learn <status|run|reply|report>')
  } finally { fence.restore(); g?.close() }
}
