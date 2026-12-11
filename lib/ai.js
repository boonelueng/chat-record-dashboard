/**
 * dsh-chat-inspector — AI 分析模块（Host 半，独立文件）。
 *
 * 由 lib/index.js 挂载；AI 开关关闭时拒绝分析请求。
 *
 * 数据流：前端选中会话 → POST /ai/analyze → 本模块从 records 取该会话消息
 * → ctx.llm.stream() 请求 DSH 已接入的模型 → 拼装文本 → 解析结构化结果
 * → 写入 annotations.json 的 ai 字段（与人工标注共存）。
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

/** 单次分析允许送入模型的最大字符数（防止超上下文）。 */
const MAX_INPUT_CHARS = 12000

/** 分析模式对应的 system 提示与输出要求。 */
const MODES = {
  summary: {
    label: '会话总结',
    system: [
      '你是客服会话分析助手。请阅读给定的客服聊天记录，输出简洁总结。',
      '只输出 JSON，不要任何额外文字或 Markdown 代码块标记。',
      'JSON 结构：{"summary": "一句话总结", "intent": "消费者核心诉求", "sentiment": "正面|中性|负面", "keyPoints": ["要点1","要点2"]}',
    ].join('\n'),
  },
  qc: {
    label: '质检评分',
    system: [
      '你是客服质检助手。请按以下维度评估这段客服会话，输出 JSON。',
      '只输出 JSON，不要任何额外文字或 Markdown 代码块标记。',
      'JSON 结构：{"score": 0-100 的整数, "issues": ["问题1","问题2"], "positives": ["亮点1"], "suggestion": "改进建议"}',
      '评分参考：响应及时、话术专业、问题解决、态度友好。若无法判断某项，留空数组而非编造。',
    ].join('\n'),
  },
}

/**
 * 把一条记录渲染成模型易读的一行。
 * 长内容截断，避免单条消息挤占全部预算。
 */
function renderMessage(record, index) {
  const sender = String(record.sender || '未知').trim()
  const time = String(record.time || '').trim()
  const type = String(record.type || '').trim()
  let content = String(record.content == null ? '' : record.content).replace(/\s+/g, ' ').trim()
  if (content.length > 400) content = `${content.slice(0, 400)}…`
  if (content === '') content = record.file ? '[附件]' : '[无文本]'
  return `${index + 1}. [${time}] ${sender}${type ? `(${type})` : ''}: ${content}`
}

/**
 * 组装会话文本，并按 MAX_INPUT_CHARS 截断。
 * @returns {{text:string, truncated:boolean, included:number}}
 */
