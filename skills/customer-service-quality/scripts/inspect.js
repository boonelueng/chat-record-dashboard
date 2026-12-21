import { createHash } from 'node:crypto'

import { readFileSync } from 'node:fs'
const defaults = JSON.parse(readFileSync(new URL('../rules.json', import.meta.url),'utf8'))
const dimensions = new Map([
  ['回复超时或未回复',0],['服务态度',1],['反复追问未解决',2],['售后服务',2],
  ['服务规范',3],['交易风险',3],['敏感词命中',3],['关键信息解释不清',3],
  ['承诺待跟进',4],['承诺未兑现',4],
])

export function scoreStaff(job, reviews, deductions = []) {
  const staff = new Map(job.staff.map(row => [JSON.stringify([row.shop,row.name]),{...row,confirmed:0,deductions:[0,0,0,0,0]}]))
  const seen = new Set()
  const deducted = new Set()
  job.findings.forEach((finding,index)=>{
    const id = job.reviewIds[index]
    if (seen.has(id) || finding.scorable === false) return
    seen.add(id)
    const review = reviews[id]
    const row = staff.get(JSON.stringify([finding.shop,finding.agent]))
    if (!row || review?.category === '优秀服务' || review?.decision !== 'confirmed' || finding.category === '优秀服务') return
    row.confirmed++
    const dim = dimensions.get(review.category)
    if (dim === undefined || !row.name) return
    const event = JSON.stringify([row.shop,row.name,dim,finding.messageKeys?.[0] ?? id])
    if (deducted.has(event)) return
    deducted.add(event)
    deductions[index] = Math.min(row.weights[dim]-row.deductions[dim],row.penalties[dim])
    row.deductions[dim] += deductions[index]
  })
  return Array.from(staff.values(),row=>({...row,score:row.name ? 100-row.deductions.reduce((a,b)=>a+b,0) : null}))
}

// Intersect each local shift with the waiting interval, including yesterday's overnight shift.
function workingSeconds(from, to, rules) {
  if (from == null || to == null || to < from) return null
  if (rules.start === rules.end) return (to - from) / 1000
  const [startHour,startMinute] = rules.start.split(':').map(Number)
  const [endHour,endMinute] = rules.end.split(':').map(Number)
  const overnight = rules.start > rules.end
  const shift = new Date(from)
  if (overnight) shift.setDate(shift.getDate()-1)
  shift.setHours(startHour,startMinute,0,0)
  let elapsed = 0
  while (shift.getTime() < to) {
    const end = new Date(shift)
    if (overnight) end.setDate(end.getDate()+1)
    end.setHours(endHour,endMinute,0,0)
    elapsed += Math.max(0, Math.min(to,end.getTime()) - Math.max(from,shift.getTime()))
    shift.setDate(shift.getDate()+1)
  }
  return elapsed / 1000
}

const ACTIONABLE = /[？?]|请问|能否|怎么|什么时候|多久|还没|未收到|未处理|怎么办|能不能/u
const REPEATED = /什么时候|多久|还没|未收到|未处理|怎么还|再次问|催一下/u
function subject(text) {
  return text.match(/退款|退货|换货|补发|发货|联系|回复|反馈|解决|处理/u)?.[0] ?? ''
}

