/**
 * P3 AI 模块测试：纯逻辑 + 路由（全部用 mock llm，不消耗真实额度）。
 *
 * 被测代码是 lib/ai.js。运行：node --test tests/ai.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AI_INTERNALS, registerAiRoutes } from '../lib/ai.js'

const { parseModelJson } = AI_INTERNALS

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
    async *stream() {},
    ...overrides,
  }
}

function setup({ llm = makeMockLlm(), settings } = {}) {
  const deps = {
    sendJson: (res, status, value) => { res._out = { status, value } },
    readSettings: () => settings ?? { ai: { enabled: true, provider: 'mock', model: 'mock-model', maxTokens: 500 } },
    PREFIX: '/dsh-chat-inspector',
  }
  const handler = registerAiRoutes({ get: (n) => (n === 'llm' ? llm : undefined) }, deps)
  return { handler }
}

const STATUS_URL = new URL('http://x/dsh-chat-inspector/ai/status')

test('旧单会话分析路由已关闭', async () => {
  const { handler } = setup()
  const handled = await handler({ method: 'POST' }, {}, new URL('http://x/dsh-chat-inspector/ai/analyze'))
  assert.equal(handled, false)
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
