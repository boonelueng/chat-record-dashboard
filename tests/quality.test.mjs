import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { scanOfflineQuality, scoreStaff } from '../skills/customer-service-quality/scripts/inspect.js'
import { buildRecordAnchor } from '../lib/records.js'
const defaults = JSON.parse(readFileSync(new URL('../skills/customer-service-quality/rules.json',import.meta.url)))
function row(sender,content,time='10:00',shop='甲') {
  return {sender,content,shop,consumerId:'c',time:time.length===5?'2026-05-01T'+time+':00':time}
}
function inspect(rows,rules={},gapMinutes=30) {
  return scanOfflineQuality(rows,new Set(rows),{gapMinutes,signature:buildRecordAnchor,words:['违规词'],
    rulesByShop:{'"甲"':{...defaults,...rules}}})
}
test('累计实际班内秒数，跨日、跨午夜、班外留言和机器人',()=>{
  const cases=[
    ['09:00','18:00','17:59','2026-05-02T09:01',120],
    ['22:00','06:00','05:58','22:02',240],
    ['09:00','18:00','08:00','09:02',120],
    ['22:00','06:00','23:58','2026-05-02T00:01',180],
    ['09:00','18:00','10:00','10:00',0],
  ]
  for(const [start,end,a,b,seconds] of cases){
    const job=inspect([row('买家','请问？',a),row('客服机器人','请稍等',a),row('客服甲','您好',b)],{start,end})
    assert.equal(job.staff.find(r=>r.name==='客服甲').average,seconds)
    assert.equal(job.findings.length,seconds>=180?1:0)
  }
})

test('十四条合成正反例及责任边界',()=>{
  const examples=[
    ['客服甲','请勿私下转账，避免受骗',[]],
    ['客服甲','请不要回复“别烦我”',[]],
    ['客服甲','加我微信，私下交易',['交易风险']],
    ['客服甲','爱买不买',['服务态度']],
    ['买家','我想退款',[]],
    ['买家','我的退货一直被拒绝',['售后服务']],
    ['买家','我要投诉物流',['客户情绪']],
    ['买家','谢谢你',[]],
    ['买家','非常满意',['优秀服务']],
    ['买家','我并不满意，不会给你好评',[]],
    ['客服甲','嗯',['服务规范']],
    ['客服甲','违规词',['敏感词命中']],
    ['系统助手','违规词',[]],
    ['买家','违规词',['敏感词命中']],
  ]
  for(const [sender,text,expected] of examples){
    const job=inspect([row(sender,text),row('客服甲','您好','10:01')])
    assert.deepEqual(job.findings.map(f=>f.category),expected,text)
    if(sender==='买家') assert.ok(job.findings.every(f=>f.agent===null))
  }
})
test('不同事项不合并追问，完成同一事项后不报未解决',()=>{
  for(const [second,answer] of [['退款还没到','正在查'],['发货还没好','已经发货']]){
    const job=inspect([row('买家','什么时候发货'),row('买家',second,'10:01'),row('客服甲',answer,'10:02')])
    assert.ok(!job.findings.some(f=>f.category==='反复追问未解决'))
  }
})

test('承诺按事项和明确单号跟踪，取消、延期、未到期、缺证分开',()=>{
  const promise=row('客服甲','今天退款，订单号 A100')
  const later=(text)=>row('客服乙',text,'2026-05-03T11:00')
  const pending=rows=>inspect(rows).findings.filter(f=>f.category==='承诺待跟进')
  assert.equal(pending([promise,later('已发货')]).length,1)
  assert.equal(pending([promise,later('已退款，订单号 B200')]).length,1)
  assert.equal(pending([promise,later('已退款，订单号 A100')]).length,0)
  assert.equal(pending([promise,row('买家','不用退款了，订单号 A100','11:00')]).length,0)
  assert.equal(pending([promise,later('改为明天退款，订单号 A100')]).length,1)
  assert.match(pending([promise,later('改为明天退款，订单号 A100')])[0].issue,/证据不足/)
  assert.match(pending([promise,row('买家','好的','10:30')])[0].issue,/未到期/)
  assert.equal(pending([promise,row('客服甲','今天补发','10:01'),later('已发货')]).length,2)
  assert.equal(pending([promise,later('已退款')])[0].agent,null)
})

test('证据指向触发原句，改变会话间隔或批量归店后锚点稳定',()=>{
  const original=[row('客服甲','您好','09:00',''),row('客服甲','别烦我','09:45','')]
  const assigned=original.map(r=>({...r,shop:'乙',legacyUnassigned:true}))
  const a=inspect(original,{},60).findings[0]
  const b=inspect(assigned,{},30).findings[0]
  assert.ok(a.messageKeys?.length)
  assert.equal(a.messageKeys[0],b.sessionKey)
  assert.deepEqual(a.messageKeys,b.messageKeys)
  assert.notEqual(a.sessionKey,b.sessionKey)
})
test('同一证据不重复扣分，未知身份、未到期承诺不扣分',()=>{
  const rows=[row('客服甲','今天退款'),row('买家','好的','10:01'),row('客服甲','别烦我','10:02')]
  const job=inspect(rows)
  job.findings.push(job.findings.find(f=>f.category==='服务态度'))
  job.reviewIds=job.findings.map(f=>f.category)
  const reviews=Object.fromEntries(job.reviewIds.map(category=>[category,{decision:'confirmed',category}]))
  assert.equal(scoreStaff(job,reviews)[0].score,95)
})

