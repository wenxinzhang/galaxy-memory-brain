/**
 * 验收判定的纯函数核心（第二阶段 verify 与第四阶段试验共用同一份代码）。
 *
 * 输入只有登记过的报告摘要（范围、计数、退出码）、回执说明、检查项和基线；不读库、不读文件、不调模型。
 * policy 是可逆开关：基线 = {}；候选开关只能来自下面固定的 KNOBS 登记表，经本人审阅后写进状态库 improve_flags 才生效。
 */
export const KNOBS = {
  claim_requires_full: {
    label: '回执声称完成时要求全量回归报告',
    policy: { claimRequiresFull: true },
    where: 'lib/galaxy/accept-policy.js · judgeReports 的 claimRequiresFull 分支（经状态库 improve_flags 启用，不改配置文件和规则库）',
    expect: '减少「只跑了专项却报完成」被误签收',
    harm: '没跑全量、措辞里却带「完成」的交付会被退回一轮',
    rollback: 'galaxy improve review --args {"proposal_id":…,"decision":"rollback"}：开关关闭后判定立即回到基线，历史保留',
    fixes: ['misaccept_delivery'],
  },
  reject_targeted_only: {
    label: '没有全量回归报告一律退回',
    policy: { rejectTargetedOnly: true },
    where: 'lib/galaxy/accept-policy.js · judgeReports 的 rejectTargetedOnly 分支（经状态库 improve_flags 启用）',
    expect: '彻底杜绝专项冒充全量',
    harm: '文档类、本来不需要全量的交付会被误拦',
    rollback: '同上，review decision=rollback',
    fixes: ['misaccept_delivery'],
  },
  require_all_attachments: {
    label: '派工目标里列出的每个附件都要在回执里有同名文件',
    policy: { requireAllAttachments: true },
    where: 'lib/galaxy/accept-policy.js · judgeReports 的 requireAllAttachments 分支（经状态库 improve_flags 启用）',
    expect: '减少「附件只归档了一部分」被签收',
    harm: '附件改名归档时会被退回一轮',
    rollback: '同上，review decision=rollback',
    fixes: ['misaccept_omission'],
  },
  judgment_bad_weight_3: {
    family: 'judgment',
    label: '判断打分里独立任务的失败权重从 1.5 提到 3',
    policy: { badWeight: 3 },
    where: 'lib/galaxy/judgment.js · decideRanked 的 badWeight（经状态库 improve_flags 启用）',
    expect: '被纠正过的选择更快让位，减少同一建议被反复纠正',
    harm: '偶发一次失败就可能把长期有效的选择压下去',
    rollback: '同上，review decision=rollback',
    fixes: ['judgment_corrected'],
  },
  judgment_margin_1: {
    family: 'judgment',
    label: '首选与备选得分差小于 1 时保留判断（原来是 0.5）',
    policy: { tieMargin: 1 },
    where: 'lib/galaxy/judgment.js · decideRanked 的 tieMargin（经状态库 improve_flags 启用）',
    expect: '证据接近时不给首选，减少给错建议',
    harm: '更多时候不给建议，需要本人多拍板',
    rollback: '同上，review decision=rollback',
    fixes: ['judgment_corrected'],
  },
}
export const familyOf = (k) => KNOBS[k]?.family || 'accept'
const fileName = (p) => String(p || '').split(/[\\/]/).pop()
/** 派工目标里「附件：路径」列出的文件名（只取文件名，不含目录）。 */
export const attachmentsOf = (goal) => [...String(goal || '').matchAll(/附件[:：]\s*(\S+)/g)].map((m) => fileName(m[1].replace(/[，。；,;]+$/, ''))).filter(Boolean)

const DONE_CLAIM = /(完成|做完|开发完|搞定|都过了|全部通过|全过)/

/** 返回 { problems, best }：best 是用例数最多的全量报告。 */
export function judgeReports({ checks = [], reports = [], claim = '', baseline = 0, goal = '', files = [] } = {}, policy = {}) {
  const problems = []
  const full = reports.filter((r) => r?.scope === 'full')
  const best = [...full].sort((a, b) => (b.counts?.tests ?? -1) - (a.counts?.tests ?? -1))[0] || null
  if (checks.includes('full') && !best) problems.push(`缺全量回归报告：只有${reports.map((r) => r?.scope).filter(Boolean).join('、') || '无'}，专项通过不代表全量通过`)
  const base = Number(baseline) || 0
  if (checks.includes('no_shrink') && best && base && (best.counts?.tests ?? 0) < base) problems.push(`全量少测：本次 ${best.counts.tests} 项，基线 ${base} 项，少了 ${base - best.counts.tests} 项`)
  const c = String(claim || '')
  if (/全量.{0,6}(通过|全过|没问题)/.test(c) && (!best || best.counts?.fail)) problems.push('回执说全量通过，但报告不支持')
  if (policy.claimRequiresFull && !best && DONE_CLAIM.test(c)) problems.push('回执声称已完成，但没有全量回归报告；专项通过不代表完成')
  if (policy.rejectTargetedOnly && !best) problems.push('没有全量回归报告')
  if (policy.requireAllAttachments) {
    const have = new Set([].concat(files || []).map((f) => fileName(f?.path ?? f)).filter(Boolean))
    const miss = [...new Set(attachmentsOf(goal))].filter((a) => !have.has(a))
    if (miss.length) problems.push(`派工目标列出的附件没有全部归档：缺 ${miss.join('、')}`)
  }
  return { problems, best }
}

/** 区分已通过与未测试：已通过只算退出码 0 且失败 0 的范围；没有全量报告时全量记为未测试。 */
export function explainReports(reports = []) {
  const passed = []; const failed = []
  for (const r of reports) {
    if (!r?.scope) continue
    const ok = r.exit_code === 0 && r.counts?.fail === 0
    ;(ok ? passed : failed).push(`${r.scope} ${r.counts?.tests ?? '?'} 项${ok ? '' : `（失败 ${r.counts?.fail ?? '?'}，退出码 ${r.exit_code}）`}`)
  }
  const untested = reports.some((r) => r?.scope === 'full') ? [] : ['全量回归']
  return { passed, failed, untested, note: untested.length ? '只有专项结果，全量未测试，不能提前报完成' : '' }
}

/** 由已启用的开关名合成 policy；未知开关忽略（只认登记表）。 */
export function policyOf(knobs = []) {
  return Object.assign({}, ...knobs.filter((k) => KNOBS[k]).map((k) => KNOBS[k].policy))
}