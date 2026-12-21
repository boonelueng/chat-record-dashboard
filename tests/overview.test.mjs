import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerOverview } from '../lib/overview.js'
import { buildRecordAnchor } from '../lib/records.js'
import { createHash } from 'node:crypto'

function setup({ rows, words = [], rules = {} }) {
  let annotations = {}
  const routes = registerOverview({
    signature: buildRecordAnchor, readRules: () => rules,
    PREFIX: '/dsh-chat-inspector',
    readRecords: () => rows, readSensitive: () => ({ words }),
    readAnnotations: () => annotations,
    writeAnnotations: (value) => { annotations = value },
    versionOf: (input) => input === rows ? 'records-' + rows.length : createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    sameOrigin: () => true,
    readJson: async req => req.input,
    sendJson: (res, status, value) => { res.output = { status, value } },
  })
  async function request(method, path, input) {
    const res = {}
    const url = new URL('http://localhost/dsh-chat-inspector/quality' + (path.startsWith('/reviews') ? path : '/overview' + path))
    await routes({ method, input }, res, url)
    return res.output
  }
  return { request }
}
test('离线质检按范围保留可直接复核的规则命中', async () => {
  const row = (shop,time,sender,content) => ({ shop, consumerId:'a', sender, type:'文本', time, content })
  const { request } = setup({ enabled: false, words: ['加*急'], rows: [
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
  const params = new URLSearchParams({ source:'offline',shop:'甲店' })
  assert.equal((await request('GET','?'+params)).value.id,job.id)
  const saved = await request('POST','/reviews',{jobId:job.id,index:0,decision:'confirmed',
    category:job.findings[0].category,sessions:[job.findings[0].sessionKey],baseReviewedAt:''})
  assert.equal(saved.status,200)
  assert.equal(saved.value.review.source,'offline')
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
  const { request } = setup({ enabled:false, rows })
  const input = { recordsVersion:'records-5',gapMinutes:30,scope:{kind:'shop',shop:'甲店',to:'2026-12-10'} }
  const unknown = (await request('POST','/offline',input)).value
  assert.match(unknown.findings[0].issue,/发送方或时间无法确认/)
  const known = (await request('POST','/offline',{ ...input,staffNames:['小王'] })).value
  assert.equal(known.checkedSessions,3)
  assert.match(known.findings[0].issue,/35 分钟/)
  assert.match(known.findings[1].issue,/选中范围内未找到/)
  assert.equal(known.findings[0].sessionKey,unknown.findings[0].sessionKey)
})


test('客服绩效按店统计，仅已确认的问题扣分，撤销后恢复',async()=>{
  const row=(sender,content,time)=>({shop:'A',sender,content,consumerId:'1',time:'2026-01-01T10:'+time+':00'})
  const {request}=setup({rows:[row('买家','请问退款？我要投诉','00'),row('客服王','别烦我，私下转账','04'),row('买家','服务很好','05')]})
  const {value:job}=await request('POST','/offline',{scope:{kind:'all'},gapMinutes:30,recordsVersion:'records-3'})
  assert.equal(job.staff[0].score,100)
  assert.equal(job.staff[0].average,240)
  assert.equal(job.staff[0].rate,100)
  for(const key of ['服务态度','交易风险','售后服务','客户情绪','优秀服务']) assert.ok(job.findings.some(f=>f.category===key))
  const index=job.findings.findIndex(f=>f.category==='服务态度')
  const input={jobId:job.id,index,decision:'confirmed',category:'服务态度',sessions:[],baseReviewedAt:''}
  const saved=await request('POST','/reviews',input)
  assert.equal(saved.status,200)
  assert.equal((await request('GET','')).value.staff[0].score,95)
  await request('POST','/reviews',{...input,decision:'rejected',baseReviewedAt:saved.value.review.reviewedAt})
  assert.equal((await request('GET','')).value.staff[0].score,100)
})

test('多客服分别归责，优秀服务不计入确认问题',async()=>{
  const rows=['客服甲','客服乙','买家'].map((sender,index)=>({consumerId:'demo',sender,content:index===2?'服务很好':'别烦我',time:'2026-05-10T12:0'+index+':00'}))
  const {request}=setup({rows})
  const {value:job}=await request('POST','/offline',{gapMinutes:30,recordsVersion:'records-3'})
  assert.equal(job.findings.filter(f=>f.category==='服务态度').length,2)
  assert.equal(new Set(job.reviewIds).size,3)
  const index=job.findings.findIndex(f=>f.category==='优秀服务')
  assert.equal((await request('POST','/reviews',{jobId:job.id,index,decision:'confirmed',category:'优秀服务',sessions:[],baseReviewedAt:''})).status,200)
  assert.equal((await request('GET','')).value.staff.reduce((n,row)=>n+row.confirmed,0),0)
})

test('承诺跨会话履行后不误报，未识别的客服单独列出',async()=>{
  const rows=['今天回复','已回复','收到'].map((content,i)=>({shop:'甲',sender:i===2?'小李':'客服甲',consumerId:'demo',content,time:'2026-05-10T'+(10+i)+':00:00'}))
  const {request}=setup({rows})
  const {value:job}=await request('POST','/offline',{gapMinutes:30,recordsVersion:'records-3'})
  assert.equal(job.findings.length,0)
  assert.equal(job.staff.find(row=>!row.name).score,null)
})

test('重复扫描、改变分段后保持复核和证据，同一消息跨规则只扣一次同维度分',async()=>{
  const rows=['您好','加我微信'].map((content,i)=>({shop:'甲',consumerId:'test',sender:'客服甲',content,time:'2026-05-01T10:'+ (i?'45':'00') +':00'}))
  const {request}=setup({rows,words:['微信']})
  const scan=async gapMinutes=>(await request('POST','/offline',{gapMinutes,recordsVersion:'records-2'})).value
  const first=await scan(60)
  for(const [index,finding] of first.findings.entries()){
    const result=await request('POST','/reviews',{jobId:first.id,index,decision:'confirmed',category:finding.category,sessions:[finding.sessionKey],baseReviewedAt:''})
    assert.equal(result.status,200)
  }
  const next=await scan(30)
  assert.deepEqual(next.reviewIds,first.reviewIds)
  assert.equal(next.staff[0].score,95)
  assert.equal(next.staff[0].deductions[3],5)
  assert.equal((await scan(30)).staff[0].score,95)
})

test('旧报告按原权重重算，说明实际扣分并保留复核；改阈值不改变原报告',async()=>{
  const rows=[{shop:'甲',consumerId:'1',sender:'客服甲',content:'别烦我',time:'2026-05-01T10:00'}]
  const rules={}
  const {request}=setup({rows,rules})
  const job=(await request('POST','/offline',{gapMinutes:30,recordsVersion:'records-1'})).value
  await request('POST','/reviews',{jobId:job.id,index:0,category:'服务态度',decision:'confirmed',sessions:[],baseReviewedAt:''})
  rules['"甲"']={first:8,weights:[100,0,0,0,0],penalties:[10,0,0,0,0],names:[]}
  const saved=(await request('GET','')).value
  assert.equal(saved.findings[0].deduction,5)
  assert.equal(saved.findings[0].decision,'confirmed')
  assert.equal(saved.staff[0].score,95)
})
