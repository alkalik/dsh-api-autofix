/**
 * Request Payload Sanitizer & Line-Buffered SSE Stream Normalizer.
 * Rewrites outgoing JSON bodies according to an endpoint's Capability Profile
 * and repairs split/CRLF/incomplete SSE streams without breaking multi-chunk JSON.
 */
import { normalizeApiProtocol } from './fingerprint.js'

/**
 * Sanitize an outbound LLM HTTP request payload according to `profile`.
 * @param {Record<string, any>} rawBody
 * @param {any} profile
 * @param {string} [apiHint]
 * @returns {{ body: Record<string, any>; mutations: string[] }}
 */
export function sanitizeRequestPayload(rawBody, profile, apiHint) {
  const api = normalizeApiProtocol(apiHint ?? profile?.api ?? 'openai-completions')
  const body = structuredClone(rawBody ?? {})
  const mutations = []
  const compat = profile?.compat ?? {}
  const ov = profile?.overrides ?? {}

  const stripSet = new Set(ov.stripParams ?? [])
  if (ov.stripStreamOptions || compat.supportsUsageInStreaming === false) stripSet.add('stream_options')
  if (ov.dropTemperature || compat.supportsTemperature === false) stripSet.add('temperature')
  if (ov.dropTopP) stripSet.add('top_p')
  if (ov.disableParallelToolCalls) stripSet.add('parallel_tool_calls')
  if (ov.disableToolChoice) stripSet.add('tool_choice')
  if (compat.supportsStore === false) stripSet.add('store')
  if (compat.supportsReasoningEffort === false) stripSet.add('reasoning_effort')
  if (compat.supportsMaxOutputTokens === false) stripSet.add('max_output_tokens')
  if (ov.stripCacheControl || compat.supportsLongCacheRetention === false) {
    stripSet.add('prompt_cache_retention')
  }

  for (const key of stripSet) {
    if (key in body) {
      delete body[key]
      mutations.push(`stripped:${key}`)
    }
  }

  if (ov.dropTopP && 'top_p' in body) {
    delete body.top_p
    mutations.push('stripped:top_p')
  }

  if (ov.forceNonStream && body.stream === true) {
    body.stream = false
    delete body.stream_options
    mutations.push('forced:stream=false')
  }

  if (api === 'openai-completions') {
    const preferredMaxField = ov.maxTokensField ?? compat.maxTokensField
    if (preferredMaxField === 'max_tokens' && 'max_completion_tokens' in body) {
      body.max_tokens = body.max_tokens ?? body.max_completion_tokens
      delete body.max_completion_tokens
      mutations.push('mapped:max_completion_tokens->max_tokens')
    } else if (preferredMaxField === 'max_completion_tokens' && 'max_tokens' in body) {
      body.max_completion_tokens = body.max_completion_tokens ?? body.max_tokens
      delete body.max_tokens
      mutations.push('mapped:max_tokens->max_completion_tokens')
    }

    if (typeof ov.clampMaxTokens === 'number' && ov.clampMaxTokens > 0) {
      if (typeof body.max_tokens === 'number' && body.max_tokens > ov.clampMaxTokens) {
        body.max_tokens = ov.clampMaxTokens
        mutations.push(`clamped:max_tokens=${ov.clampMaxTokens}`)
      }
      if (typeof body.max_completion_tokens === 'number' && body.max_completion_tokens > ov.clampMaxTokens) {
        body.max_completion_tokens = ov.clampMaxTokens
        mutations.push(`clamped:max_completion_tokens=${ov.clampMaxTokens}`)
      }
    }

    if (Array.isArray(body.messages)) {
      const downgradeDev = ov.replaceDeveloperRole || compat.supportsDeveloperRole === false
      const injectReasoning = ov.injectEmptyReasoningContent || compat.requiresReasoningContentOnAssistantMessages === true
      const stripCache = Boolean(ov.stripCacheControl)
      const nextMessages = []

      for (let i = 0; i < body.messages.length; i++) {
        const msg = body.messages[i]
        if (!msg || typeof msg !== 'object') {
          nextMessages.push(msg)
          continue
        }
        if (compat.requiresAssistantAfterToolResult && i > 0 && body.messages[i - 1]?.role === 'tool' && msg.role === 'user') {
          nextMessages.push({ role: 'assistant', content: 'I have processed the tool results.' })
          mutations.push('inserted:assistant_after_tool')
        }
        if (downgradeDev && msg.role === 'developer') {
          msg.role = 'system'
          mutations.push('mapped:developer->system')
        }
        if (injectReasoning && msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 && msg.reasoning_content === undefined) {
          msg.reasoning_content = ''
          mutations.push('injected:reasoning_content')
        }
        if (stripCache && Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (part && typeof part === 'object' && 'cache_control' in part) {
              delete part.cache_control
              mutations.push('stripped:message.cache_control')
            }
          }
        }
        nextMessages.push(msg)
      }
      body.messages = nextMessages
    }

    if (Array.isArray(body.tools)) {
      const stripStrict = Boolean(ov.disableStrictTools || compat.supportsStrictMode === false)
      const stripCache = Boolean(ov.stripCacheControl)
      for (const t of body.tools) {
        if (stripStrict && t?.function && 'strict' in t.function) {
          delete t.function.strict
          mutations.push('stripped:tool.strict')
        }
        if (stripCache && t && 'cache_control' in t) {
          delete t.cache_control
          mutations.push('stripped:tool.cache_control')
        }
      }
    }
  } else if (api === 'openai-responses') {
    if (typeof ov.clampMaxTokens === 'number' && typeof body.max_output_tokens === 'number' && body.max_output_tokens > ov.clampMaxTokens) {
      body.max_output_tokens = ov.clampMaxTokens
      mutations.push(`clamped:max_output_tokens=${ov.clampMaxTokens}`)
    }
    if ((ov.replaceDeveloperRole || compat.supportsDeveloperRole === false) && Array.isArray(body.input)) {
      for (const item of body.input) {
        if (item?.role === 'developer') {
          item.role = 'system'
          mutations.push('mapped:developer->system')
        }
      }
    }
    if ((ov.disableStrictTools || compat.supportsStrictMode === false) && Array.isArray(body.tools)) {
      for (const t of body.tools) {
        if (t && 'strict' in t) {
          delete t.strict
          mutations.push('stripped:tool.strict')
        }
      }
    }
  } else if (api === 'anthropic-messages') {
    if (typeof ov.clampMaxTokens === 'number' && typeof body.max_tokens === 'number' && body.max_tokens > ov.clampMaxTokens) {
      body.max_tokens = ov.clampMaxTokens
      mutations.push(`clamped:max_tokens=${ov.clampMaxTokens}`)
    }
    if ((ov.disableStrictTools || compat.supportsStrictTools === false) && Array.isArray(body.tools)) {
      for (const t of body.tools) {
        if (t && 'strict' in t) {
          delete t.strict
          mutations.push('stripped:tool.strict')
        }
      }
    }
    if (ov.stripCacheControl) {
      if (Array.isArray(body.system)) {
        for (const s of body.system) if (s && 'cache_control' in s) delete s.cache_control
      }
      if (Array.isArray(body.tools)) {
        for (const t of body.tools) if (t && 'cache_control' in t) delete t.cache_control
      }
      mutations.push('stripped:anthropic.cache_control')
    }
  }

  return { body, mutations: [...new Set(mutations)] }
}

