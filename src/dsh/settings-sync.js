/**
 * DSH llm-pi-ai settings reader, snapshot capture/rollback & serialized live mutator.
 * Reads configured provider profiles from `ctx.settings.describe()`, resolves
 * route/model metadata, and applies `compat`, `maxTokens`, `contextWindow`,
 * `input` modalities, `cacheRetention`, and optional `baseURL` / `api` suggestions
 * through a per-settings serial queue to prevent concurrent subagent write races.
 */
import { filterCompatForProtocol } from '../core/compat-schema.js'
import { normalizeApiProtocol, sanitizeInputBaseUrl } from '../core/fingerprint.js'

const settingsMutateQueues = new WeakMap()

/** Serialize `settings.mutate('llm-pi-ai', ...)` calls per settings instance. */
function enqueueSettingsMutation(settings, task) {
  const prev = settingsMutateQueues.get(settings) ?? Promise.resolve()
  const run = prev.then(() => task(), () => task())
  settingsMutateQueues.set(settings, run.catch(() => {}))
  return run
}

/**
 * Read the `llm-pi-ai` providers map from `ctx.settings.describe()`.
 * @param {any} ctx
 * @returns {Record<string, any>}
 */
export function readPiAiProviders(ctx) {
  const settings = ctx.get?.('settings')
  if (!settings || typeof settings.describe !== 'function') return {}
  try {
    const descriptors = settings.describe({ redactSecrets: false })
    const entry = descriptors.find(d => d.ns === 'llm-pi-ai')
    const providers = entry?.value?.providers
    return providers && typeof providers === 'object' ? providers : {}
  } catch {
    return {}
  }
}

/**
 * Capture a minimal reversible snapshot of an endpoint's `llm-pi-ai` settings
 * before `dsh-model-adapter` mutates them. Never includes credentials.
 * @param {any} ctx
 * @param {{ providerId: string; modelId: string }} target
 */
export function captureEndpointSnapshot(ctx, { providerId, modelId }) {
  const providers = readPiAiProviders(ctx)
  const prof = providers[providerId]
  if (!prof || typeof prof !== 'object') return null

  const models = Array.isArray(prof.models) ? prof.models : null
  const modelIdx = models ? models.findIndex(m => m?.id === modelId) : -1
  const entry = models && modelIdx >= 0
    ? models[modelIdx]
    : (!models ? prof.modelOverrides?.[modelId] : undefined)

  return {
    capturedAt: Date.now(),
    providerId,
    modelId,
    targetKind: models && modelIdx >= 0 ? 'models' : (!models ? 'modelOverrides' : 'routeCompat'),
    hadModelEntry: Boolean(entry),
    baseURL: prof.baseURL,
    api: prof.api,
    cacheRetention: prof.cacheRetention,
    compat: entry?.compat ? { ...entry.compat } : (models && modelIdx < 0 && prof.compat ? { ...prof.compat } : null),
    maxTokens: entry?.maxTokens,
    contextWindow: entry?.contextWindow,
    input: Array.isArray(entry?.input) ? [...entry.input] : undefined,
  }
}

/**
 * List normalized endpoint targets across DSH (`llm-pi-ai` + other registered `llm` routes).
 * @param {any} ctx
 */
