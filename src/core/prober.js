/**
 * Tiered Capability Prober (L1 - L4) with:
 *  - Pre-flight baseURL normalization, /v1 auto-completion on 404, protocol fallback discovery,
 *    and /v1/models fuzzy model matching
 *  - Minimal 1x1 PNG vision input probe (l2.visionInput)
 *  - Generous L3/L4 token budgets (128-256) and reasoning-only response recognition
 *  - Non-default sampling probes (temperature=0.7, top_p=0.9) with explicit exclusion fallback
 *  - Controlled developer vs system compliance experiment
 *  - Bidirectional reasoning_content & HTTP 200 in-band SSE error detection
 */
import { createEmptyProfile, synthesizeProfileConfig } from './compat-schema.js'
import { endpointFingerprint, normalizeApiProtocol, redactSecretText, sanitizeInputBaseUrl } from './fingerprint.js'

const REASONING_MODEL_HINT = /(?:^|\/|-|_)(?:r1|o1|o3|o4|qwq|reason|think)(?:$|-|_|\.|v)|deepseek-v4|gpt-[56]|claude-.*(?:thinking|4\.[5-9]|3\.7)|gemini-2\.5|gemini-3|qwen3/i

/** Valid 1x1 transparent PNG (67 bytes base64) for minimal-cost vision input probing. */
export const MINIMAL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

function isLikelyReasoningModel(modelId) {
  return REASONING_MODEL_HINT.test(String(modelId ?? ''))
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function buildAuthHeaders(api, apiKey, extraHeaders = {}) {
  const headers = { 'content-type': 'application/json', ...extraHeaders }
  if (apiKey) {
    if (api === 'anthropic-messages') {
      if (!headers['x-api-key'] && !headers['X-Api-Key']) headers['x-api-key'] = apiKey
      if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01'
    } else if (api === 'google-generative-ai') {
      if (!headers['x-goog-api-key']) headers['x-goog-api-key'] = apiKey
    } else {
      if (!headers.authorization && !headers.Authorization) headers.authorization = `Bearer ${apiKey}`
    }
  } else if (api === 'anthropic-messages' && !headers['anthropic-version']) {
    headers['anthropic-version'] = '2023-06-01'
  }
  return headers
}

function buildEndpointUrl(baseURL, api, modelId, stream = false) {
  const base = sanitizeInputBaseUrl(baseURL)
  if (api === 'openai-completions') {
    return `${base}/chat/completions`
  }
  if (api === 'openai-responses') {
    return `${base}/responses`
  }
  if (api === 'anthropic-messages') {
    return `${base}/messages`
  }
  if (api === 'google-generative-ai') {
    const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent'
    return base.includes('/models/')
      ? `${base}:${action}`
      : `${base}/models/${encodeURIComponent(modelId)}:${action}`
  }
  return `${base}/chat/completions`
}

function hasV1Suffix(baseURL) {
  try {
    const p = new URL(baseURL).pathname.replace(/\/+$/, '')
    return /\/v1$/i.test(p)
  } catch {
    return /\/v1$/i.test(String(baseURL ?? '').replace(/\/+$/, ''))
  }
}

/** Compute Levenshtein edit distance for fuzzy Model ID suggestions. */
function levenshtein(a, b) {
  const s1 = a.toLowerCase()
  const s2 = b.toLowerCase()
  const dp = Array.from({ length: s2.length + 1 }, (_, i) => i)
  for (let i = 1; i <= s1.length; i++) {
    let prev = i - 1
    dp[0] = i
    for (let j = 1; j <= s2.length; j++) {
      const tmp = dp[j]
      dp[j] = s1[i - 1] === s2[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1])
      prev = tmp
    }
  }
  return dp[s2.length]
}

/**
 * Find up to `limit` similar Model IDs from an available models list.
 * @param {string} targetModel
 * @param {string[]} availableModels
 * @param {number} [limit]
 * @returns {string[]}
 */
export function findSimilarModels(targetModel, availableModels, limit = 3) {
  const target = String(targetModel ?? '').trim().toLowerCase()
  if (!target || !Array.isArray(availableModels) || availableModels.length === 0) return []
  const scored = availableModels
    .filter(m => typeof m === 'string' && m.trim().length > 0)
    .map((candidate) => {
      const lc = candidate.toLowerCase()
      const dist = levenshtein(target, lc)
      const containsBonus = (lc.includes(target) || target.includes(lc)) ? -10 : 0
      const targetTokens = new Set(target.split(/[-_/:.]+/).filter(Boolean))
      const candTokens = lc.split(/[-_/:.]+/).filter(Boolean)
      const overlap = candTokens.filter(t => targetTokens.has(t)).length
      return { candidate, score: dist + containsBonus - overlap * 2 }
    })
    .sort((a, b) => a.score - b.score || a.candidate.localeCompare(b.candidate))
  return scored.slice(0, limit).map(s => s.candidate)
}

/**
 * Fetch available model IDs from `/models` (retrying `/v1/models` on 404 if needed).
 * @param {{ baseURL: string; api?: string; apiKey?: string; headers?: Record<string, string>; fetchImpl?: typeof fetch; signal?: AbortSignal }} opts
 * @returns {Promise<{ ok: boolean; models: string[]; resolvedBaseURL?: string; status?: number; error?: string }>}
 */
export async function fetchAvailableModels(opts) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const api = normalizeApiProtocol(opts.api)
  const cleanBase = sanitizeInputBaseUrl(opts.baseURL)
  if (!cleanBase) return { ok: false, models: [], error: 'baseURL is empty' }
  const headers = buildAuthHeaders(api, opts.apiKey, opts.headers)
  delete headers['content-type']

  const candidates = [cleanBase]
  if (api !== 'google-generative-ai' && !hasV1Suffix(cleanBase)) {
    candidates.push(`${cleanBase}/v1`)
  }

  let lastStatus = 0
  let lastError = ''
  for (const base of candidates) {
    const url = api === 'google-generative-ai' ? `${base}/models` : `${base}/models`
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      })
      lastStatus = res.status
      if (!res.ok) {
        lastError = `HTTP ${res.status}`
        if (res.status === 404) continue
        break
      }
      const json = await res.json().catch(() => null)
      const rawList = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.models)
          ? json.models
          : Array.isArray(json)
            ? json
            : []
      const models = [...new Set(
        rawList
          .map(item => (typeof item === 'string' ? item : item?.id ?? item?.name ?? ''))
          .map(id => String(id).replace(/^models\//, '').trim())
          .filter(Boolean),
      )].slice(0, 500)
      return { ok: true, models, resolvedBaseURL: base, status: res.status }
    } catch (err) {
      lastError = redactSecretText(err instanceof Error ? err.message : String(err))
    }
  }
  return { ok: false, models: [], status: lastStatus, error: lastError || `HTTP ${lastStatus}` }
}

/**
 * Line-buffered SSE parser tolerant of arbitrary TCP chunk splits, mixed CRLF/LF,
 * and missing trailing blank lines.
 * @param {Response} response
 */
