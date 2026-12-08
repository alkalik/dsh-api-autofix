/**
 * DSH Host Plugin for dsh-model-adapter (Pure DSH Native Mode).
 * Combines:
 *   1. L1-L4 Capability Probing + Pre-flight baseURL/protocol/model diagnosis
 *   2. Runtime Request Sanitization (`agent/request`) for fields not exposed by host settings
 *   3. Runtime Passive Learning (`llm/stream`) for silent usage/reasoning drift,
 *      in-band stream errors, and implicit maxTokens truncation assimilation
 *   4. Error-Driven Auto-Fallback (`agent/request-error`) with cooldown recovery,
 *      passive contextWindow learning (without compaction-loop retry), and 413 protection
 *   5. Loopback HTTP API (`/api/model-adapter/*`) + SSE stream for the DSH Web UI
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isProfileExpired } from '../core/compat-schema.js'
import {
  applyRemediationToProfile,
  classifyNonParamError,
  matchErrorRule,
  resolveEffectiveProfile,
} from '../core/error-rules.js'
import { endpointFingerprint, normalizeApiProtocol, redactSecretText, sanitizeUrlForExport } from '../core/fingerprint.js'
import { fetchAvailableModels, probeEndpoint } from '../core/prober.js'
import { AdapterStore, DEFAULT_SETTINGS } from '../core/store.js'
import {
  applyCompatToDshSettings,
  captureEndpointSnapshot,
  listDshEndpoints,
  readPiAiProviders,
  resolveCredentialValue,
  rollbackEndpointConfig,
} from './settings-sync.js'

export const name = 'model-adapter'
export const inject = []

export function Config(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_SETTINGS.enabled,
    autoHeal: typeof src.autoHeal === 'boolean' ? src.autoHeal : DEFAULT_SETTINGS.autoHeal,
    autoApplyToDsh: typeof src.autoApplyToDsh === 'boolean' ? src.autoApplyToDsh : DEFAULT_SETTINGS.autoApplyToDsh,
    maxHealsPerStep: Number.isFinite(Number(src.maxHealsPerStep))
      ? Math.max(0, Math.min(5, Math.trunc(Number(src.maxHealsPerStep))))
      : DEFAULT_SETTINGS.maxHealsPerStep,
    persistDowngradeAfterHits: Number.isFinite(Number(src.persistDowngradeAfterHits))
      ? Math.max(1, Math.min(10, Math.trunc(Number(src.persistDowngradeAfterHits))))
      : DEFAULT_SETTINGS.persistDowngradeAfterHits,
    cooldownMinutes: Number.isFinite(Number(src.cooldownMinutes))
      ? Math.max(1, Math.min(1440, Number(src.cooldownMinutes)))
      : DEFAULT_SETTINGS.cooldownMinutes,
    profileTtlHours: Number.isFinite(Number(src.profileTtlHours))
      ? Math.max(0, Number(src.profileTtlHours))
      : DEFAULT_SETTINGS.profileTtlHours,
    probeMinDelayMs: Number.isFinite(Number(src.probeMinDelayMs))
      ? Math.max(0, Math.min(5000, Math.trunc(Number(src.probeMinDelayMs))))
      : DEFAULT_SETTINGS.probeMinDelayMs,
    implicitTruncateHits: Number.isFinite(Number(src.implicitTruncateHits))
      ? Math.max(2, Math.min(5, Math.trunc(Number(src.implicitTruncateHits))))
      : DEFAULT_SETTINGS.implicitTruncateHits,
    minSafeMaxTokens: Number.isFinite(Number(src.minSafeMaxTokens))
      ? Math.max(2048, Math.min(32768, Math.trunc(Number(src.minSafeMaxTokens))))
      : DEFAULT_SETTINGS.minSafeMaxTokens,
  }
}

// Cordis resolveConfig() validates plugin Config via Standard Schema v1 (`~standard`).
Config['~standard'] = {
  version: 1,
  vendor: 'dsh-api-autofix',
  validate(value) {
    return { value: Config(value) }
  },
}

const ROUTE_PREFIX = '/api/model-adapter'
const RECOVERABLE_CODES = new Set([
  'INVALID_REQUEST',
  'PI_AI_ERROR',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'UNSUPPORTED_OPTION',
  'CONTEXT_WINDOW_EXCEEDED',
])

function resolveDataDir() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'model-adapter')
}

function isLoopbackAddress(addr) {
  const s = String(addr ?? '')
  return s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1'
}

function isAllowedWriteOrigin(req, hostHeader) {
  const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
  if (secFetchSite === 'cross-site') return false
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const u = new URL(origin)
    if (u.protocol === 'file:') return true
    const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
    if (!allowedHosts.has(u.hostname.toLowerCase())) return false
    if (hostHeader && u.host && !hostHeader.startsWith(u.hostname)) return false
    return true
  } catch {
    return false
  }
}

function readJsonBody(req, limitBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let len = 0
    req.on('data', c => {
      len += c.length
      if (len > limitBytes) {
        reject(new Error('Body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error('Invalid JSON body')) }
    })
    req.on('error', reject)
  })
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(data))
}

/** Recursively strip nested `cache_control` keys from messages/system/input/tools trees. */
function deepStripCacheControl(node) {
  if (Array.isArray(node)) {
    let anyChanged = false
    const nextArr = node.map((item) => {
      const cleaned = deepStripCacheControl(item)
      if (cleaned !== item) anyChanged = true
      return cleaned
    })
    return anyChanged ? nextArr : node
  }
  if (!node || typeof node !== 'object') return node
  let changed = 'cache_control' in node
  const nextObj = {}
  for (const [k, v] of Object.entries(node)) {
    if (k === 'cache_control') continue
    const cleanedVal = deepStripCacheControl(v)
    if (cleanedVal !== v) changed = true
    nextObj[k] = cleanedVal
  }
  return changed ? nextObj : node
}