export async function listDshEndpoints(ctx) {
  const piAiProviders = readPiAiProviders(ctx)
  const results = []
  const seen = new Set()

  for (const [providerId, prof] of Object.entries(piAiProviders)) {
    if (!prof || typeof prof !== 'object') continue
    const routeApi = normalizeApiProtocol(prof.api ?? 'openai-completions')
    const baseURL = typeof prof.baseURL === 'string' ? prof.baseURL : ''
    const displayName = typeof prof.displayName === 'string' && prof.displayName ? prof.displayName : providerId
    const apiKeyEnv = typeof prof.apiKeyEnv === 'string' ? prof.apiKeyEnv : undefined
    const models = Array.isArray(prof.models) ? prof.models : []

    if (models.length > 0) {
      for (const m of models) {
        if (!m?.id) continue
        const key = `${providerId}/${m.id}`
        seen.add(key)
        results.push({
          providerId,
          displayName,
          modelId: m.id,
          modelName: m.name ?? m.id,
          api: routeApi,
          baseURL,
          apiKeyEnv,
          headers: prof.headers ?? {},
          currentCompat: { ...(prof.compat ?? {}), ...(m.compat ?? {}) },
          maxTokens: m.maxTokens ?? prof.defaultMaxTokens,
          contextWindow: m.contextWindow ?? prof.defaultContextWindow,
          input: Array.isArray(m.input) ? m.input : (Array.isArray(prof.defaultInput) ? prof.defaultInput : ['text']),
          source: 'llm-pi-ai',
          configurable: Boolean(baseURL),
        })
      }
    } else if (prof.modelOverrides && typeof prof.modelOverrides === 'object') {
      for (const [modelId, ov] of Object.entries(prof.modelOverrides)) {
        const key = `${providerId}/${modelId}`
        seen.add(key)
        results.push({
          providerId,
          displayName,
          modelId,
          modelName: ov?.name ?? modelId,
          api: routeApi,
          baseURL,
          apiKeyEnv,
          headers: prof.headers ?? {},
          currentCompat: { ...(prof.compat ?? {}), ...(ov?.compat ?? {}) },
          maxTokens: ov?.maxTokens ?? prof.defaultMaxTokens,
          contextWindow: ov?.contextWindow ?? prof.defaultContextWindow,
          input: Array.isArray(ov?.input) ? ov.input : (Array.isArray(prof.defaultInput) ? prof.defaultInput : ['text']),
          source: 'llm-pi-ai',
          configurable: Boolean(baseURL),
        })
      }
    }
  }

  const llm = ctx.get?.('llm')
  if (llm && typeof llm.listProviders === 'function') {
    try {
      const providers = llm.listProviders()
      for (const p of providers) {
        const piProf = piAiProviders[p.id]
        const models = await llm.listModels(p.id).catch(() => [])
        for (const m of models) {
          const key = `${p.id}/${m.id}`
          if (seen.has(key)) continue
          seen.add(key)
          results.push({
            providerId: p.id,
            displayName: p.name ?? p.id,
            modelId: m.id,
            modelName: m.name ?? m.id,
            api: normalizeApiProtocol(piProf?.api ?? 'openai-completions'),
            baseURL: typeof piProf?.baseURL === 'string' ? piProf.baseURL : '',
            apiKeyEnv: typeof piProf?.apiKeyEnv === 'string' ? piProf.apiKeyEnv : undefined,
            headers: piProf?.headers ?? {},
            currentCompat: piProf?.compat ?? {},
            maxTokens: piProf?.defaultMaxTokens,
            contextWindow: piProf?.defaultContextWindow,
            input: Array.isArray(m.inputModalities) ? m.inputModalities : (Array.isArray(piProf?.defaultInput) ? piProf.defaultInput : ['text']),
            source: piProf ? 'llm-pi-ai' : 'external-adapter',
            configurable: Boolean(piProf?.baseURL),
          })
        }
      }
    } catch {
      // Ignore transient adapter enumeration errors
    }
  }

  return results
}

/**
 * Resolve the API key for a configured `llm-pi-ai` provider via `ctx.credentials`.
 * @param {any} ctx
 * @param {string | undefined} apiKeyEnv
 * @returns {Promise<string | undefined>}
 */
export async function resolveCredentialValue(ctx, apiKeyEnv) {
  if (!apiKeyEnv) return undefined
  const credentials = ctx.get?.('credentials')
  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(apiKeyEnv)
      if (resolved?.value) return resolved.value
    } catch {
      // Fallback to process.env below
    }
  }
  const envVal = process.env[apiKeyEnv]
  return typeof envVal === 'string' && envVal.length > 0 ? envVal : undefined
}

function sameInputModalities(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  return a.every((v, i) => v === b[i])
}

/**
 * Patch `llm-pi-ai` settings in DSH with synthesized `compat`, `maxTokens` ceiling,
 * learned `contextWindow`, verified `input` modalities, `cacheRetention: 'none'`
 * (when prompt caching is rejected), or optional route `baseURL`/`api`.
 * Serialized through a per-settings queue to prevent concurrent write races.
 * @param {any} ctx
 * @param {{
 *   providerId: string;
 *   modelId: string;
 *   api?: string;
 *   compat?: Record<string, unknown>;
 *   clampMaxTokens?: number;
 *   contextWindow?: number;
 *   supportsImageInput?: boolean;
 *   stripCacheControl?: boolean;
 *   nextBaseURL?: string;
 *   nextApi?: string;
 * }} patch
 * @returns {Promise<{ applied: boolean; reason?: string; opsCount: number }>}
 */
