/**
 * Evo 的窗口接口：已配对的外部应用（如 bug 修复看板）通过 /v1/windows/tasks 上报问题与修复结果。
 *
 *   evo-claim   { software, id, external_key } → 领取同一条已分诊的代码请求
 *   evo-intake  { software, external_key, feedback, kind?, source?, context? }  → 进化请求（delegated）
 *   evo-report  { software, external_key, attempt_ref, outcome, ... }           → 记录一次尝试
 *   evo-status  { software, external_key }                                      → 当前状态与相关经验标题
 *
 * 权限：窗口只能操作 executor 等于自己 app 名的软件——看板以 app=bug-board 配对，
 * 就只能写 executor=bug-board 的软件，不能冒充别的执行器，也碰不到本地执行的软件。
 */
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }) }

export function createEvoWindow(open) {
  let evo = null
  const get = () => (evo ??= open())

  return async function handle(operation, input, window) {
    const e = get()
    const name = typeof input.software === 'string' ? input.software : ''
    let soft
    try { soft = e.listSoftware().find((s) => s.software === name) } catch (err) { fail(err.message, 500) }
    if (!soft) fail(`软件未登记：${name || '（空）'}`, 404)
    if (soft.executor === 'local' || soft.executor !== window.app) fail(`窗口 ${window.app} 无权操作 ${name}`, 403)
    const actor = `window:${window.app}`
    try {
      if (operation === 'evo-claim') {
        const r = e.claim({ software: name, id: input.id, external_key: input.external_key, executor: window.app, actor })
        return { id: r.id, status: r.status, attempts: r.attempts, feedback: r.feedback, duplicate: !!r.duplicate }
      }
      if (operation === 'evo-intake') {
        const r = e.intake({ software: name, external_key: input.external_key, feedback: input.feedback, kind: input.kind || 'code', source: input.source === 'runtime' ? 'runtime' : 'user', context: input.context || {}, actor })
        return { id: r.id, status: r.status, duplicate: !!r.duplicate }
      }
      if (operation === 'evo-report') {
        const r = e.report({ ...input, software: name, actor })
        return { id: r.id, status: r.status, attempts: r.attempts, duplicate: !!r.duplicate }
      }
      if (operation === 'evo-status') {
        const row = e.list({ software: name }).find((x) => x.external_key === input.external_key)
        if (!row) return { status: 'unknown' }
        const r = e.show(row.id)
        return { id: r.id, status: r.status, attempts: r.attempts, reason: r.reason, note: r.note_path || null }
      }
    } catch (err) {
      fail(err.message, err.status || 400)
    }
    fail('unknown evo operation')
  }
}
