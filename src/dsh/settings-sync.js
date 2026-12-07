/**
 * DSH llm-pi-ai settings reader & live mutator.
 * Reads configured provider profiles from `ctx.settings.describe()`, resolves
 * route/model metadata, and safely patches `compat` and `maxTokens` back into
 * `llm-pi-ai` without overwriting secrets or violating per-protocol compat gates.
 */
import { filterCompatForProtocol } from '../core/compat-schema.js'
import { normalizeApiProtocol } from '../core/fingerprint.js'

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
          source: 'llm-pi-ai',
          configurable: Boolean(baseURL),
        })
      }
    }
  }

  // Merge live registered llm providers/models that were not enumerated above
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

/**
 * Patch `llm-pi-ai` settings in DSH with synthesized `compat` and optional `maxTokens` ceiling.
 * @param {any} ctx
 * @param {{ providerId: string; modelId: string; api?: string; compat?: Record<string, unknown>; clampMaxTokens?: number }} patch
 * @returns {Promise<{ applied: boolean; reason?: string; opsCount: number }>}
 */
export async function applyCompatToDshSettings(ctx, { providerId, modelId, api, compat, clampMaxTokens }) {
  const settings = ctx.get?.('settings')
  if (!settings || typeof settings.mutate !== 'function') {
    return { applied: false, reason: 'settings service unavailable', opsCount: 0 }
  }
  const piAiProviders = readPiAiProviders(ctx)
  const providerProfile = piAiProviders[providerId]
  if (!providerProfile) {
    return { applied: false, reason: `provider "${providerId}" is not configured in llm-pi-ai`, opsCount: 0 }
  }

  const effectiveApi = normalizeApiProtocol(api ?? providerProfile.api ?? 'openai-completions')
  const filteredCompat = filterCompatForProtocol(effectiveApi, compat)
  const ops = []

  const models = Array.isArray(providerProfile.models) ? providerProfile.models : null
  const modelIdx = models ? models.findIndex(m => m?.id === modelId) : -1

  if (models && modelIdx >= 0) {
    const existingModel = models[modelIdx]
    const existingCompat = existingModel?.compat ?? {}
    for (const [k, v] of Object.entries(filteredCompat)) {
      if (existingCompat[k] !== v) {
        ops.push({ op: 'set', path: ['providers', providerId, 'models', String(modelIdx), 'compat', k], value: v })
      }
    }
    if (typeof clampMaxTokens === 'number' && clampMaxTokens > 0) {
      const curMax = existingModel?.maxTokens ?? providerProfile.defaultMaxTokens
      if (typeof curMax !== 'number' || curMax > clampMaxTokens) {
        ops.push({ op: 'set', path: ['providers', providerId, 'models', String(modelIdx), 'maxTokens'], value: clampMaxTokens })
      }
    }
  } else {
    // Catalog route: write to modelOverrides[modelId] or route-level compat
    const existingOvCompat = providerProfile.modelOverrides?.[modelId]?.compat ?? {}
    if (!models) {
      for (const [k, v] of Object.entries(filteredCompat)) {
        if (existingOvCompat[k] !== v) {
          ops.push({ op: 'set', path: ['providers', providerId, 'modelOverrides', modelId, 'compat', k], value: v })
        }
      }
      if (typeof clampMaxTokens === 'number' && clampMaxTokens > 0) {
        const curMax = providerProfile.modelOverrides?.[modelId]?.maxTokens ?? providerProfile.defaultMaxTokens
        if (typeof curMax !== 'number' || curMax > clampMaxTokens) {
          ops.push({ op: 'set', path: ['providers', providerId, 'modelOverrides', modelId, 'maxTokens'], value: clampMaxTokens })
        }
      }
    } else {
      // Model not in explicit models array — write at route compat level
      const routeCompat = providerProfile.compat ?? {}
      for (const [k, v] of Object.entries(filteredCompat)) {
        if (routeCompat[k] !== v) {
          ops.push({ op: 'set', path: ['providers', providerId, 'compat', k], value: v })
        }
      }
    }
  }

  if (ops.length === 0) {
    return { applied: false, reason: 'already up to date', opsCount: 0 }
  }

  await settings.mutate('llm-pi-ai', ops)
  return { applied: true, opsCount: ops.length }
}
