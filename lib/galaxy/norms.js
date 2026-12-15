/**
 * 常驻规范：把大脑里地位最高的原则编译成一份短清单，供各入口每次会话整段加载。
 *
 * 简报按问题检索，回答"遇到这类事该怎么办"；规范不看问题，回答"无论做什么都要守的规矩"。
 * 经验要变成智能体的习惯，靠的是后者：它每次都在，不依赖模型恰好问到。
 *
 * 选谁进规范（确定性，不调模型）：
 *   生效的原则 → 受众匹配 → 作用域匹配 → 没被反驳倒 → 够格常驻（见 durable）→ 按地位排序 → 字数预算内截断。
 *
 * 受众写在 frontmatter 的 `audience`，人可以在 Obsidian 里直接改：
 *   agent    通用做事规范，编程/办公智能体每次会话都该遵守
 *   voice    只和语音助手、硬件设备的交互行为有关
 *   product  某个具体产品的功能需求或参数设定
 *   task     只对当时那一次任务成立的约束
 * 只有 agent / voice 会进对应入口的规范。没标的原则由 classify() 用模型补标一次；
 * 拿不准的不进 agent——进了规范的每一条都会约束之后的每一次会话。
 */
import { scopeMatches } from './brief.js'
import { parseJsonObject } from './llm.js'
import { today } from './vault.js'
import { evaluateKnowledge, conflictIds, restrictionOf } from './lifecycle.js'
import { personaLine } from './persona.js'

export const AUDIENCES = ['agent', 'voice', 'product', 'task']

const CLASSIFY_PROMPT = `你是"星河大脑"的规范分拣器。下面每行是一条已生效的原则。判断它该被谁常驻遵守，只能选一个：
- agent：通用的做事规范——无论哪个项目、哪次任务，编程/办公智能体都该这样做（沟通方式、确认与授权、取证与断言、提交与部署、文件与共享资源的处理等）。
- voice：只和语音助手或硬件设备的交互行为有关（按键、录音、播报、监听）。
- product：某个具体产品/系统的功能需求或参数设定（"某页面应该…""某阈值设为…""某项目用某方案"），不是做事规范。
- task：只对当时那一次任务成立的约束（"这次只许读这些文件""本文档不超过 N 行""这次审查只报某类问题"）。
拿不准时选 task 或 product，不要选 agent：进了 agent 的每一条都会在以后每次会话里约束智能体。
输出 JSON：{"labels":{"<编号>":"agent|voice|product|task"}}，只输出 JSON。`

const oneLine = (s, max) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}
/** 全角括号包起来的整段是"未记录/未说明"之类的占位，不给模型看。 */
const real = (s) => /^（[^）]*）$/.test(String(s || '').trim()) ? '' : String(s || '').trim()

