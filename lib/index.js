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
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerAiRoutes } from './ai.js'

export const name = '@local/dsh-chat-inspector'

/** AI 路由处理器；由 apply 挂载，未初始化为 null。 */
let aiHandler = null

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const HTML_FILE = join(PLUGIN_DIR, 'public', 'index.html')
const PREFIX = '/dsh-chat-inspector'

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
function settingsFile() { return join(dataDir(), 'settings.json') }

/** How many rotated backup generations to keep per file. */
const BACKUP_GENERATIONS = 3

/**
 * Rotate `<file>.bak-1..N` and return the next free slot.
 * Older generations shift down; the oldest beyond the limit is removed.
 */
function rotateBackups(file) {
  for (let i = BACKUP_GENERATIONS - 1; i >= 1; i--) {
    const from = `${file}.bak-${i}`
    const to = `${file}.bak-${i + 1}`
    if (existsSync(from)) {
      try {
        if (i + 1 > BACKUP_GENERATIONS) unlinkSync(from)
        else renameSync(from, to)
      } catch { /* best effort */ }
    }
  }
  try { renameSync(file, `${file}.bak-1`) } catch { /* best effort */ }
}

/**
 * Atomic write with multi-generation backups: rotate the current file into
 * `.bak-1..3` before replacing it, so several bad writes can still be undone.
 */
function safeWrite(file, value) {
  const dir = dirname(file)
  if (dir !== '' && !existsSync(dir)) mkdirSync(dir, { recursive: true })
  if (existsSync(file)) rotateBackups(file)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(value), 'utf8')
  renameSync(tmp, file)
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