/**
 * Pure runtime sanitizer invoked inside DSH's `agent/request` waterfall hook.
 * Clamps `maxTokens` and strips unsupported request fields (including `temperature`,
 * `top_p`/`topP`, `parallel_tool_calls`, `tool_choice`, tool `strict`, nested
 * `cache_control`, and `reasoning_content` / `developer` roles when attached).
 * Note: fixed loop-selection scalars (`provider`, `model`, `reasoningEffort`) are
 * synchronized via `llm-pi-ai` settings so `dsh-agent-loop` identity assertions pass.
 * @param {Record<string, any>} proposed
 * @param {any} effectiveProfile
 * @returns {Record<string, any>}
 */
export function sanitizeDshRequestConfig(proposed, effectiveProfile) {
  if (!proposed || typeof proposed !== 'object' || !effectiveProfile) return proposed
  const ov = effectiveProfile.overrides ?? {}
  const compat = effectiveProfile.compat ?? {}
  const stripSet = new Set(ov.stripParams ?? [])

  let changed = false
  const out = { ...proposed }

  const removeKey = (key) => {
    if (key in out) {
      delete out[key]
      changed = true
    }
  }

  // 1. Clamp maxTokens
  if (typeof ov.clampMaxTokens === 'number' && ov.clampMaxTokens > 0) {
    if (out.maxTokens === undefined || out.maxTokens > ov.clampMaxTokens) {
      out.maxTokens = ov.clampMaxTokens
      changed = true
    }
  }

  // 2. Sampling parameter cleaning
  if (ov.dropTemperature || stripSet.has('temperature') || compat.supportsTemperature === false) {
    removeKey('temperature')
  }
  if (ov.dropTopP || stripSet.has('top_p') || stripSet.has('topP')) {
    removeKey('top_p')
    removeKey('topP')
  }

  // 3. Tool advanced flags (parallel_tool_calls, tool_choice, strict)
  if (ov.disableParallelToolCalls || stripSet.has('parallel_tool_calls')) {
    removeKey('parallel_tool_calls')
    removeKey('parallelToolCalls')
  }
  if (ov.disableToolChoice || stripSet.has('tool_choice')) {
    removeKey('tool_choice')
    removeKey('toolChoice')
  }
  if ((ov.disableStrictTools || compat.supportsStrictMode === false || compat.supportsStrictTools === false) && Array.isArray(out.tools)) {
    let toolsChanged = false
    const cleanTools = out.tools.map((t) => {
      if (!t || typeof t !== 'object') return t
      let tc = false
      const nt = { ...t }
      if ('strict' in nt) { delete nt.strict; tc = true }
      if (nt.function && typeof nt.function === 'object' && 'strict' in nt.function) {
        const nf = { ...nt.function }
        delete nf.strict
        nt.function = nf
        tc = true
      }
      if (tc) toolsChanged = true
      return tc ? nt : t
    })
    if (toolsChanged) {
      out.tools = cleanTools
      changed = true
    }
  }

  // 4. Nested cache_control & prompt cache keys
  if (ov.stripCacheControl || compat.supportsLongCacheRetention === false) {
    removeKey('cache_control')
    removeKey('cacheRetention')
    removeKey('prompt_cache_key')
    removeKey('prompt_cache_retention')
    for (const containerKey of ['messages', 'system', 'input', 'tools']) {
      if (out[containerKey] !== undefined) {
        const cleaned = deepStripCacheControl(out[containerKey])
        if (cleaned !== out[containerKey]) {
          out[containerKey] = cleaned
          changed = true
        }
      }
    }
  }

  // 5. Remaining stripParams (excluding fixed loop selection keys provider/model/reasoningEffort)
  for (const param of stripSet) {
    if (param === 'provider' || param === 'model' || param === 'reasoningEffort' || param === 'reasoning_effort') continue
    removeKey(param)
  }

  // 6. Message-level developer downgrade & reasoning_content normalization when messages are present
  if (Array.isArray(out.messages)) {
    let msgsChanged = false
    const nextMessages = out.messages.map((m) => {
      if (!m || typeof m !== 'object') return m
      let mc = false
      const nm = { ...m }
      if (ov.replaceDeveloperRole && nm.role === 'developer') {
        nm.role = 'system'
        mc = true
      }
      if (ov.stripReasoningContent && nm.role === 'assistant' && 'reasoning_content' in nm) {
        delete nm.reasoning_content
        mc = true
      } else if (ov.injectEmptyReasoningContent && nm.role === 'assistant' && Array.isArray(nm.tool_calls) && nm.reasoning_content === undefined) {
        nm.reasoning_content = ''
        mc = true
      }
      if (mc) msgsChanged = true
      return mc ? nm : m
    })
    if (msgsChanged) {
      out.messages = nextMessages
      changed = true
    }
  }

  return changed ? Object.freeze(out) : proposed
}

