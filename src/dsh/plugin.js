/**
 * DSH Host Plugin for dsh-model-adapter.
 * Combines:
 *   1. L1-L4 Capability Probing over configured DSH providers & custom endpoints
 *   2. Serialized Runtime Self-Healing Middleware (`agent/request`, `llm/stream`, `agent/request-error`)
 *      with temporary cooldown downgrades vs persistent downgrades + `llm-pi-ai` live sync
 *   3. Optional built-in Local Adaptive HTTP Proxy (`127.0.0.1:<port>`)
 *   4. Loopback HTTP API (`/api/model-adapter/*`) + SSE stream for the DSH Web UI
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isProfileExpired } from '../core/compat-schema.js'
import { applyRemediationToProfile, matchErrorRule, resolveEffectiveProfile } from '../core/error-rules.js'
import { endpointFingerprint, normalizeApiProtocol, redactSecretText, sanitizeUrlForExport } from '../core/fingerprint.js'
import { probeEndpoint } from '../core/prober.js'
import { AdapterStore, DEFAULT_SETTINGS } from '../core/store.js'
import { AdaptiveProxyServer } from '../proxy/server.js'
import { applyCompatToDshSettings, listDshEndpoints, readPiAiProviders, resolveCredentialValue } from './settings-sync.js'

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
    proxyEnabled: typeof src.proxyEnabled === 'boolean' ? src.proxyEnabled : DEFAULT_SETTINGS.proxyEnabled,
    proxyHost: typeof src.proxyHost === 'string' && src.proxyHost ? src.proxyHost : DEFAULT_SETTINGS.proxyHost,
    proxyPort: Number.isFinite(Number(src.proxyPort))
      ? Math.max(1024, Math.min(65535, Math.trunc(Number(src.proxyPort))))
      : DEFAULT_SETTINGS.proxyPort,
  }
}

// Cordis resolveConfig() validates plugin Config via Standard Schema v1 (`~standard`).
Config['~standard'] = {
  version: 1,
  vendor: 'dsh-model-adapter',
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
    proxyEnabled: config.proxyEnabled,
    proxyHost: config.proxyHost,
    proxyPort: config.proxyPort,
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
    return { providerId, modelId, baseURL, api, apiKeyEnv: prof.apiKeyEnv, headers: prof.headers }
  }

  const proxy = new AdaptiveProxyServer({
    store,
    logger,
    resolveRoute: (routeId) => {
      const providers = readPiAiProviders(ctx)
      const prof = providers[routeId]
      if (!prof?.baseURL) return undefined
      return {
        baseURL: prof.baseURL,
        api: normalizeApiProtocol(prof.api ?? 'openai-completions'),
        headers: prof.headers,
      }
    },
    onProfileHealed: ({ routeId, profile, rule }) => {
      broadcast('heal', { kind: 'proxy-heal', routeId, fingerprint: profile.fingerprint, rule })
    },
  })

  if (store.settings.proxyEnabled) {
    void proxy.start(store.settings.proxyHost, store.settings.proxyPort).then((addr) => {
      logger.info?.(`model-adapter: adaptive proxy listening at http://${addr.host}:${addr.port}`)
    }).catch((err) => {
      logger.warn?.(`model-adapter: failed to start adaptive proxy: ${err?.message ?? err}`)
    })
  }

  ctx.effect(() => () => {
    for (const c of sseClients) {
      try { c.end() } catch {}
    }
    sseClients.clear()
    void proxy.stop()
  }, 'model-adapter: cleanup proxy & sse')

  // ── 1. Runtime Hook: agent/request (clamp maxTokens using effective profile) ──
  ctx.on('agent/request', async (_payload, next) => {
    const proposed = await next()
    if (!store.settings.enabled || !proposed?.provider || !proposed?.model) return proposed
    const ep = resolveEndpointInfo(proposed.provider, proposed.model)
    if (!ep) return proposed
    const fp = endpointFingerprint({ baseURL: ep.baseURL, modelId: ep.modelId, api: ep.api })
    const rawProfile = store.getProfile(fp.id)
    const effective = resolveEffectiveProfile(rawProfile)
    const clamp = effective?.overrides?.clampMaxTokens
    if (typeof clamp === 'number' && clamp > 0 && (proposed.maxTokens === undefined || proposed.maxTokens > clamp)) {
      return Object.freeze({ ...proposed, maxTokens: clamp })
    }
    return proposed
  })

  // ── 2. Runtime Hook: llm/stream (observe silent failures & drift) ──
  ctx.on('llm/stream', async function* (options, next) {
    if (options?.provider && options?.model) {
      lastStreamByProvider.set(`${options.provider}|${String(options.sessionId ?? '')}`, options.model)
      lastStreamByProvider.set(options.provider, options.model)
    }
    let sawUsage = false
    let sawReasoning = false
    let sawTextOrTool = false
    let terminalFailure = null
    const startedAt = Date.now()

    for await (const chunk of next()) {
      if (chunk.type === 'usage') sawUsage = true
      if (chunk.type === 'reasoning-delta' || (chunk.type === 'block-end' && chunk.block?.type === 'reasoning')) {
        sawReasoning = true
      }
      if (chunk.type === 'text-delta' || chunk.type === 'tool-call-delta') {
        sawTextOrTool = true
      }
      if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        terminalFailure = chunk.reason.failure
      }
      yield chunk
    }

    if (options?.provider && options?.model) {
      const ep = resolveEndpointInfo(options.provider, options.model)
      if (ep) {
        const fp = endpointFingerprint({ baseURL: ep.baseURL, modelId: ep.modelId, api: ep.api })
        const profile = store.getProfile(fp.id)
        if (profile && !terminalFailure && sawTextOrTool) {
          let driftFound = false
          if (!sawUsage && profile.probes?.['l1.streamUsage']?.status === 'pass') {
            driftFound = true
          }
          if (options.reasoningEffort && options.reasoningEffort !== 'off' && !sawReasoning && profile.probes?.['l4.reasoning']?.status === 'pass') {
            driftFound = true
          }
          if (driftFound) {
            await store.withLock(() => {
              const latest = store.getProfile(fp.id)
              if (!latest) return
              latest.driftCount = (latest.driftCount ?? 0) + 1
              latest.latencyMs = Date.now() - startedAt
              if (!sawUsage && latest.probes?.['l1.streamUsage']?.status === 'pass') {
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
      }
    }
  })

  // ── 3. Runtime Hook: agent/request-error (Serialized Error-Driven Auto-Fallback) ──
  ctx.on('agent/request-error', async (payload, next) => {
    if (!store.settings.enabled || !store.settings.autoHeal) return next()
    const { agent, turn, step, provider, failure, signal } = payload ?? {}
    if (signal?.aborted || !failure?.message) return next()
    if (!RECOVERABLE_CODES.has(failure.code)) return next()

    const sessionId = String(agent?.session?.id ?? 'default')
    const headerModel = agent?.session?.requestHeader?.()?.config?.model
    const modelId = headerModel ?? lastStreamByProvider.get(`${provider}|${sessionId}`) ?? lastStreamByProvider.get(provider)
    if (!modelId) return next()

    const ep = resolveEndpointInfo(provider, modelId)
    if (!ep) return next()

    const stepKey = `${sessionId}:${turn}:${step}:${provider}:${modelId}`
    const count = stepHealCounts.get(stepKey) ?? 0
    const maxHeals = Math.max(0, Number(store.settings.maxHealsPerStep ?? 3))
    if (count >= maxHeals) return next()

    const rule = matchErrorRule(
      { api: ep.api, message: failure.message, status: failure.status },
      store.compiledCustomRules,
    )
    if (!rule) return next()

    const fp = endpointFingerprint({ baseURL: ep.baseURL, modelId: ep.modelId, api: ep.api })

    // Serialize profile + DSH settings mutations across concurrent subagents
    const result = await store.withLock(async () => {
      let profile = store.getProfile(fp.id)
      if (!profile) {
        profile = {
          version: 1,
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
          dshSync = await applyCompatToDshSettings(ctx, {
            providerId: provider,
            modelId,
            api: ep.api,
            compat: effective.compat,
            clampMaxTokens: effective.overrides?.clampMaxTokens,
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
        store.saveProfile(profile)
        let sync = null
        if (providerId && (applyToDsh ?? store.settings.autoApplyToDsh)) {
          try {
            sync = await applyCompatToDshSettings(ctx, {
              providerId,
              modelId,
              api: targetApi,
              compat: profile.compat,
              clampMaxTokens: profile.overrides?.clampMaxTokens,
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
          proxyUrl: proxy.running ? proxy.url(ep.providerId) : null,
        }
      })

      return {
        settings: store.settings,
        proxy: {
          running: proxy.running,
          address: proxy.boundAddress,
          stats: proxy.stats,
        },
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
            if (!body.providerId || !body.modelId || !compat) {
              sendJson(res, 400, { error: 'providerId, modelId, and compat (or valid fingerprint) are required' })
              return
            }
            const resSync = await store.withLock(() => applyCompatToDshSettings(ctx, {
              providerId: body.providerId,
              modelId: body.modelId,
              api: body.api ?? profile?.api,
              compat,
              clampMaxTokens,
            }))
            sendJson(res, 200, { ok: true, ...resSync })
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
              ...(typeof body.proxyPort === 'number' ? { proxyPort: Math.max(1024, Math.min(65535, body.proxyPort)) } : {}),
            }))
            sendJson(res, 200, { ok: true, settings: nextSettings })
            return
          }
          if (method === 'POST' && sub === '/proxy/toggle') {
            const body = await readJsonBody(req)
            const wantRunning = typeof body.enabled === 'boolean' ? body.enabled : !proxy.running
            if (wantRunning) {
              const port = typeof body.port === 'number' ? body.port : store.settings.proxyPort
              const host = typeof body.host === 'string' && body.host ? body.host : store.settings.proxyHost
              if (proxy.running) await proxy.stop()
              const addr = await proxy.start(host, port)
              await store.withLock(() => store.updateSettings({ proxyEnabled: true, proxyHost: host, proxyPort: addr.port }))
              sendJson(res, 200, { ok: true, running: true, address: addr })
            } else {
              await proxy.stop()
              await store.withLock(() => store.updateSettings({ proxyEnabled: false }))
              sendJson(res, 200, { ok: true, running: false, address: null })
            }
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
