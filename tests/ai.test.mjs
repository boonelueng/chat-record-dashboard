/**
 * P3 AI 模块测试：纯逻辑 + 路由（全部用 mock llm，不消耗真实额度）。
 *
 * 被测代码是 lib/ai.js。运行：node --test tests/ai.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AI_INTERNALS, buildRecordSig, registerAiRoutes } from '../lib/ai.js'

const { buildConversationText, parseModelJson, renderMessage, MAX_INPUT_CHARS } = AI_INTERNALS

/* ── 消息渲染与文本组装 ── */

test('消息渲染：多行内容压成单行', () => {
  const line = renderMessage({ sender: 'A', content: 'a\nb\r\nc' }, 0)
  assert.ok(!line.includes('\n'))
  assert.ok(line.includes('a b c'))
})

test('消息渲染：空正文使用附件占位符，不发送附件地址', () => {
  const rendered = renderMessage({ sender: 'A', content: '', file: 'https://example.test/attachment' }, 0)
  assert.ok(rendered.includes('[附件]'))
  assert.ok(!rendered.includes('https://example.test'))
})

test('消息渲染：超长内容被截断并加省略号', () => {
  const line = renderMessage({ sender: 'A', content: 'x'.repeat(1000) }, 0)
  assert.ok(line.includes('…'))
  assert.ok(line.length < 500)
})

test('文本组装：超长会话被截断且不超上限', () => {
  const many = Array.from({ length: 400 }, () => ({ sender: 'S', time: '2026-01-01', content: 'y'.repeat(200) }))
  const built = buildConversationText(many)
  assert.equal(built.truncated, true)
  assert.ok(built.text.length <= MAX_INPUT_CHARS)
  assert.ok(built.included < many.length)
})

test('文本组装：短会话完整保留且不标记截断', () => {
  const short = [{ sender: 'S', content: 'hi' }, { sender: 'S', content: 'ok' }]
  const built = buildConversationText(short)
  assert.equal(built.truncated, false)
  assert.equal(built.included, 2)
})

/* ── 模型输出 JSON 解析容错 ── */

test('JSON 解析：纯 JSON', () => {
  assert.deepEqual(parseModelJson('{"a":1}'), { a: 1 })
})

test('JSON 解析：剥离 Markdown 代码围栏', () => {
  assert.deepEqual(parseModelJson('```json\n{"a":1}\n```'), { a: 1 })
})

test('JSON 解析：忽略前后废话', () => {
  assert.deepEqual(parseModelJson('好的，结果如下：{"a":1} 希望有帮助'), { a: 1 })
})

test('JSON 解析：容忍尾随逗号', () => {
  assert.deepEqual(parseModelJson('{"a":1,}'), { a: 1 })
})

test('JSON 解析：无效输入返回 null', () => {
  assert.equal(parseModelJson(''), null)
  assert.equal(parseModelJson('完全不是 JSON'), null)
  assert.equal(parseModelJson('[1,2]'), null, '数组不算对象')
  assert.equal(parseModelJson(null), null)
})

/* ── 路由 ── */

const records = [
  { consumerId: '1001', sender: '买家', type: '文本', content: '我要退款', file: '', time: '2026-01-01 10:00:00' },
  { consumerId: '1001', sender: '客服', type: '文本', content: '好的马上处理', file: '', time: '2026-01-01 10:01:00' },
]

function makeMockLlm(overrides = {}) {
  return {
    async listProviders() { return [{ id: 'mock', name: 'Mock Provider' }] },
    async listModels() { return [{ id: 'mock-model', name: 'Mock Model' }] },
    stream(options) {
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '{"summary":"' }
        yield { type: 'text-delta', index: 0, text: '客人要退款' }
        yield { type: 'text-delta', index: 0, text: '","intent":"退款","sentiment":"负面","keyPoints":["退款"]}' }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
    ...overrides,
  }
}

const annotationKey = encodeURIComponent(buildRecordSig(records[0]))

