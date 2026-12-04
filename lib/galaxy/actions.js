/** Action meaning and the native executor binding share one versioned definition. */
import { createHash } from 'node:crypto'
export const MAX_ACTION_TEXT = 48_000
const path = { type: 'string', minLength: 1, maxBytes: 512, description: '授权范围内的文件路径；工作区模式为相对路径，整机模式为绝对路径' }
const digest = { type: 'string', pattern: '^[a-f0-9]{64}$', description: '小写 SHA-256 摘要' }
const common = {
  preconditions: ['执行端已配对、未撤销且声明对应能力', '路径在执行端授权范围内',
    '目标为普通文件，路径和文件类型由执行端现场检查', '文本为 UTF-8，大小不超过 48000 字节'],
  errors: ['outside_workspace', 'unsafe_workspace_path', 'unsafe_workspace_file', 'file_missing',
    'file_changed', 'file_too_large', 'version_mismatch', 'invalid_text', 'local_file_error',
    'invalid_machine_path', 'local_fixed_drive_required', 'unsupported_action'],
}
const contracts = [
  {
    id: 'file.read', version: 1, title: '读取文本文件或摘要', effect: 'read',
    input_schema: { type: 'object', additionalProperties: false, required: ['path'], properties: { path, digest_only: { type: 'boolean', default: false } } },
    ...common,
    affects: [{ concept: 'file', operation: 'read', target_parameter: 'path', changes_content: false }],
    result: { success: { ok: true, digest, text: 'digest_only=false 时返回正文；旧端在摘要模式回传的正文会被忽略' },
      failure: { ok: false, error: '错误码' } },
    verification: { action_report: '正文模式核对正文 SHA-256；摘要模式接受已配对执行端回报的摘要',
      trust_boundary: '回报来自执行端，不构成独立第三方证明' },
    executor: { protocol: 'galaxy-link/1', operation: 'file.read', scopes: ['workspace', 'machine'] },
  },
  {
    id: 'file.write', version: 1, title: '按前置版本写入文本文件', effect: 'write',
    input_schema: { type: 'object', additionalProperties: false, required: ['path', 'text'], properties: {
      path, text: { type: 'string', maxBytes: MAX_ACTION_TEXT }, previous: digest,
    } },
    ...common,
    preconditions: [...common.preconditions, '已有文件必须提供检查得到的 previous 摘要',
      'previous 缺省只允许新建；并发变化由执行端拒绝写入'],
    affects: [{ concept: 'file', operation: 'create_or_replace', target_parameter: 'path', changes_content: true }],
    result: { success: { ok: true, digest, text: '不返回正文' }, failure: { ok: false, error: '错误码' } },
    verification: { action_report: '回报摘要与目标文本 SHA-256 一致，且不附带正文',
      mission_acceptance: '文件目标仍需另一次 file.read 核验；写入回报不能替代完整任务验收',
      unknown_result: '先核对现场，不自动重发写入' },
    executor: { protocol: 'galaxy-link/1', operation: 'file.write', scopes: ['workspace', 'machine'] },
  },
]

export function actionContracts() { return structuredClone(contracts) }

export function actionContractSnapshot(action, worker) {
  const definition = actionContracts().find(c => c.id === action)
  if (!definition || !worker.capabilities.includes(action) || !definition.executor.scopes.includes(worker.scope)) {
    throw new Error('No compatible action binding')
  }
  return { version: definition.version, definition_hash: createHash('sha256').update(JSON.stringify(definition)).digest('hex'),
    definition, binding: { worker: worker.id, platform: worker.platform, scope: worker.scope,
      protocol: definition.executor.protocol, operation: definition.executor.operation },
    version_confirmation: 'not_reported' }
}

export function validateActionTask(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) return { ok: false, error: 'invalid task object' }
  const contract = contracts.find(c => c.id === task.action)
  if (!contract) return { ok: false, error: 'unsupported action' }
  const { properties, required } = contract.input_schema
  const keys = Object.keys(task)
  if (keys.some(key => !['action', 'contract_snapshot', ...Object.keys(properties)].includes(key))) {
    return { ok: false, error: 'unknown action parameter' }
  }
  const value = { action: contract.id }
  for (const [key, rule] of Object.entries(properties)) {
    const input = task[key]
    if (input === undefined && !required.includes(key)) continue
    if (typeof input !== rule.type || (rule.minLength && input.length < rule.minLength)
      || (rule.maxBytes && Buffer.byteLength(input) > rule.maxBytes)
      || (rule.pattern && !new RegExp(rule.pattern).test(input))) return { ok: false, error: 'invalid ' + key }
    value[key] = input
  }
  return { ok: true, value }
}