export async function applyCompatToDshSettings(ctx, {
  providerId,
  modelId,
  api,
  compat,
  clampMaxTokens,
  contextWindow,
  supportsImageInput,
  stripCacheControl,
  nextBaseURL,
  nextApi,
}) {
  const settings = ctx.get?.('settings')
  if (!settings || typeof settings.mutate !== 'function') {
    return { applied: false, reason: 'settings service unavailable', opsCount: 0 }
  }

  return enqueueSettingsMutation(settings, async () => {
    const piAiProviders = readPiAiProviders(ctx)
    const providerProfile = piAiProviders[providerId]
    if (!providerProfile) {
      return { applied: false, reason: `provider "${providerId}" is not configured in llm-pi-ai`, opsCount: 0 }
    }

    const effectiveApi = normalizeApiProtocol(nextApi ?? api ?? providerProfile.api ?? 'openai-completions')
    const filteredCompat = filterCompatForProtocol(effectiveApi, compat)
    const ops = []

    if (typeof nextBaseURL === 'string' && nextBaseURL.trim()) {
      const clean = sanitizeInputBaseUrl(nextBaseURL)
      if (clean && clean !== sanitizeInputBaseUrl(providerProfile.baseURL)) {
        ops.push({ op: 'set', path: ['providers', providerId, 'baseURL'], value: clean })
      }
    }
    if (typeof nextApi === 'string' && nextApi.trim()) {
      const targetProto = normalizeApiProtocol(nextApi)
      if (targetProto !== normalizeApiProtocol(providerProfile.api)) {
        ops.push({ op: 'set', path: ['providers', providerId, 'api'], value: targetProto })
      }
    }

    // Turn off provider cacheRetention when prompt caching / cache_control is explicitly rejected
    if (stripCacheControl && providerProfile.cacheRetention !== 'none') {
      ops.push({ op: 'set', path: ['providers', providerId, 'cacheRetention'], value: 'none' })
    }

    const models = Array.isArray(providerProfile.models) ? providerProfile.models : null
    const modelIdx = models ? models.findIndex(m => m?.id === modelId) : -1
    const desiredInput = typeof supportsImageInput === 'boolean'
      ? (supportsImageInput ? ['text', 'image'] : ['text'])
      : undefined

    const pushModelPatches = (basePath, existingEntry) => {
      const existingCompat = existingEntry?.compat ?? {}
      for (const [k, v] of Object.entries(filteredCompat)) {
        if (existingCompat[k] !== v) {
          ops.push({ op: 'set', path: [...basePath, 'compat', k], value: v })
        }
      }
      if (stripCacheControl && existingCompat.cacheControlFormat !== undefined) {
        ops.push({ op: 'unset', path: [...basePath, 'compat', 'cacheControlFormat'] })
      }
      if (typeof clampMaxTokens === 'number' && clampMaxTokens > 0) {
        const curMax = existingEntry?.maxTokens ?? providerProfile.defaultMaxTokens
        if (typeof curMax !== 'number' || curMax > clampMaxTokens) {
          ops.push({ op: 'set', path: [...basePath, 'maxTokens'], value: Math.trunc(clampMaxTokens) })
        }
      }
      if (typeof contextWindow === 'number' && Number.isInteger(contextWindow) && contextWindow >= 4096) {
        const curWin = existingEntry?.contextWindow ?? providerProfile.defaultContextWindow ?? 1000000
        if (contextWindow < curWin) {
          ops.push({ op: 'set', path: [...basePath, 'contextWindow'], value: contextWindow })
        }
      }
      if (desiredInput !== undefined) {
        const curInput = Array.isArray(existingEntry?.input)
          ? existingEntry.input
          : (Array.isArray(providerProfile.defaultInput) ? providerProfile.defaultInput : undefined)
        if (!sameInputModalities(curInput, desiredInput)) {
          ops.push({ op: 'set', path: [...basePath, 'input'], value: desiredInput })
        }
      }
    }

    if (models && modelIdx >= 0) {
      pushModelPatches(['providers', providerId, 'models', String(modelIdx)], models[modelIdx])
    } else if (!models) {
      pushModelPatches(['providers', providerId, 'modelOverrides', modelId], providerProfile.modelOverrides?.[modelId])
    } else {
      const routeCompat = providerProfile.compat ?? {}
      for (const [k, v] of Object.entries(filteredCompat)) {
        if (routeCompat[k] !== v) {
          ops.push({ op: 'set', path: ['providers', providerId, 'compat', k], value: v })
        }
      }
      if (stripCacheControl && routeCompat.cacheControlFormat !== undefined) {
        ops.push({ op: 'unset', path: ['providers', providerId, 'compat', 'cacheControlFormat'] })
      }
    }

    if (ops.length === 0) {
      return { applied: false, reason: 'already up to date', opsCount: 0 }
    }

    await settings.mutate('llm-pi-ai', ops)
    return { applied: true, opsCount: ops.length }
  })
}