function readJsonFile(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

function readRecords() {
  try {
    const file = recordsFile()
    if (!existsSync(file)) return []
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeRecords(records) { safeWrite(recordsFile(), records) }

function readAnnotations() { return readJsonFile(annotationsFile(), {}) }
function writeAnnotations(map) { safeWrite(annotationsFile(), map) }

/**
 * Sensitive-word config: `{ words: string[] }`.
 * Kept on the Host so it survives a browser profile change and is shared by
 * every window, matching how records and annotations are stored.
 */
function readSensitive() {
  const raw = readJsonFile(sensitiveFile(), { words: [] })
  const words = Array.isArray(raw.words) ? raw.words.filter((w) => typeof w === 'string' && w.trim() !== '') : []
  return { words }
}
function writeSensitive(value) { safeWrite(sensitiveFile(), value) }

/** 插件偏好（AI 配置等）。 */
function readSettings() {
  const raw = readJsonFile(settingsFile(), {})
  const ai = raw && typeof raw.ai === 'object' && raw.ai !== null ? raw.ai : {}
  return {
    ai: {
      enabled: ai.enabled === true,
      provider: typeof ai.provider === 'string' ? ai.provider : '',
      model: typeof ai.model === 'string' ? ai.model : '',
      maxTokens: Number.isInteger(ai.maxTokens) && ai.maxTokens > 0 ? ai.maxTokens : 800,
    },
  }
}
function writeSettings(value) { safeWrite(settingsFile(), value) }

/* ── HTTP helpers ────────────────────────────────────────────────────────── */

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.statusCode = status
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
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

async function readJson(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw === '') return {}
  return JSON.parse(raw)
}

function isLoopbackHost(host) {
  if (typeof host !== 'string') return false
  const name = host.split(':')[0].toLowerCase()
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || name === '::1'
}

function sameOrigin(request) {
  const origin = request.headers.origin
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false
  const host = request.headers.host
  if (typeof host !== 'string' || host === '' || !isLoopbackHost(host)) return false
  let parsed
  try { parsed = new URL(origin) } catch { return false }
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.host === host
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

  // GET /dsh-chat-inspector/ → dashboard HTML (no origin guard needed for reads)
  if ((path === PREFIX || path === `${PREFIX}/` || path === `${PREFIX}/index.html`) && method === 'GET') {
    try {
      const body = readFileSync(HTML_FILE, 'utf8')
      // 面板在 iframe 中加载：必须禁止缓存，否则插件更新后浏览器仍跑旧 HTML，
      // 表现为"新加的按钮不存在"。
      response.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0')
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
    const records = readRecords()
    sendJson(response, 200, { records, version: versionOf(records), count: records.length })
    return
  }

  // POST /dsh-chat-inspector/records → replace records, guarded by baseVersion
  if (path === `${PREFIX}/records` && method === 'POST') {
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = await readJson(request)
      const records = Array.isArray(input?.records) ? input.records : []
      const current = readRecords()

      // Optimistic concurrency: a caller that read an older file must not
      // overwrite a newer one (another tab, or a reload that lost data).
      const baseVersion = typeof input?.baseVersion === 'string' ? input.baseVersion : ''
      if (baseVersion !== '' && current.length > 0 && baseVersion !== versionOf(current)) {
        sendJson(response, 409, {
          error: 'records changed since this page loaded; reload before saving',
          code: 'version-mismatch',
          currentCount: current.length,
          version: versionOf(current),
        })
        return
      }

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
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // GET /dsh-chat-inspector/sensitive → sensitive word list
  if (path === `${PREFIX}/sensitive` && method === 'GET') {
    const value = readSensitive()
    sendJson(response, 200, { ...value, version: versionOf(value) })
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
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // GET /dsh-chat-inspector/annotations → current message annotations plus version
  if (path === `${PREFIX}/annotations` && method === 'GET') {
    const annotations = readAnnotations()
    sendJson(response, 200, { annotations, version: versionOf(annotations), count: Object.keys(annotations).length })
    return
  }

  // POST /dsh-chat-inspector/annotations → replace the annotation map, guarded by baseVersion
  if (path === `${PREFIX}/annotations` && method === 'POST') {
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = await readJson(request)
      const map = input?.annotations && typeof input.annotations === 'object' && !Array.isArray(input.annotations)
        ? input.annotations
        : {}
      const current = readAnnotations()

      const baseVersion = typeof input?.baseVersion === 'string' ? input.baseVersion : ''
      if (baseVersion !== '' && Object.keys(current).length > 0 && baseVersion !== versionOf(current)) {
        sendJson(response, 409, {
          error: 'annotations changed since this page loaded; reload before saving',
          code: 'version-mismatch',
          currentCount: Object.keys(current).length,
          version: versionOf(current),
        })
        return
      }

      writeAnnotations(map)
      sendJson(response, 200, { ok: true, count: Object.keys(map).length, version: versionOf(map) })
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // GET /dsh-chat-inspector/backups → list available backup generations
  if (path === `${PREFIX}/backups` && method === 'GET') {
    const list = []
    for (const [label, file] of [['records', recordsFile()], ['annotations', annotationsFile()]]) {
      for (let i = 1; i <= BACKUP_GENERATIONS; i++) {
        const candidate = `${file}.bak-${i}`
        try {
          const stat = statSync(candidate)
          list.push({ file: label, generation: i, bytes: stat.size, modified: stat.mtime.toISOString() })
        } catch { /* absent generation */ }
      }
    }
    sendJson(response, 200, { backups: list })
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
      const which = input?.file === 'annotations' ? 'annotations' : 'records'
      const generation = Number(input?.generation)
      if (!Number.isInteger(generation) || generation < 1 || generation > BACKUP_GENERATIONS) {
        sendJson(response, 400, { error: `generation must be 1..${BACKUP_GENERATIONS}` })
        return
      }
      const file = which === 'annotations' ? annotationsFile() : recordsFile()
      const candidate = `${file}.bak-${generation}`
      if (!existsSync(candidate)) {
        sendJson(response, 404, { error: `no backup at generation ${generation} for ${which}` })
        return
      }
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
      // Writing through safeWrite first rotates the current (bad) state into
      // .bak-1, so the restore itself is undoable.
      safeWrite(file, parsed)
      const count = Array.isArray(parsed) ? parsed.length : Object.keys(parsed || {}).length
      sendJson(response, 200, { ok: true, restored: which, generation, count })
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

// GET /dsh-chat-inspector/settings → AI 配置（provider/model/开关）
  if (path === `${PREFIX}/settings` && method === 'GET') {
    const settings = readSettings()
    sendJson(response, 200, { ...settings, version: versionOf(settings) })
    return
  }

  // POST /dsh-chat-inspector/settings → 写回 AI 配置
  if (path === `${PREFIX}/settings` && method === 'POST') {
    if (!sameOrigin(request)) {
      sendJson(response, 403, { error: 'cross-origin request rejected' })
      return
    }
    try {
      const input = await readJson(request)
      const incoming = input && typeof input.ai === 'object' && input.ai !== null ? input.ai : {}
      const ai = {
        enabled: incoming.enabled === true,
        provider: typeof incoming.provider === 'string' ? incoming.provider.slice(0, 200) : '',
        model: typeof incoming.model === 'string' ? incoming.model.slice(0, 200) : '',
        maxTokens: Number.isInteger(incoming.maxTokens) && incoming.maxTokens > 0 && incoming.maxTokens <= 8000
          ? incoming.maxTokens
          : 800,
      }
      writeSettings({ ai })
      sendJson(response, 200, { ok: true, ai, version: versionOf({ ai }) })
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
    }
    return
  }

  // AI 路由（由 lib/ai.js 提供；未启用时该模块仍挂载，内部按开关判断）
  if (aiHandler && path.startsWith(`${PREFIX}/ai/`)) {
    const handled = await aiHandler(request, response, url)
    if (handled) return
  }

  // GET /dsh-chat-inspector/health → smoke test
  if (path === `${PREFIX}/health` && method === 'GET') {
    sendJson(response, 200, { ok: true, plugin: name })
    return
  }

  sendJson(response, 404, { error: 'not found' })
}

export function apply(ctx) {
  // settings.json：AI 配置等插件偏好（Q2 决策：自有 JSON，非 DSH Config）
  aiHandler = registerAiRoutes(ctx, {
    sendJson,
    readJson,
    sameOrigin,
    readRecords,
    readAnnotations,
    writeAnnotations,
    readSettings,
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
