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

function setup({ stream, rows = records, enabled = true, words = [] } = {}) {
  const sent = []
  let annotations = {}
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
    readSensitive: () => ({ words }),
    readAnnotations: () => annotations,
    writeAnnotations: (value) => { annotations = value },
    versionOf: (input) => 'records-' + input.length,
    sameOrigin: (req) => req.local === true,
    readJson: async (req) => req.input,
    sendJson: (res, status, value) => { res.output = { status, value } },
  })
  async function request(method, path = '', input, local = true) {
    const res = {}
    const url = new URL('http://localhost/dsh-chat-inspector/ai' + (path.startsWith('/reviews') ? path : '/overview' + path))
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
  assert.equal(Object.hasOwn(plan, 'preview'), false)
  const { value: firstPreview } = await request('GET', '/plan?preview=0')
  assert.equal(sent.length, 0)
  assert.equal((await request('GET', '/plan?preview=999')).status, 400)
  const { status } = await request('POST', '', confirmation)
  assert.equal(status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'completed')
  assert.equal(job.records, records.length)
  assert.equal(job.customers, 3)
  assert.equal(job.completedBatches, plan.batches)
  assert.equal(job.completedCalls, plan.totalCalls)
  assert.equal(job.totalCalls, sent.length)
  assert.equal(firstPreview.preview, sent[0].messages[0].content[0].text)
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
  const { request, sent } = setup({
    async *stream() { yield { type: 'text-delta', text: '{"summary":"缺少其它字段"}' } },
  })
  assert.equal((await request('POST', '', confirmation)).status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'failed')
  assert.equal(job.completedBatches, 0)
  assert.equal(job.report, undefined)
  assert.match(job.error, /第 1.*完整的分析报告/)
  assert.equal(sent.length, 1)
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

const headings = [
  '## 总体概况', '客户询问退款。',
  '**主要客户诉求**：退款',
  '## 客服问题或风险', '- 响应延迟', '- 多次追问',
  '做得好的地方：无',
  '改进建议：主动通知',
].join('\n')

test('接受模型给出的完整标题式报告并正确区分空项目', async () => {
  const { request, sent } = setup({
    rows: records.slice(0, 1),
    async *stream() { yield { type: 'text-delta', text: headings } },
  })
  await request('POST', '', { ...confirmation, recordsVersion: 'records-1' })
  const job = await awaitStatus(request, (value) => value.status === 'completed')
  assert.deepEqual(job.report.issues, ['响应延迟', '多次追问'])
  assert.deepEqual(job.report.strengths, [])
  assert.equal(sent.length, 1)
})

test('确认额外调用后，仅重试格式失败的批次并用简短输出恢复', async () => {
  let call = 0
  const { request, sent } = setup({
    async *stream({ system }) {
      if (++call === 1) {
        yield { type: 'text-delta', text: '{"summary":"未完成' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      } else if (system.includes('一行一个固定标题')) {
        yield { type: 'text-delta', text: headings }
      } else {
        yield { type: 'text-delta', text: JSON.stringify(report) }
      }
    },
  })
  const { value: plan } = await request('GET', '/plan')
  assert.equal((await request('POST', '', { ...confirmation, maxCalls: plan.maxCalls })).status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'completed')
  assert.equal(job.completedBatches, plan.batches)
  assert.equal(job.attemptedCalls, plan.totalCalls + 1)
  assert.deepEqual(sent[0].messages, sent[1].messages)
  assert.ok(sent[1].system.includes('一行一个固定标题'))
  assert.ok(!sent[1].system.includes('输出一个完整的 JSON 对象'))
  assert.notDeepEqual(sent[1].messages, sent[2].messages)
})

test('输出被截断且未授权重试时，报告实际失败原因及进度', async () => {
  const { request, sent } = setup({
    async *stream() { yield { type: 'finish', reason: { kind: 'max-tokens' } } },
  })
  await request('POST', '', confirmation)
  const job = await awaitStatus(request, (value) => value.status === 'failed')
  assert.equal(job.attemptedCalls, 1)
  assert.equal(job.completedBatches, 0)
  assert.match(job.error, /第 1.*达到最大 tokens/)
  assert.equal(sent.length, 1)
})

test('全量分析按店铺区分相同消费者 ID，不上传店铺名称', () => {
  const { batches, customers } = buildOverviewBatches([
    { consumerId: 'same', shop: '甲店', content: '查物流' },
    { consumerId: 'same', shop: '乙店', content: '查退款' },
  ])
  assert.equal(customers, 2)
  assert.match(batches[0], /消息 #1 \| 客户 1/)
  assert.match(batches[0], /消息 #2 \| 客户 2/)
  assert.doesNotMatch(batches[0], /甲店|乙店/)
})

test('店铺和日期限制计划及实际发送范围，常见个人标识在发送前遮盖', async () => {
  const { request, sent } = setup({
    rows: [
      { consumerId: 'same', shop: '甲店', time: '2026/12/10 10:00:00', content: '审核样例 13800001234 user@example.test，订单号 AB123456；收货地址：合成测试路1号。' },
      { consumerId: 'same', shop: '甲店', time: '2026-12-11 10:00:00', content: '日期范围外' },
      { consumerId: 'same', shop: '乙店', time: '2026-12-10T10:00:00+08:00', content: '其他店铺' },
    ],
  })
  const params = new URLSearchParams({ shop: '甲店', from: '2026-12-10', to: '2026-12-10' })
  const { value: plan } = await request('GET', '/plan?' + params)
  assert.equal(plan.records, 1)
  assert.equal((await request('POST', '', { ...confirmation, recordsVersion: plan.version, scope: plan.scope })).status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'completed')
  assert.deepEqual(job.scope, { kind: 'shop', shop: '甲店', from: '2026-12-10', to: '2026-12-10' })
  assert.equal(job.records, 1)
  const sentText = sent[0].messages[0].content[0].text
  assert.match(sentText, /审核样例.*手机号已隐去.*邮箱已隐去.*单号已隐去.*地址已隐去/)
  assert.doesNotMatch(sentText, /其他店铺|日期范围外|13800001234|user@example.test|AB123456|合成测试路/)
  const invalid = { ...plan.scope, from: '2026-12-30' }
  assert.equal((await request('POST', '', { ...confirmation, recordsVersion: plan.version, scope: invalid })).status, 400)
})

test('人工复核只保存有效报告的结论、类别和去重会话，拦截旧窗口', async () => {
  const { request, invalidate } = setup()
  assert.equal((await request('POST', '', confirmation)).status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'completed')
  const ref = 'a'.repeat(64)
  const input = { jobId: job.id, index: 0, decision: 'confirmed', category: '反复追问未解决', sessions: [ref, ref], baseReviewedAt: '' }
  assert.equal((await request('POST', '/reviews', input, false)).status, 403)
  assert.equal((await request('POST', '/reviews', { ...input, jobId: 'obsolete' })).status, 409)
  const saved = await request('POST', '/reviews', input)
  assert.equal(saved.status, 200)
  assert.equal(saved.value.review.id, job.reviewIds[0])
  assert.deepEqual(saved.value.review.sessions, [ref])
  assert.equal((await request('POST', '/reviews', input)).status, 409)
  invalidate()
  assert.deepEqual((await request('GET', '/reviews')).value.reviews[saved.value.review.id], saved.value.review)
})

test('保存每家店上一份成功的 AI 报告，重载后仍可复核和修改', async () => {
  const { request, invalidate } = setup({ rows: [{ ...records[0], shop: '甲店' }] })
  const scope = { kind: 'shop', shop: '甲店', from: '', to: '' }
  assert.equal((await request('POST', '', { ...confirmation, recordsVersion: 'records-1', scope })).status, 202)
  const job = await awaitStatus(request, (value) => value.status === 'completed')
  assert.equal(job.persisted, true)
  invalidate()
  const params = new URLSearchParams({ source: 'ai', shop: '甲店' })
  assert.equal((await request('GET', '?' + params)).value.id, job.id)
  assert.equal((await request('GET', '?source=ai')).value.status, 'idle')
  const input = { jobId: job.id, index: 0, decision: 'confirmed', category: '反复追问未解决', sessions: [], baseReviewedAt: '' }
  const saved = await request('POST', '/reviews', input)
  assert.equal(saved.status, 200)
  const edited = await request('POST', '/reviews', {
    ...input, jobId: undefined, reviewId: saved.value.review.id, decision: 'rejected', baseReviewedAt: saved.value.review.reviewedAt,
  })
  assert.equal(edited.status, 200)
  assert.equal(edited.value.review.decision, 'rejected')
  assert.equal(edited.value.review.confirmedAt, null)
})

test('离线质检无需启用 AI，按范围保留可直接复核的规则命中且不调用模型', async () => {
  const row = (shop,time,sender,content) => ({ shop, consumerId:'a', sender, type:'文本', time, content })
  const { request, sent } = setup({ enabled: false, words: ['加*急'], rows: [
    row('甲店','2026-12-10T10:00:00+08:00','买家','什么时候处理？'),
    row('甲店','2026-12-10T10:20:00+08:00','买家','怎么还没处理？'),
    row('甲店','2026-12-10T10:35:00+08:00','客服','今天回复，已经标记加急'),
    row('乙店','2026-12-10T10:00:00+08:00','客户','什么时候处理？'),
    row('甲店','2026-12-11T10:00:00+08:00','客户','什么时候处理？'),
  ] })
  const scope = { kind:'shop',shop:'甲店',from:'2026-12-10',to:'2026-12-10' }
  const { value: job } = await request('POST','/offline',{ scope, gapMinutes:30,recordsVersion:'records-5' })
  assert.equal(job.status,'completed')
  assert.equal(job.source,'offline')
  assert.equal(job.records,3)
  assert.equal(job.checkedSessions,1)
  assert.deepEqual(job.findings.map((f)=>f.category),['回复超时或未回复','反复追问未解决','承诺待跟进','敏感词命中'])
  assert.match(job.findings[0].issue,/35 分钟/)
  assert.equal(new Set(job.findings.map((f)=>f.sessionKey)).size,1)
  assert.equal(sent.length,0)
  const params = new URLSearchParams({ source:'offline',shop:'甲店' })
  assert.equal((await request('GET','?'+params)).value.id,job.id)
  const saved = await request('POST','/reviews',{jobId:job.id,index:0,decision:'confirmed',
    category:job.findings[0].category,sessions:[job.findings[0].sessionKey],baseReviewedAt:''})
  assert.equal(saved.status,200)
  assert.equal(saved.value.review.source,'offline')
})

test('AI 报告保留已发送消息的证据锚点，过滤不存在的引用并记录检查覆盖', async () => {
  const { request } = setup({
    rows:[{consumerId:'buyer',shop:'甲店',content:'先查退款',time:'2026-12-10T10:00:00+08:00'}],
    async *stream(){ yield {type:'text-delta',text:JSON.stringify({...report,issues:['待核对 [#1] [#9999]']})}; },
  })
  const scope={kind:'shop',shop:'甲店',from:'',to:''}
  await request('POST','',{...confirmation,recordsVersion:'records-1',scope})
  const job=await awaitStatus(request,(value)=>value.status==='completed')
  assert.equal(job.report.issues[0],'待核对 [#1]')
  assert.match(job.findings[0].messageKeys[0],/^[0-9a-f]{64}$/)
  assert.equal(job.findings[0].shop,'甲店')
  const { value } = await request('GET','/reviews')
  assert.equal(value.runs[0].coverage.length,1)
  assert.equal(value.runs[0].candidates[0].id,job.reviewIds[0])
})

test('不同日期的报告覆盖后，周报里的待复核仍能保存并找到来源', async () => {
  const { request } = setup({ enabled: false, rows: [
    { shop:'甲店',consumerId:'a',sender:'买家',content:'请问在哪里？',time:'2026-12-10T10:00:00' },
    { shop:'甲店',consumerId:'a',sender:'客服',content:'您好',time:'2026-12-11T10:00:00' },
  ] })
  const scan = (day) => request('POST','/offline',{ recordsVersion:'records-2',gapMinutes:30,
    scope:{ kind:'shop',shop:'甲店',from:day,to:day } })
  const { value:first } = await scan('2026-12-10')
  const { value:second } = await scan('2026-12-11')
  assert.equal(second.reviewIds.length,0)
  const reviewId = first.reviewIds[0]
  const before = (await request('GET','/reviews')).value
  assert.equal(before.pending[reviewId].issue,first.report.issues[0])
  const finished = new Date(first.finishedAt)
  const week = [finished.getFullYear(),String(finished.getMonth()+1).padStart(2,'0'),String(finished.getDate()).padStart(2,'0')].join('-')
  const weekly = (await request('GET','/reviews?week='+week)).value
  assert.equal(weekly.pending[reviewId].issue,first.report.issues[0])
  assert.deepEqual((await request('GET','/reviews?week=2000-01-01')).value.runs,[])
  const detail = (await request('GET','/reviews?id='+reviewId)).value
  assert.deepEqual(Object.keys(detail.pending),[reviewId])
  assert.equal(Object.hasOwn(detail, 'runs'),false)
  assert.equal(before.pending[reviewId].evidence.sessionKey,first.findings[0].sessionKey)
  const input = { reviewId,decision:'confirmed',category:first.findings[0].category,sessions:[],baseReviewedAt:'' }
  const saved = await request('POST','/reviews',input)
  assert.equal(saved.status,200)
  assert.deepEqual(saved.value.review.scope,first.scope)
  assert.equal((await request('POST','/reviews',input)).status,409)
  const after = (await request('GET','/reviews')).value
  assert.equal(Object.hasOwn(after.pending,reviewId),false)
  assert.equal(after.reviews[reviewId].id,reviewId)
  const afterWeek = (await request('GET','/reviews?week='+week)).value
  assert.equal(afterWeek.reviews[reviewId].decision,'confirmed')
  assert.equal(Object.hasOwn(afterWeek.pending,reviewId),false)
})

test('离线回复跨会话切分，客服昵称可指定，日期外回复不会被使用', async () => {
  const rows = [
    { shop:'甲店',consumerId:'a',sender:'买家',content:'请问什么时候处理？',time:'2026-12-10T10:00:00' },
    { shop:'甲店',consumerId:'a',sender:'小王',content:'已经处理好',time:'2026-12-10T10:35:00' },
    { shop:'乙店',consumerId:'a',sender:'客服',content:'已经处理好',time:'2026-12-10T10:05:00' },
    { shop:'甲店',consumerId:'b',sender:'买家',content:'请问到了吗？',time:'2026-12-10T23:40:00' },
    { shop:'甲店',consumerId:'b',sender:'客服',content:'您好',time:'2026-12-11T00:15:00' },
  ]
  const { request, sent } = setup({ enabled:false, rows })
  const input = { recordsVersion:'records-5',gapMinutes:30,scope:{kind:'shop',shop:'甲店',to:'2026-12-10'} }
  const unknown = (await request('POST','/offline',input)).value
  assert.match(unknown.findings[0].issue,/发送方或时间无法确认/)
  const known = (await request('POST','/offline',{ ...input,staffNames:['小王'] })).value
  assert.equal(known.checkedSessions,3)
  assert.match(known.findings[0].issue,/35 分钟/)
  assert.match(known.findings[1].issue,/选中范围内未找到/)
  assert.equal(known.findings[0].sessionKey,unknown.findings[0].sessionKey)
  assert.equal(sent.length,0)
})
