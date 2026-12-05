/**
 * 知识边界探测（docs/procedure-knowledge.md §4）：判断一份流程里哪些是模型本来就会的（参数化知识），
 * 哪些是知识增量。不让模型自评"我会不会"，而是：
 *   1. 盲写：只给标题、领域、触发场景，让模型写它认为的步骤；
 *   2. 对齐：把盲写版和抽取版逐步对比，每步打 common / differs / missing。
 * delta_score = 增量步骤数 ÷ 总步骤数。探测结果连同实际用的模型一起记下，换了模型才需要重探。
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseJsonObject } from './llm.js'

const BLIND = `你是一名资深从业者。下面只给出一件事的名称、领域和使用场景，请凭你自己的知识写出做这件事的标准流程。
不要编造具体的人名、地址、内部系统名。只输出 JSON：{"steps":[{"title":"动作","how":"做法要点"}]}，5~15 步。`

const ALIGN = `比较两份流程：A 是一位通用 AI 凭常识写的，B 是从某个团队的真实工作记录里整理出来的。
对 B 的每一步判断：
- common：A 里有基本相同的一步，做法和要点一致；
- differs：A 里有相近的一步，但 B 的做法、参数、顺序、检查点或适用条件不同（写出差异）；
- missing：A 里没有这一步，或只有一句空泛的话。
B 里的异常处置、团队约定、具体参数，只要 A 没提到，就算 differs 或 missing。
另外列出 A 有、B 没有的步骤（可能是 B 遗漏的）。
只输出 JSON：{"steps":[{"id":"B 的步骤 id","label":"common|differs|missing","why":"一句话"}],"only_in_a":["步骤标题"]}`

export const DELTA_REJECT = 0.2

/**
 * @param draft { title, domain, triggers, steps: [{ id, title, how, check, rules, exceptions }] }
 * @returns { delta_score, labels: Map<id,label>, only_in_a, model, blind }，模型失败时返回 null（调用方保守处理：照常入库，不打标签）
 */
export async function probeProcedure(llm, draft) {
  try {
    const blind = parseJsonObject(await llm.chat([
      { role: 'system', content: BLIND },
      { role: 'user', content: `名称：${draft.title}\n领域：${draft.domain || '（未说明）'}\n使用场景：${(draft.triggers || []).join('；')}` },
    ], { temperature: 0.2 }))
    const blindModel = llm.lastModel || ''
    const a = (Array.isArray(blind.steps) ? blind.steps : []).map((s, i) => `A${i + 1}. ${s.title}：${s.how || ''}`).join('\n')
    const b = draft.steps.map((s) => `${s.id}. ${s.title}：${s.how || ''}${s.check ? `；检查：${s.check}` : ''}${s.rules ? `；规则：${s.rules}` : ''}${(s.exceptions || []).length ? `；异常：${s.exceptions.map((e) => `${e.signal}→${e.action}`).join('、')}` : ''}`).join('\n')
    const aligned = parseJsonObject(await llm.chat([
      { role: 'system', content: ALIGN },
      { role: 'user', content: `A（通用 AI）：\n${a || '（空）'}\n\nB（团队实际）：\n${b}` },
    ]))
    const labels = new Map()
    for (const x of Array.isArray(aligned.steps) ? aligned.steps : []) if (['common', 'differs', 'missing'].includes(x.label)) labels.set(String(x.id), { label: x.label, why: String(x.why || '').slice(0, 120) })
    // 没被对齐到的步骤按增量处理：宁可多留
    for (const s of draft.steps) if (!labels.has(s.id)) labels.set(s.id, { label: 'missing', why: '未对齐' })
    // 有证据的关键点一律保留为增量：异常处置、团队约束（规则）、检查点。占比再低也不能被盲写"抹掉"。
    for (const s of draft.steps) {
      if (labels.get(s.id).label !== 'common') continue
      const why = (s.exceptions || []).length ? '带有团队自己的异常处置' : s.rules ? '带有团队约束' : ''
      if (why && (s.evidence || []).length) labels.set(s.id, { label: 'differs', why })
    }
    const delta = [...labels.values()].filter((x) => x.label !== 'common').length
    return { delta_score: draft.steps.length ? Math.round((delta / draft.steps.length) * 100) / 100 : 0, labels, only_in_a: Array.isArray(aligned.only_in_a) ? aligned.only_in_a.slice(0, 10).map(String) : [], model: llm.lastModel || '', models: { blind: blindModel, align: llm.lastModel || '' }, blind: a }
  } catch {
    return null
  }
}

/** 探测记录：每次探测一行，方便事后核对判断是否合理。 */
export function probeLog(vaultDir) {
  const dir = join(vaultDir, '_系统', '入库记录')
  return (entry) => {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, `探测-${new Date().toISOString().slice(0, 7)}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  }
}