async function parseSseEvents(response) {
  const events = []
  let rawText = ''
  let sawDone = false
  let currentEvent = null
  let dataLines = []
  let lineBuffer = ''

  const flushEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = null
      return
    }
    const payload = dataLines.join('\n').trim()
    dataLines = []
    const evName = currentEvent
    currentEvent = null
    if (!payload) return
    if (payload === '[DONE]') {
      sawDone = true
      return
    }
    try {
      const parsed = JSON.parse(payload)
      events.push({ event: evName, data: parsed })
    } catch {
      events.push({ event: evName, raw: payload })
    }
  }

  const feedLine = (line) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    if (clean === '') {
      flushEvent()
      return
    }
    if (clean.startsWith('event:')) {
      currentEvent = clean.slice(6).trim()
    } else if (clean.startsWith('data:')) {
      dataLines.push(clean.slice(5).trimStart())
    }
  }

  const feedText = (chunk) => {
    rawText += chunk
    lineBuffer += chunk
    let idx = lineBuffer.indexOf('\n')
    while (idx !== -1) {
      feedLine(lineBuffer.slice(0, idx))
      lineBuffer = lineBuffer.slice(idx + 1)
      idx = lineBuffer.indexOf('\n')
    }
  }

  const reader = response.body?.getReader?.()
  if (!reader) {
    feedText(await response.text())
  } else {
    const decoder = new TextDecoder()
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      feedText(decoder.decode(value, { stream: true }))
    }
    const tail = decoder.decode()
    if (tail) feedText(tail)
  }

  if (lineBuffer.length > 0) {
    feedLine(lineBuffer)
  }
  flushEvent()

  return { events, sawDone, rawText }
}

function extractOpenAiErrorMessage(status, text, parsed) {
  const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.detail ?? text
  return redactSecretText(`${status}: ${String(msg ?? 'Unknown error').slice(0, 400)}`)
}

export function detectInBandSseError(events) {
  for (const ev of events ?? []) {
    if (ev?.data?.error) return ev.data
    if (ev?.data?.type === 'error') return ev.data
    if (ev?.event === 'error' && ev?.data) return ev.data
    if (typeof ev?.raw === 'string' && /^\s*\{\s*"error"\s*:/.test(ev.raw)) {
      try {
        const parsed = JSON.parse(ev.raw)
        if (parsed?.error) return parsed
      } catch {}
    }
  }
  return null
}

/**
 * Execute one HTTP probe with 429 exponential backoff, HTTP 200 in-band error
 * detection, and timeout protection.
 */
async function sendProbeRequest({
  fetchImpl,
  url,
  headers,
  body,
  expectStream = false,
  timeoutMs = 20000,
  maxRateLimitRetries = 2,
  signal,
}) {
  let attempt = 0
  while (true) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`Probe timeout after ${timeoutMs}ms`)), timeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const start = Date.now()
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      })
      const latencyMs = Date.now() - start
      if (response.status === 429 && attempt < maxRateLimitRetries) {
        const retryAfter = Number(response.headers.get('retry-after'))
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 8000)
          : Math.min(1000 * 2 ** attempt, 6000)
        attempt += 1
        try { await response.body?.cancel?.() } catch {}
        await sleep(waitMs, signal)
        continue
      }

      if (!response.ok) {
        const rawText = await response.text().catch(() => '')
        let parsed
        try { parsed = JSON.parse(rawText) } catch {}
        return {
          ok: false,
          status: response.status,
          latencyMs,
          rawText,
          parsed,
          errorMessage: extractOpenAiErrorMessage(response.status, rawText, parsed),
        }
      }

      const contentType = String(response.headers.get('content-type') ?? '').toLowerCase()
      if (expectStream || contentType.includes('text/event-stream')) {
        const sse = await parseSseEvents(response)
        const inBand = detectInBandSseError(sse.events)
        if (inBand) {
          const st = Number(inBand?.error?.code ?? inBand?.status ?? 400)
          const httpSt = Number.isInteger(st) && st >= 400 && st < 600 ? st : 400
          return {
            ok: false,
            status: httpSt,
            latencyMs,
            rawText: JSON.stringify(inBand),
            parsed: inBand,
            disguised200: true,
            errorMessage: extractOpenAiErrorMessage(httpSt, JSON.stringify(inBand), inBand),
          }
        }
        if (sse.events.length === 0 && sse.rawText.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(sse.rawText)
            if (parsed?.error) {
              return {
                ok: false,
                status: 400,
                latencyMs,
                rawText: sse.rawText,
                parsed,
                disguised200: true,
                errorMessage: extractOpenAiErrorMessage(400, sse.rawText, parsed),
              }
            }
            return { ok: true, status: response.status, latencyMs, json: parsed, isSse: false }
          } catch {}
        }
        return { ok: true, status: response.status, latencyMs, sse, isSse: true }
      }

      const rawText = await response.text()
      let json
      try { json = JSON.parse(rawText) } catch {}
      if (json?.error) {
        return {
          ok: false,
          status: 400,
          latencyMs,
          rawText,
          parsed: json,
          disguised200: true,
          errorMessage: extractOpenAiErrorMessage(400, rawText, json),
        }
      }
      return { ok: true, status: response.status, latencyMs, json, rawText, isSse: false }
    } catch (error) {
      return {
        ok: false,
        status: 0,
        latencyMs: Date.now() - start,
        errorMessage: redactSecretText(error instanceof Error ? error.message : String(error)),
      }
    } finally {
      clearTimeout(timer)
    }
  }
}

function makeProbeResult(status, summary, extra = {}) {
  return {
    status, // 'pass' | 'warn' | 'fail' | 'na' | 'skipped'
    summary,
    at: Date.now(),
    ...extra,
  }
}

function summarizeOpenAiSse(events) {
  let text = ''
  let reasoning = ''
  let hasFinishReason = false
  let finishReason = null
  let usage = null
  const toolCalls = new Map()

  for (const ev of events) {
    const d = ev.data
    if (!d || typeof d !== 'object') continue
    if (d.usage) usage = d.usage
    const choice = Array.isArray(d.choices) ? d.choices[0] : undefined
    if (choice?.usage && !usage) usage = choice.usage
    if (choice?.finish_reason) {
      hasFinishReason = true
      finishReason = choice.finish_reason
    }
    const delta = choice?.delta
    if (delta) {
      if (typeof delta.content === 'string') text += delta.content
      for (const rf of ['reasoning_content', 'reasoning', 'reasoning_text']) {
        if (typeof delta[rf] === 'string' && delta[rf].length > 0) reasoning += delta[rf]
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0
          const cur = toolCalls.get(idx) ?? { id: tc.id || '', name: tc.function?.name || '', args: '' }
          if (tc.id) cur.id = tc.id
          if (tc.function?.name) cur.name = tc.function.name
          if (tc.function?.arguments) cur.args += tc.function.arguments
          toolCalls.set(idx, cur)
        }
      }
    }
  }
  return { text, reasoning, hasFinishReason, finishReason, usage, toolCalls: [...toolCalls.values()] }
}