function setup({ llm = makeMockLlm(), settings, body, writeError } = {}) {
  let written = null
  const deps = {
    sendJson: (res, status, value) => { res._out = { status, value } },
    readJson: async () => body ?? { mode: 'summary', sigs: records.map(buildRecordSig), key: annotationKey },
    sameOrigin: () => true,
    readRecords: () => records,
    readAnnotations: () => ({}),
    writeAnnotations: (map) => {
      if (writeError) throw writeError
      written = map
    },
    readSettings: () => settings ?? { ai: { enabled: true, provider: 'mock', model: 'mock-model', maxTokens: 500 } },
    PREFIX: '/dsh-chat-inspector',
  }
  const handler = registerAiRoutes({ get: (n) => (n === 'llm' ? llm : undefined) }, deps)
  return { handler, getWritten: () => written }
}

const ANALYZE_URL = new URL('http://x/dsh-chat-inspector/ai/analyze')
const STATUS_URL = new URL('http://x/dsh-chat-inspector/ai/status')
const callPost = async (handler) => {
  const res = { _out: null }
  const handled = await handler({ method: 'POST', headers: {} }, res, ANALYZE_URL)
  return { handled, res }
}

test('analyze：正常返回结构化结果、usage 与写入标注', async () => {
  const { handler, getWritten } = setup()
  const { handled, res } = await callPost(handler)
  assert.equal(handled, true)
  assert.equal(res._out.status, 200)
  assert.equal(res._out.value.result.intent, '退款')
  assert.equal(res._out.value.usage.outputTokens, 20)
  assert.equal(res._out.value.saved, true)
  assert.ok(getWritten()[annotationKey].ai, '应写入 annotations.ai')
})

test('analyze：写盘失败时保留模型结果并标记未保存', async () => {
  const { handler } = setup({ writeError: new Error('disk full') })
  const { res } = await callPost(handler)
  assert.equal(res._out.value.saved, false)
  assert.equal(res._out.value.result.intent, '退款')
})

test('analyze：请求体形状正确（provider/model/system/messages 文本块）', async () => {
  let seen = null
  const llm = makeMockLlm({ stream(options) { seen = options; return makeMockLlm().stream() } })
  const { handler } = setup({ llm })
  await callPost(handler)
  assert.equal(seen.provider, 'mock')
  assert.equal(seen.model, 'mock-model')
  assert.ok(seen.system.includes('JSON'))
  assert.equal(seen.messages[0].role, 'user')
  assert.equal(seen.messages[0].content[0].type, 'text')
  assert.equal(typeof seen.messages[0].content[0].text, 'string')
})

test('analyze：AI 关闭时 403', async () => {
  const { handler } = setup({ settings: { ai: { enabled: false, provider: '', model: '', maxTokens: 800 } } })
  const { res } = await callPost(handler)
  assert.equal(res._out.status, 403)
})

test('analyze：未配置模型时 400', async () => {
  const { handler } = setup({ settings: { ai: { enabled: true, provider: '', model: '', maxTokens: 800 } } })
  const { res } = await callPost(handler)
  assert.equal(res._out.status, 400)
})

test('analyze：模型错误终态返回 502 且带错误码', async () => {
  const llm = makeMockLlm({
    stream() {
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'QUOTA_EXCEEDED' } } }
      })()
    },
  })
  const { handler } = setup({ llm })
  const { res } = await callPost(handler)
  assert.equal(res._out.status, 502)
  assert.match(res._out.value.error, /QUOTA_EXCEEDED/)
})

test('analyze：没有选中消息时 400', async () => {
  const { handler } = setup({ body: { mode: 'summary', sigs: [], key: 'k1' } })
  const { res } = await callPost(handler)
  assert.equal(res._out.status, 400)
})

test('analyze：选中的消息不存在时 400', async () => {
  const { handler } = setup({ body: { mode: 'summary', sigs: ['不存在的签名'], key: 'k1' } })
  const { res } = await callPost(handler)
  assert.equal(res._out.status, 400)
})

