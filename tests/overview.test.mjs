import assert from 'node:assert/strict'
import { setImmediate as wait } from 'node:timers/promises'
import { test } from 'node:test'
import { registerAiRoutes } from '../lib/ai.js'
import { analysisRules, analysisSkill } from '../lib/analysis-skill.js'
import { apply } from '../lib/index.js'
import { buildOverviewBatches } from '../lib/overview.js'

const report = {
  summary: '客户主要咨询退款和发货。',
  topics: ['退款', '发货'], issues: ['反馈等待时间长'], strengths: ['答复清晰'], actions: ['主动同步进度'],
}
const records = [
  { consumerId: 'private-id-1', content: '首条退款诉求', time: '2026-12-10T10:00:00+08:00' },
  { consumerId: 'private-id-2', content: '客服提醒。'.repeat(4500) + '长消息末尾标记', time: '2026-12-10T09:30:00+08:00' },
  { consumerId: 'private-id-1', content: '退款已处理', time: '2026-12-10T10:20:00+08:00' },
  { consumerId: 'private-id-3', content: '', file: 'https://example.test/private-attachment' },
]

function setup({ stream, rows = records, enabled = true } = {}) {
  const sent = []
  const llm = {
    async *stream(options) {
      sent.push(options)
      if (stream) yield* stream(options)
      else yield { type: 'text-delta', text: JSON.stringify(report) }
    },
  }
  const routes = registerAiRoutes({ get: () => llm }, {
    PREFIX: '/dsh-chat-inspector',
    readSettings: () => ({ ai: { enabled, provider: 'mock', model: 'test-model', maxTokens: 800 } }),
    readRecords: () => rows,
    versionOf: (input) => 'records-' + input.length,
    sameOrigin: (req) => req.local === true,
    readJson: async (req) => req.input,
    sendJson: (res, status, value) => { res.output = { status, value } },
  })
  async function request(method, path = '', input, local = true) {
    const res = {}
    const url = new URL('http://localhost/dsh-chat-inspector/ai/overview' + path)
    assert.equal(await routes({ method, input, local }, res, url), true)
    return res.output
  }
  return { request, sent, invalidate: routes.invalidateOverview }
}

const confirmation = { recordsVersion: 'records-4', provider: 'mock', model: 'test-model' }

async function awaitStatus(request, predicate) {
  for (let i = 0; i < 20; i++) {
    const { value } = await request('GET')
    if (predicate(value)) return value
    await wait()
  }
  assert.fail('全量分析任务未达到预期状态')
}

test('全量批次包含每条消息，长正文完整分段，附件地址和原始客户编号不发送', () => {
  const { batches, customers } = buildOverviewBatches(records)
  assert.equal(customers, 3)
  assert.ok(batches.length > 1)
  assert.ok(batches.every((text) => text.length <= 12000))
  const joined = batches.join('\n')
  for (let i = 1; i <= records.length; i++) assert.ok(joined.includes('消息 #' + i + ' |'))
  assert.ok(joined.includes('长消息末尾标记'))
  assert.ok(joined.includes('[附件]'))
  assert.ok(!joined.includes('private-id'))
  assert.ok(!joined.includes('private-attachment'))
  assert.ok(joined.indexOf('消息 #1 |') < joined.indexOf('消息 #3 |'))
})

test('全量预估与实际调用一致，多批完成后汇总并返回覆盖范围', async () => {
  const { request, sent, invalidate } = setup()
  assert.deepEqual(await request('GET'), { status: 200, value: { status: 'idle' } })
  const { value: plan } = await request('GET', '/plan')
  assert.ok(plan.batches > 1)
  assert.equal(plan.records, 4)
  const { status } = await request('POST', '', confirmation)
  assert.equal(status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'completed')
  assert.equal(job.records, records.length)
  assert.equal(job.customers, 3)
  assert.equal(job.completedBatches, plan.batches)
  assert.equal(job.completedCalls, plan.totalCalls)
  assert.equal(job.totalCalls, sent.length)
  assert.ok(sent.every(({ system }) => system.includes(analysisRules)))
  assert.deepEqual(job.report, report)
  assert.ok(sent.at(-1).system.includes('汇总'))
  assert.ok(sent.at(-1).messages[0].content[0].text.includes(report.topics[0]))
  invalidate()
  assert.equal((await request('GET')).value.status, 'idle')
})

test('未启用、记录或模型发生变化以及无同源许可时拒绝分析', async () => {
  const disabled = setup({ enabled: false })
  assert.equal((await disabled.request('POST', '', confirmation)).status, 400)
  const active = setup()
  assert.equal((await active.request('POST', '', { ...confirmation, recordsVersion: 'old' })).status, 409)
  assert.equal((await active.request('POST', '', { ...confirmation, model: 'changed' })).status, 409)
  assert.equal((await active.request('POST', '', confirmation, false)).status, 403)
  assert.equal(active.sent.length + disabled.sent.length, 0)
})

test('取消任务会停止继续发送剩余批次，同一时间只启动一个任务', async () => {
  const { request, sent } = setup({
    async *stream({ signal }) {
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      yield { type: 'finish', reason: { kind: 'aborted' } }
    },
  })
  assert.equal((await request('POST', '', confirmation)).status, 202)
  assert.equal((await request('POST', '', confirmation)).status, 409)
  assert.equal((await request('POST', '/cancel')).status, 200)
  const job = await awaitStatus(request, (value) => value.status === 'cancelled')
  assert.equal(job.completedBatches, 0)
  assert.equal(job.report, undefined)
  assert.equal(sent.length, 1)
})

test('任一批次输出无效时失败，不把部分结果标成全量报告', async () => {
  const { request } = setup({
    async *stream() { yield { type: 'text-delta', text: '{"summary":"缺少其它字段"}' } },
  })
  assert.equal((await request('POST', '', confirmation)).status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'failed')
  assert.equal(job.completedBatches, 0)
  assert.equal(job.report, undefined)
  assert.match(job.error, /完整的分析报告/)
})

test('插件将同一份客服分析 Skill 注册到 DSH 会话目录', () => {
  const skills = []
  apply({
    inject(services, register) {
      if (services[0] === 'skills') register({ skills: { register: (skill) => skills.push(skill) } })
    },
  })
  assert.deepEqual(skills, [analysisSkill])
  assert.equal(skills[0].name, 'customer-chat-analysis')
  assert.ok(skills[0].content.includes(analysisRules))
})
