/**
 * 程序性经验的结构化适用条件（自主学习第一版只支持「修改文件内容」这一种动作）。
 *
 * - 卡片侧：自主学习写卡时由程序（不是模型）写入 meta.applicability = { schema, action, excludes }。
 * - 请求侧：detectAction(query) 用确定性规则保守地识别「明确要求修改某个文件内容」的请求；
 *   拿不准就返回 null（纯读取、问怎么做、引用/举例、否定/暂缓、混合多动作、多个文件、没有文件路径都不触发）。
 * - 召回侧：只有两边都对得上，才给这张卡一份独立的适用性证据（见 brief.js 的 actionFit）。普通经验不受影响。
 * 规则只看用户请求原文：引号里的内容（要改的旧值/新值）先抹掉再判断，免得值里的字词触发否定或动作词。
 * 识别结果只用来决定「这条经验适不适用」，不是执行授权：不会替智能体执行任何动作，也不改变宿主的权限与确认流程。
 */
export const APPLICABILITY_SCHEMA = 'self-learn.procedure/v1'
export const FILE_EDIT = 'file.edit_content'
export const FILE_EDIT_EXCLUDES = ['read_only', 'question', 'negated_or_deferred', 'already_done', 'outbound_or_mixed', 'quoted_or_example', 'mixed_actions', 'multiple_files', 'no_file']

const QUOTED = /「[^」]*」|“[^”]*”|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|『[^』]*』/g
// 文件路径：可带目录，扩展名以字母开头（排除 5.0、v2.4 这类数值）
const PATH = /(?:^|[^\w./-])((?:[\w-]+\/)*[\w.-]*[\w-]\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/-])/g
// 「把/将 X 改成 Y」「X 应该是 Y，替换掉」这类明确的内容修改说法
const EDIT = /(改为|改成|改作|换成|换为|替换为|替换成|替换掉|更新为|更新成|修改为|修改成|更正为|改写为)/
// 「其余保持不变 / 别的别动」是对改动范围的限定，不是否定，先去掉
const KEEP_REST = /(?:文件)?(?:其余|其他|别的|剩下的?)(?:内容|部分|行)?(?:都|均|一律)?(?:保持不变|原样保留|不变|别动|不动|不要动|别改|不要改)|(?:不要|别|不用)(?:改|动)(?:文件)?(?:其余|其他|别的|剩下的?)(?:内容|部分|行|地方)/g
const NEGATED = /(不要|别|不用|无需|不需要|不必|先别|暂时不|暂不|先不|禁止|切勿|勿|没必要|用不着)[^，。；,;！!？?]{0,30}?(改|修改|动|替换|更新|写|编辑)|保持[^，。；,;]{0,20}原样|维持原样|原封不动|^\s*(先别|别|不要|不用|暂不|先不|暂时不|勿)|先别|暂缓|下周再|以后再|稍后再|回头再|改天|待办|先放着|不急着|等我确认|等确认/
const READ_ONLY = /只需回答|只读|只看|只要回答|阅读[^。]*回答|告诉我|解释一下|是什么|是多少|是谁|有哪些/
// 已完成的叙述：说的是已经改过了，不是要现在改
const DONE = /已经|已把|已将|已改|改好了|改完了|换好了|替换好了|刚刚|刚才|之前|上次|昨天|早就|(改为|改成|换成|替换为|更新为|修改为)[^，。；,;]{0,20}了[。！!]?\s*$/
const QUESTION = /怎么|如何|怎样|能否|能不能|可不可以|可以吗|是否|为什么|吗[？?]?$|[？?]\s*$/
const QUOTE_OR_EXAMPLE = /例如|比如|举例|举个例|示例|样例|引用|原文|写着|这句话|这段话|这句|文中|翻译|润色|如果要|假如|假设|譬如/
const MIXED = /(然后|并且|并|同时|再|顺便|接着|之后)\s*(运行|执行|部署|提交|推送|删除|重启|发布|安装|测试|编译|构建|上传|下载|发|commit|push|deploy|run)|发给|发送|转发|转给|抄送|分享给|邮件|上传|\b(rm|git|npm|sudo|curl|docker)\b|删除|部署|提交|推送|重启|发布/

/** @returns {{action: string, file: string, evidence: string[]} | null} */
export function detectAction(query) {
  const raw = String(query || '')
  if (!raw.trim() || raw.length > 600) return null
  const text = raw.replace(QUOTED, '「」')
  const files = [...new Set([...text.matchAll(PATH)].map((m) => m[1]))]
  if (files.length !== 1) return null
  const verb = EDIT.exec(text)
  if (!verb) return null
  const scoped = text.replace(KEEP_REST, '')
  if (NEGATED.test(scoped) || DONE.test(scoped) || READ_ONLY.test(scoped) || QUESTION.test(scoped) || QUOTE_OR_EXAMPLE.test(scoped) || MIXED.test(scoped)) return null
  return { action: FILE_EDIT, file: files[0], evidence: [`edit_verb:${verb[1]}`, `file:${files[0]}`] }
}

/** 卡片的适用条件是否与请求动作对得上（只认程序写入的版本化结构）。 */
export function applicabilityFits(note, act) {
  const a = note?.meta?.applicability
  return !!act && !!a && typeof a === 'object' && a.schema === APPLICABILITY_SCHEMA && a.action === act.action && note.meta.origin === 'self_learned' && note.kind === 'experience'
}

export function fileEditApplicability() {
  return { schema: APPLICABILITY_SCHEMA, action: FILE_EDIT, excludes: FILE_EDIT_EXCLUDES }
}