/** Shared non-default sampling probe (temperature=0.7, top_p=0.9) with explicit exclusion fallback. */
async function probeSamplingParameters({ call, pace, record, makePayload }) {
  await pace()
  const l2Temp = await call(makePayload({ temperature: 0.7 }), false)
  if (l2Temp.ok) {
    record(2, 'l2.temperature', makeProbeResult('pass', 'Accepts non-default temperature=0.7', { httpStatus: l2Temp.status }))
    await pace()
    const l2Both = await call(makePayload({ temperature: 0.7, top_p: 0.9 }), false)
    if (l2Both.ok) {
      record(2, 'l2.topPMutualExclusion', makeProbeResult('pass', 'Accepts temperature=0.7 + top_p=0.9 together', {
        httpStatus: l2Both.status,
        details: { tempAndTopP: true },
      }))
    } else {
      record(2, 'l2.topPMutualExclusion', makeProbeResult('fail', `Rejects temperature + top_p together (will keep temperature & strip top_p): ${l2Both.errorMessage}`, {
        httpStatus: l2Both.status,
        details: { tempAndTopP: false, topPOnlyPass: false },
      }))
    }
    return
  }

  record(2, 'l2.temperature', makeProbeResult('fail', `Rejects temperature=0.7: ${l2Temp.errorMessage}`, { httpStatus: l2Temp.status }))
  // Temperature failed -> probe standalone top_p=0.9 to distinguish temp-only restriction vs both invalid
  await pace()
  const l2TopOnly = await call(makePayload({ top_p: 0.9 }), false)
  if (l2TopOnly.ok) {
    record(2, 'l2.topPMutualExclusion', makeProbeResult('warn', 'Temperature rejected, standalone top_p=0.9 works (will strip temperature & keep top_p)', {
      httpStatus: l2TopOnly.status,
      details: { topPOnlyPass: true },
    }))
  } else {
    record(2, 'l2.topPMutualExclusion', makeProbeResult('fail', `Both temperature and top_p rejected (will strip both): ${l2TopOnly.errorMessage}`, {
      httpStatus: l2TopOnly.status,
      details: { topPOnlyPass: false },
    }))
  }
}

/** Shared controlled developer vs system compliance probe. */
async function probeDeveloperRoleControl({ call, pace, record, makeDevPayload, makeSysPayload, extractChoiceText }) {
  await pace()
  const l2Dev = await call(makeDevPayload(), false)
  if (!l2Dev.ok) {
    record(2, 'l2.developerRole', makeProbeResult('fail', `Rejects developer role: ${l2Dev.errorMessage}`, { httpStatus: l2Dev.status }))
    return
  }
  const { reply, reasoning, truncated } = extractChoiceText(l2Dev)
  if (/pineapple/i.test(reply) || (!reply && reasoning && truncated)) {
    record(2, 'l2.developerRole', makeProbeResult('pass', !reply ? 'Accepts developer role (thinking truncated at probe budget)' : 'Accepts and obeys developer role', { httpStatus: l2Dev.status }))
    return
  }

  // Control experiment: send exact same instruction as `system` role
  await pace()
  const l2Sys = await call(makeSysPayload(), false)
  const sysText = l2Sys.ok ? extractChoiceText(l2Sys).reply : ''
  if (l2Sys.ok && /pineapple/i.test(sysText)) {
    record(2, 'l2.developerRole', makeProbeResult('warn', 'Developer role silently ignored while system role control obeyed instruction — recommend system role', {
      httpStatus: l2Dev.status,
      details: { controlConfirmed: true },
    }))
  } else {
    record(2, 'l2.developerRole', makeProbeResult('pass', 'Developer & system control behaved identically (model did not follow verbatim keyword, no role swallow detected)', {
      httpStatus: l2Dev.status,
      details: { controlConfirmed: false },
    }))
  }
}

/** Pre-flight recovery when L1 fails with 404/405 or model_not_found. */
async function runPreflightDiagnosis({ rawBaseURL, cleanBaseURL, api, modelId, apiKey, headers, fetchImpl, signal, buildBasePayload }) {
  const suggestions = {}
  if (cleanBaseURL !== String(rawBaseURL ?? '').trim().replace(/\/+$/, '')) {
    suggestions.normalizedBaseURL = cleanBaseURL
  }

  const initialBudget = isLikelyReasoningModel(modelId) ? 128 : 16
  let activeBaseURL = cleanBaseURL
  const tryBase = async (base, protocol) => sendProbeRequest({
    fetchImpl,
    url: buildEndpointUrl(base, protocol, modelId, false),
    headers: buildAuthHeaders(protocol, apiKey, headers),
    body: buildBasePayload(protocol, initialBudget),
    expectStream: false,
    timeoutMs: 15000,
    signal,
  })

  let probe = await tryBase(activeBaseURL, api)

  // Step A: Auto-append /v1 on 404 for OpenAI/Anthropic endpoints without /v1
  if (!probe.ok && probe.status === 404 && api !== 'google-generative-ai' && !hasV1Suffix(activeBaseURL)) {
    const v1Base = `${activeBaseURL}/v1`
    const retryV1 = await tryBase(v1Base, api)
    if (retryV1.ok || retryV1.status !== 404) {
      activeBaseURL = v1Base
      suggestions.normalizedBaseURL = v1Base
      probe = retryV1
    }
  }

  // Step B: Protocol dialect fallback on 404/405
  if (!probe.ok && (probe.status === 404 || probe.status === 405)) {
    const fallbackOrder = api === 'openai-completions'
      ? ['openai-responses', 'anthropic-messages']
      : api === 'openai-responses'
        ? ['openai-completions', 'anthropic-messages']
        : ['openai-completions']
    for (const candidateApi of fallbackOrder) {
      const fb = await tryBase(activeBaseURL, candidateApi)
      if (fb.ok) {
        suggestions.recommendedApi = candidateApi
        break
      }
    }
  }

  // Step C: Fuzzy model lookup on 404 or model_not_found
  const errMsg = String(probe.errorMessage ?? '')
  if (!probe.ok && (probe.status === 404 || /model_not_found|model[^.\n]*not found|does not exist|no such model/i.test(errMsg))) {
    const listRes = await fetchAvailableModels({
      baseURL: activeBaseURL,
      api,
      apiKey,
      headers,
      fetchImpl,
      signal,
    })
    if (listRes.ok && listRes.models.length > 0) {
      const similar = findSimilarModels(modelId, listRes.models, 3)
      if (similar.length > 0) suggestions.similarModels = similar
    }
  }

  return { activeBaseURL, firstProbe: probe, suggestions }
}

/**
 * Run tiered L1-L4 probes against a target endpoint.
 */