/**
 * Line-buffered OpenAI SSE stream normalizer.
 * Handles arbitrary TCP chunk boundaries (JSON split mid-token across chunks),
 * mixed CRLF (`\r\n`) and LF (`\n`) line endings, choice-nested usage, and
 * missing `finish_reason` / `[DONE]`.
 */
export function createOpenAiSseNormalizer() {
  let sawFinishReason = false
  let sawToolCalls = false
  let sawDone = false
  let lastId = 'chatcmpl-adapted'
  let lastModel = 'adapted'
  let lineBuffer = ''
  let dataLines = []
  let otherLines = []

  function processDataPayload(payload) {
    if (payload === '[DONE]') {
      sawDone = true
      const out = []
      if (!sawFinishReason) {
        sawFinishReason = true
        out.push(`data: ${JSON.stringify({
          id: lastId,
          object: 'chat.completion.chunk',
          model: lastModel,
          choices: [{ index: 0, delta: {}, finish_reason: sawToolCalls ? 'tool_calls' : 'stop' }],
        })}\n\n`)
      }
      out.push('data: [DONE]\n\n')
      return out.join('')
    }

    try {
      const parsed = JSON.parse(payload)
      if (parsed.id) lastId = parsed.id
      if (parsed.model) lastModel = parsed.model
      const c0 = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined
      if (c0?.delta?.tool_calls?.length) sawToolCalls = true
      if (c0?.finish_reason) sawFinishReason = true
      if (!parsed.usage && c0?.usage) {
        parsed.usage = c0.usage
      }
      return `data: ${JSON.stringify(parsed)}\n\n`
    } catch {
      return `data: ${payload}\n\n`
    }
  }

  function flushEvent(out) {
    if (dataLines.length > 0) {
      const payload = dataLines.join('\n').trim()
      dataLines = []
      otherLines = []
      if (payload) out.push(processDataPayload(payload))
      return
    }
    if (otherLines.length > 0) {
      out.push(`${otherLines.join('\n')}\n\n`)
      otherLines = []
    }
  }

  function feedLine(rawLine, out) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      flushEvent(out)
      return
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    } else if (!line.startsWith(':')) {
      otherLines.push(line)
    }
  }

  return {
    push(chunkStr) {
      lineBuffer += chunkStr
      const out = []
      let idx = lineBuffer.indexOf('\n')
      while (idx !== -1) {
        feedLine(lineBuffer.slice(0, idx), out)
        lineBuffer = lineBuffer.slice(idx + 1)
        idx = lineBuffer.indexOf('\n')
      }
      return out.join('')
    },
    end() {
      const out = []
      if (lineBuffer.length > 0) {
        feedLine(lineBuffer, out)
        lineBuffer = ''
      }
      flushEvent(out)
      if (!sawDone) {
        out.push(processDataPayload('[DONE]'))
      }
      return out.join('')
    },
  }
}

