/** 模型与向量客户端（OpenAI 兼容）。失败只抛错，绝不伪造结果。 */
export function createLlm(config) {
  /**
   * 模型链：config.llmChain 里按顺序列出的模型先用（好的模型），最后是 llmEndpoint/llmModel（本地兜底）。
   * 网络错误、超时、HTTP 429/5xx、401/403（没权限、没买）时换下一个；400 这类请求本身的错误不换，直接报。
   * 截断（TRUNCATED）也直接报：换模型不会让同一个请求变短。
   */
  const chain = [
    ...(Array.isArray(config.llmChain) ? config.llmChain : []).map((m) => ({
      endpoint: String(m.endpoint || '').replace(/\/+$/, ''), model: String(m.model || ''), apiKeyEnv: String(m.apiKeyEnv || ''),
      extraBody: m.extraBody || {}, timeoutMs: Number(m.timeoutMs || config.llmTimeoutMs),
    })).filter((m) => m.endpoint && m.model && (!m.apiKeyEnv || process.env[m.apiKeyEnv])),
    { endpoint: config.llmEndpoint, model: config.llmModel, apiKeyEnv: config.llmApiKeyEnv, extraBody: config.llmExtraBody || {}, timeoutMs: config.llmTimeoutMs },
  ]
  const state = { lastModel: '' }

  async function callOne(m, messages, { maxTokens, temperature }) {
    const headers = { 'Content-Type': 'application/json' }
    if (m.apiKeyEnv && process.env[m.apiKeyEnv]) headers.Authorization = `Bearer ${process.env[m.apiKeyEnv]}`
    const res = await fetch(`${m.endpoint}/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({ model: m.model, messages, temperature, max_tokens: maxTokens, stream: false, ...m.extraBody }),
      signal: AbortSignal.timeout(m.timeoutMs),
    })
    if (!res.ok) throw Object.assign(new Error(`模型 HTTP ${res.status}（${m.model}）`), { status: res.status })
    const data = await res.json()
    const choice = data?.choices?.[0]
    // 带"思考"的模型会把思考也算进输出额度；被截断的半截 JSON 必须当失败处理，不能硬解析。
    if (choice?.finish_reason === 'length') throw Object.assign(new Error('模型输出被截断（JSON 不完整）'), { code: 'TRUNCATED' })
    return choice?.message?.content ?? ''
  }

  const retryable = (e) => e.code !== 'TRUNCATED' && (!e.status || e.status === 401 || e.status === 403 || e.status === 408 || e.status === 429 || e.status >= 500)

  async function chat(messages, { maxTokens = config.llmMaxTokens, temperature = 0.1 } = {}) {
    const errors = []
    for (const [i, m] of chain.entries()) {
      try {
        const out = await callOne(m, messages, { maxTokens, temperature })
        state.lastModel = m.model
        return out
      } catch (e) {
        errors.push(`${m.model}: ${e.message}`)
        if (i === chain.length - 1 || !retryable(e)) throw Object.assign(new Error(errors.length > 1 ? `模型链全部失败：${errors.join('；')}` : e.message), { code: e.code, status: e.status })
      }
    }
  }

  /** @returns {Promise<Float32Array[]>} 已归一化的向量 */
  async function embed(inputs, { timeout = config.embedTimeoutMs } = {}) {
    if (!inputs.length) return []
    const res = await fetch(config.embedEndpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.embedModel, input: inputs }),
      signal: AbortSignal.timeout(timeout),
    })
    if (!res.ok) throw new Error(`向量 HTTP ${res.status}`)
    const data = await res.json()
    const rows = [...(data?.data || [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    if (rows.length !== inputs.length) throw new Error('向量数量与输入不一致')
    return rows.map((r) => normalize(Float32Array.from(r.embedding)))
  }
  return { chat, embed, chain: chain.map((m) => m.model), get lastModel() { return state.lastModel } }
}

export function normalize(v) {
  let n = 0
  for (let i = 0; i < v.length; i++) n += v[i] * v[i]
  n = Math.sqrt(n) || 1
  for (let i = 0; i < v.length; i++) v[i] /= n
  return v
}

export function dot(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

/** 从模型输出里取出 JSON 对象（容忍 ```json 围栏和前后废话）。 */
export function parseJsonObject(raw) {
  const s = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '')
  const a = s.indexOf('{'); const b = s.lastIndexOf('}')
  if (a < 0 || b <= a) throw new Error('模型没有返回 JSON')
  const obj = JSON.parse(s.slice(a, b + 1))
  if (!obj || typeof obj !== 'object') throw new Error('模型 JSON 不是对象')
  return obj
}
