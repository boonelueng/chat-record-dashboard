import { createHash, randomUUID } from 'node:crypto'
import { scoreStaff, scanOfflineQuality } from '../skills/customer-service-quality/scripts/inspect.js'
const REVIEW_KEY = '!quality-reviews'
const REPORT_KEY = '!quality-reports'
const RUN_KEY = '!quality-runs'
const PENDING_KEY = '!quality-pending'
export const QUALITY_ARCHIVE_KEYS = new Set([REVIEW_KEY, REPORT_KEY, RUN_KEY, PENDING_KEY])
const REVIEW_CATEGORIES = ['服务态度','交易风险','服务规范','售后服务','客户情绪','优秀服务','承诺未兑现', '反复追问未解决', '关键信息解释不清',
  '回复超时或未回复', '承诺待跟进', '敏感词命中', '其他']
const REVIEW_DECISIONS = ['confirmed', 'rejected', 'insufficient']
export function recordDay(value) {
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?=$|[T\s])/.exec(String(value ?? '').trim())
  if (!match) return ''
  const [, year, month, day] = match
  const normalized = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  const date = new Date(normalized + 'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.getUTCDate() === Number(day) ? normalized : ''
}

function analysisScope(input) {
  if (input == null) return { kind: 'all' }
  if (input.kind !== 'all' && (input.kind !== 'shop' || typeof input.shop !== 'string')) return null
  const { from = '', to = '' } = input
  if ([from, to].some((day) => typeof day !== 'string' || (day && recordDay(day) !== day))
      || (from && to && from > to)) return null
  if (input.kind === 'shop') return { kind: 'shop', shop: input.shop.trim(), from, to }
  return from || to ? { kind: 'all', from, to } : { kind: 'all' }
}

function scopeFromQuery(params) {
  return analysisScope({
    kind: params.has('shop') ? 'shop' : 'all', shop: params.get('shop'),
    from: params.get('from') ?? '', to: params.get('to') ?? '',
  })
}

function scopedRecords(records, scope) {
  if (scope.kind === 'all' && !scope.from && !scope.to) return records
  return records.filter((record) => {
    if (scope.kind === 'shop' && String(record.shop ?? '').trim() !== scope.shop) return false
    if (!scope.from && !scope.to) return true
    const day = recordDay(record.time)
    return day && (!scope.from || day >= scope.from) && (!scope.to || day <= scope.to)
  })
}