/**
 * Restore an endpoint's `llm-pi-ai` settings to the exact `originalSnapshot`
 * captured before `dsh-model-adapter` modified them.
 * @param {any} ctx
 * @param {{ providerId: string; modelId: string; snapshot: ReturnType<typeof captureEndpointSnapshot> }} args
 * @returns {Promise<{ reverted: boolean; reason?: string; opsCount: number }>}
 */
export async function rollbackEndpointConfig(ctx, { providerId, modelId, snapshot }) {
  if (!snapshot) return { reverted: false, reason: 'no originalSnapshot available', opsCount: 0 }
  const settings = ctx.get?.('settings')
  if (!settings || typeof settings.mutate !== 'function') {
    return { reverted: false, reason: 'settings service unavailable', opsCount: 0 }
  }

  return enqueueSettingsMutation(settings, async () => {
    const piAiProviders = readPiAiProviders(ctx)
    const providerProfile = piAiProviders[providerId]
    if (!providerProfile) {
      return { reverted: false, reason: `provider "${providerId}" is not configured`, opsCount: 0 }
    }

    const ops = []
    if (snapshot.baseURL !== undefined && providerProfile.baseURL !== snapshot.baseURL) {
      ops.push({ op: 'set', path: ['providers', providerId, 'baseURL'], value: snapshot.baseURL })
    }
    if (snapshot.api !== undefined && providerProfile.api !== snapshot.api) {
      ops.push({ op: 'set', path: ['providers', providerId, 'api'], value: snapshot.api })
    }
    if (snapshot.cacheRetention !== undefined) {
      if (providerProfile.cacheRetention !== snapshot.cacheRetention) {
        ops.push({ op: 'set', path: ['providers', providerId, 'cacheRetention'], value: snapshot.cacheRetention })
      }
    } else if (providerProfile.cacheRetention !== undefined) {
      ops.push({ op: 'unset', path: ['providers', providerId, 'cacheRetention'] })
    }

    const models = Array.isArray(providerProfile.models) ? providerProfile.models : null
    const modelIdx = models ? models.findIndex(m => m?.id === modelId) : -1
    const targetPath = models && modelIdx >= 0
      ? ['providers', providerId, 'models', String(modelIdx)]
      : (!models ? ['providers', providerId, 'modelOverrides', modelId] : null)
    const currentEntry = models && modelIdx >= 0
      ? models[modelIdx]
      : (!models ? providerProfile.modelOverrides?.[modelId] : undefined)

    if (targetPath) {
      if (!models && !snapshot.hadModelEntry) {
        if (currentEntry !== undefined) {
          ops.push({ op: 'unset', path: targetPath })
        }
      } else {
        if (snapshot.compat === null) {
          if (currentEntry?.compat !== undefined) {
            ops.push({ op: 'unset', path: [...targetPath, 'compat'] })
          }
        } else {
          ops.push({ op: 'set', path: [...targetPath, 'compat'], value: { ...snapshot.compat } })
        }

        const restoreScalar = (key, prevVal) => {
          if (prevVal === undefined) {
            if (currentEntry?.[key] !== undefined) ops.push({ op: 'unset', path: [...targetPath, key] })
          } else {
            ops.push({ op: 'set', path: [...targetPath, key], value: prevVal })
          }
        }
        restoreScalar('maxTokens', snapshot.maxTokens)
        restoreScalar('contextWindow', snapshot.contextWindow)
        restoreScalar('input', snapshot.input)
      }
    } else if (models && modelIdx < 0) {
      if (snapshot.compat === null) {
        if (providerProfile.compat !== undefined) {
          ops.push({ op: 'unset', path: ['providers', providerId, 'compat'] })
        }
      } else {
        ops.push({ op: 'set', path: ['providers', providerId, 'compat'], value: { ...snapshot.compat } })
      }
    }

    if (ops.length === 0) {
      return { reverted: false, reason: 'settings already match original snapshot', opsCount: 0 }
    }
    await settings.mutate('llm-pi-ai', ops)
    return { reverted: true, opsCount: ops.length }
  })
}
