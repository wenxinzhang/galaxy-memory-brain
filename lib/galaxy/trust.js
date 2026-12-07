/**
 * 信任分级（借鉴 OKF v0.3 §5.2–5.3）。
 *
 * 大脑原有的 `verified: true|false` 保留不变（生命周期转正靠它），另加两组字段：
 *   generated:     { by: "model:<模型>" | "human:<id>" | "process:<名>", at: ISO 时间 }   谁、什么时候写出了当前内容
 *   verifications: [{ by, at, ref? }]                                                     谁、什么时候核对过
 * 字段名用 verifications 而不是 OKF 的 verified，避免和原有布尔值冲突；导出 OKF 时再映射。
 *
 * 分级（只看「当前」核对：at ≥ generated.at，内容被改写后旧核对自动失效）：
 *   human     有 human: 的当前核对                      → 人工审核
 *   machine   只有非 human 的当前核对，或旧卡 verified:true → 机器确认
 *   none      没有当前核对                               → 未核对
 */
export const TIERS = ['none', 'machine', 'human']
export const TIER_LABEL = { none: '未核对', machine: '机器确认', human: '人工审核' }
export const TIER_WEIGHT = { none: 0.85, machine: 1, human: 1.15 }

const ts = (v) => { const t = Date.parse(String(v || '')); return Number.isFinite(t) ? t : null }
const list = (v) => (Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : [])

export function trustTier(meta = {}) {
  const gen = ts(meta.generated?.at)
  const current = list(meta.verifications).filter((e) => e && e.by && ts(e.at) !== null && (gen === null || ts(e.at) >= gen))
  if (current.some((e) => String(e.by).startsWith('human:'))) return 'human'
  if (current.length) return 'machine'
  // 旧卡：没有 generated/verifications，只有布尔 verified —— 按机器确认处理（来自对话里的执行结果或用户确认）
  if (!meta.generated && !list(meta.verifications).length && meta.verified === true) return 'machine'
  return 'none'
}

/** 新写入或改写内容时调用：记录 generated；verified 为真时同时记一次机器核对。 */
export function stampGenerated(meta, { by, at = new Date().toISOString() } = {}) {
  const out = { ...meta, generated: { by: by || 'model:unknown', at } }
  if (meta.verified === true && !list(meta.verifications).length) out.verifications = [{ by: `process:${String(by || 'model').replace(/^\w+:/, '') || 'distill'}`, at, ref: list(meta.evidence)[0] || '' }]
  return out
}

/** 人工确认：追加一次 human: 核对。 */
export function addVerification(meta, { by, at = new Date().toISOString(), ref = '' }) {
  if (!by || !/^(human|process|model):/.test(by)) throw new Error('核对人要写成 human:<id>、process:<名> 或 model:<名>')
  return { ...meta, verifications: [...list(meta.verifications), { by, at, ...(ref ? { ref } : {}) }] }
}