export function registerOverview({ readRules = () => ({}), PREFIX, sameOrigin, sendJson, readJson, readRecords, versionOf,
  readAnnotations, writeAnnotations, readSensitive, signature }) {
  const path = PREFIX + "/quality/overview"
  function snapshot(job, annotations) {
    if (!job) return { status: 'idle' }
    const { coverage, ...visible } = job
    if (job.staff) {
      const reviews = entriesFrom(annotations,REVIEW_KEY)
      const deductions = []
      visible.staff = scoreStaff(job,reviews,deductions)
      visible.findings = job.findings.map((finding,index)=>{
        const review = reviews[job.reviewIds[index]]
        return { ...finding, decision: review?.decision, reviewedCategory: review?.category, deduction: deductions[index] ?? 0 }
      })
    }
    return visible
  }

  function entriesFrom(annotations, key) {
    const entries = annotations[key]
    return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : {}
  }

  function reportKey(source, scope) {
    return JSON.stringify([source, scope.kind, scope.shop ?? ''])
  }

  function pendingFrom(report, reviews) {
    return Object.fromEntries((report?.reviewIds ?? []).flatMap((id, index) => reviews[id] ? [] : [[id, {
      issue: report.report.issues[index], scope: report.scope, source: report.source,
      evidence: report.findings?.[index] ?? null, gapMinutes: report.gapMinutes,
    }]]))
  }

  function storeReport(job) {
    const annotations = readAnnotations()
    const reports = entriesFrom(annotations, REPORT_KEY)
    const key = reportKey(job.source, job.scope)
    const { coverage: rawCoverage, ...saved } = job
    saved.persisted = true
    const pending = { ...entriesFrom(annotations, PENDING_KEY), ...pendingFrom(reports[key], entriesFrom(annotations, REVIEW_KEY)) }
    for (const id of job.reviewIds) delete pending[id]
    const runs = entriesFrom(annotations, RUN_KEY)
    const candidates = job.reviewIds.map((id, index) => ({
      id, category: job.findings?.[index]?.category ?? null,
      shop: job.findings?.[index]?.shop ?? (job.scope.kind === 'shop' ? job.scope.shop : null),
    }))
    // Multiple checks on the same local day share a coverage set.
    const finished = new Date(job.finishedAt)
    const day = [finished.getFullYear(), finished.getMonth() + 1, finished.getDate()].join('-')
    const runKey = JSON.stringify([key, day])
    const previous = runs[runKey]
    const coverage = [...new Map([...(previous?.coverage ?? []), ...(rawCoverage ?? [])]
      .map((session) => [JSON.stringify([session.shop, session.key]), session])).values()]
    const uniqueCandidates = [...new Map([...(previous?.candidates ?? []), ...candidates]
      .map((candidate) => [candidate.id, candidate])).values()]
    const run = { source: job.source, finishedAt: job.finishedAt, coverage, candidates: uniqueCandidates }
    writeAnnotations({
      ...annotations, [REPORT_KEY]: { ...reports, [key]: saved }, [RUN_KEY]: { ...runs, [runKey]: run }, [PENDING_KEY]: pending,
    })
    job.persisted = true
    return annotations
  }

  function reviewId(job, issue, index) {
    const finding = job.findings?.[index]
    if (finding?.messageKeys?.length) return versionOf(['offline',finding.category,finding.agent,finding.messageKeys,finding.topic ?? ''])
    return versionOf(finding
      ? ['offline', finding.category, finding.sessionKey, ...(finding.agent ? [finding.agent] : [])]
      : [job.version, job.scope, issue])
  }

  async function reviewRoute(request, response, method, params) {
    if (method === 'GET') {
      const annotations = readAnnotations()
      const entries = entriesFrom(annotations, REVIEW_KEY)
      const runs = Object.values(entriesFrom(annotations, RUN_KEY))
      const pending = { ...entriesFrom(annotations, PENDING_KEY) }
      for (const report of Object.values(entriesFrom(annotations, REPORT_KEY))) Object.assign(pending, pendingFrom(report, entries))
      const week = params.get('week')
      const id = params.get('id')
      if (id !== null) {
        sendJson(response, 200, {
          reviews: Object.hasOwn(entries, id) ? { [id]: entries[id] } : {},
          pending: Object.hasOwn(pending, id) ? { [id]: pending[id] } : {}, categories: REVIEW_CATEGORIES,
        })
      } else if (week !== null) {
        if (!week || recordDay(week) !== week) {
          sendJson(response, 400, { error: '请选择有效的周起始日期。' })
          return true
        }
        const start = new Date(week + 'T00:00:00'), previous = new Date(start), end = new Date(start)
        previous.setDate(previous.getDate() - 7)
        end.setDate(end.getDate() + 7)
        const weeklyRuns = runs.filter((run) => { const time = new Date(run.finishedAt); return time >= start && time < end })
        const candidates = new Set(weeklyRuns.flatMap((run) => (run.candidates ?? []).map(({ id }) => id)))
        const weeklyReviews = Object.fromEntries(Object.entries(entries).filter(([id, entry]) => {
          const date = new Date(entry.confirmedAt ?? entry.reviewedAt)
          return candidates.has(id) || (entry.decision === 'confirmed' && date >= previous && date < end)
        }))
        const shops = [...new Set(Object.values(entries).map((entry) =>
          entry.evidence?.shop ?? (entry.scope?.kind === 'shop' ? entry.scope.shop : null)).filter((shop) => shop !== null))]
        sendJson(response, 200, { reviews: weeklyReviews, runs: weeklyRuns, shops,
          pending: Object.fromEntries(Object.entries(pending).filter(([id]) => candidates.has(id))) })
      } else sendJson(response, 200, { reviews: entries, pending, categories: REVIEW_CATEGORIES, runs })
      return true
    }
    if (method !== 'POST') return false
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return true
    }

    let input
    try {
      input = await readJson(request)
    } catch (error) {
      sendJson(response, error?.status ?? 400, { error: '无法读取质检复核。' })
      return true
    }
    const annotations = readAnnotations()
    const reviews = entriesFrom(annotations, REVIEW_KEY)
    const existing = typeof input?.reviewId === 'string' && Object.hasOwn(reviews, input.reviewId)
      ? reviews[input.reviewId] : null
    const reports = entriesFrom(annotations, REPORT_KEY)
    const job = Object.values(reports).find((report) => report.id === input?.jobId)
    const pending = entriesFrom(annotations, PENDING_KEY)
    const archived = typeof input?.reviewId === 'string' && Object.hasOwn(pending, input.reviewId) ? pending[input.reviewId] : null
    const reportFinding = !job && typeof input?.reviewId === 'string'
      ? Object.values(reports).map((report) => pendingFrom(report, reviews)[input.reviewId]).find((entry) => entry?.issue)
      : null
    const retained = archived ?? reportFinding
    const issue = existing?.issue ?? retained?.issue ?? (Number.isInteger(input?.index) && job?.report?.issues[input.index])
    if (!issue || (!existing && !retained && job?.status !== 'completed')) {
      sendJson(response, 409, { error: '此报告或复核已失效，请重新打开。' })
      return true
    }
    const { decision, category, sessions } = input
    if (!REVIEW_DECISIONS.includes(decision) || !REVIEW_CATEGORIES.includes(category)
        || !Array.isArray(sessions) || sessions.some((id) => typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id))) {
      sendJson(response, 400, { error: '请选择有效的复核结论和问题分类。' })
      return true
    }

    const id = existing?.id ?? (retained ? input.reviewId : job.reviewIds?.[input.index] ?? reviewId(job, issue, input.index))
    if ((reviews[id]?.reviewedAt ?? '') !== input.baseReviewedAt) {
      sendJson(response, 409, { error: '另一窗口已更新这条复核，请重新打开。' })
      return true
    }
    const reviewedAt = new Date().toISOString()
    const previous = reviews[id]
    const confirmedAt = decision === 'confirmed'
      ? (previous?.decision === 'confirmed' ? previous.confirmedAt ?? previous.reviewedAt : reviewedAt)
      : null
    const evidence = existing?.evidence ?? retained?.evidence ?? job?.findings?.[input.index] ?? null
    const saved = { id, issue, decision, category, sessions: [...new Set(sessions)], evidence,
      scope: existing?.scope ?? retained?.scope ?? job.scope, source: existing?.source ?? retained?.source ?? job?.source ?? 'ai', reviewedAt, confirmedAt }
    const nextPending = { ...pending }
    delete nextPending[id]
    writeAnnotations({ ...annotations, [REVIEW_KEY]: { ...reviews, [id]: saved }, [PENDING_KEY]: nextPending })
    sendJson(response, 200, { ok: true, review: saved })
    return true
  }

  async function handle(request, response, url) {
    const method = request.method ?? 'GET'
    if (url.pathname === `${PREFIX}/quality/reviews`) return reviewRoute(request, response, method, url.searchParams)
    if (method === 'GET' && url.pathname === path) {
      const scope = scopeFromQuery(url.searchParams)
      if (!scope) {
        sendJson(response, 400, {error:'范围无效'})
        return true
      }
      const annotations = readAnnotations()
      const reports = entriesFrom(annotations, REPORT_KEY)
      const saved = reports[reportKey(url.searchParams.has('history') ? 'ai' : 'offline', scope)]
      sendJson(response, 200, snapshot(saved, annotations))
      return true
    }
    if (method !== 'POST' || url.pathname !== path + '/offline') return false
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return true
    }
    let input
    try {
      input = await readJson(request)
    } catch (error) {
      sendJson(response, error?.status ?? 400, { error: '无法读取分析请求。' })
      return true
    }
    const scope = analysisScope(input?.scope)
    const gapMinutes = input?.gapMinutes
    const staffNames = input?.staffNames ?? []
    if (!scope || !Number.isFinite(gapMinutes) || gapMinutes < 1 || gapMinutes > 10080
        || !Array.isArray(staffNames) || staffNames.length > 100 || staffNames.some((name) => typeof name !== 'string' || name.length > 200)) {
      sendJson(response, 400, { error: '离线质检范围或会话间隔无效。' })
      return true
    }
    const all = readRecords()
    const version = versionOf(all)
    if (input.recordsVersion !== version) {
      sendJson(response, 409, { error: '聊天记录已更新，请刷新页面后再试。' })
      return true
    }
    const records = scopedRecords(all, scope)
    if (!records.length) {
      sendJson(response, 400, { error: '所选范围内没有聊天记录。' })
      return true
    }
    const { findings, checkedSessions, coverage, staff } = scanOfflineQuality(all, new Set(records), {
      rulesByShop: readRules(), words: readSensitive().words, gapMinutes, signature, staffNames: staffNames.map((name) => name.trim()),
    })
    const now = new Date().toISOString()
    const job = {
      id: randomUUID(), source: 'offline', status: 'completed', scope, version, gapMinutes,
      records: records.length, checkedSessions, coverage, staff,
      report: { summary: `检查了 ${checkedSessions} 个会话，发现 ${findings.length} 项需要复核的规则命中。`,
        topics: [], strengths: [], actions: [], issues: findings.map(({ issue }) => issue) },
      findings, startedAt: now, finishedAt: now,
    }
    job.reviewIds = job.report.issues.map((issue,index) => reviewId(job, issue, index))
    const annotations = storeReport(job)
    sendJson(response, 200, snapshot(job, annotations))
    return true
  }
  return handle
}