export function apply(ctx, rawConfig = {}) {
  const config = Config(rawConfig)
  const logger = ctx.logger ?? console
  const store = new AdapterStore(resolveDataDir(), {
    enabled: config.enabled,
    autoHeal: config.autoHeal,
    autoApplyToDsh: config.autoApplyToDsh,
    maxHealsPerStep: config.maxHealsPerStep,
    persistDowngradeAfterHits: config.persistDowngradeAfterHits,
    cooldownMinutes: config.cooldownMinutes,
    profileTtlHours: config.profileTtlHours,
    probeMinDelayMs: config.probeMinDelayMs,
    implicitTruncateHits: config.implicitTruncateHits,
    minSafeMaxTokens: config.minSafeMaxTokens,
  })

  if (!store.settings.enabled) {
    logger.info?.('model-adapter: disabled by configuration')
    return
  }

  const sseClients = new Set()
  const broadcast = (event, payload) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of sseClients) {
      try { client.write(frame) } catch { sseClients.delete(client) }
    }
  }

  const lastStreamByProvider = new Map()
  const stepHealCounts = new Map()
  const activeProbes = new Map()

  const resolveEndpointInfo = (providerId, modelId) => {
    const providers = readPiAiProviders(ctx)
    const prof = providers[providerId]
    if (!prof || typeof prof !== 'object') return null
    const baseURL = typeof prof.baseURL === 'string' ? prof.baseURL : ''
    const api = normalizeApiProtocol(prof.api ?? 'openai-completions')
    if (!baseURL) return null
    const models = Array.isArray(prof.models) ? prof.models : null
    const modelEntry = models?.find(m => m?.id === modelId) ?? prof.modelOverrides?.[modelId]
    const contextWindow = modelEntry?.contextWindow ?? prof.defaultContextWindow ?? 1000000
    const maxTokens = modelEntry?.maxTokens ?? prof.defaultMaxTokens
    return {
      providerId,
      modelId,
      baseURL,
      api,
      apiKeyEnv: prof.apiKeyEnv,
      headers: prof.headers,
      contextWindow,
      maxTokens,
    }
  }

  const syncProfileWithSnapshot = async (profile, patch) => {
    if (profile && !profile.originalSnapshot) {
      const snap = captureEndpointSnapshot(ctx, { providerId: patch.providerId, modelId: patch.modelId })
      if (snap) {
        profile.originalSnapshot = snap
        store.saveProfile(profile)
      }
    }
    return applyCompatToDshSettings(ctx, patch)
  }

  ctx.effect(() => () => {
    for (const c of sseClients) {
      try { c.end() } catch {}
    }
    sseClients.clear()
  }, 'model-adapter: cleanup sse')

  // ── 1. Runtime Hook: agent/request (sanitize & clamp request controls natively) ──
  ctx.on('agent/request', async (_payload, next) => {
    const proposed = await next()
    if (!store.settings.enabled || !proposed?.provider || !proposed?.model) return proposed
    const ep = resolveEndpointInfo(proposed.provider, proposed.model)
    if (!ep) return proposed
    const fp = endpointFingerprint({ baseURL: ep.baseURL, modelId: ep.modelId, api: ep.api })
    const rawProfile = store.getProfile(fp.id)
    const effective = resolveEffectiveProfile(rawProfile)
    if (!effective) return proposed
    return sanitizeDshRequestConfig(proposed, effective)
  })

  // ── 2. Runtime Hook: llm/stream (detect HTTP 200 in-band errors, silent drift, & implicit maxTokens truncation) ──
  ctx.on('llm/stream', async function* (options, next) {
    if (options?.provider && options?.model) {
      lastStreamByProvider.set(`${options.provider}|${String(options.sessionId ?? '')}`, options.model)
      lastStreamByProvider.set(options.provider, options.model)
    }
    let sawUsage = false
    let inputTokens = 0
    let outputTokens = 0
    let totalTokens = 0
    let sawReasoning = false
    let sawTextOrTool = false
    let finishKind = null
    let terminalFailure = null
    let inBandDisguisedError = null
    const startedAt = Date.now()

    for await (const chunk of next()) {
      if (chunk?.error || chunk?.type === 'error') {
        const msg = chunk?.error?.message ?? chunk?.message ?? JSON.stringify(chunk?.error ?? chunk)
        inBandDisguisedError = redactSecretText(String(msg).slice(0, 400))
      } else if (typeof chunk?.raw === 'string' && /^\s*\{\s*"error"\s*:/.test(chunk.raw)) {
        inBandDisguisedError = redactSecretText(chunk.raw.slice(0, 400))
      }

      if (chunk?.type === 'usage' && chunk.usage) {
        sawUsage = true
        inputTokens = Number(chunk.usage.inputTokens ?? chunk.usage.prompt_tokens ?? 0)
        outputTokens = Number(chunk.usage.outputTokens ?? chunk.usage.completion_tokens ?? 0)
        totalTokens = Number(chunk.usage.totalTokens ?? chunk.usage.total_tokens ?? (inputTokens + outputTokens))
      }
      if (chunk?.type === 'reasoning-delta' || (chunk?.type === 'block-end' && chunk.block?.type === 'reasoning')) {
        sawReasoning = true
      }
      if (chunk?.type === 'text-delta' || chunk?.type === 'tool-call-delta') {
        sawTextOrTool = true
      }
      if (chunk?.type === 'finish') {
        finishKind = chunk.reason?.kind ?? null
        if (chunk.reason?.kind === 'error') {
          terminalFailure = chunk.reason.failure
        }
      }
      yield chunk
    }

    if (!options?.provider || !options?.model) return
    const ep = resolveEndpointInfo(options.provider, options.model)
    if (!ep) return
    const fp = endpointFingerprint({ baseURL: ep.baseURL, modelId: ep.modelId, api: ep.api })

    if (inBandDisguisedError && !terminalFailure) {
      await store.withLock(() => {
        store.recordEvent({
          kind: 'disguised-stream-error',
          providerId: options.provider,
          modelId: options.model,
          api: ep.api,
          baseURL: sanitizeUrlForExport(ep.baseURL),
          fingerprint: fp.id,
          description: 'Detected disguised HTTP 200 JSON error inside SSE stream frame',
          errorSnippet: inBandDisguisedError,
        })
      })
      broadcast('drift', { kind: 'disguised-stream-error', providerId: options.provider, modelId: options.model, fingerprint: fp.id })
      return
    }

    const profile = store.getProfile(fp.id)
    if (!profile || terminalFailure) return

    // A. Silent capability drift detection
    if (sawTextOrTool) {
      const missingUsage = !sawUsage && profile.probes?.['l1.streamUsage']?.status === 'pass'
      const missingReasoning = Boolean(options.reasoningEffort && options.reasoningEffort !== 'off' && !sawReasoning && profile.probes?.['l4.reasoning']?.status === 'pass')
      if (missingUsage || missingReasoning) {
        await store.withLock(() => {
          const latest = store.getProfile(fp.id)
          if (!latest) return
          latest.driftCount = (latest.driftCount ?? 0) + 1
          latest.latencyMs = Date.now() - startedAt
          if (missingUsage && latest.probes?.['l1.streamUsage']?.status === 'pass') {
            latest.probes['l1.streamUsage'] = {
              status: 'warn',
              summary: 'Runtime drift: previously returned usage, now omitted in stream',
              at: Date.now(),
            }
          }
          store.saveProfile(latest)
          store.recordEvent({
            kind: 'silent-drift',
            providerId: options.provider,
            modelId: options.model,
            baseURL: sanitizeUrlForExport(ep.baseURL),
            fingerprint: latest.fingerprint,
            description: 'Detected runtime capability drift on streaming response',
          })
        })
        broadcast('drift', { providerId: options.provider, modelId: options.model, fingerprint: fp.id })
      }
    }

    // B. Implicit maxTokens ceiling assimilation when gateway silently truncates output
    const requestedMax = options.maxTokens ?? ep.maxTokens
    const ctxWin = ep.contextWindow ?? 1000000
    const isLengthFinish = finishKind === 'max-tokens' || finishKind === 'length'
    const minSafe = Math.max(2048, Number(store.settings.minSafeMaxTokens ?? 2048))
    const requiredHits = Math.max(2, Math.min(5, Number(store.settings.implicitTruncateHits ?? 3)))

    if (
      isLengthFinish
      && sawUsage
      && outputTokens > 0
      && typeof requestedMax === 'number'
      && outputTokens < requestedMax * 0.85
      && (requestedMax - outputTokens) >= 256
      && totalTokens < ctxWin * 0.85
    ) {
      let syncedEvent = null
      await store.withLock(async () => {
        const latest = store.getProfile(fp.id)
        if (!latest) return
        latest.implicitMaxTokensHits = [...(latest.implicitMaxTokensHits ?? []), outputTokens].slice(-5)
        if (latest.implicitMaxTokensHits.length >= requiredHits) {
          const window = latest.implicitMaxTokensHits.slice(-requiredHits).slice().sort((a, b) => a - b)
          const minVal = window[0]
          const maxVal = window[window.length - 1]
          const medianVal = window[Math.floor(window.length / 2)]
          if ((maxVal - minVal) <= Math.max(128, medianVal * 0.1)) {
            const candidateCap = Math.max(minSafe, medianVal)
            const curCap = latest.overrides?.clampMaxTokens ?? requestedMax
            if (candidateCap < curCap && requestedMax > minSafe) {
              latest.overrides ??= {}
              latest.overrides.clampMaxTokens = candidateCap
              latest.lastHealedAt = Date.now()
              latest.lastUpdatedAt = Date.now()
              let dshSynced = false
              if (store.settings.autoApplyToDsh !== false) {
                try {
                  const resSync = await syncProfileWithSnapshot(latest, {
                    providerId: options.provider,
                    modelId: options.model,
                    api: ep.api,
                    clampMaxTokens: candidateCap,
                  })
                  dshSynced = resSync.applied
                } catch {}
              }
              syncedEvent = store.recordEvent({
                kind: 'implicit-max-tokens',
                providerId: options.provider,
                modelId: options.model,
                api: ep.api,
                baseURL: sanitizeUrlForExport(ep.baseURL),
                fingerprint: latest.fingerprint,
                description: `Assimilated silent maxTokens truncation cap=${candidateCap} after ${requiredHits} similar length stops (floor=${minSafe})`,
                dshSynced,
              })
            }
          }
        }
        store.saveProfile(latest)
      })
      if (syncedEvent) broadcast('heal', syncedEvent)
    } else if (!isLengthFinish && (profile.implicitMaxTokensHits?.length ?? 0) > 0) {
      const lastHit = profile.implicitMaxTokensHits[profile.implicitMaxTokensHits.length - 1]
      if (outputTokens > lastHit * 1.15) {
        await store.withLock(() => {
          const latest = store.getProfile(fp.id)
          if (latest) {
            latest.implicitMaxTokensHits = []
            store.saveProfile(latest)
          }
        })
      }
    }
  })

  // ── 3. Runtime Hook: agent/request-error (Auto-Fallback, contextWindow Learning, & 413 Guard) ──
  ctx.on('agent/request-error', async (payload, next) => {
    if (!store.settings.enabled || !store.settings.autoHeal) return next()
    const { agent, turn, step, provider, failure, signal } = payload ?? {}
    if (signal?.aborted || !failure?.message) return next()

    const sessionId = String(agent?.session?.id ?? 'default')
    const headerModel = agent?.session?.requestHeader?.()?.config?.model
    const modelId = headerModel ?? lastStreamByProvider.get(`${provider}|${sessionId}`) ?? lastStreamByProvider.get(provider)
    if (!modelId) return next()

    const ep = resolveEndpointInfo(provider, modelId)
    if (!ep) return next()
    const fp = endpointFingerprint({ baseURL: ep.baseURL, modelId: ep.modelId, api: ep.api })

    // Never misattribute 413 / body-size rejections to max_tokens; emit clear diagnostic instead
    const nonParam = classifyNonParamError({ status: failure.status, message: failure.message })
    if (nonParam) {
      const ev = await store.withLock(() => store.recordEvent({
        kind: nonParam.kind,
        providerId: provider,
        modelId,
        api: ep.api,
        baseURL: sanitizeUrlForExport(ep.baseURL),
        fingerprint: fp.id,
        description: nonParam.description,
        errorSnippet: redactSecretText(failure.message).slice(0, 220),
      }))
      broadcast('heal', ev)
      return next()
    }

    if (!RECOVERABLE_CODES.has(failure.code)) return next()

    const rule = matchErrorRule(
      { api: ep.api, message: failure.message, status: failure.status },
      store.compiledCustomRules,
    )
    if (!rule) return next()

    // Passive contextWindow learning from overflow error — update config but NEVER return { kind: 'retry' }
    // because dsh-agent-loop's retry continues in-step without re-running compaction.
    if (rule.noRetry === true && typeof rule.overrides?.contextWindow === 'number') {
      const learnedWindow = rule.overrides.contextWindow
      const currentWindow = ep.contextWindow ?? 1000000
      if (learnedWindow < 4096 || learnedWindow >= currentWindow) {
        return next()
      }
      const ev = await store.withLock(async () => {
        let profile = store.getProfile(fp.id)
        if (!profile) {
          profile = {
            version: 2,
            fingerprint: fp.id,
            key: fp.key,
            baseURL: fp.baseURL,
            modelId: fp.modelId,
            api: fp.api,
            status: 'degraded',
            probedAt: null,
            lastUpdatedAt: Date.now(),
            lastHealedAt: null,
            ttlMs: (store.settings.profileTtlHours ?? 24) * 3600 * 1000,
            driftCount: 0,
            latencyMs: null,
            probes: {},
            compat: {},
            overrides: { stripParams: [] },
            suggestions: {},
            implicitMaxTokensHits: [],
            ruleHits: {},
            tempOverrides: [],
            healHistory: [],
          }
        }
        applyRemediationToProfile(profile, rule, {
          errorSnippet: redactSecretText(failure.message),
          forcePersist: true,
        })
        store.saveProfile(profile)
        let dshSynced = false
        if (store.settings.autoApplyToDsh !== false) {
          try {
            const syncRes = await syncProfileWithSnapshot(profile, {
              providerId: provider,
              modelId,
              api: ep.api,
              contextWindow: learnedWindow,
            })
            dshSynced = syncRes.applied
          } catch (err) {
            logger.warn?.(`model-adapter: failed to sync contextWindow to llm-pi-ai: ${err?.message ?? err}`)
          }
        }
        return store.recordEvent({
          kind: 'context-window-learned',
          providerId: provider,
          modelId,
          api: ep.api,
          baseURL: sanitizeUrlForExport(ep.baseURL),
          fingerprint: profile.fingerprint,
          ruleId: rule.ruleId,
          description: `已运行期学习并修正 contextWindow=${learnedWindow}（原 ${currentWindow}）；因重试不会重跑上下文压缩，请压缩会话或开启新对话后继续`,
          dshSynced,
          errorSnippet: redactSecretText(failure.message).slice(0, 220),
        })
      })
      broadcast('heal', ev)
      logger.warn?.(`model-adapter: learned contextWindow=${learnedWindow} for ${provider}/${modelId}; stopping step to prevent retry loop without compaction`)
      return next()
    }

    const stepKey = `${sessionId}:${turn}:${step}:${provider}:${modelId}`
    const count = stepHealCounts.get(stepKey) ?? 0
    const maxHeals = Math.max(0, Number(store.settings.maxHealsPerStep ?? 3))
    if (count >= maxHeals) return next()

    // Serialize profile + DSH settings mutations across concurrent subagents
    const result = await store.withLock(async () => {
      let profile = store.getProfile(fp.id)
      if (!profile) {
        profile = {
          version: 2,
          fingerprint: fp.id,
          key: fp.key,
          baseURL: fp.baseURL,
          modelId: fp.modelId,
          api: fp.api,
          status: 'degraded',
          probedAt: null,
          lastUpdatedAt: Date.now(),
          lastHealedAt: null,
          ttlMs: (store.settings.profileTtlHours ?? 24) * 3600 * 1000,
          driftCount: 0,
          latencyMs: null,
          probes: {},
          compat: {},
          overrides: { stripParams: [] },
          suggestions: {},
          implicitMaxTokensHits: [],
          ruleHits: {},
          tempOverrides: [],
          healHistory: [],
        }
      }

      const persistThreshold = Number(store.settings.persistDowngradeAfterHits ?? 2)
      const cooldownMs = Number(store.settings.cooldownMinutes ?? 15) * 60 * 1000
      const outcome = applyRemediationToProfile(profile, rule, {
        errorSnippet: redactSecretText(failure.message),
        persistThreshold,
        cooldownMs,
      })
      store.saveProfile(profile)

      const effective = resolveEffectiveProfile(profile)
      let dshSync = { applied: false, opsCount: 0 }
      if (store.settings.autoApplyToDsh !== false) {
        try {
          dshSync = await syncProfileWithSnapshot(profile, {
            providerId: provider,
            modelId,
            api: ep.api,
            compat: effective.compat,
            clampMaxTokens: effective.overrides?.clampMaxTokens,
            supportsImageInput: effective.overrides?.supportsImageInput,
            stripCacheControl: effective.overrides?.stripCacheControl,
          })
        } catch (err) {
          logger.warn?.(`model-adapter: failed to sync compat to llm-pi-ai: ${err?.message ?? err}`)
        }
      }

      if (!outcome.changed && !outcome.temporary && !dshSync.applied) {
        return { retry: false }
      }

      const event = store.recordEvent({
        kind: 'runtime-heal',
        providerId: provider,
        modelId,
        api: ep.api,
        baseURL: sanitizeUrlForExport(ep.baseURL),
        fingerprint: profile.fingerprint,
        ruleId: rule.ruleId,
        description: rule.description,
        persisted: outcome.persisted,
        temporary: outcome.temporary,
        hitCount: outcome.hitCount,
        dshSynced: dshSync.applied,
        attempt: count + 1,
        errorSnippet: redactSecretText(failure.message).slice(0, 220),
      })
      return { retry: true, event }
    })

    if (!result.retry) return next()

    stepHealCounts.set(stepKey, count + 1)
    if (stepHealCounts.size > 500) {
      const oldest = stepHealCounts.keys().next().value
      if (oldest) stepHealCounts.delete(oldest)
    }

    broadcast('heal', result.event)
    logger.info?.(`model-adapter: auto-healed ${provider}/${modelId} via rule "${rule.ruleId}" (${rule.description}); retrying step`)
    return { kind: 'retry' }
  })

  // ── 4. Helper: Run Probe & optionally auto-sync ──
  async function runProbeTask({ providerId, modelId, baseURL, api, apiKey, headers, maxTier, applyToDsh }) {
    let targetBaseURL = baseURL
    let targetApi = normalizeApiProtocol(api)
    let targetKey = apiKey
    let targetHeaders = headers

    if (providerId && modelId && !targetBaseURL) {
      const ep = resolveEndpointInfo(providerId, modelId)
      if (!ep) throw new Error(`Provider "${providerId}" has no configured baseURL in llm-pi-ai`)
      targetBaseURL = ep.baseURL
      targetApi = ep.api
      targetHeaders = ep.headers
      if (!targetKey && ep.apiKeyEnv) {
        targetKey = await resolveCredentialValue(ctx, ep.apiKeyEnv)
      }
    }
    if (!targetBaseURL || !modelId) {
      throw new Error('baseURL and modelId are required for probing')
    }

    const fp = endpointFingerprint({ baseURL: targetBaseURL, modelId, api: targetApi })
    if (activeProbes.has(fp.id)) {
      return activeProbes.get(fp.id)
    }

    const task = (async () => {
      broadcast('probe-start', { fingerprint: fp.id, providerId, modelId, api: targetApi })
      const profile = await probeEndpoint({
        baseURL: targetBaseURL,
        api: targetApi,
        apiKey: targetKey,
        modelId,
        headers: targetHeaders,
        maxTier: maxTier ?? 4,
        minDelayMs: Number(store.settings.probeMinDelayMs ?? 200),
        ttlMs: Number(store.settings.profileTtlHours ?? 24) * 3600 * 1000,
        onProgress: (ev) => {
          broadcast('probe-progress', { fingerprint: fp.id, providerId, modelId, ...ev })
        },
      })

      const { syncResult, event } = await store.withLock(async () => {
        const existing = store.getProfile(profile.fingerprint)
        if (existing?.originalSnapshot && !profile.originalSnapshot) {
          profile.originalSnapshot = existing.originalSnapshot
        }
        store.saveProfile(profile)
        let sync = null
        if (providerId && (applyToDsh ?? store.settings.autoApplyToDsh)) {
          try {
            sync = await syncProfileWithSnapshot(profile, {
              providerId,
              modelId,
              api: targetApi,
              compat: profile.compat,
              clampMaxTokens: profile.overrides?.clampMaxTokens,
              supportsImageInput: profile.overrides?.supportsImageInput,
              stripCacheControl: profile.overrides?.stripCacheControl,
            })
          } catch (err) {
            sync = { applied: false, reason: err?.message ?? String(err), opsCount: 0 }
          }
        }
        const ev = store.recordEvent({
          kind: 'probe',
          providerId,
          modelId,
          api: targetApi,
          baseURL: sanitizeUrlForExport(targetBaseURL),
          fingerprint: profile.fingerprint,
          status: profile.status,
          latencyMs: profile.latencyMs,
          dshSynced: Boolean(sync?.applied),
        })
        return { syncResult: sync, event: ev }
      })

      broadcast('probe-done', { fingerprint: profile.fingerprint, profile, syncResult, event })
      return { profile, syncResult }
    })()

    activeProbes.set(fp.id, task)
    try {
      return await task
    } finally {
      activeProbes.delete(fp.id)
    }
  }

  // ── 5. WebServer Loopback API ──
  ctx.inject(['webServer'], (scoped) => {
    const server = scoped.webServer

    const buildStatePayload = async () => {
      const endpoints = await listDshEndpoints(ctx)
      const profiles = store.listProfiles()
      const profileMap = new Map(profiles.map(p => [p.fingerprint, p]))

      const enrichedEndpoints = endpoints.map(ep => {
        const fp = ep.baseURL ? endpointFingerprint({ baseURL: ep.baseURL, modelId: ep.modelId, api: ep.api }) : null
        const prof = fp ? profileMap.get(fp.id) : undefined
        return {
          ...ep,
          fingerprint: fp?.id ?? null,
          profile: prof ?? null,
          expired: prof ? isProfileExpired(prof) : true,
        }
      })

      return {
        settings: store.settings,
        endpoints: enrichedEndpoints,
        profiles,
        events: store.listEvents(60),
        customRulesCount: store.compiledCustomRules.length,
      }
    }

    scoped.effect(() => server.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/events`,
      handler: (req, res) => {
        if (!isLoopbackAddress(req.socket?.remoteAddress)) {
          sendJson(res, 403, { error: 'Loopback access only' })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        })
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, at: Date.now() })}\n\n`)
        sseClients.add(res)
        const ping = setInterval(() => {
          try { res.write(': ping\n\n') } catch { clearInterval(ping); sseClients.delete(res) }
        }, 25000)
        req.on('close', () => {
          clearInterval(ping)
          sseClients.delete(res)
        })
      },
    }), 'model-adapter: sse events')

    scoped.effect(() => server.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: async (req, res) => {
        if (!isLoopbackAddress(req.socket?.remoteAddress)) {
          sendJson(res, 403, { error: 'Loopback access only' })
          return
        }
        const hostHeader = typeof req.headers?.host === 'string' ? req.headers.host : ''
        const method = req.method ?? 'GET'
        if (method !== 'GET' && method !== 'HEAD' && !isAllowedWriteOrigin(req, hostHeader)) {
          sendJson(res, 403, { error: 'Cross-site write blocked' })
          return
        }

        const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
        const sub = urlObj.pathname.slice(ROUTE_PREFIX.length) || '/'

        try {
          if (method === 'GET' && sub === '/state') {
            sendJson(res, 200, await buildStatePayload())
            return
          }
          if (method === 'GET' && sub === '/export') {
            sendJson(res, 200, store.exportDiagnosticReport())
            return
          }
          if (method === 'POST' && sub === '/models') {
            const body = await readJsonBody(req)
            let baseURL = body.baseURL
            let api = body.api
            let apiKey = body.apiKey
            let headers = body.headers
            if (body.providerId && !baseURL) {
              const ep = resolveEndpointInfo(body.providerId, body.modelId ?? '')
              if (!ep) throw new Error(`Provider "${body.providerId}" has no configured baseURL`)
              baseURL = ep.baseURL
              api = ep.api
              headers = ep.headers
              if (!apiKey && ep.apiKeyEnv) apiKey = await resolveCredentialValue(ctx, ep.apiKeyEnv)
            }
            const resModels = await fetchAvailableModels({ baseURL, api, apiKey, headers })
            sendJson(res, 200, resModels)
            return
          }
          if (method === 'POST' && sub === '/probe') {
            const body = await readJsonBody(req)
            const result = await runProbeTask({
              providerId: body.providerId,
              modelId: body.modelId,
              baseURL: body.baseURL,
              api: body.api,
              apiKey: body.apiKey,
              headers: body.headers,
              maxTier: body.maxTier ? Number(body.maxTier) : 4,
              applyToDsh: body.applyToDsh,
            })
            sendJson(res, 200, { ok: true, ...result })
            return
          }
          if (method === 'POST' && sub === '/apply-compat') {
            const body = await readJsonBody(req)
            const profile = body.fingerprint ? store.getProfile(body.fingerprint) : undefined
            const effective = resolveEffectiveProfile(profile)
            const compat = body.compat ?? effective?.compat
            const clampMaxTokens = body.clampMaxTokens ?? effective?.overrides?.clampMaxTokens
            const contextWindow = body.contextWindow ?? effective?.overrides?.contextWindow
            const supportsImageInput = body.supportsImageInput ?? effective?.overrides?.supportsImageInput
            if (!body.providerId || !body.modelId || (!compat && !body.nextBaseURL && !body.nextApi)) {
              sendJson(res, 400, { error: 'providerId, modelId, and compat (or valid fingerprint / nextBaseURL / nextApi) are required' })
              return
            }
            const resSync = await store.withLock(() => syncProfileWithSnapshot(profile, {
              providerId: body.providerId,
              modelId: body.modelId,
              api: body.api ?? profile?.api,
              compat,
              clampMaxTokens,
              contextWindow,
              supportsImageInput,
              stripCacheControl: effective?.overrides?.stripCacheControl,
              nextBaseURL: body.nextBaseURL,
              nextApi: body.nextApi,
            }))
            sendJson(res, 200, { ok: true, ...resSync })
            return
          }
          if (method === 'POST' && sub === '/rollback') {
            const body = await readJsonBody(req)
            if (!body.providerId || !body.modelId || !body.fingerprint) {
              sendJson(res, 400, { error: 'providerId, modelId, and fingerprint are required' })
              return
            }
            const out = await store.withLock(async () => {
              const profile = store.getProfile(String(body.fingerprint))
              if (!profile?.originalSnapshot) {
                return { reverted: false, reason: 'no originalSnapshot saved for this endpoint', opsCount: 0 }
              }
              const resRollback = await rollbackEndpointConfig(ctx, {
                providerId: String(body.providerId),
                modelId: String(body.modelId),
                snapshot: profile.originalSnapshot,
              })
              store.deleteProfile(profile.fingerprint)
              const ev = store.recordEvent({
                kind: 'rollback',
                providerId: body.providerId,
                modelId: body.modelId,
                fingerprint: profile.fingerprint,
                description: resRollback.reverted
                  ? `已还原 ${body.providerId}/${body.modelId} 到适配前原始配置并清空该端点档案`
                  : `已清空端点档案（${resRollback.reason ?? '无需还原'}）`,
              })
              return { ...resRollback, event: ev }
            })
            broadcast('heal', out.event ?? { kind: 'rollback', fingerprint: body.fingerprint })
            sendJson(res, 200, { ok: true, ...out })
            return
          }
          if (method === 'POST' && sub === '/profile/reset') {
            const body = await readJsonBody(req)
            if (body.all === true) {
              await store.withLock(() => store.clearAllProfiles())
              sendJson(res, 200, { ok: true, clearedAll: true })
            } else if (body.fingerprint) {
              const deleted = await store.withLock(() => store.deleteProfile(String(body.fingerprint)))
              sendJson(res, 200, { ok: true, deleted })
            } else {
              sendJson(res, 400, { error: 'fingerprint or all:true is required' })
            }
            return
          }
          if (method === 'POST' && sub === '/settings') {
            const body = await readJsonBody(req)
            const nextSettings = await store.withLock(() => store.updateSettings({
              ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
              ...(typeof body.autoHeal === 'boolean' ? { autoHeal: body.autoHeal } : {}),
              ...(typeof body.autoApplyToDsh === 'boolean' ? { autoApplyToDsh: body.autoApplyToDsh } : {}),
              ...(typeof body.maxHealsPerStep === 'number' ? { maxHealsPerStep: Math.max(0, Math.min(5, body.maxHealsPerStep)) } : {}),
              ...(typeof body.persistDowngradeAfterHits === 'number' ? { persistDowngradeAfterHits: Math.max(1, Math.min(10, body.persistDowngradeAfterHits)) } : {}),
              ...(typeof body.cooldownMinutes === 'number' ? { cooldownMinutes: Math.max(1, Math.min(1440, body.cooldownMinutes)) } : {}),
              ...(typeof body.profileTtlHours === 'number' ? { profileTtlHours: Math.max(0, body.profileTtlHours) } : {}),
              ...(typeof body.probeMinDelayMs === 'number' ? { probeMinDelayMs: Math.max(0, Math.min(5000, body.probeMinDelayMs)) } : {}),
              ...(typeof body.implicitTruncateHits === 'number' ? { implicitTruncateHits: Math.max(2, Math.min(5, body.implicitTruncateHits)) } : {}),
              ...(typeof body.minSafeMaxTokens === 'number' ? { minSafeMaxTokens: Math.max(2048, Math.min(32768, body.minSafeMaxTokens)) } : {}),
            }))
            sendJson(res, 200, { ok: true, settings: nextSettings })
            return
          }
          if (method === 'POST' && sub === '/rules/import') {
            const body = await readJsonBody(req)
            const count = await store.withLock(() => store.importCustomRules(body.rules))
            sendJson(res, 200, { ok: true, count })
            return
          }

          sendJson(res, 404, { error: 'Not found' })
        } catch (err) {
          sendJson(res, 400, { error: redactSecretText(err instanceof Error ? err.message : String(err)) })
        }
      },
    }), 'model-adapter: api routes')
  })
}
