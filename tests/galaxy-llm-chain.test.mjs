import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createLlm } from '../lib/galaxy/llm.js'

/** 起一个假的 OpenAI 兼容服务：按 model 名决定返回什么。 */
async function fakeServer(t, behave) {
  const seen = []
  const srv = createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d }).on('end', () => {
      const { model } = JSON.parse(body); seen.push(model)
      const [status, content, finish = 'stop'] = behave(model)
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(status === 200 ? { choices: [{ message: { content }, finish_reason: finish }] } : { error: content }))
    })
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  t.after(() => srv.close())
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, seen }
}

const base = (url, chain) => ({ llmEndpoint: url, llmModel: 'local', llmApiKeyEnv: '', llmExtraBody: {}, llmTimeoutMs: 5000, llmMaxTokens: 100, llmChain: chain })

test('好的模型可用时用它，本地不被调用', async (t) => {
  const { url, seen } = await fakeServer(t, (m) => [200, `from ${m}`])
  const llm = createLlm(base(url, [{ endpoint: url, model: 'strong' }]))
  assert.equal(await llm.chat([{ role: 'user', content: 'x' }]), 'from strong')
  assert.deepEqual(seen, ['strong'])
  assert.equal(llm.lastModel, 'strong')
})

test('好的模型 5xx / 403 未购买 → 依次降级到本地兜底', async (t) => {
  const { url, seen } = await fakeServer(t, (m) => (m === 'a' ? [503, 'busy'] : m === 'b' ? [403, 'AccessDenied.Unpurchased'] : [200, `from ${m}`]))
  const llm = createLlm(base(url, [{ endpoint: url, model: 'a' }, { endpoint: url, model: 'b' }]))
  assert.equal(await llm.chat([{ role: 'user', content: 'x' }]), 'from local')
  assert.deepEqual(seen, ['a', 'b', 'local'])
  assert.equal(llm.lastModel, 'local')
})

test('400 请求错误不降级，直接报；截断也不降级', async (t) => {
  const { url, seen } = await fakeServer(t, (m) => (m === 'a' ? [400, 'bad'] : [200, '{"x":', 'length']))
  await assert.rejects(() => createLlm(base(url, [{ endpoint: url, model: 'a' }])).chat([]), /HTTP 400/)
  assert.deepEqual(seen, ['a'])
  await assert.rejects(() => createLlm(base(url, [])).chat([]), (e) => e.code === 'TRUNCATED')
})

test('apiKeyEnv 指向的环境变量没设 → 跳过这一项（比如 launchd 里没有密钥）', () => {
  delete process.env.NO_SUCH_KEY_FOR_TEST
  const llm = createLlm(base('http://x/v1', [{ endpoint: 'http://y/v1', model: 'strong', apiKeyEnv: 'NO_SUCH_KEY_FOR_TEST' }]))
  assert.deepEqual(llm.chain, ['local'])
})
