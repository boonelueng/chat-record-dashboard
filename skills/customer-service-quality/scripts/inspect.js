import { createHash } from 'node:crypto'

import { readFileSync } from 'node:fs'
const defaults = JSON.parse(readFileSync(new URL('../rules.json', import.meta.url),'utf8'))
const dimensions = new Map([
  ['回复超时或未回复',0],['服务态度',1],['反复追问未解决',2],['售后服务',2],
  ['服务规范',3],['交易风险',3],['敏感词命中',3],['关键信息解释不清',3],
  ['承诺待跟进',4],['承诺未兑现',4],
])

export function scoreStaff(job, reviews) {
  const staff = new Map(job.staff.map(row => [JSON.stringify([row.shop,row.name]),{...row,confirmed:0,deductions:[0,0,0,0,0]}]))
  job.findings.forEach((finding,index)=>{
    const review = reviews[job.reviewIds[index]]
    const row = staff.get(JSON.stringify([finding.shop,finding.agent]))
    if (!row || review?.category === '优秀服务' || review?.decision !== 'confirmed' || finding.category === '优秀服务') return
    row.confirmed++
    const dim = dimensions.get(review.category)
    if (dim !== undefined && row.name) row.deductions[dim] = Math.min(row.weights[dim],row.deductions[dim]+row.penalties[dim])
  })
  return Array.from(staff.values(),row=>({...row,score:row.name ? 100-row.deductions.reduce((a,b)=>a+b,0) : null}))
}

function onDuty(time, rules) {
  if (time == null) return false
  const date = new Date(time)
  const clock = [date.getHours(),date.getMinutes()].map(n=>String(n).padStart(2,'0')).join(':')
  return rules.start === rules.end || (rules.start < rules.end
    ? clock >= rules.start && clock < rules.end : clock >= rules.start || clock < rules.end)
}

const ACTIONABLE = /[？?]|请问|能否|怎么|什么时候|多久|还没|未收到|未处理|怎么办|能不能/u
const REPEATED = /什么时候|多久|还没|未收到|未处理|怎么还|再次问|催一下/u
const PROMISE = /(?:稍后|等一下|稍等|今天|明天|尽快|一个工作日内).{0,12}(?:回复|处理|反馈|联系|解决|发货|退款)/u
const RESOLVED = /(?:已经|已|现已)(?:处理完成|处理好|回复|反馈|解决|发货|退款|补发|取消|修改)/u

function role(record, staffNames) {
  const sender = String(record.sender ?? '').trim()
  if (!sender || record.type === '消息卡片' || /助手|系统/u.test(sender)) return ''
  if (record.account && sender === record.account) return 'customer'
  if (staffNames.has(sender)) return 'staff'
  if (/^(?:客户|消费者|买家)(?:[\s:：\p{L}\d_-]|$)/u.test(sender)) return 'customer'
  if (/^(?:客服|售后|商家)(?:[\s:：\p{L}\d_-]|$)/u.test(sender)) return 'staff'
  // Exported buyer account identifies the customer but does not identify unnamed agents.
  return 'unknown'
}

function messageTime(value) {
  const text = String(value ?? '').trim()
  const time = Date.parse(text)
  if (Number.isFinite(time)) return time
  const legacy = /^\d{4}-\d{1,2}-\d{1,2}(?:\s|$)/.test(text) ? Date.parse(text.replace(/-/g, '/')) : NaN
  return Number.isFinite(legacy) ? legacy : null
}

function wordMatcher(words) {
  const patterns = words.map((word) => word.toLowerCase().split('*').filter(Boolean)).filter((parts) => parts.length)
  return (text) => {
    const lower = text.toLowerCase()
    return patterns.some((parts) => {
      let offset = 0
      for (const part of parts) {
        const start = lower.indexOf(part, offset)
        if (start === -1) return false
        offset = start + part.length
      }
      return true
    })
  }
}