function buildConversationText(records) {
  const lines = []
  let used = 0
  let included = 0
  let truncated = false
  for (let i = 0; i < records.length; i++) {
    const line = renderMessage(records[i], i)
    if (used + line.length > MAX_INPUT_CHARS) {
      truncated = true
      break
    }
    lines.push(line)
    used += line.length + 1
    included++
  }
  return { text: lines.join('\n'), truncated, included }
}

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

    // POST /ai/analyze → 分析一个会话
    if (path === `${PREFIX}/ai/analyze` && method === 'POST') {
      if (!sameOrigin(request)) {
        sendJson(response, 403, { error: 'cross-origin request rejected' })
        return true
      }
      if (!cfg.enabled) {
        sendJson(response, 403, { error: 'AI 分析未启用，请先在「AI 设置」中打开开关。' })
        return true
      }
      const llm = llmService()
      if (!llm) {
        sendJson(response, 503, { error: '当前 DSH 环境未提供 llm 服务，无法调用模型。' })
        return true
      }
      let input
      try {
        input = await readJson(request)
      } catch (error) {
        sendJson(response, error?.status === 413 ? 413 : 400, { error: `请求体解析失败：${error instanceof Error ? error.message : String(error)}` })
        return true
      }

      const mode = input && input.mode === 'qc' ? 'qc' : 'summary'
      const provider = (input && typeof input.provider === 'string' && input.provider.trim()) || cfg.provider
      const model = (input && typeof input.model === 'string' && input.model.trim()) || cfg.model
      if (!provider || !model) {
        sendJson(response, 400, { error: '未配置 provider / model，请先在「AI 设置」中选择模型。' })
        return true
      }

      // 目标消息：前端传 sigs（消息级锚点），后端按锚点取回真实记录
      const sigs = Array.isArray(input && input.sigs) ? input.sigs.filter((s) => typeof s === 'string') : []
      if (!sigs.length) {
        sendJson(response, 400, { error: '没有选中任何消息。' })
        return true
      }
      const matched = new Map(sigs.map((sig) => [sig, null]))
      for (const record of readRecords()) {
        const sig = buildRecordAnchor(record)
        if (matched.has(sig)) matched.set(sig, record)
      }
      const selected = [...matched.values()]
      if (selected.some((record) => record === null)) {
        sendJson(response, 400, { error: '部分选中消息已不存在，请刷新后重新分析会话。' })
        return true
      }

      const { text, truncated, included } = buildConversationText(selected)
      if (!text) {
        sendJson(response, 400, { error: '选中消息没有可用于分析的文本内容。' })
        return true
      }

      const spec = MODES[mode]
      const started = Date.now()
      let raw
      let usage
      try {
        const stream = llm.stream({
          provider,
          model,
          system: spec.system,
          messages: [{ role: 'user', content: [{ type: 'text', text }] }],
          maxTokens: cfg.maxTokens,
          temperature: 0.2,
          purpose: 'chat-inspector-analysis',
        })
        // 收集文本并顺带记录 usage（若适配器发出）
        let acc = ''
        for await (const chunk of stream) {
          if (chunk.type === 'text-delta') acc += chunk.text
          else if (chunk.type === 'usage') usage = chunk.usage
          else if (chunk.type === 'finish') {
            const kind = chunk.reason && chunk.reason.kind
            if (kind === 'error' || kind === 'aborted') {
              const failure = (chunk.reason && chunk.reason.failure) || {}
              throw new Error(`模型请求失败：${failure.code || failure.message || kind}`)
            }
          }
        }
        raw = acc
      } catch (error) {
        sendJson(response, 502, {
          error: `调用模型失败：${error instanceof Error ? error.message : String(error)}`,
          provider,
          model,
        })
        return true
      }

      const parsed = parseModelJson(raw)
      const elapsedMs = Date.now() - started

      // 写入标注的 ai 字段（与人工 tags/note 共存）
      const key = typeof input.key === 'string' ? input.key : ''
      const hasSelectedAnchor = key === encodeURIComponent(sigs[0])
      let saved = false
      if (hasSelectedAnchor) {
        try {
          if (!readRecords().some((record) => buildRecordAnchor(record) === sigs[0])) {
            throw new Error('会话已从记录中移除')
          }
          const annotations = readAnnotations()
          const current = annotations[key] && typeof annotations[key] === 'object' ? annotations[key] : {}
          annotations[key] = {
            ...current,
            ai: {
              mode,
              provider,
              model,
              result: parsed || { raw: raw.slice(0, 2000) },
              parsed: parsed !== null,
              elapsedMs,
              usage: usage || null,
              updatedAt: new Date().toISOString(),
            },
          }
          writeAnnotations(annotations)
          saved = true
        } catch {
          /* 仍返回模型结果，由 saved 明确标记写入状态。 */
        }
      }

      sendJson(response, 200, {
        ok: true,
        mode,
        provider,
        model,
        result: parsed,
        parsed: parsed !== null,
        raw: parsed === null ? raw.slice(0, 4000) : undefined,
        truncated,
        included,
        saved,
        totalMessages: selected.length,
        elapsedMs,
        usage: usage || null,
      })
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

export const AI_INTERNALS = { buildConversationText, parseModelJson, renderMessage, collectStreamOutput, MODES, MAX_INPUT_CHARS }
