/** 模型与向量客户端（OpenAI 兼容）。失败只抛错，绝不伪造结果。 */
export function createLlm(config) {
  async function chat(messages, { maxTokens = config.llmMaxTokens, temperature = 0.1 } = {}) {
    const headers = { 'Content-Type': 'application/json' }
    if (config.llmApiKeyEnv && process.env[config.llmApiKeyEnv]) headers.Authorization = `Bearer ${process.env[config.llmApiKeyEnv]}`
    const res = await fetch(`${config.llmEndpoint}/chat/completions`, {
      method: 'POST', headers,
      body: JSON.stringify({ model: config.llmModel, messages, temperature, max_tokens: maxTokens, stream: false, ...(config.llmExtraBody || {}) }),
      signal: AbortSignal.timeout(config.llmTimeoutMs),
    })
    if (!res.ok) throw new Error(`模型 HTTP ${res.status}`)
    const data = await res.json()
    const choice = data?.choices?.[0]
    // 带"思考"的模型会把思考也算进输出额度；被截断的半截 JSON 必须当失败处理，不能硬解析。
    if (choice?.finish_reason === 'length') throw Object.assign(new Error('模型输出被截断（JSON 不完整）'), { code: 'TRUNCATED' })
    return choice?.message?.content ?? ''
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
  return { chat, embed }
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