export async function probeEndpoint(opts) {
  const api = normalizeApiProtocol(opts.api)
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const maxTier = opts.maxTier ?? 4
  const minDelayMs = opts.minDelayMs ?? 200
  const timeoutMs = opts.timeoutMs ?? 25000
  const cleanBaseURL = sanitizeInputBaseUrl(opts.baseURL)
  const fp = endpointFingerprint({ baseURL: cleanBaseURL, modelId: opts.modelId, api })
  const profile = createEmptyProfile(fp, opts.ttlMs ?? 24 * 3600 * 1000)

  const buildBasePayload = (protocol, budget) => {
    if (protocol === 'openai-responses') return { model: opts.modelId, input: 'Reply OK', max_output_tokens: budget, stream: false }
    if (protocol === 'anthropic-messages') return { model: opts.modelId, max_tokens: budget, messages: [{ role: 'user', content: 'Reply OK' }], stream: false }
    if (protocol === 'google-generative-ai') return { contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }], generationConfig: { maxOutputTokens: budget } }
    return { model: opts.modelId, messages: [{ role: 'user', content: 'Reply OK' }], max_tokens: budget, stream: false }
  }

  // Pre-flight baseURL & /v1 & protocol & model discovery on initial failure
  let activeBaseURL = cleanBaseURL
  const preflight = await runPreflightDiagnosis({
    rawBaseURL: opts.baseURL,
    cleanBaseURL,
    api,
    modelId: opts.modelId,
    apiKey: opts.apiKey,
    headers: opts.headers,
    fetchImpl,
    signal: opts.signal,
    buildBasePayload,
  })
  activeBaseURL = preflight.activeBaseURL
  if (Object.keys(preflight.suggestions).length > 0) {
    profile.suggestions = preflight.suggestions
  }

  const headers = buildAuthHeaders(api, opts.apiKey, opts.headers)
  const record = (tier, probeId, result) => {
    profile.probes[probeId] = result
    opts.onProgress?.({ probeId, tier, result })
  }
  const pace = () => sleep(minDelayMs, opts.signal)
  const call = (payload, stream = false) => sendProbeRequest({
    fetchImpl,
    url: buildEndpointUrl(activeBaseURL, api, opts.modelId, stream),
    headers,
    body: payload,
    expectStream: stream,
    timeoutMs,
    signal: opts.signal,
  })

  if (api === 'openai-completions') {
    await runOpenAiCompletionsProbes({ opts, profile, record, pace, call, maxTier, initialProbe: preflight.firstProbe })
  } else if (api === 'openai-responses') {
    await runOpenAiResponsesProbes({ opts, profile, record, pace, call, maxTier, initialProbe: preflight.firstProbe })
  } else if (api === 'anthropic-messages') {
    await runAnthropicProbes({ opts, profile, record, pace, call, maxTier, initialProbe: preflight.firstProbe })
  } else {
    await runGeminiProbes({ opts, profile, record, pace, call, maxTier, initialProbe: preflight.firstProbe })
  }

  const synth = synthesizeProfileConfig(profile)
  profile.compat = synth.compat
  profile.overrides = synth.overrides
  profile.probedAt = Date.now()
  profile.lastUpdatedAt = profile.probedAt
  const probeValues = Object.entries(profile.probes)
  const l1Ok = profile.probes['l1.nonStream']?.status === 'pass' || profile.probes['l1.stream']?.status === 'pass'
  const coreDegraded = probeValues.some(([id, v]) => !id.startsWith('l4.') && (v.status === 'fail' || v.status === 'warn'))
  const l4ExplicitReject = probeValues.some(([id, v]) => id.startsWith('l4.') && v.status === 'fail')
  if (!l1Ok) profile.status = 'failed'
  else if (coreDegraded || l4ExplicitReject) profile.status = 'degraded'
  else profile.status = 'probed'
  return profile
}

