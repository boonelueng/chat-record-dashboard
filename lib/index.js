/**
 * dsh-chat-inspector — Host half.
 *
 * Owns:
 *  - the same-origin HTTP route under /dsh-chat-inspector/* that serves the
 *    dashboard HTML and reads/writes the chat records file on this machine,
 *  - a health route for smoke testing.
 *
 * Records live under the DSH home (~/.dsh/dsh-chat-inspector/records.json),
 * NOT inside the package directory: installing/updating a bundle replaces the
 * package directory, which would wipe any data kept beside the code.
 */
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRecordAnchor, buildRecordSig } from './records.js'
import { QUALITY_ARCHIVE_KEYS, recordDay, registerOverview } from './overview.js'
import { analysisSkill } from './analysis-skill.js'

export const name = '@local/dsh-chat-inspector'

let qualityHandler = null

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const HTML_FILE = join(PLUGIN_DIR, 'public', 'index.html')
const PREFIX = '/dsh-chat-inspector'
const desktopRequestToken = randomUUID()

/** DSH home directory, honouring DSH_HOME when present. */
function dataDir() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'dsh-chat-inspector')
}

function recordsFile() { return join(dataDir(), 'records.json') }
function annotationsFile() { return join(dataDir(), 'annotations.json') }
function sensitiveFile() { return join(dataDir(), 'sensitive.json') }
const defaults = JSON.parse(readFileSync(new URL('../skills/customer-service-quality/rules.json', import.meta.url), 'utf8'))
function rulesFile() { return join(dataDir(), 'quality-rules.json') }
function validRules(rules) {
  const amounts = values => Array.isArray(values) && values.length === 5
    && values.every(n => Number.isInteger(n) && n >= 0 && n <= 100)
  return isObject(rules) && Object.keys(rules).length === Object.keys(defaults).length
    && ['first','next','unanswered','repeat','promise'].every(key =>
      Number.isInteger(rules[key]) && rules[key] >= 1 && rules[key] <= 10080)
    && [rules.start,rules.end].every(value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))
    && Array.isArray(rules.names) && rules.names.length <= 100
    && rules.names.every(name => typeof name === 'string' && name.trim() && name.length <= 200)
    && amounts(rules.weights) && rules.weights.reduce((a,b)=>a+b,0) === 100 && amounts(rules.penalties)
}
function readRules() {
  return readStoredJson(rulesFile(), {}, value => isObject(value) && Object.values(value).every(validRules))
}
function shopsFile() { return join(dataDir(), 'shops.json') }

/** How many rotated backup generations to keep per file. */
const BACKUP_GENERATIONS = 3

/**
 * Stage the new contents without moving the live file out of the way.
 * Keep the previous contents in a backup before atomically replacing the live file.
 */