function buildSessions(records, gapMinutes, staffNames, configs) {
  const groups = new Map()
  const sessions = []
  for (const record of records) {
    const key = JSON.stringify([String(record.shop ?? '').trim(), record.consumerId])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ record, time: messageTime(record.time), role: role(record, configs.get(String(record.shop ?? "").trim()) ?? staffNames) })
  }

  for (const messages of groups.values()) {
    messages.sort((a, b) => (a.time ?? -Infinity) - (b.time ?? -Infinity))
    let current
    let previous
    for (const message of messages) {
      if (!current || message.time === null || previous === null || message.time - previous > gapMinutes * 60000) {
        current = []
        sessions.push(current)
      }
      current.push(message)
      previous = message.time
    }
  }
  return sessions
}

export function qualityCoverage(records, selected, { gapMinutes, signature, staffNames = [], configs }) {
  return buildSessions(records, gapMinutes, new Set(staffNames), configs).flatMap((full) => {
    const messages = full.filter(({ record }) => selected.has(record))
    if (!messages.length) return []
    const key = createHash('sha256').update(signature(full[0].record)).digest('hex')
    return [{ key, shop: String(full[0].record.shop ?? '').trim(), messages }]
  })
}

/** Apply deterministic rules to the local record snapshot and retain stable session anchors. */
export function scanOfflineQuality(records, selected, { gapMinutes, words, signature, staffNames = [], rulesByShop = {} }) {
  const matchesWord = wordMatcher(words)
  const findings = []
  const configs = new Map(Object.entries(rulesByShop).map(([shop,r])=>[JSON.parse(shop),new Set([...staffNames,...r.names])]))
  const sessions = qualityCoverage(records, selected, { gapMinutes, signature, staffNames, configs })
  const performance = new Map()
  const lastTime = new Map()
  for (const session of sessions) {
    const end = session.messages.at(-1).time
    if (end != null) lastTime.set(session.shop,Math.max(lastTime.get(session.shop) ?? -Infinity,end))
  }
  const nextEvent = new Map()
  const afterSession = new Map()
  const nextPromiseEvent = new Map()
  const completedLater = new Set()
  for (let i = sessions.length - 1; i >= 0; i--) {
    const { key, shop, messages } = sessions[i]
    const customer = JSON.stringify([shop, messages[0].record.consumerId])
    afterSession.set(key, nextEvent.get(customer))
    if (nextPromiseEvent.get(customer)) completedLater.add(key)
    const followUp = messages.find(({role,record}) => role === 'staff' &&
      (RESOLVED.test(record.content) || PROMISE.test(record.content)))
    if (followUp) nextPromiseEvent.set(customer,RESOLVED.test(followUp.record.content))
    // A new customer question marks the boundary for attributing a later reply.
    const firstEvent = messages.find(({ role: sender, record }) => sender === 'staff' || sender === 'unknown'
      || (sender === 'customer' && ACTIONABLE.test(String(record.content ?? ''))))
    if (firstEvent) nextEvent.set(customer, firstEvent)
  }
  let checkedSessions = 0
  for (const { key: sessionKey, shop, messages } of sessions) {
    checkedSessions++
    const first = messages[0].record
    const label = `${first.shop?.trim() || '未归属店铺'} · 会话 ${checkedSessions} · ${first.time || '无时间'}`
    const rules = rulesByShop[JSON.stringify(shop)] ?? defaults
    const names = new Set(messages.filter(m=>m.role==='staff').map(m=>m.record.sender.trim()))
    const agent = names.size===1 ? [...names][0] : null
    function stats(name) {
      const id = JSON.stringify([shop,name])
      if (!performance.has(id)) performance.set(id,{shop,name,sessions:0,replies:0,seconds:0,checks:0,late:0,weights:rules.weights,penalties:rules.penalties})
      return performance.get(id)
    }
    if (!names.size) names.add(null)
    for (const name of names) stats(name).sessions++
    const triggered = new Set()
    function flag(category, reason, owner=agent) {
      const identity = JSON.stringify([category,owner])
      if (triggered.has(identity)) return
      triggered.add(identity)
      findings.push({ category, issue: `${label} · ${owner || '未归属客服'} · ${category}：${reason}`, shop, sessionKey, agent:owner })
    }

    let pending
    let responded=false
    let uncertain = false
    function checkReply(reply) {
      if (reply?.role === 'unknown' || pending.time == null || reply?.time == null) {
        uncertain = true
      } else if (onDuty(pending.time,rules) && onDuty(reply.time,rules)) {
        const seconds = (reply.time-pending.time)/1000
        const owner = reply.record.sender.trim()
        const row = stats(owner)
        row.checks++
        if (!responded) { row.replies++; row.seconds+=seconds }
        if (seconds >= (responded ? rules.next : rules.first)*60) {
          row.late++
          flag('回复超时或未回复', '观察到客服回复间隔 '+Math.floor(seconds/60)+' 分钟，需要核对值班时段。',owner)
        }
        responded=true
      }
      pending = undefined
    }
    const sensitiveOwners = new Set()
    let questions = 0
    let promised = false, promiseTime, promiseOwner
    for (const { record, time, role: sender } of messages) {
      const text = String(record.content ?? '')
      if (sender === 'customer') {
        if (REPEATED.test(text)) questions++
        if (!pending && ACTIONABLE.test(text)) pending = { time }
      }
      if (sender === 'staff') {
        if (pending) checkReply({ role: sender, time, record })
        if (RESOLVED.test(text)) promised = false
        if (PROMISE.test(text)) { promised=true; promiseTime=time; promiseOwner=record.sender.trim() }
        if (/别烦|爱买不买|自己看去|管不了|关我什么事/.test(text)) flag('服务态度','出现疑似不耐烦或推诿表达，请核对语境。',record.sender.trim())
        if (/私下转账|私下交易|加我微信|扫码付款/.test(text)) flag('交易风险','发现站外联系或付款表达，请核对交易渠道。',record.sender.trim())
        if (/^(嗯|哦|行|知道了)[。！!]*$/.test(text)) flag('服务规范','发现简短应答，请检查是否充分说明处理方式。',record.sender.trim())
      }
      if (sender === 'unknown' && pending) checkReply({ role: sender, time, record })
      if (sender==='customer') {
        if (/退款|退货|换货|补发|售后/.test(text)) flag('售后服务','涉及退换货或售后，请核对处理结果。')
        if (/投诉|差评|举报|太生气/.test(text)) flag('客户情绪','客户提及投诉或负面评价，请核对原因。')
        if (/谢谢你|服务很好|非常满意|给你好评/.test(text)) flag('优秀服务','客户表达感谢或认可，供复核。')
      }
      if (sender==='staff' && /主动联系|已经帮您跟进/.test(text)) flag('优秀服务','发现主动跟进表达。',record.sender.trim())
      if (matchesWord(text)) sensitiveOwners.add(sender==='staff'?record.sender.trim():null)
    }
    const subsequent = afterSession.get(sessionKey)
    if (pending && subsequent && subsequent.role !== 'customer') checkReply(subsequent)
    if (pending && onDuty(pending.time,rules)) flag('回复超时或未回复',
      (lastTime.get(shop)-pending.time>=rules.unanswered*60000?'长时间未回复。':'')+'选中范围内未找到后续客服回复，可能缺少后续记录。',null)
    else if (uncertain) flag('回复超时或未回复', '后续消息的发送方或时间无法确认，需人工核对回复情况。')
    if (questions >= rules.repeat) flag('反复追问未解决', `发现 ${questions} 条客户追问表达，需要核对是否为同一个未解决事项。`)
    if (promised && !completedLater.has(sessionKey)) flag('承诺待跟进',(promiseTime!=null && lastTime.get(shop)-promiseTime>=rules.promise*3600000?'超过跟进时限。':'')+'发现后续处理承诺，选中范围内未见明确完成表达。',promiseOwner)
    for (const owner of sensitiveOwners) flag('敏感词命中', '会话正文命中本机敏感词表。',owner)
  }
  const staff = Array.from(performance.values(),row=>({...row,
    average:row.replies ? Math.round(row.seconds/row.replies) : null,
    rate:row.checks ? Math.round(row.late*1000/row.checks)/10 : null}))
  return { findings, checkedSessions, staff, coverage: sessions.map(({ key, shop }) => ({ key, shop })) }
}