function directSpeech(text) {
  if (!/[“「"。，；！？,;!?\n]|禁止|请勿|不要|不能|不允许|不会|无需|切勿|谨防|拒绝|不建议|并非|没有说|不再|请别/u.test(text)) return text
  return text.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu,'')
    .split(/[，。；！？,;!?\n]/u)
    .filter(part => !/禁止|请勿|不要|不能|不允许|不会|无需|切勿|谨防|拒绝|不建议|并非|没有说|不再|请别/u.test(part))
    .join(' ')
}

const PROMISE = /(?:稍后|等一下|稍等|今天|明天|尽快|一个工作日内).{0,12}(?:回复|处理|反馈|联系|解决|补发|发货|退款|退货|换货)/u
const RESOLVED = /(?:已经|已|现已)(?:处理完成|处理好|回复|反馈|解决|发货|退款|补发|取消|修改)/u

function role(record, staffNames) {
  const sender = String(record.sender ?? '').trim()
  if (!sender || record.type === '消息卡片' || /助手|系统|机器人|自动回复|智能客服|chatbot/iu.test(sender) || /系统|机器人|自动回复/u.test(record.type)) return ''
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
  if (!patterns.length) return () => false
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
  const locations = new Map()
  const configs = new Map(Object.entries(rulesByShop).map(([shop,r])=>[JSON.parse(shop),new Set([...staffNames,...r.names])]))
  const sessions = qualityCoverage(records, selected, { gapMinutes, signature, staffNames, configs })
  const performance = new Map()
  const lastTime = new Map()
  for (const session of sessions) {
    const end = session.messages.at(-1).time
    if (end != null) lastTime.set(session.shop,Math.max(lastTime.get(session.shop) ?? -Infinity,end))
  }
  // Keep promises distinct by shop, buyer, operation and explicit order.
  const promises = new Map()
  for (const {shop,messages} of sessions) {
    for (const {record,time,role:sender} of messages) {
      const text = String(record.content ?? '')
      if (!/稍|等|今天|明天|尽快|工作日|已|不用|取消|无需|不需要/u.test(text)) continue
      const orders = [...text.matchAll(/(?:订单号|单号)[：:\s]*([A-Za-z0-9_-]+)/gu)].map(m=>m[1])
      for (const clause of text.split(/[，。；,;\n]/u)) {
        const direct = directSpeech(clause)
        const cancel = sender==='customer' && /不用|取消|无需|不需要/u.test(clause)
        const complete = sender==='staff' && RESOLVED.test(direct)
        const promise = sender==='staff' && PROMISE.test(direct)
        if (!cancel && !complete && !promise) continue
        const topic = subject(cancel ? clause : (complete ? direct.match(RESOLVED)[0] : direct.match(PROMISE)[0]))
        if (!topic) continue
        const key = JSON.stringify([shop,record.consumerId,topic])
        const order = orders.length === 1 ? orders[0] : ''
        if (!promises.has(key)) promises.set(key,new Map())
        const active = promises.get(key)
        if (complete || cancel) {
          if (time == null || orders.length > 1) {
            for (const item of active.values()) item.ambiguous = true
            continue
          }
          if (active.get(order)?.time != null) active.delete(order)
          if (!order) for (const item of active.values()) item.ambiguous = true
          else if (active.has('')) active.get('').ambiguous = true
        } else {
          active.set(order,{record,time,topic,ambiguous:time==null || orders.length>1})
        }
      }
    }
  }
  const outstanding = new Map()
  for (const active of promises.values()) {
    for (const item of active.values()) {
      if (!outstanding.has(item.record)) outstanding.set(item.record,[])
      outstanding.get(item.record).push(item)
    }
  }
  let carried
  let checkedSessions = 0
  for (const { key: sessionKey, shop, messages } of sessions) {
    checkedSessions++
    const first = messages[0].record
    const label = `${first.shop?.trim() || '未归属店铺'} · 会话 ${checkedSessions} · ${first.time || '无时间'}`
    const rules = rulesByShop[JSON.stringify(shop)] ?? defaults
    const names = new Set(messages.filter(m=>m.role==='staff').map(m=>m.record.sender.trim()))
    function stats(name) {
      const id = JSON.stringify([shop,name])
      if (!performance.has(id)) performance.set(id,{shop,name,sessions:0,replies:0,seconds:0,checks:0,late:0,weights:rules.weights,penalties:rules.penalties})
      return performance.get(id)
    }
    if (messages.some(m => m.role==='unknown')) names.add(null)
    for (const name of names) stats(name).sessions++
    const triggered = new Set()
    function flag(category, reason, owner, evidence, related, eligible=true, topic='') {
      const messageKeys = [evidence, related].filter(Boolean).map(record =>
        createHash('sha256').update(signature(record)).digest('hex'))
      const identity = JSON.stringify([category,owner,category==='承诺待跟进' ? [messageKeys[0],topic] : null])
      if (triggered.has(identity)) return
      triggered.add(identity)
      const scorable = Boolean(owner && eligible && dimensions.has(category))
      const description = [label,owner || '未归属客服',category,evidence.time || '无时间',reason]
      if (!scorable) description.push('仅供核对，不扣分')
      if (!locations.has(evidence)) locations.set(evidence,[])
      const finding = { category, issue: description.join(' · '), shop, sessionKey, agent:owner, messageKeys, scorable, topic }
      locations.get(evidence).push(finding)
      findings.push(finding)
    }

    let pending = carried
    carried = undefined
    let responded = pending?.followUp ?? false
    let uncertain
    function checkReply(reply) {
      if (reply?.role === 'unknown' || pending.time == null || reply?.time == null) {
        uncertain = pending.record
      } else {
        const seconds = workingSeconds(pending.time,reply.time,rules)
        if (seconds === 0 && workingSeconds(pending.time,reply.time+1,rules) === 0) {
          pending = undefined
          return
        }
        const owner = reply.record.sender.trim()
        const row = stats(owner)
        row.checks++
        if (!responded) { row.replies++; row.seconds+=seconds }
        if (seconds >= (responded ? rules.next : rules.first)*60) {
          row.late++
          flag('回复超时或未回复', '观察到客服回复间隔 '+Math.floor(seconds/60)+' 分钟，需要核对值班时段。',owner,reply.record,pending.record)
        }
        responded=true
      }
      pending = undefined
    }
    const sensitiveOwners = new Map()
    const questions = new Map()
    const unresolved = []
    for (const { record, time, role: sender } of messages) {
      const text = String(record.content ?? '')
      const direct = directSpeech(text)
      if (sender === 'customer') {
        if (REPEATED.test(direct)) {
          const topic = subject(direct)
          const prior = questions.get(topic)
          questions.set(topic,{count:(prior?.count ?? 0)+1,first:prior?.first ?? record,last:record})
        }
        if (!pending && ACTIONABLE.test(text)) pending = { time,record,followUp:responded }
      }
      if (sender === 'staff') {
        if (pending) checkReply({ role: sender, time, record })
        if (RESOLVED.test(direct)) { questions.delete(subject(direct)) }
        if (outstanding.has(record)) unresolved.push(...outstanding.get(record))
        if (/别烦|爱买不买|自己看去|管不了|关我什么事/.test(direct)) flag('服务态度','出现疑似不耐烦或推诿表达，请核对语境。',record.sender.trim(),record)
        if (/私下转账|私下交易|加我微信|扫码付款/.test(direct)) flag('交易风险','发现站外联系或付款表达，请核对交易渠道。',record.sender.trim(),record)
        if (/^(嗯|哦|行|知道了)[。！!]*$/.test(direct)) flag('服务规范','发现简短应答，请检查是否充分说明处理方式。',record.sender.trim(),record)
      }
      if (sender === 'unknown' && pending) checkReply({ role: sender, time, record })
      if (sender==='customer') {
        if (/退款|退货|换货|补发|售后/.test(text) && /被拒|投诉|拖延|迟迟|没收到|未到账|不给|一直没|失败/.test(text)) flag('售后服务','售后异常线索，需核对处理结果。',null,record)
        if (/投诉|差评|举报|太生气/.test(direct)) flag('客户情绪','客户提及投诉或负面评价，请核对原因。',null,record)
        if (/服务很好|非常满意|给你好评/.test(direct)) flag('优秀服务','客户明确表达认可，供复核。',null,record)
      }
      if (sender==='staff' && /主动联系|已经帮您跟进/.test(direct)) flag('优秀服务','发现主动跟进表达。',record.sender.trim(),record)
      if (sender && matchesWord(text)) {
        const owner = sender==='staff' && matchesWord(direct) ? record.sender.trim() : null
        if (!sensitiveOwners.has(owner)) sensitiveOwners.set(owner,record)
      }
    }
    const next = sessions[checkedSessions]
    if (pending?.time != null && next?.shop === shop && next.messages[0].record.consumerId === first.consumerId) {
      carried = pending
      pending = undefined
    }
    if (pending && pending.time != null) flag('回复超时或未回复',
      (workingSeconds(pending.time,lastTime.get(shop),rules)>=rules.unanswered*60?'长时间未回复。':'')+'选中范围内未找到后续客服回复，可能缺少后续记录。',null,pending.record)
    else if (uncertain || pending) flag('回复超时或未回复', '后续消息的发送方或时间无法确认，需人工核对回复情况。',null,uncertain ?? pending.record)
    for (const item of questions.values()) {
      if (item.count >= rules.repeat) flag('反复追问未解决','发现 '+item.count+' 条同主题追问，需核对是否解决。',null,item.last,item.first)
    }
    for (const item of unresolved) {
      const elapsed = lastTime.get(shop)-item.time
      const status = item.ambiguous || !(elapsed>0) ? '证据不足' :
        elapsed >= rules.promise*3600000 ? '超过跟进时限，需核验' : '未到期'
      flag('承诺待跟进',item.topic+'承诺：'+status+'。选中范围未匹配明确完成记录。',
        item.ambiguous ? null : item.record.sender.trim(),item.record,null,status.startsWith("超过"),item.topic)
    }
    for (const [owner,record] of sensitiveOwners) flag('敏感词命中', '会话正文命中本机敏感词表。',owner,record)
  }
  records.forEach((record,index) => {
    const linked = locations.get(record)
    if (linked) for (const finding of linked) finding.recordIndex = index
  })
  const staff = Array.from(performance.values(),row=>({...row,
    average:row.replies ? Math.round(row.seconds/row.replies) : null,
    rate:row.checks ? Math.round(row.late*1000/row.checks)/10 : null}))
  return { findings, checkedSessions, staff, coverage: sessions.map(({ key, shop }) => ({ key, shop })) }
}