function safeWrite(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${randomUUID()}.tmp`
  const backup = `${tmp}.backup`
  try {
    writeFileSync(tmp, JSON.stringify(value), { encoding: 'utf8', flag: 'wx', flush: true, mode: 0o600 })
    if (ignoreMissing(() => copyFileSync(file, backup))) {
      for (let i = BACKUP_GENERATIONS - 1; i >= 1; i--) {
        ignoreMissing(() => renameSync(`${file}.bak-${i}`, `${file}.bak-${i + 1}`))
      }
      renameSync(backup, `${file}.bak-1`)
    }
    renameSync(tmp, file)
  } finally {
    for (const staged of [tmp, backup]) {
      try { unlinkSync(staged) } catch { /* The staged file may already have been renamed. */ }
    }
  }
}

function ignoreMissing(operation) {
  try {
    operation()
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

/**
 * Cheap content version: length plus a hash of the serialized payload.
 * Used for optimistic concurrency, so a stale writer cannot silently
 * overwrite a newer file.
 */
function versionOf(value) {
  const text = JSON.stringify(value)
  return `${text.length}-${createHash('sha1').update(text).digest('hex').slice(0, 12)}`
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readStoredJson(file, fallback, validate) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
  const parsed = JSON.parse(text)
  if (!validate(parsed)) throw new Error('invalid stored data')
  return parsed
}

function isRecords(value) {
  return Array.isArray(value) && value.every((record) => isObject(record)
    && typeof record.consumerId === 'string' && record.consumerId.trim() !== ''
    && (record.legacyUnassigned === undefined || record.legacyUnassigned === true)
    && ['account', 'sender', 'type', 'content', 'file', 'time', 'shop']
      .every((key) => record[key] == null || typeof record[key] === 'string'))
}

function isAnnotations(value) {
  return isObject(value) && Object.values(value).every(isObject)
}

function readRecords() { return readStoredJson(recordsFile(), [], isRecords) }

function writeRecords(records) {
  safeWrite(recordsFile(), records)
}

function readShops() {
  return readStoredJson(shopsFile(), [], (value) =>
    Array.isArray(value) && value.every((name) => typeof name === 'string'))
}

function readAnnotations() { return readStoredJson(annotationsFile(), {}, isAnnotations) }
function writeAnnotations(map) { safeWrite(annotationsFile(), map) }

/**
 * Sensitive-word config: `{ words: string[] }`.
 * Kept on the Host so it survives a browser profile change and is shared by
 * every window, matching how records and annotations are stored.
 */
function readSensitive() {
  const raw = readStoredJson(sensitiveFile(), { words: [] }, isObject)
  const words = Array.isArray(raw.words) ? raw.words.filter((w) => typeof w === 'string' && w.trim() !== '') : []
  return { words }
}
function writeSensitive(value) { safeWrite(sensitiveFile(), value) }

/* ── HTTP helpers ────────────────────────────────────────────────────────── */

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.statusCode = status
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Content-Length', Buffer.byteLength(body))
  response.end(body)
}

function sendHtml(response, status, body) {
  response.statusCode = status
  response.setHeader('Content-Type', 'text/html; charset=utf-8')
  response.setHeader('Content-Length', Buffer.byteLength(body))
  response.end(body)
}

function sendText(response, status, text) {
  response.statusCode = status
  response.setHeader('Content-Type', 'text/plain; charset=utf-8')
  response.setHeader('Content-Length', Buffer.byteLength(text))
  response.end(text)
}

class RequestBodyError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

async function readJson(request, maxBytes = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) {
      request.resume()
      throw new RequestBodyError(413, 'request body is too large')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new RequestBodyError(400, 'request body must be valid JSON')
  }
}

function isLocalRequest(request) {
  const { host, forwarded } = request.headers
  const address = request.socket?.remoteAddress
  return /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host ?? '')
    && (address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1')
    && forwarded === undefined && !Object.keys(request.headers).some((key) => key.startsWith('x-forwarded-'))
}

// DSH Desktop validates the dsh-app origin before forwarding, then strips
// Origin and Sec-Fetch-Site. Its dashboard can prove it loaded our HTML.
function isDesktopDashboardRequest(request) {
  const { origin, 'sec-fetch-site': fetchSite, 'x-dsh-chat-inspector-token': token } = request.headers
  return origin === undefined && fetchSite === undefined && token === desktopRequestToken
}

function sameOrigin(request) {
  if (!isLocalRequest(request)) return false
  const origin = request.headers.origin
  const host = request.headers.host.toLowerCase()
  return origin === `http://${host}` || origin === `https://${host}` || isDesktopDashboardRequest(request)
}

function requireVersion(response, provided, current, label, count) {
  const version = versionOf(current)
  if (provided === version) return true
  sendJson(response, 409, {
    error: `${label} changed or the current version is missing; reload before saving`,
    code: 'version-mismatch', currentCount: count, version,
  })
  return false
}

function sendStorageError(response) {
  sendJson(response, 500, { error: '无法读取或写入本机数据，请检查存储并按需从备份恢复。' })
}

function fileStat(file) {
  return statSync(file, { throwIfNoEntry: false })
}

function fileRevision(stat) {
  return stat ? `${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}` : null
}

/* ── routes ──────────────────────────────────────────────────────────────── */

