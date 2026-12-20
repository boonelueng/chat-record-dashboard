/**
 * dsh-chat-inspector — AI 分析模块（Host 半，独立文件）。
 *
 * 由 lib/index.js 挂载；AI 开关关闭时拒绝分析请求。
 *
 * 提供模型列表、流式输出处理，并挂载整库和店铺分析。
 *
 * 契约来源（本机 dsh-llm 类型定义，非猜测）：
 *  - ctx.llm.listProviders(): LlmProviderInfo[]  { id, name }
 *  - ctx.llm.listModels(provider): LlmModelInfo[]  { provider, id, name, ... }
 *  - ctx.llm.stream(GenerateOptions): AsyncIterable<StreamChunk>
 *  - GenerateOptions: { provider, model, messages, system?, maxTokens?,
 *      temperature?, stop?, signal?, purpose? }
 *  - StreamChunk: block-start | text-delta{text} | reasoning-delta | tool-call-delta
 *      | block-end | usage | finish{reason}
 */

import { registerOverview } from './overview.js'

/**
 * 从模型输出里提取 JSON：容忍 ```json 围栏、前后废话、尾随逗号。
 * @returns {object|null}
 */
function parseModelJson(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let text = raw.trim()
  // 去掉 Markdown 代码围栏
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) text = fence[1].trim()
  // 取第一个 { 到最后一个 } 之间
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) return null
  const slice = text.slice(start, end + 1)
  const attempts = [slice, slice.replace(/,\s*([}\]])/g, '$1')]
  for (const candidate of attempts) {
    try {
      const value = JSON.parse(candidate)
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null
    } catch {
      /* 尝试下一个 */
    }
  }
  return null
}

/**
 * 消费流式响应，拼出完整文本。
 * 终态为 error/aborted 时抛出带可读信息的错误。
 */
async function collectStreamOutput(stream) {
  let text = ''
  let finishReason = ''
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish') {
      const kind = chunk.reason && chunk.reason.kind
      finishReason = kind ?? ''
      if (kind === 'error' || kind === 'aborted') {
        const failure = chunk.reason.failure || {}
        const detail = failure.code || failure.message || kind
        throw new Error(`模型请求失败：${detail}`)
      }
    }
  }
  return { text, finishReason }
}

/**
 * 挂载 AI 路由。
 * @param ctx Host context（需能 ctx.get('llm')）
 * @param deps { sendJson, readJson, sameOrigin, readRecords, readAnnotations, writeAnnotations, readSettings, versionOf, PREFIX }
 */
export function registerAiRoutes(ctx, deps) {
  const {
    sendJson, readJson, sameOrigin, readRecords, readAnnotations,
    writeAnnotations, readSettings, readSensitive, versionOf, PREFIX,
  } = deps

  /** 解析生效的 AI 配置（设置里存 provider/model/enabled）。 */
  function effectiveAiConfig() {
    const s = readSettings()
    const ai = s && typeof s.ai === 'object' && s.ai !== null ? s.ai : {}
    return {
      enabled: ai.enabled === true,
      provider: typeof ai.provider === 'string' ? ai.provider : '',
      model: typeof ai.model === 'string' ? ai.model : '',
      maxTokens: Number.isInteger(ai.maxTokens) && ai.maxTokens > 0 ? ai.maxTokens : 800,
    }
  }

  /** 取 llm 服务；不可用时返回 null。 */
  function llmService() {
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    return llm && typeof llm.stream === 'function' ? llm : null
  }

  const overview = registerOverview({ PREFIX, sameOrigin, sendJson, readJson, readRecords, versionOf,
    effectiveAiConfig, llmService, collectStreamOutput, parseModelJson, readAnnotations, writeAnnotations,
    readSensitive, signature: buildRecordAnchor })
  return Object.assign(async function handleAiRoute(request, response, url) {
    if (await overview.handle(request, response, url)) return true
    const path = url.pathname
    const method = request.method ?? 'GET'
    const cfg = effectiveAiConfig()

    // GET /ai/status → 开关状态与可选模型（供前端渲染下拉）
    // ?provider=xxx 可指定要列模型的 provider，未传时用已保存配置。
    if (path === `${PREFIX}/ai/status` && method === 'GET') {
      const llm = llmService()
      const requested = typeof url.searchParams?.get === 'function' ? url.searchParams.get('provider') : ''
      const result = {
        enabled: cfg.enabled,
        provider: cfg.provider,
        model: cfg.model,
        maxTokens: cfg.maxTokens,
        llmAvailable: llm !== null,
        providers: [],
        models: [],
      }
      if (llm) {
        try {
          const providers = await llm.listProviders()
          result.providers = (Array.isArray(providers) ? providers : [])
            .map((p) => ({ id: String(p.id || ''), name: String(p.name || p.id || '') }))
            .filter((p) => p.id !== '')
          // 优先用请求显式指定的 provider，其次已保存配置，最后回退第一个。
          const target = (typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : '')
            || cfg.provider
            || (result.providers[0] && result.providers[0].id)
            || ''
          if (target) {
            result.modelsProvider = target
            const models = await llm.listModels(target)
            result.models = (Array.isArray(models) ? models : [])
              .map((m) => ({ id: String(m.id || ''), name: String(m.name || m.id || '') }))
              .filter((m) => m.id !== '')
          }
        } catch (error) {
          result.error = error instanceof Error ? error.message : String(error)
        }
      }
      sendJson(response, 200, result)
      return true
    }

    return false
  }, { invalidateOverview: overview.invalidate })
}

/** 与前端一致的记录签名（消息级标注锚点）。 */
export function buildRecordSig(r) {
  const parts = [r.consumerId, r.sender, r.type, r.content, r.file, r.time].map((v) => (v == null ? '' : String(v)))
  const shop = String(r.shop ?? '').trim()
  return shop ? JSON.stringify([shop, ...parts]) : parts.join('\u0001')
}

export function buildRecordAnchor(record) {
  return buildRecordSig(record.legacyUnassigned ? { ...record, shop: '' } : record)
}

export const AI_INTERNALS = { parseModelJson }