test('连续追问跨展示切分只算一个等待，客服第二次回复遵循后续阈值',()=>{
  const rows=[row('买家','请问进度？','10:00'),row('买家','有消息吗？','10:32'),
    row('客服甲','在查询','10:33'),row('买家','现在呢？','10:34'),row('客服甲','完成','10:38')]
  const small=inspect(rows,{},30)
  const large=inspect(rows,{},60)
  assert.equal(small.findings.length,1)
  assert.equal(small.staff.find(r=>r.name==='客服甲').average,1980)
  assert.deepEqual(small.findings[0].messageKeys,large.findings[0].messageKeys)
  assert.equal(small.staff.find(r=>r.name==='客服甲').rate,50)
})
test('缺少时间的问句、无法确认的话术引用、物流投诉不处罚客服',()=>{
  const job=inspect([row('买家','什么时候能到？',''),row('客服甲','快递员说：“别烦我”'),row('买家','我要投诉物流','10:03')])
  assert.ok(job.findings.every(f=>!f.scorable))
  assert.ok(job.findings.some(f=>f.issue.includes('无法确认')))
})

test('报告提供可校验的原行位置，跳转无需给整库逐条计算摘要',()=>{
  const rows=[row('买家','您好'),row('客服甲','别烦我','10:01')]
  assert.equal(inspect(rows).findings[0].recordIndex,1)
  assert.equal(inspect(rows.reverse()).findings[0].recordIndex,0)
})

test('同一消息内不同事项分别匹配，否定完成与取消不能误消承诺',()=>{
  const base=row('客服甲','今天退款，明天补发')
  const outstanding=text=>inspect([base,row('客服甲',text,'11:00')]).findings.filter(f=>f.category==='承诺待跟进')
  assert.equal(outstanding('已发货').length,2)
  assert.equal(outstanding('已退款').length,1)
  assert.equal(outstanding('未退款，已补发').length,1)
  assert.equal(outstanding('已退款，已补发').length,0)
  assert.equal(outstanding('退款还没有完成，已经发货').length,2)
})
test('同一店铺多名客服、客户账号和昵称冲突、未知身份均不串责',()=>{
  const rows=[{...row('小王','别烦我'),account:'小王'},row('小王','别烦我','10:01','乙'),
    row('客服甲','别烦我','10:02'),row('客服乙','爱买不买','10:03'),row('客服甲','请勿私下转账','10:04')]
  const job=inspect(rows,{names:['小王']})
  assert.deepEqual(job.findings.map(f=>f.agent),['客服甲','客服乙'])
  assert.equal(job.staff.find(r=>r.shop==='乙').name,null)
})
test('百分制各项封顶且不超百，复核驳回和证据不足不计分',()=>{
  const categories=['回复超时或未回复','服务态度','反复追问未解决','服务规范','承诺待跟进']
  const findings=Array.from({length:50},(_,i)=>({shop:'甲',agent:'小王',category:categories[i%5],messageKeys:[String(i)]}))
  const job={staff:[{...defaults,shop:'甲',name:'小王'}],findings,reviewIds:findings.map((_,i)=>String(i))}
  const scores=decision=>scoreStaff(job,findings.map(f=>({decision,category:f.category})))[0]
  assert.equal(scores('confirmed').score,0)
  assert.deepEqual(scores('confirmed').deductions,defaults.weights)
  assert.equal(scores('insufficient').score,100)
  assert.equal(scores('rejected').score,100)
})

test('后续提问跨分段后保持后续阈值，非工作时段不按零秒稀释平均值',()=>{
  const rows=[row('买家','请问？','09:50'),row('客服甲','您好','09:51'),row('买家','怎么下单？','09:52'),row('客服甲','点这里','09:56')]
  assert.equal(inspect(rows,{},3).findings.length,0)
  const off=inspect([row('买家','怎样？','06:00'),row('客服甲','好的','07:00')],{start:'09:00',end:'18:00'})
  assert.equal(off.staff[0].average,null)
  assert.equal(off.staff[0].rate,null)
})
test('投诉商品并引用客服说法不会触发客服话术；客服引用用户的违规词不扣个人分',()=>{
  const job=inspect([row('客服甲','客户说：“违规词”'),row('买家','投诉商品，客服说“别烦我”')])
  assert.ok(job.findings.every(f=>!f.scorable))
})