export function createNorms({ vault, store, llm, config, logger = console }) {
  /** 给还没标受众的生效原则补标。人锁定的（locked）和已经标过的不动。 */
  async function classify({ batch = 20 } = {}) {
    const todo = store.allNotes("kind='principle' AND status='active'").filter((n) => !AUDIENCES.includes(n.meta.audience) && n.meta.locked !== true && !restrictionOf(n))
    const out = { pending: todo.length, labeled: 0, failed: 0, by: {} }
    for (let i = 0; i < todo.length; i += batch) {
      const part = todo.slice(i, i + batch)
      const lines = part.map((n, j) => `${j + 1}. 【${{ must: '必须', must_not: '禁止' }[n.strength] || '倾向'}】${oneLine(n.sections['原则'] || n.title, 160)}${real(n.sections['适用']) ? `（适用：${oneLine(n.sections['适用'], 80)}）` : ''}`)
      try {
        const obj = parseJsonObject(await llm.chat([{ role: 'system', content: CLASSIFY_PROMPT }, { role: 'user', content: lines.join('\n') }], { maxTokens: 2000 }))
        for (const [j, n] of part.entries()) {
          const label = String(obj.labels?.[String(j + 1)] || '').trim()
          if (!AUDIENCES.includes(label)) { out.failed++; continue }
          vault.updateMeta(n.path, { audience: label, updated: today() })
          out.labeled++; out.by[label] = (out.by[label] || 0) + 1
        }
      } catch (e) { out.failed += part.length; logger?.warn?.(`[galaxy] 规范分拣失败：${e.message}`) }
    }
    return out
  }

  /** 一条原则在规范里的分量：硬规范、被印证、被人钉住的排前面；被反驳的往后。 */
  function standing(n, u) {
    const hard = ['must', 'must_not'].includes(n.strength)
    return (hard ? 1.4 : 1) * (0.5 + 0.5 * n.confidence)
      * (1 + 0.08 * Math.min(10, (u.cited || 0) + 2 * (u.confirmed || 0))) / (1 + 0.5 * (u.contradicted || 0))
      * (n.meta.origin === 'manual' || n.meta.pinned === true ? 1.5 : 1)
  }

  /**
   * 够不够格常驻：一句话只说过一次，还不足以约束之后的每一次会话（它很可能只是那次任务的要求）。
   * 需要满足其一：人手写的 / 从人维护的旧规范库迁来的 / 人钉住的 / 在别的会话里被再次印证过 / 被引用过两次以上。
   * 不够格的原则照常按相关度出现在简报里，等被印证后自然进来。
   */
  function durable(n, u) {
    return ['manual', 'legacy'].includes(n.meta.origin) || n.meta.pinned === true || (u.confirmed || 0) >= 1 || (u.cited || 0) >= 2
  }

  function describe(n) {
    const word = { must: '必须', must_not: '禁止' }[n.strength]
    const text = oneLine(n.sections['原则'] || n.sections._lead || n.title, 150)
    const when = real(n.sections['适用'])
    // 标题已经在原则文字里时不重复写；否则带上标题，方便用 brain_feedback 指到这一条。
    const tail = text.includes(n.title) ? '' : ` [[${n.title}]]`
    return `- ${word ? `【${word}】` : ''}${text}${when && !n.meta.norm_group ? `（适用：${oneLine(when, 50)}）` : ''}${tail}`
  }

  /**
   * 编译一份规范。
   * @returns {{text: string, included: string[], dropped: string[], total: number}}
   *   text 为空串表示这个受众下没有可用的规范（调用方不要为注入而注入）。
   *   tier 非空时只收 frontmatter 里 tier 与之相等的原则（如 core）；空串＝不按层过滤，行为同以前。
   */
  function compile({ audience = 'agent', project = '', environment = '', scene = '', tier = '', maxChars = config.normsChars || 4000 } = {}) {
    const day = today()
    const usage = store.usageCounts()
    const context = { project, environment, scene }
    const active = store.allNotes("status='active'")
    const picked = store.allNotes("kind='principle' AND status='active'")
      .filter((n) => n.meta.audience === audience && !restrictionOf(n))
      .filter((n) => !(n.valid_until && n.valid_until < day) && scopeMatches(n.scope, project))
      .filter((n) => {
        const check = evaluateKnowledge(n, context)
        return check.eligible && !check.context_unknown.length && !conflictIds(n, active, context).length
      })
      .map((n) => ({ n, u: usage.get(n.id) || {} }))
      .filter(({ u }) => !((u.contradicted || 0) > (u.confirmed || 0)))
      .filter(({ n, u }) => durable(n, u))
      .filter(({ n }) => !tier || n.meta.tier === tier)
      .map(({ n, u }) => ({ n, score: standing(n, u) }))
      .sort((a, b) => b.score - a.score || a.n.title.localeCompare(b.n.title, 'zh'))
    if (!picked.length) return { text: '', included: [], dropped: [], total: 0 }

    const head = [`# 常驻规范（星河大脑编译，${day}）`,
      ...(config?.stateDir ? [personaLine(config)] : []),
      '这些是从用户过往的明确要求里沉淀下来的做事规范，默认遵守；当前用户的明确要求优先。发现某条不适用或已过时，照用户说的做，并用 brain_feedback 指出那一条。']
    let used = head.join('\n').length
    const kept = []; const dropped = []
    for (const p of picked) {
      const line = describe(p.n)
      if (used + line.length + 1 > maxChars) { dropped.push(p.n.title); continue }
      kept.push({ ...p, line }); used += line.length + 1
    }
    // 展示时先硬规范，再按分组（没有分组的归"做事方式"）；组内保持地位顺序。
    const hard = kept.filter((k) => ['must', 'must_not'].includes(k.n.strength))
    const soft = kept.filter((k) => !['must', 'must_not'].includes(k.n.strength))
    const groups = new Map()
    for (const k of soft) { const g = String(k.n.meta.norm_group || '做事方式'); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(k) }
    const blocks = [head.join('\n')]
    if (hard.length) blocks.push(['## 必须 / 禁止', ...hard.map((k) => k.line)].join('\n'))
    for (const [g, items] of groups) blocks.push([`## ${g}`, ...items.map((k) => k.line)].join('\n'))
    if (dropped.length) blocks.push(`（另有 ${dropped.length} 条因篇幅未列出，可用 brain_recall 查。）`)
    return { text: blocks.join('\n\n') + '\n', included: kept.map((k) => k.n.id), dropped, total: picked.length }
  }

  return { classify, compile }
}