async function runOpenAiCompletionsProbes({ opts, profile, record, pace, call, maxTier, initialProbe }) {
  const model = opts.modelId
  let isReasoningModel = isLikelyReasoningModel(model)
  const basicBudget = () => (isReasoningModel ? 128 : 16)
  // L3 and L4 always use generous 128-256 token budgets to avoid starving thinking/tool schemas
  const toolBudget = () => (isReasoningModel ? 256 : 128)
  const l4Budget = 256

  let l1Base = initialProbe
  let preferredMaxField = 'max_tokens'

  if (!l1Base.ok && l1Base.status === 400 && /max_completion_tokens/i.test(l1Base.errorMessage ?? '')) {
    preferredMaxField = 'max_completion_tokens'
    l1Base = await call({
      model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      max_completion_tokens: basicBudget(),
      stream: false,
    }, false)
  }

  if (!l1Base.ok) {
    const hints = []
    if (profile.suggestions?.recommendedApi) hints.push(`建议切换协议: ${profile.suggestions.recommendedApi}`)
    if (profile.suggestions?.similarModels?.length) hints.push(`相似模型建议: ${profile.suggestions.similarModels.join(', ')}`)
    const summary = hints.length ? `${l1Base.errorMessage} (${hints.join('; ')})` : l1Base.errorMessage
    record(1, 'l1.nonStream', makeProbeResult('fail', summary, { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
    if (l1Base.status === 401 || l1Base.status === 403 || l1Base.status === 0 || l1Base.status === 404) return
  } else {
    const choice0 = l1Base.json?.choices?.[0]
    const msg0 = choice0?.message ?? {}
    const content = msg0.content ?? ''
    const reasoning = msg0.reasoning_content ?? msg0.reasoning ?? msg0.reasoning_text ?? ''
    if (reasoning.length > 0 || (choice0?.finish_reason === 'length' && !content)) {
      isReasoningModel = true
    }
    if (!content && choice0?.finish_reason === 'length' && basicBudget() < 192) {
      await pace()
      const escalated = await call({
        model,
        messages: [{ role: 'user', content: 'Reply OK' }],
        [preferredMaxField]: 192,
        stream: false,
      }, false)
      if (escalated.ok) l1Base = escalated
    }
    const finalMsg = l1Base.json?.choices?.[0]?.message ?? {}
    const finalText = finalMsg.content ?? ''
    const finalReasoning = finalMsg.reasoning_content ?? finalMsg.reasoning ?? finalMsg.reasoning_text ?? ''
    profile.latencyMs = l1Base.latencyMs
    if (!finalText && !finalReasoning && !l1Base.json?.choices?.length) {
      record(1, 'l1.nonStream', makeProbeResult('warn', 'HTTP 200 but empty choices payload (silent failure)', { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
    } else {
      const extraNotes = []
      if (preferredMaxField === 'max_completion_tokens') extraNotes.push('requires max_completion_tokens')
      if (isReasoningModel) extraNotes.push('reasoning output OK')
      if (profile.suggestions?.normalizedBaseURL) extraNotes.push(`normalized baseURL: ${profile.suggestions.normalizedBaseURL}`)
      record(1, 'l1.nonStream', makeProbeResult('pass', `Non-stream OK${extraNotes.length ? ` (${extraNotes.join(', ')})` : ''}`, { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
    }
  }

  // L1.2 Streaming SSE format + finish_reason
  await pace()
  const l1Stream = await call({
    model,
    messages: [{ role: 'user', content: 'Reply OK' }],
    [preferredMaxField]: basicBudget(),
    stream: true,
  }, true)
  let streamOk = false
  if (!l1Stream.ok) {
    record(1, 'l1.stream', makeProbeResult('fail', l1Stream.errorMessage, { httpStatus: l1Stream.status, latencyMs: l1Stream.latencyMs }))
    record(1, 'l1.finishReason', makeProbeResult('skipped', 'Skipped: basic SSE stream failed'))
    record(1, 'l1.streamUsage', makeProbeResult('skipped', 'Skipped: basic SSE stream failed'))
  } else if (!l1Stream.isSse) {
    record(1, 'l1.stream', makeProbeResult('warn', 'Gateway returned non-SSE JSON despite stream=true', { httpStatus: l1Stream.status }))
    record(1, 'l1.finishReason', makeProbeResult('skipped', 'Skipped: response was not SSE'))
    record(1, 'l1.streamUsage', makeProbeResult('skipped', 'Skipped: response was not SSE'))
  } else {
    streamOk = true
    profile.latencyMs ??= l1Stream.latencyMs
    const sum = summarizeOpenAiSse(l1Stream.sse.events)
    if (sum.reasoning.length > 0) isReasoningModel = true
    record(1, 'l1.stream', makeProbeResult('pass', `SSE OK (${l1Stream.sse.events.length} events${l1Stream.sse.sawDone ? ', [DONE]' : ', no [DONE]'})`, {
      httpStatus: l1Stream.status, latencyMs: l1Stream.latencyMs, details: { sawDone: l1Stream.sse.sawDone },
    }))
    if (sum.hasFinishReason) {
      record(1, 'l1.finishReason', makeProbeResult('pass', `Emits finish_reason="${sum.finishReason}"`, { details: { finishReason: sum.finishReason } }))
    } else {
      record(1, 'l1.finishReason', makeProbeResult('warn', 'SSE stream omitted finish_reason (enable supportsFinishReason: false)', { details: { finishReason: null } }))
    }

    // L1.3 stream_options.include_usage
    await pace()
    const l1Usage = await call({
      model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      [preferredMaxField]: basicBudget(),
      stream: true,
      stream_options: { include_usage: true },
    }, true)
    if (!l1Usage.ok) {
      record(1, 'l1.streamUsage', makeProbeResult('fail', l1Usage.errorMessage, { httpStatus: l1Usage.status, explicitReject: true }))
    } else if (l1Usage.isSse) {
      const uSum = summarizeOpenAiSse(l1Usage.sse.events)
      if (uSum.usage && (uSum.usage.total_tokens > 0 || uSum.usage.prompt_tokens > 0 || uSum.usage.completion_tokens > 0)) {
        record(1, 'l1.streamUsage', makeProbeResult('pass', `Returns streaming usage (prompt=${uSum.usage.prompt_tokens ?? 0}, completion=${uSum.usage.completion_tokens ?? 0})`))
      } else {
        record(1, 'l1.streamUsage', makeProbeResult('warn', 'Accepted stream_options but omitted usage in SSE (silent swallow)', { explicitReject: false }))
      }
    }
  }

  if (maxTier < 2 || (!streamOk && profile.probes['l1.nonStream']?.status === 'fail')) return

  // L2.1 max_tokens vs max_completion_tokens
  await pace()
  const l2MaxComp = await call({
    model,
    messages: [{ role: 'user', content: 'Hi' }],
    max_completion_tokens: basicBudget(),
    stream: false,
  }, false)
  if (l2MaxComp.ok) {
    record(2, 'l2.maxTokensField', makeProbeResult('pass', 'Accepts max_completion_tokens (and/or max_tokens)', {
      httpStatus: l2MaxComp.status,
      details: { preferredField: preferredMaxField, supportsMaxCompletionTokens: true, supportsMaxTokens: preferredMaxField === 'max_tokens' },
    }))
  } else {
    record(2, 'l2.maxTokensField', makeProbeResult('warn', `Rejects max_completion_tokens; use max_tokens (${l2MaxComp.errorMessage})`, {
      httpStatus: l2MaxComp.status,
      details: { preferredField: 'max_tokens', supportsMaxCompletionTokens: false, supportsMaxTokens: true },
    }))
  }
  const baseBody = (extra) => ({ model, [preferredMaxField]: basicBudget(), stream: false, ...extra })

  // L2.2 store: false
  await pace()
  const l2Store = await call(baseBody({ messages: [{ role: 'user', content: 'Hi' }], store: false }), false)
  if (l2Store.ok) {
    record(2, 'l2.store', makeProbeResult('pass', 'Accepts store: false', { httpStatus: l2Store.status }))
  } else {
    record(2, 'l2.store', makeProbeResult('fail', `Rejects store parameter: ${l2Store.errorMessage}`, { httpStatus: l2Store.status }))
  }

  // L2.3 developer role vs system control experiment
  const devBudget = isReasoningModel ? 256 : 32
  await probeDeveloperRoleControl({
    call,
    pace,
    record,
    makeDevPayload: () => ({
      model,
      [preferredMaxField]: devBudget,
      stream: false,
      messages: [
        { role: 'developer', content: 'Reply only with the word PINEAPPLE.' },
        { role: 'user', content: 'Respond now.' },
      ],
    }),
    makeSysPayload: () => ({
      model,
      [preferredMaxField]: devBudget,
      stream: false,
      messages: [
        { role: 'system', content: 'Reply only with the word PINEAPPLE.' },
        { role: 'user', content: 'Respond now.' },
      ],
    }),
    extractChoiceText: (res) => {
      const ch = res.json?.choices?.[0]
      return {
        reply: String(ch?.message?.content ?? ''),
        reasoning: String(ch?.message?.reasoning_content ?? ch?.message?.reasoning ?? ''),
        truncated: ch?.finish_reason === 'length',
      }
    },
  })

  // L2.4 sampling parameters (non-default temperature=0.7 & top_p=0.9 + mutual exclusion)
  await probeSamplingParameters({
    call,
    pace,
    record,
    makePayload: (extra) => baseBody({ messages: [{ role: 'user', content: 'Hi' }], ...extra }),
  })

  // L2.5 Minimal 1x1 PNG Vision Input probe
  await pace()
  const l2Vision = await call(baseBody({
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'Reply OK' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${MINIMAL_PNG_BASE64}` } },
      ],
    }],
  }), false)
  if (l2Vision.ok) {
    record(2, 'l2.visionInput', makeProbeResult('pass', 'Accepts 1x1 PNG image_url input', { httpStatus: l2Vision.status }))
  } else {
    record(2, 'l2.visionInput', makeProbeResult('fail', `Image input unsupported: ${l2Vision.errorMessage}`, { httpStatus: l2Vision.status }))
  }

  if (maxTier < 3) return

  // L3.1 Single tool call (minimum 128 tokens even on non-reasoning models)
  const pingTool = {
    type: 'function',
    function: {
      name: 'echo_probe',
      description: 'Return an echo string.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
  }
  await pace()
  const l3Tool = await call({
    model,
    [preferredMaxField]: toolBudget(),
    stream: false,
    messages: [{ role: 'user', content: 'Call the echo_probe tool with text="ok". Do not answer directly.' }],
    tools: [pingTool],
  }, false)
  let toolsWork = false
  let firstCallId = 'call_probe_1'
  if (!l3Tool.ok) {
    record(3, 'l3.singleToolCall', makeProbeResult('fail', `Tool declaration rejected: ${l3Tool.errorMessage}`, { httpStatus: l3Tool.status }))
    for (const id of ['l3.toolChoice', 'l3.parallelToolCalls', 'l3.strictSchema', 'l3.toolResultReplay']) {
      record(3, id, makeProbeResult('skipped', 'Skipped: basic tool calling unsupported'))
    }
  } else {
    const tc = l3Tool.json?.choices?.[0]?.message?.tool_calls
    if (Array.isArray(tc) && tc.length > 0 && tc[0]?.function?.name === 'echo_probe') {
      toolsWork = true
      firstCallId = tc[0].id || firstCallId
      record(3, 'l3.singleToolCall', makeProbeResult('pass', 'Emitted valid function tool_call', { httpStatus: l3Tool.status }))
    } else {
      toolsWork = true
      record(3, 'l3.singleToolCall', makeProbeResult('warn', 'Accepted tools schema (HTTP 200) but responded with text instead of tool_call', { httpStatus: l3Tool.status }))
    }
  }

  if (toolsWork) {
    await pace()
    const l3Choice = await call({
      model,
      [preferredMaxField]: toolBudget(),
      stream: false,
      messages: [{ role: 'user', content: 'Say hi.' }],
      tools: [pingTool],
      tool_choice: { type: 'function', function: { name: 'echo_probe' } },
    }, false)
    if (!l3Choice.ok) {
      record(3, 'l3.toolChoice', makeProbeResult('fail', `Rejects tool_choice: ${l3Choice.errorMessage}`, { httpStatus: l3Choice.status }))
    } else if (l3Choice.json?.choices?.[0]?.message?.tool_calls?.length > 0) {
      record(3, 'l3.toolChoice', makeProbeResult('pass', 'Enforced tool_choice constraint', { httpStatus: l3Choice.status }))
    } else {
      record(3, 'l3.toolChoice', makeProbeResult('warn', 'Accepted tool_choice (HTTP 200) but silently ignored it (no tool_call)', { httpStatus: l3Choice.status }))
    }

    await pace()
    const l3Parallel = await call({
      model,
      [preferredMaxField]: toolBudget(),
      stream: false,
      messages: [{ role: 'user', content: 'Call echo_probe.' }],
      tools: [pingTool],
      parallel_tool_calls: true,
    }, false)
    if (l3Parallel.ok) {
      record(3, 'l3.parallelToolCalls', makeProbeResult('pass', 'Accepts parallel_tool_calls: true', { httpStatus: l3Parallel.status }))
    } else {
      record(3, 'l3.parallelToolCalls', makeProbeResult('fail', `Rejects parallel_tool_calls: ${l3Parallel.errorMessage}`, { httpStatus: l3Parallel.status }))
    }

    await pace()
    const l3Strict = await call({
      model,
      [preferredMaxField]: toolBudget(),
      stream: false,
      messages: [{ role: 'user', content: 'Call echo_probe.' }],
      tools: [{
        type: 'function',
        function: {
          name: 'echo_probe',
          description: 'Return an echo string.',
          strict: true,
          parameters: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
          },
        },
      }],
    }, false)
    if (l3Strict.ok) {
      record(3, 'l3.strictSchema', makeProbeResult('pass', 'Accepts strict: true JSON Schema', { httpStatus: l3Strict.status }))
    } else {
      record(3, 'l3.strictSchema', makeProbeResult('fail', `Rejects strict: true JSON Schema: ${l3Strict.errorMessage}`, { httpStatus: l3Strict.status }))
    }

    await pace()
    const l3ReplayNoName = await call({
      model,
      [preferredMaxField]: toolBudget(),
      stream: false,
      tools: [pingTool],
      messages: [
        { role: 'user', content: 'Call echo_probe with ok.' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: firstCallId, type: 'function', function: { name: 'echo_probe', arguments: '{"text":"ok"}' } }],
        },
        { role: 'tool', tool_call_id: firstCallId, content: 'ok' },
      ],
    }, false)
    if (l3ReplayNoName.ok) {
      record(3, 'l3.toolResultReplay', makeProbeResult('pass', 'Tool result replay OK without tool.name', {
        httpStatus: l3ReplayNoName.status,
        details: { requiresToolResultName: false, requiresAssistantAfterToolResult: false },
      }))
    } else {
      const msg = l3ReplayNoName.errorMessage ?? ''
      if (/name/i.test(msg)) {
        record(3, 'l3.toolResultReplay', makeProbeResult('warn', 'Tool replay requires name field on tool role messages', {
          httpStatus: l3ReplayNoName.status,
          details: { requiresToolResultName: true, requiresAssistantAfterToolResult: false },
        }))
      } else {
        record(3, 'l3.toolResultReplay', makeProbeResult('fail', `Tool replay error: ${msg}`, { httpStatus: l3ReplayNoName.status }))
      }
    }
  }

  if (maxTier < 4) return

  // L4.1 Reasoning parameter dialect + bidirectional reasoning_content check (256-token budget)
  await pace()
  let detectedFormat
  const l4OpenAi = await call({
    model,
    [preferredMaxField]: l4Budget,
    stream: true,
    reasoning_effort: 'low',
    messages: [{ role: 'user', content: 'What is 17*19? Think briefly.' }],
  }, true)
  if (l4OpenAi.ok && l4OpenAi.isSse) {
    const sum = summarizeOpenAiSse(l4OpenAi.sse.events)
    detectedFormat = 'openai'
    if (sum.reasoning.length > 0 || (sum.usage?.completion_tokens_details?.reasoning_tokens ?? 0) > 0) {
      record(4, 'l4.reasoning', makeProbeResult('pass', 'Supports reasoning_effort and emits thinking tokens', {
        details: {
          thinkingFormat: 'openai',
          supportsReasoningEffort: true,
          requiresReasoningContentOnAssistantMessages: false,
          rejectsReasoningContent: false,
        },
      }))
    } else {
      await pace()
      const l4Ds = await call({
        model,
        [preferredMaxField]: l4Budget,
        stream: true,
        thinking: { type: 'enabled' },
        messages: [{ role: 'user', content: 'What is 17*19? Think briefly.' }],
      }, true)
      const dsSum = l4Ds.ok && l4Ds.isSse ? summarizeOpenAiSse(l4Ds.sse.events) : null
      if (dsSum && dsSum.reasoning.length > 0) {
        detectedFormat = 'deepseek'
        record(4, 'l4.reasoning', makeProbeResult('pass', 'Emits reasoning_content via thinking: { type: "enabled" } (DeepSeek dialect)', {
          details: {
            thinkingFormat: 'deepseek',
            supportsReasoningEffort: true,
            requiresReasoningContentOnAssistantMessages: false,
            rejectsReasoningContent: false,
          },
        }))
      } else {
        record(4, 'l4.reasoning', makeProbeResult('na', 'Accepted request but emitted no reasoning tokens (non-thinking model)', {
          details: {
            thinkingFormat: 'openai',
            supportsReasoningEffort: true,
            requiresReasoningContentOnAssistantMessages: false,
            rejectsReasoningContent: false,
          },
        }))
      }
    }

    if (toolsWork) {
      await pace()
      const replayWithoutReason = await call({
        model,
        [preferredMaxField]: toolBudget(),
        stream: false,
        ...(detectedFormat === 'deepseek' ? { thinking: { type: 'enabled' } } : { reasoning_effort: 'low' }),
        tools: [pingTool],
        messages: [
          { role: 'user', content: 'Call echo_probe.' },
          { role: 'assistant', content: null, tool_calls: [{ id: firstCallId, type: 'function', function: { name: 'echo_probe', arguments: '{"text":"ok"}' } }] },
          { role: 'tool', tool_call_id: firstCallId, content: 'ok' },
        ],
      }, false)
      if (!replayWithoutReason.ok && /reasoning_content/i.test(replayWithoutReason.errorMessage ?? '')) {
        profile.probes['l4.reasoning'].details.requiresReasoningContentOnAssistantMessages = true
        profile.probes['l4.reasoning'].summary += ' (requires reasoning_content on assistant replay)'
      } else {
        // Reverse check: test whether sending `reasoning_content` on assistant replay gets rejected
        await pace()
        const replayWithReason = await call({
          model,
          [preferredMaxField]: toolBudget(),
          stream: false,
          tools: [pingTool],
          messages: [
            { role: 'user', content: 'Call echo_probe.' },
            {
              role: 'assistant',
              content: null,
              reasoning_content: 'thinking',
              tool_calls: [{ id: firstCallId, type: 'function', function: { name: 'echo_probe', arguments: '{"text":"ok"}' } }],
            },
            { role: 'tool', tool_call_id: firstCallId, content: 'ok' },
          ],
        }, false)
        if (!replayWithReason.ok && /reasoning_content/i.test(replayWithReason.errorMessage ?? '')) {
          profile.probes['l4.reasoning'].details.rejectsReasoningContent = true
          profile.probes['l4.reasoning'].summary += ' (rejects reasoning_content on input)'
        }
      }
    }
  } else {
    record(4, 'l4.reasoning', makeProbeResult('fail', `Does not support reasoning_effort: ${l4OpenAi.errorMessage}`, {
      httpStatus: l4OpenAi.status,
      details: { supportsReasoningEffort: false, requiresReasoningContentOnAssistantMessages: false, rejectsReasoningContent: false },
    }))
  }

  // L4.2 Prompt caching (cache_control)
  await pace()
  const l4Cache = await call({
    model,
    [preferredMaxField]: basicBudget(),
    stream: false,
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are concise.', cache_control: { type: 'ephemeral' } }] },
      { role: 'user', content: 'Hi' },
    ],
  }, false)
  if (l4Cache.ok) {
    record(4, 'l4.promptCaching', makeProbeResult('pass', 'Accepts cache_control: { type: "ephemeral" }', { httpStatus: l4Cache.status }))
  } else {
    record(4, 'l4.promptCaching', makeProbeResult('fail', `Does not support cache_control: ${l4Cache.errorMessage}`, { httpStatus: l4Cache.status }))
  }
}

async function runOpenAiResponsesProbes({ opts, profile, record, pace, call, maxTier, initialProbe }) {
  const model = opts.modelId
  const budget = isLikelyReasoningModel(model) ? 128 : 24
  const l1Base = initialProbe
  if (!l1Base.ok) {
    const hints = []
    if (profile.suggestions?.recommendedApi) hints.push(`建议切换协议: ${profile.suggestions.recommendedApi}`)
    if (profile.suggestions?.similarModels?.length) hints.push(`相似模型建议: ${profile.suggestions.similarModels.join(', ')}`)
    const summary = hints.length ? `${l1Base.errorMessage} (${hints.join('; ')})` : l1Base.errorMessage
    record(1, 'l1.nonStream', makeProbeResult('fail', summary, { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
    if (l1Base.status === 401 || l1Base.status === 403 || l1Base.status === 0 || l1Base.status === 404) return
  } else {
    profile.latencyMs = l1Base.latencyMs
    record(1, 'l1.nonStream', makeProbeResult('pass', 'Responses API non-stream OK', { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
  }

  await pace()
  const l1Stream = await call({ model, input: 'Reply OK', max_output_tokens: budget, stream: true }, true)
  if (!l1Stream.ok) {
    record(1, 'l1.stream', makeProbeResult('fail', l1Stream.errorMessage, { httpStatus: l1Stream.status }))
    return
  }
  profile.latencyMs ??= l1Stream.latencyMs
  const hasCompleted = l1Stream.sse.events.some(e => e.data?.type === 'response.completed' || e.event === 'response.completed')
  const usageEv = l1Stream.sse.events.find(e => e.data?.response?.usage || e.data?.usage)
  record(1, 'l1.stream', makeProbeResult('pass', `Responses SSE OK (${l1Stream.sse.events.length} events)`, { httpStatus: l1Stream.status, latencyMs: l1Stream.latencyMs }))
  record(1, 'l1.finishReason', makeProbeResult(hasCompleted ? 'pass' : 'warn', hasCompleted ? 'Emits response.completed' : 'Missing response.completed terminal event'))
  record(1, 'l1.streamUsage', makeProbeResult(usageEv ? 'pass' : 'warn', usageEv ? 'Returns Responses usage' : 'No usage in Responses stream'))

  if (maxTier < 2) return
  await pace()
  const l2MaxOut = await call({ model, input: 'Hi', max_output_tokens: budget, stream: false }, false)
  record(2, 'l2.maxTokensField', makeProbeResult(l2MaxOut.ok ? 'pass' : 'fail', l2MaxOut.ok ? 'Accepts max_output_tokens' : l2MaxOut.errorMessage, { httpStatus: l2MaxOut.status }))

  await probeDeveloperRoleControl({
    call,
    pace,
    record,
    makeDevPayload: () => ({
      model,
      input: [{ role: 'developer', content: 'Reply only with the word PINEAPPLE.' }, { role: 'user', content: 'Respond.' }],
      max_output_tokens: budget,
      stream: false,
    }),
    makeSysPayload: () => ({
      model,
      input: [{ role: 'system', content: 'Reply only with the word PINEAPPLE.' }, { role: 'user', content: 'Respond.' }],
      max_output_tokens: budget,
      stream: false,
    }),
    extractChoiceText: (res) => ({
      reply: String(res.json?.output_text ?? ''),
      reasoning: '',
      truncated: false,
    }),
  })

  await probeSamplingParameters({
    call,
    pace,
    record,
    makePayload: (extra) => ({ model, input: 'Hi', max_output_tokens: budget, stream: false, ...extra }),
  })

  await pace()
  const l2Vision = await call({
    model,
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: 'Reply OK' },
        { type: 'input_image', image_url: `data:image/png;base64,${MINIMAL_PNG_BASE64}` },
      ],
    }],
    max_output_tokens: budget,
    stream: false,
  }, false)
  record(2, 'l2.visionInput', makeProbeResult(l2Vision.ok ? 'pass' : 'fail', l2Vision.ok ? 'Accepts input_image PNG' : `Image input unsupported: ${l2Vision.errorMessage}`, { httpStatus: l2Vision.status }))

  if (maxTier < 3) return
  await pace()
  const respTool = {
    type: 'function',
    name: 'echo_probe',
    description: 'Echo text.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
  }
  const l3Tool = await call({ model, input: 'Call echo_probe with ok.', tools: [respTool], max_output_tokens: 192, stream: false }, false)
  record(3, 'l3.singleToolCall', makeProbeResult(l3Tool.ok ? 'pass' : 'fail', l3Tool.ok ? 'Responses tool declaration OK' : l3Tool.errorMessage, { httpStatus: l3Tool.status }))

  if (l3Tool.ok) {
    await pace()
    const l3Strict = await call({ model, input: 'Call echo_probe.', tools: [{ ...respTool, strict: true }], max_output_tokens: 192, stream: false }, false)
    record(3, 'l3.strictSchema', makeProbeResult(l3Strict.ok ? 'pass' : 'fail', l3Strict.ok ? 'Accepts strict: true' : l3Strict.errorMessage, { httpStatus: l3Strict.status }))
  }

  if (maxTier < 4) return
  await pace()
  const l4Reason = await call({ model, input: '17*19?', reasoning: { effort: 'low' }, max_output_tokens: 256, stream: false }, false)
  record(4, 'l4.reasoning', makeProbeResult(l4Reason.ok ? 'pass' : 'fail', l4Reason.ok ? 'Accepts reasoning: { effort }' : l4Reason.errorMessage, { httpStatus: l4Reason.status }))
}

async function runAnthropicProbes({ opts, profile, record, pace, call, maxTier, initialProbe }) {
  const model = opts.modelId
  const budget = isLikelyReasoningModel(model) ? 128 : 24
  const l1Base = initialProbe
  if (!l1Base.ok) {
    const hints = []
    if (profile.suggestions?.recommendedApi) hints.push(`建议切换协议: ${profile.suggestions.recommendedApi}`)
    if (profile.suggestions?.similarModels?.length) hints.push(`相似模型建议: ${profile.suggestions.similarModels.join(', ')}`)
    const summary = hints.length ? `${l1Base.errorMessage} (${hints.join('; ')})` : l1Base.errorMessage
    record(1, 'l1.nonStream', makeProbeResult('fail', summary, { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
    if (l1Base.status === 401 || l1Base.status === 403 || l1Base.status === 0 || l1Base.status === 404) return
  } else {
    profile.latencyMs = l1Base.latencyMs
    record(1, 'l1.nonStream', makeProbeResult('pass', 'Anthropic Messages non-stream OK', { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
  }

  await pace()
  const l1Stream = await call({ model, max_tokens: budget, messages: [{ role: 'user', content: 'Reply OK' }], stream: true }, true)
  if (!l1Stream.ok) {
    record(1, 'l1.stream', makeProbeResult('fail', l1Stream.errorMessage, { httpStatus: l1Stream.status }))
    return
  }
  const hasStop = l1Stream.sse.events.some(e => e.data?.type === 'message_stop' || e.event === 'message_stop')
  const hasUsage = l1Stream.sse.events.some(e => e.data?.usage || e.data?.message?.usage)
  record(1, 'l1.stream', makeProbeResult('pass', `Anthropic SSE OK (${l1Stream.sse.events.length} events)`, { httpStatus: l1Stream.status, latencyMs: l1Stream.latencyMs }))
  record(1, 'l1.finishReason', makeProbeResult(hasStop ? 'pass' : 'warn', hasStop ? 'Emits message_stop' : 'Missing message_stop event'))
  record(1, 'l1.streamUsage', makeProbeResult(hasUsage ? 'pass' : 'warn', hasUsage ? 'Emits usage in stream' : 'No usage event in stream'))

  if (maxTier < 2) return
  await probeSamplingParameters({
    call,
    pace,
    record,
    makePayload: (extra) => ({ model, max_tokens: budget, messages: [{ role: 'user', content: 'Hi' }], stream: false, ...extra }),
  })

  await pace()
  const l2Vision = await call({
    model,
    max_tokens: budget,
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: MINIMAL_PNG_BASE64 } },
        { type: 'text', text: 'Reply OK' },
      ],
    }],
    stream: false,
  }, false)
  record(2, 'l2.visionInput', makeProbeResult(l2Vision.ok ? 'pass' : 'fail', l2Vision.ok ? 'Accepts Anthropic base64 PNG image' : `Image input unsupported: ${l2Vision.errorMessage}`, { httpStatus: l2Vision.status }))

  if (maxTier < 3) return
  await pace()
  const toolDef = { name: 'echo_probe', description: 'Echo text', input_schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } }
  const l3Tool = await call({ model, max_tokens: 192, tools: [toolDef], messages: [{ role: 'user', content: 'Call echo_probe.' }], stream: false }, false)
  record(3, 'l3.singleToolCall', makeProbeResult(l3Tool.ok ? 'pass' : 'fail', l3Tool.ok ? 'Anthropic tool declaration OK' : l3Tool.errorMessage, { httpStatus: l3Tool.status }))
  if (l3Tool.ok) {
    await pace()
    const l3Strict = await call({ model, max_tokens: 192, tools: [{ ...toolDef, strict: true }], messages: [{ role: 'user', content: 'Call echo_probe.' }], stream: false }, false)
    record(3, 'l3.strictSchema', makeProbeResult(l3Strict.ok ? 'pass' : 'fail', l3Strict.ok ? 'Accepts strict: true on tool' : l3Strict.errorMessage, { httpStatus: l3Strict.status }))
  }

  if (maxTier < 4) return
  await pace()
  const l4Cache = await call({
    model,
    max_tokens: 256,
    system: [{ type: 'text', text: 'Be concise.', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Hi' }],
    stream: false,
  }, false)
  record(4, 'l4.promptCaching', makeProbeResult(l4Cache.ok ? 'pass' : 'fail', l4Cache.ok ? 'Accepts Anthropic cache_control' : l4Cache.errorMessage, { httpStatus: l4Cache.status }))
}

async function runGeminiProbes({ opts, profile, record, pace, call, maxTier, initialProbe }) {
  const budget = isLikelyReasoningModel(opts.modelId) ? 128 : 24
  const l1Base = initialProbe
  if (!l1Base.ok) {
    record(1, 'l1.nonStream', makeProbeResult('fail', l1Base.errorMessage, { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))
    return
  }
  profile.latencyMs = l1Base.latencyMs
  record(1, 'l1.nonStream', makeProbeResult('pass', 'Gemini generateContent OK', { httpStatus: l1Base.status, latencyMs: l1Base.latencyMs }))

  await pace()
  const l1Stream = await call({ contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }], generationConfig: { maxOutputTokens: budget } }, true)
  record(1, 'l1.stream', makeProbeResult(l1Stream.ok ? 'pass' : 'fail', l1Stream.ok ? 'Gemini streamGenerateContent OK' : l1Stream.errorMessage, { httpStatus: l1Stream.status }))

  if (maxTier >= 2) {
    await pace()
    const l2Vision = await call({
      contents: [{
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: MINIMAL_PNG_BASE64 } },
          { text: 'Reply OK' },
        ],
      }],
      generationConfig: { maxOutputTokens: budget },
    }, false)
    record(2, 'l2.visionInput', makeProbeResult(l2Vision.ok ? 'pass' : 'fail', l2Vision.ok ? 'Accepts Gemini inlineData PNG' : `Image input unsupported: ${l2Vision.errorMessage}`, { httpStatus: l2Vision.status }))
  }

  if (maxTier < 3) return
  await pace()
  const l3Tool = await call({
    contents: [{ role: 'user', parts: [{ text: 'Call echo_probe.' }] }],
    tools: [{ functionDeclarations: [{ name: 'echo_probe', description: 'Echo', parameters: { type: 'OBJECT', properties: { text: { type: 'STRING' } }, required: ['text'] } }] }],
    generationConfig: { maxOutputTokens: 192 },
  }, false)
  record(3, 'l3.singleToolCall', makeProbeResult(l3Tool.ok ? 'pass' : 'fail', l3Tool.ok ? 'Gemini functionDeclarations OK' : l3Tool.errorMessage, { httpStatus: l3Tool.status }))
}