async function handleRoute(request, response) {
  let url
  try {
    url = new URL(request.url ?? '/', 'http://127.0.0.1')
  } catch {
    sendText(response, 400, 'bad request')
    return
  }
  const method = request.method ?? 'GET'
  const path = url.pathname

  if (!isLocalRequest(request)) {
    sendJson(response, 403, { error: 'dashboard is available only on the local DSH web server' })
    return
  }

  // The page and the health check can be opened directly. Data reads come from
  // the same-origin dashboard fetch, since browser GET requests omit Origin.
  const publicPage = path === PREFIX || path === `${PREFIX}/` || path === `${PREFIX}/index.html`
  if (method === 'GET' && !publicPage && path !== `${PREFIX}/health`
      && request.headers['sec-fetch-site'] !== 'same-origin' && !isDesktopDashboardRequest(request)) {
    sendJson(response, 403, { error: 'same-origin dashboard request required' })
    return
  }
  if (publicPage && method === 'GET') {
    try {
      const body = readFileSync(HTML_FILE, 'utf8').replace('__DSH_CHAT_INSPECTOR_TOKEN__', desktopRequestToken)
      // 面板在 iframe 中加载：必须禁止缓存，否则插件更新后浏览器仍跑旧 HTML，
      // 表现为"新加的按钮不存在"。
      response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
      response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
      response.setHeader('Content-Security-Policy', "frame-ancestors 'self'; img-src 'self' data:")
      response.setHeader('Pragma', 'no-cache')
      response.setHeader('Expires', '0')
      response.setHeader('ETag', `"${versionOf(body)}"`)
      sendHtml(response, 200, body)
    } catch (error) {
      sendText(response, 500, `failed to load dashboard: ${error instanceof Error ? error.message : String(error)}`)
    }
    return
  }

  // GET /dsh-chat-inspector/records → current records plus its version
  if (path === `${PREFIX}/records` && method === 'GET') {
    try {
      const records = readRecords()
      sendJson(response, 200, { records, version: versionOf(records), count: records.length })
    } catch {
      sendStorageError(response)
    }
    return
  }

  // POST /dsh-chat-inspector/records → replace records, guarded by baseVersion
  if (path === `${PREFIX}/records` && method === 'POST') {
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = await readJson(request, 64 * 1024 * 1024)
      if (!isRecords(input?.records)) {
        sendJson(response, 400, { error: 'records must contain valid chat messages' })
        return
      }
      const records = input.records
      const current = readRecords()
      if (!requireVersion(response, input.baseVersion, current, 'records', current.length)) return

      // Shrink guard: a full-replace that would drop most existing records is
      // almost always a truncated load rather than an intentional delete.
      // Callers must opt in explicitly with allowShrink.
      const allowShrink = input?.allowShrink === true
      if (!allowShrink && current.length >= 50 && records.length < current.length * 0.5) {
        sendJson(response, 409, {
          error: `refusing to shrink records from ${current.length} to ${records.length}; pass allowShrink:true to confirm`,
          code: 'shrink-refused',
          currentCount: current.length,
          nextCount: records.length,
        })
        return
      }

      writeRecords(records)
      sendJson(response, 200, { ok: true, count: records.length, version: versionOf(records) })
    } catch (error) {
      if (error instanceof RequestBodyError) sendJson(response, error.status, { error: error.message })
      else sendStorageError(response)
    }
    return
  }

  if (path === `${PREFIX}/records/assign-shop` && (method === 'GET' || method === 'POST')) {
    if (method === 'POST' && !sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = method === 'POST' ? await readJson(request) : Object.fromEntries(url.searchParams)
      const { shop, from = '', to = '' } = input ?? {}
      const records = readRecords()
      if (typeof shop !== 'string' || !shop || ![...readShops(), ...records.map((row) => row.shop?.trim())].includes(shop)
          || [from, to].some((day) => typeof day !== 'string' || (day && recordDay(day) !== day)) || (from && to && from > to)) {
        sendJson(response, 400, { error: '请选择现有店铺并检查日期范围。' })
        return
      }
      if (method === 'POST' && !requireVersion(response, input.baseVersion, records, 'records', records.length)) return
      const annotations = readAnnotations()
      const seen = new Set(records.map(buildRecordSig))
      const anchors = new Set(records.filter((row) => row.legacyUnassigned).map(buildRecordAnchor))
      let moved = 0
      let conflicts = 0
      let marked = 0
      const next = records.map((row) => {
        if (row.shop?.trim()) return row
        const day = recordDay(row.time)
        if ((from || to) && (!day || (from && day < from) || (to && day > to))) return row
        const candidate = { ...row, shop, legacyUnassigned: true }
        const key = buildRecordSig(candidate)
        const anchor = buildRecordAnchor(candidate)
        if (seen.has(key) || anchors.has(anchor)) {
          conflicts++
          return row
        }
        seen.add(key)
        anchors.add(anchor)
        moved++
        if (Object.hasOwn(annotations, encodeURIComponent(anchor))) marked++
        return candidate
      })
      if (method === 'POST' && moved) writeRecords(next)
      sendJson(response, 200, { ok: true, moved, conflicts, marked,
        version: versionOf(method === 'POST' ? next : records), count: records.length })
    } catch (error) {
      if (error instanceof RequestBodyError) sendJson(response, error.status, { error: error.message })
      else sendStorageError(response)
    }
    return
  }

  if (path === `${PREFIX}/shops` && (method === 'GET' || method === 'POST')) {
    if (method === 'POST' && !sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = method === 'POST' ? await readJson(request) : null
      const current = readShops()
      if (method === 'GET') {
        sendJson(response, 200, { shops: current, version: versionOf(current) })
        return
      }
      if (!Array.isArray(input?.shops) || input.shops.some((name) => typeof name !== 'string')) {
        sendJson(response, 400, { error: '店铺名单必须由店铺名称组成。' })
        return
      }
      if (!requireVersion(response, input.baseVersion, current, 'shops', current.length)) return
      const shops = [...new Set(input.shops.map((name) => name.trim()).filter(Boolean))]
      safeWrite(shopsFile(), shops)
      sendJson(response, 200, { ok: true, shops, version: versionOf(shops) })
    } catch (error) {
      if (error instanceof RequestBodyError) sendJson(response, error.status, { error: error.message })
      else sendStorageError(response)
    }
    return
  }

  // GET /dsh-chat-inspector/sensitive → sensitive word list
  if (path === `${PREFIX}/sensitive` && method === 'GET') {
    try {
      const value = readSensitive()
      sendJson(response, 200, { ...value, version: versionOf(value) })
    } catch {
      sendStorageError(response)
    }
    return
  }

  // POST /dsh-chat-inspector/sensitive → replace the word list
  if (path === `${PREFIX}/sensitive` && method === 'POST') {
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = await readJson(request)
      const words = Array.isArray(input?.words)
        ? [...new Set(input.words
            .filter((w) => typeof w === 'string')
            .map((w) => w.trim())
            .filter((w) => w !== ''))].slice(0, 500)
        : []
      writeSensitive({ words })
      sendJson(response, 200, { ok: true, words, count: words.length, version: versionOf({ words }) })
    } catch (error) {
      if (error instanceof RequestBodyError) sendJson(response, error.status, { error: error.message })
      else sendStorageError(response)
    }
    return
  }

  // GET /dsh-chat-inspector/annotations → current message annotations plus version
  if (path === `${PREFIX}/annotations` && method === 'GET') {
    try {
      const annotations = readAnnotations()
      const visible = url.searchParams.has('messages')
        ? Object.fromEntries(Object.entries(annotations).filter(([key]) => !QUALITY_ARCHIVE_KEYS.has(key)))
        : annotations
      sendJson(response, 200, { annotations: visible, version: versionOf(annotations), count: Object.keys(annotations).length })
    } catch {
      sendStorageError(response)
    }
    return
  }

  // POST /dsh-chat-inspector/annotations → replace the annotation map, guarded by baseVersion
  if (path === `${PREFIX}/annotations` && method === 'POST') {
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = await readJson(request, 64 * 1024 * 1024)
      const change = input?.change
      const validChange = isObject(change) && typeof change.key === 'string' && change.key !== ''
        && !QUALITY_ARCHIVE_KEYS.has(change.key) && (change.entry === null || isObject(change.entry))
      if (change === undefined ? !isAnnotations(input?.annotations) : !validChange) {
        sendJson(response, 400, { error: 'annotations must be an object of annotation entries' })
        return
      }
      const current = readAnnotations()
      if (!requireVersion(response, input.baseVersion, current, 'annotations', Object.keys(current).length)) return
      const map = change === undefined ? input.annotations : { ...current }
      if (change?.entry === null) delete map[change.key]
      else if (change) Object.defineProperty(map, change.key, { value: change.entry, enumerable: true, configurable: true })
      writeAnnotations(map)
      sendJson(response, 200, { ok: true, count: Object.keys(map).length, version: versionOf(map) })
    } catch (error) {
      if (error instanceof RequestBodyError) sendJson(response, error.status, { error: error.message })
      else sendStorageError(response)
    }
    return
  }

  // GET /dsh-chat-inspector/backups → list available backup generations
  if (path === `${PREFIX}/backups` && method === 'GET') {
    try {
      const backups = []
      for (const [label, file] of [['records', recordsFile()], ['annotations', annotationsFile()]]) {
        const currentRevision = fileRevision(fileStat(file))
        for (let i = 1; i <= BACKUP_GENERATIONS; i++) {
          const stat = fileStat(`${file}.bak-${i}`)
          if (stat) backups.push({
            file: label, generation: i, bytes: stat.size, modified: stat.mtime.toISOString(),
            revision: fileRevision(stat), currentRevision,
          })
        }
      }
      sendJson(response, 200, { backups })
    } catch {
      sendStorageError(response)
    }
    return
  }

  // POST /dsh-chat-inspector/restore → copy one backup generation back in place
  if (path === `${PREFIX}/restore` && method === 'POST') {
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = await readJson(request)
      const which = input?.file
      if (which !== 'records' && which !== 'annotations') {
        sendJson(response, 400, { error: 'file must be records or annotations' })
        return
      }
      const generation = Number(input?.generation)
      if (!Number.isInteger(generation) || generation < 1 || generation > BACKUP_GENERATIONS) {
        sendJson(response, 400, { error: `generation must be 1..${BACKUP_GENERATIONS}` })
        return
      }
      const file = which === 'annotations' ? annotationsFile() : recordsFile()
      const candidate = `${file}.bak-${generation}`
      if (input.revision !== fileRevision(fileStat(candidate)) || input.currentRevision !== fileRevision(fileStat(file))) {
        sendJson(response, 409, { error: '数据或备份已变更，请重新选择备份。' })
        return
      }
      const parsed = readStoredJson(candidate, null, which === 'records' ? isRecords : isAnnotations)
      if (parsed === null) {
        sendJson(response, 404, { error: `no backup at generation ${generation} for ${which}` })
        return
      }
      // Writing through safeWrite first rotates the current (bad) state into
      // .bak-1, so the restore itself is undoable.
      if (which === 'records') writeRecords(parsed)
      else safeWrite(file, parsed)
      const count = Array.isArray(parsed) ? parsed.length : Object.keys(parsed || {}).length
      sendJson(response, 200, { ok: true, restored: which, generation, count })
    } catch (error) {
      if (error instanceof RequestBodyError) sendJson(response, error.status, { error: error.message })
      else sendStorageError(response)
    }
    return
  }

  if (path === PREFIX + '/quality/rules' && (method === 'GET' || method === 'POST')) {
    if (method === 'POST' && !sameOrigin(request)) return sendJson(response,403,{error:'跨域请求已拒绝'})
    try {
      const input = method === 'POST' ? await readJson(request) : null
      const shop = method === 'POST' ? input?.shop : url.searchParams.get('shop')
      if (typeof shop !== 'string' || (input && input.rules !== null && !validRules(input.rules))) {
        return sendJson(response,400,{error:'请检查昵称、时间和阈值。五项权重合计须为 100。'})
      }
      const key = JSON.stringify(shop.trim())
      const rules = readRules()
      if (input) {
        if (!requireVersion(response,input.baseVersion,rules,'rules',Object.keys(rules).length)) return
        if (input.rules === null) delete rules[key]
        else rules[key] = input.rules
        safeWrite(rulesFile(),rules)
      }
      sendJson(response,200,{rules:rules[key] ?? defaults,version:versionOf(rules)})
    } catch (error) {
      if (error instanceof RequestBodyError) sendJson(response,error.status,{error:error.message})
      else sendStorageError(response)
    }
    return
  }

  if (qualityHandler && path.startsWith(`${PREFIX}/quality/`)) {
    try {
      if (await qualityHandler(request, response, url)) return
    } catch {
      sendStorageError(response)
      return
    }
  }

  // GET /dsh-chat-inspector/health → smoke test
  if (path === `${PREFIX}/health` && method === 'GET') {
    sendJson(response, 200, { ok: true, plugin: name })
    return
  }

  sendJson(response, 404, { error: 'not found' })
}

export function apply(ctx) {
  ctx.inject(['skills'], (skillCtx) => {
    skillCtx.skills?.register(analysisSkill)
  })
  qualityHandler = registerOverview({ readRules, signature: buildRecordAnchor,
    sendJson,
    readJson,
    sameOrigin,
    readRecords,
    readAnnotations,
    writeAnnotations,
    readSensitive,
    versionOf,
    PREFIX,
  })

  ctx.inject(['webServer'], (hostCtx) => {
    const dispose = hostCtx.webServer.register({
      kind: 'prefix',
      path: PREFIX,
      handler: handleRoute,
    })
    hostCtx.effect(() => dispose, 'dsh-chat-inspector: http routes')
  })
}
