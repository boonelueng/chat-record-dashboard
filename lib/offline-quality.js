import { createHash } from 'node:crypto'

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

function buildSessions(records, gapMinutes, staffNames) {
  const groups = new Map()
  const sessions = []
  for (const record of records) {
    const key = JSON.stringify([String(record.shop ?? '').trim(), record.consumerId])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push({ record, time: messageTime(record.time), role: role(record, staffNames) })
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

export function qualityCoverage(records, selected, { gapMinutes, signature, staffNames = [] }) {
  return buildSessions(records, gapMinutes, new Set(staffNames)).flatMap((full) => {
    const messages = full.filter(({ record }) => selected.has(record))
    if (!messages.length) return []
    const key = createHash('sha256').update(signature(full[0].record)).digest('hex')
    return [{ key, shop: String(full[0].record.shop ?? '').trim(), messages }]
  })
}

/** Apply deterministic rules to the local record snapshot and retain stable session anchors. */
export function scanOfflineQuality(records, selected, { gapMinutes, words, signature, staffNames }) {
  const matchesWord = wordMatcher(words)
  const findings = []
  const sessions = qualityCoverage(records, selected, { gapMinutes, signature, staffNames })
  const nextEvent = new Map()
  const afterSession = new Map()
  for (let i = sessions.length - 1; i >= 0; i--) {
    const { key, shop, messages } = sessions[i]
    const customer = JSON.stringify([shop, messages[0].record.consumerId])
    afterSession.set(key, nextEvent.get(customer))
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
    function flag(category, reason) {
      findings.push({ category, issue: `${label}：${reason}`, shop, sessionKey })
    }

    let pending
    let firstWait
    let uncertain = false
    function checkReply(reply) {
      if (reply?.role === 'unknown' || pending.time == null || reply?.time == null) {
        uncertain = true
      } else if (reply.time - pending.time >= 30 * 60000 && firstWait === undefined) {
        firstWait = Math.floor((reply.time - pending.time) / 60000)
      }
      pending = undefined
    }
    let questions = 0
    let promised = false
    let sensitive = false
    for (const { record, time, role: sender } of messages) {
      const text = String(record.content ?? '')
      if (sender === 'customer') {
        if (REPEATED.test(text)) questions++
        if (!pending && ACTIONABLE.test(text)) pending = { time }
      }
      if (sender === 'staff') {
        if (pending) checkReply({ role: sender, time })
        if (RESOLVED.test(text)) promised = false
        if (PROMISE.test(text)) promised = true
      }
      if (sender === 'unknown' && pending) checkReply({ role: sender, time })
      if (!sensitive && matchesWord(text)) sensitive = true
    }
    const subsequent = afterSession.get(sessionKey)
    if (pending && subsequent && subsequent.role !== 'customer') checkReply(subsequent)
    if (firstWait !== undefined) flag('回复超时或未回复', `观察到客服回复间隔 ${firstWait} 分钟，需要核对值班时段。`)
    else if (pending) flag('回复超时或未回复', '选中范围内未找到后续客服回复，可能缺少后续记录。')
    else if (uncertain) flag('回复超时或未回复', '后续消息的发送方或时间无法确认，需人工核对回复情况。')
    if (questions >= 2) flag('反复追问未解决', `发现 ${questions} 条客户追问表达，需要核对是否为同一个未解决事项。`)
    if (promised) flag('承诺待跟进', '发现客服后续处理承诺，选中范围内未匹配到明确完成表达。')
    if (sensitive) flag('敏感词命中', '会话正文命中本机敏感词表。')
  }
  return { findings, checkedSessions, coverage: sessions.map(({ key, shop }) => ({ key, shop })) }
}