test('analyze：模型输出非 JSON 时保留 raw 而不报错', async () => {
  const llm = makeMockLlm({
    stream() {
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: '这不是 JSON' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  })
  const { handler } = setup({ llm })
  const { res } = await callPost(handler)
  assert.equal(res._out.status, 200)
  assert.equal(res._out.value.parsed, false)
  assert.ok(typeof res._out.value.raw === 'string')
})

test('status：返回 provider/model 列表与 llm 可用性', async () => {
  const { handler } = setup()
  const res = { _out: null }
  await handler({ method: 'GET', headers: {} }, res, STATUS_URL)
  assert.equal(res._out.value.providers.length, 1)
  assert.equal(res._out.value.models.length, 1)
  assert.equal(res._out.value.llmAvailable, true)
})

test('status：llm 缺失时标记不可用但不崩溃', async () => {
  let written = null
  const deps = {
    sendJson: (res, status, value) => { res._out = { status, value } },
    readJson: async () => ({}),
    sameOrigin: () => true,
    readRecords: () => records,
    readAnnotations: () => ({}),
    writeAnnotations: (m) => { written = m },
    readSettings: () => ({ ai: { enabled: false, provider: '', model: '', maxTokens: 800 } }),
    PREFIX: '/dsh-chat-inspector',
  }
  const handler = registerAiRoutes({ get: () => undefined }, deps)
  const res = { _out: null }
  await handler({ method: 'GET', headers: {} }, res, STATUS_URL)
  assert.equal(res._out.value.llmAvailable, false)
  assert.deepEqual(res._out.value.providers, [])
})

/* ── status 的 provider 取数：切换 provider 时模型列表必须跟着变 ── */

function makeMultiProviderLlm() {
  return {
    async listProviders() {
      return [{ id: 'prov-a', name: 'A' }, { id: 'prov-b', name: 'B' }]
    },
    async listModels(provider) {
      if (provider === 'prov-a') return [{ id: 'model-a1', name: 'A1' }, { id: 'model-a2', name: 'A2' }]
      if (provider === 'prov-b') return [{ id: 'model-b1', name: 'B1' }]
      return []
    },
    stream() { return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } } })() },
  }
}

function statusHandler({ provider = '', llm } = {}) {
  const deps = {
    sendJson: (res, status, value) => { res._out = { status, value } },
    readJson: async () => ({}),
    sameOrigin: () => true,
    readRecords: () => records,
    readAnnotations: () => ({}),
    writeAnnotations: () => {},
    readSettings: () => ({ ai: { enabled: true, provider, model: '', maxTokens: 800 } }),
    PREFIX: '/dsh-chat-inspector',
  }
  return registerAiRoutes({ get: (n) => (n === 'llm' ? (llm || makeMultiProviderLlm()) : undefined) }, deps)
}

async function askStatus(handler, qs) {
  const res = { _out: null }
  await handler({ method: 'GET', headers: {} }, res, new URL(`http://x/dsh-chat-inspector/ai/status${qs ? '?' + qs : ''}`))
  return res._out.value
}

test('status：?provider= 指定时应返回该 provider 的模型', async () => {
  const v = await askStatus(statusHandler(), 'provider=prov-b')
  assert.equal(v.modelsProvider, 'prov-b')
  assert.deepEqual(v.models.map(m => m.id), ['model-b1'])
})

test('status：切换 provider 不会串台（A→B 模型必须不同）', async () => {
  const h = statusHandler()
  const a = await askStatus(h, 'provider=prov-a')
  const b = await askStatus(h, 'provider=prov-b')
  assert.deepEqual(a.models.map(m => m.id), ['model-a1', 'model-a2'])
  assert.deepEqual(b.models.map(m => m.id), ['model-b1'])
  assert.notDeepEqual(a.models, b.models, '两个 provider 的模型列表不应相同')
})

test('status：未传 provider 时回退第一个', async () => {
  const v = await askStatus(statusHandler(), '')
  assert.equal(v.modelsProvider, 'prov-a')
  assert.equal(v.models.length, 2)
})

test('status：已保存 provider 优先于第一个', async () => {
  const v = await askStatus(statusHandler({ provider: 'prov-b' }), '')
  assert.equal(v.modelsProvider, 'prov-b')
  assert.deepEqual(v.models.map(m => m.id), ['model-b1'])
})

test('status：显式参数优先于已保存配置', async () => {
  const v = await askStatus(statusHandler({ provider: 'prov-b' }), 'provider=prov-a')
  assert.equal(v.modelsProvider, 'prov-a')
})

test('status：未知 provider 返回空模型但保留 provider 列表', async () => {
  const v = await askStatus(statusHandler(), 'provider=not-exist')
  assert.equal(v.models.length, 0)
  assert.equal(v.providers.length, 2)
})
