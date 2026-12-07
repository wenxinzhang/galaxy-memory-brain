/**
 * 入库准则：新提炼的知识和整库清洗共用这一套规则，避免两套标准对不上。
 *
 * 保留：流程、规则、决策、经验教训，以及用户自己的背景信息（设备、项目、环境、约定）。
 * 踢掉：通用常识实体、文件名/文档版本实体、临时状态、空泛教训、没被任何知识引用的孤立实体、
 *       同一出处反复提炼出来的重复卡。
 *
 * 被拒的条目不进向量库，只写进 `_系统/入库记录/`（JSON Lines），带原因与原始对话出处，方便回查。
 * 这里只放确定性规则；需要模型判断的（"是不是通用常识"）由调用方决定要不要问模型。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 文件名、脚本名：node-actions.js、check.ps1、legacy_server.py…… */
export const FILE_NAME = /\.(m?js|cjs|ts|tsx|jsx|py|ps1|cmd|bat|sh|json|ya?ml|toml|vue|css|scss|html|md|txt|log|csv|sql|java|go|rs|rb|php|c|cpp|h)$/i
/** 文档版本、草稿、带下划线的内部名：接口设计_v0.6.md、功能点拆分_草稿v0.1、_domain_candidates */
export const DOC_VERSION = /(^_)|([_\s-]?v\d+(\.\d+)+)|草稿|\.md\.md$/i
/** 产品名里带 .js 的（Node.js、Three.js、Vue.js）不是文件 */
export const PRODUCT_JS = /^[A-Z][A-Za-z]*\.js$/
/** 软件和模型本身的版本号（bge-small-zh-v1.5、Node.js v22）不算文档版本 */
export const SOFTWARE_TYPES = new Set(['工具', '模型资产', '推理引擎', '插件扩展'])
/** 正文太短，说不出它和用户有什么关系 */
export const MIN_ENTITY_DESC = 12

/** 用户自己的背景信息：这些类型默认保留，只要不是文件名或文档版本 */
export const BACKGROUND_TYPES = new Set(['硬件设备', '人物', '软件项目', '云服务', '知识库', '数据资产', '模型资产'])

/** 实体里明显的个人线索：登记过别名、手写、核实过、带地址或路径、提到"我/我们/用户" */
export function hasPersonalSignal(note) {
  const m = note.meta || {}
  if (['manual', 'verified'].includes(m.origin)) return true
  if (Array.isArray(m.aliases) && m.aliases.length) return true
  const body = String(note.body || '')
  return /\b\d{1,3}(\.\d{1,3}){3}\b|ssh |[A-Z]:\\|~\/|\/Users\/|用户的|我们的|主人|办公电脑|家里|本机/.test(body)
}

/**
 * 实体的确定性判定。返回 { keep, reason, needsModel }。
 * needsModel=true 表示规则判不了"是通用常识还是用户自己的"，需要模型判断。
 */
export function judgeEntity(note, { inbound = 0 } = {}) {
  const name = String(note.title || '')
  const desc = String(note.body || '').replace(/^# [^\n]*\n*/, '').trim()
  const type = String(note.meta?.type || '')
  const background = BACKGROUND_TYPES.has(type)
  if (FILE_NAME.test(name) && !PRODUCT_JS.test(name)) return { keep: false, reason: '文件名或脚本名，不是稳定对象' }
  if (DOC_VERSION.test(name) && !SOFTWARE_TYPES.has(type)) return { keep: false, reason: '文档版本、草稿或内部临时名' }
  if (hasPersonalSignal(note)) return { keep: true, reason: '带个人背景线索' }
  // 设备、项目、服务、人物……这些是用户的背景：不按孤立删，也不交给模型判"通用"
  if (background) return { keep: true, reason: '背景类型' }
  if (inbound === 0) return { keep: false, reason: '孤立实体：没有任何经验、原则或决策引用它' }
  if (desc.length < MIN_ENTITY_DESC) return { keep: false, reason: '描述过短，看不出与用户的关系' }
  return { keep: true, reason: '', needsModel: true }
}

export const GENERIC_SYSTEM = `你在给个人知识库做入库筛选。判断每个对象是"通用常识"还是"用户自己的背景"。
- generic：任何人都知道、模型本来就知道的公共对象，比如编程语言、常见框架、通用工具、公共服务本身（Python、Docker、Node.js、Windows、@types/three）。
- personal：用户自己的设备、项目、环境、账号、同事，或者描述里带有只对这个用户成立的信息（装在哪台机器、在哪个项目里怎么用、用户的约定）。
拿不准时选 personal（宁可多留，不误删）。
只输出 JSON：{"items":[{"i":1,"verdict":"generic|personal","why":"一句话"}]}`

/** 让模型批量判断"通用常识 / 个人背景"。模型失败就全部保留，绝不猜。 */
export async function judgeGenericBatch(llm, rows, parse) {
  if (!rows.length) return []
  const user = rows.map((r, i) => `${i + 1}. ${r.title}（${r.meta?.type || '对象'}）：${String(r.body || '').replace(/^# [^\n]*\n*/, '').replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')
  try {
    const out = parse(await llm.chat([{ role: 'system', content: GENERIC_SYSTEM }, { role: 'user', content: user }]))
    const by = new Map((Array.isArray(out.items) ? out.items : []).map((x) => [Number(x.i), x]))
    return rows.map((_, i) => {
      const v = by.get(i + 1)
      return v?.verdict === 'generic' ? { keep: false, reason: `通用常识：${String(v.why || '').slice(0, 60)}` } : { keep: true, reason: v ? '' : '模型未判定，保留' }
    })
  } catch {
    return rows.map(() => ({ keep: true, reason: '模型不可用，保留' }))
  }
}

/** 拒收记录：一行一条，按月分文件。只存标题、原因、出处，不存原文（原文在 _原始 里，可按出处回查）。 */
export function rejectLog(vaultDir, { now = () => new Date() } = {}) {
  const dir = join(vaultDir, '_系统', '入库记录')
  return (entry) => {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const at = now()
    const file = join(dir, `拒收-${at.toISOString().slice(0, 7)}.jsonl`)
    appendFileSync(file, JSON.stringify({ at: at.toISOString(), ...entry }) + '\n')
    return file
  }
}

/**
 * 评测题防泄漏：知识正文里不能出现评测集的原题，否则评测时会字面命中，测的就不是检索能力。
 * 读 `_系统/评测/gold.json` 的题面，正文里出现的整句替换成「（评测题已隐去）」。
 */
export function goldQuestions(vaultDir) {
  try {
    const items = JSON.parse(readFileSync(join(vaultDir, '_系统', '评测', 'gold.json'), 'utf8'))
    return [...new Set((Array.isArray(items) ? items : []).map((x) => String(x.q || '').trim()).filter((q) => q.length >= 4))]
  } catch { return [] }
}

export function stripGold(text, questions) {
  let out = String(text || ''); let hits = 0
  for (const q of questions) {
    if (!out.includes(q)) continue
    out = out.split(`「${q}」`).join('「（评测题已隐去）」').split(q).join('（评测题已隐去）')
    hits++
  }
  return { text: out, hits }
}