/**
 * Line-buffered SSE frame extractor for buffering initial response chunks
 * before deciding whether an HTTP 200 SSE stream starts with an in-band error.
 */
export function createSseFrameReader() {
  let lineBuffer = ''
  let currentEvent = null
  let dataLines = []
  let rawLines = []

  function flushFrame(frames) {
    if (dataLines.length === 0 && rawLines.length === 0) return
    const payload = dataLines.join('\n').trim()
    const raw = rawLines.join('\n') + '\n\n'
    const ev = currentEvent
    dataLines = []
    rawLines = []
    currentEvent = null
    if (!payload) {
      frames.push({ event: ev, data: null, raw })
      return
    }
    if (payload === '[DONE]') {
      frames.push({ event: ev, done: true, data: null, raw })
      return
    }
    let parsed = null
    try { parsed = JSON.parse(payload) } catch {}
    frames.push({ event: ev, data: parsed, payload, raw })
  }

  function feedLine(rawLine, frames) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      flushFrame(frames)
      return
    }
    rawLines.push(line)
    if (line.startsWith('event:')) {
      currentEvent = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }

  return {
    push(chunkStr) {
      lineBuffer += chunkStr
      const frames = []
      let idx = lineBuffer.indexOf('\n')
      while (idx !== -1) {
        feedLine(lineBuffer.slice(0, idx), frames)
        lineBuffer = lineBuffer.slice(idx + 1)
        idx = lineBuffer.indexOf('\n')
      }
      return frames
    },
    end() {
      const frames = []
      if (lineBuffer.length > 0) {
        feedLine(lineBuffer, frames)
        lineBuffer = ''
      }
      flushFrame(frames)
      return frames
    },
    pendingText() {
      return [...rawLines, ...(lineBuffer ? [lineBuffer] : [])].join('\n')
    },
  }
}
