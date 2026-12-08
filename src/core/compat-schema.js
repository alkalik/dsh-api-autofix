/**
 * DSH llm-pi-ai compatibility gates and profile synthesis.
 * Keeps emitted `compat` objects strictly aligned with @deepseek-ai/dsh-llm-pi-ai's
 * per-protocol compat gates so `ctx.settings.mutate('llm-pi-ai', ...)` never
 * fails validation.
 */
import { normalizeApiProtocol } from './fingerprint.js'

/** Allowed `compat` keys per DSH pi-ai wire protocol. */
export const PROTOCOL_COMPAT_KEYS = {
  'openai-completions': new Set([
    'supportsStore',
    'supportsDeveloperRole',
    'supportsReasoningEffort',
    'supportsUsageInStreaming',
    'supportsFinishReason',
    'maxTokensField',
    'requiresToolResultName',
    'requiresAssistantAfterToolResult',
    'requiresThinkingAsText',
    'requiresReasoningContentOnAssistantMessages',
    'thinkingFormat',
    'chatTemplateKwargs',
    'chatTemplateArgs',
    'supportsThinkingTokenBudget',
    'thinkingTokenBudgetField',
    'vllmPriority',
    'supportsStrictMode',
    'cacheControlFormat',
    'supportsLongCacheRetention',
  ]),
  'openai-responses': new Set([
    'supportsDeveloperRole',
    'supportsMaxOutputTokens',
    'supportsStrictMode',
    'supportsLongCacheRetention',
  ]),
  'anthropic-messages': new Set([
    'supportsEagerToolInputStreaming',
    'supportsLongCacheRetention',
    'supportsCacheControlOnTools',
    'supportsTemperature',
    'forceAdaptiveThinking',
    'allowEmptySignature',
    'supportsStrictTools',
  ]),
  'google-generative-ai': new Set([]),
}

/**
 * Filter a compat dictionary to only keys valid for the given protocol.
 * @param {string} api
 * @param {Record<string, unknown> | undefined} compat
 * @returns {Record<string, unknown>}
 */
export function filterCompatForProtocol(api, compat) {
  const protocol = normalizeApiProtocol(api)
  const allowed = PROTOCOL_COMPAT_KEYS[protocol] ?? new Set()
  const filtered = {}
  for (const [k, v] of Object.entries(compat ?? {})) {
    if (v === undefined) continue
    if (allowed.has(k)) filtered[k] = v
  }
  return filtered
}

/**
 * Create a blank Capability Profile for an endpoint.
 * @param {{ id: string; key: string; baseURL: string; modelId: string; api: string }} fp
 * @param {number} ttlMs
 */
export function createEmptyProfile(fp, ttlMs = 24 * 3600 * 1000) {
  return {
    version: 2,
    fingerprint: fp.id,
    key: fp.key,
    baseURL: fp.baseURL,
    modelId: fp.modelId,
    api: fp.api,
    status: 'unknown',
    probedAt: null,
    lastUpdatedAt: Date.now(),
    lastHealedAt: null,
    ttlMs,
    driftCount: 0,
    latencyMs: null,
    probes: {},
    compat: {},
    overrides: {
      stripParams: [],
      clampMaxTokens: undefined,
      contextWindow: undefined,
      supportsImageInput: undefined,
      dropTemperature: false,
      dropTopP: false,
      disableParallelToolCalls: false,
      disableToolChoice: false,
      disableStrictTools: false,
      stripStreamOptions: false,
      replaceDeveloperRole: false,
      maxTokensField: undefined,
      injectEmptyReasoningContent: false,
      stripReasoningContent: false,
      stripCacheControl: false,
      forceNonStream: false,
    },
    suggestions: {},
    implicitMaxTokensHits: [],
    ruleHits: {},
    tempOverrides: [],
    healHistory: [],
  }
}

/**
 * Synthesize `compat` and `overrides` from L1-L4 probe results, preserving
 * any runtime-learned overrides that are stricter than probe results.
 * @param {ReturnType<typeof createEmptyProfile>} profile
 * @returns {{ compat: Record<string, unknown>; overrides: typeof profile.overrides }}
 */
export function synthesizeProfileConfig(profile) {
  const api = normalizeApiProtocol(profile.api)
  const p = profile.probes ?? {}
  const compat = { ...(profile.compat ?? {}) }
  const overrides = {
    stripParams: [...new Set(profile.overrides?.stripParams ?? [])],
    clampMaxTokens: profile.overrides?.clampMaxTokens,
    contextWindow: profile.overrides?.contextWindow,
    supportsImageInput: profile.overrides?.supportsImageInput,
    dropTemperature: Boolean(profile.overrides?.dropTemperature),
    dropTopP: Boolean(profile.overrides?.dropTopP),
    disableParallelToolCalls: Boolean(profile.overrides?.disableParallelToolCalls),
    disableToolChoice: Boolean(profile.overrides?.disableToolChoice),
    disableStrictTools: Boolean(profile.overrides?.disableStrictTools),
    stripStreamOptions: Boolean(profile.overrides?.stripStreamOptions),
    replaceDeveloperRole: Boolean(profile.overrides?.replaceDeveloperRole),
    maxTokensField: profile.overrides?.maxTokensField,
    injectEmptyReasoningContent: Boolean(profile.overrides?.injectEmptyReasoningContent),
    stripReasoningContent: Boolean(profile.overrides?.stripReasoningContent),
    stripCacheControl: Boolean(profile.overrides?.stripCacheControl),
    forceNonStream: Boolean(profile.overrides?.forceNonStream),
  }

  // Sampling parameter exclusion rule (shared across protocols):
  // prefer keeping temperature and stripping top_p; only keep top_p when temperature fails and standalone top_p passes.
  const applySamplingSynthesis = () => {
    const tempProbe = p['l2.temperature']
    const bothProbe = p['l2.topPMutualExclusion']
    if (tempProbe?.status === 'pass') {
      if (bothProbe?.status === 'fail') {
        overrides.dropTopP = true
        if (!overrides.stripParams.includes('top_p')) overrides.stripParams.push('top_p')
      }
    } else if (tempProbe?.status === 'fail') {
      overrides.dropTemperature = true
      if (!overrides.stripParams.includes('temperature')) overrides.stripParams.push('temperature')
      if (bothProbe?.details?.topPOnlyPass === false || bothProbe?.status === 'fail') {
        overrides.dropTopP = true
        if (!overrides.stripParams.includes('top_p')) overrides.stripParams.push('top_p')
      }
    }
  }

  // Vision input probe synthesis (shared across protocols)
  if (p['l2.visionInput']?.status === 'pass') {
    overrides.supportsImageInput = true
  } else if (p['l2.visionInput']?.status === 'fail' || p['l2.visionInput']?.status === 'warn') {
    overrides.supportsImageInput = false
  }

  if (api === 'openai-completions') {
    if (p['l1.streamUsage']?.status === 'fail' || p['l1.streamUsage']?.status === 'warn') {
      if (p['l1.streamUsage']?.explicitReject) {
        compat.supportsUsageInStreaming = false
        overrides.stripStreamOptions = true
      }
    } else if (p['l1.streamUsage']?.status === 'pass') {
      compat.supportsUsageInStreaming = true
    }

    if (p['l1.finishReason']?.status === 'warn' || p['l1.finishReason']?.status === 'fail') {
      compat.supportsFinishReason = false
    } else if (p['l1.finishReason']?.status === 'pass') {
      compat.supportsFinishReason = true
    }

    if (p['l2.store']?.status === 'fail') {
      compat.supportsStore = false
      if (!overrides.stripParams.includes('store')) overrides.stripParams.push('store')
    } else if (p['l2.store']?.status === 'pass') {
      compat.supportsStore = true
    }

    if (p['l2.developerRole']?.status === 'fail' || p['l2.developerRole']?.status === 'warn') {
      compat.supportsDeveloperRole = false
      overrides.replaceDeveloperRole = true
    } else if (p['l2.developerRole']?.status === 'pass') {
      compat.supportsDeveloperRole = true
    }

    const mt = p['l2.maxTokensField']
    if (mt?.details?.preferredField === 'max_tokens') {
      compat.maxTokensField = 'max_tokens'
      overrides.maxTokensField = 'max_tokens'
    } else if (mt?.details?.preferredField === 'max_completion_tokens') {
      compat.maxTokensField = 'max_completion_tokens'
      overrides.maxTokensField = 'max_completion_tokens'
    }

    applySamplingSynthesis()

    if (p['l3.parallelToolCalls']?.status === 'fail') {
      overrides.disableParallelToolCalls = true
      if (!overrides.stripParams.includes('parallel_tool_calls')) overrides.stripParams.push('parallel_tool_calls')
    }
    if (p['l3.toolChoice']?.status === 'fail') {
      overrides.disableToolChoice = true
      if (!overrides.stripParams.includes('tool_choice')) overrides.stripParams.push('tool_choice')
    }
    if (p['l3.strictSchema']?.status === 'fail') {
      compat.supportsStrictMode = false
      overrides.disableStrictTools = true
    } else if (p['l3.strictSchema']?.status === 'pass') {
      compat.supportsStrictMode = true
    }
    if (p['l3.toolResultReplay']?.details?.requiresToolResultName) {
      compat.requiresToolResultName = true
    }
    if (p['l3.toolResultReplay']?.details?.requiresAssistantAfterToolResult) {
      compat.requiresAssistantAfterToolResult = true
    }

    const r = p['l4.reasoning']
    if (r?.status === 'pass' || r?.status === 'warn' || r?.status === 'na') {
      if (r.details?.thinkingFormat) compat.thinkingFormat = r.details.thinkingFormat
      if (typeof r.details?.supportsReasoningEffort === 'boolean') {
        compat.supportsReasoningEffort = r.details.supportsReasoningEffort
      }
      if (r.details?.requiresReasoningContentOnAssistantMessages) {
        compat.requiresReasoningContentOnAssistantMessages = true
        overrides.injectEmptyReasoningContent = true
      }
      if (r.details?.rejectsReasoningContent) {
        compat.requiresReasoningContentOnAssistantMessages = false
        overrides.stripReasoningContent = true
      }
    } else if (r?.status === 'fail') {
      if (r.details?.supportsReasoningEffort === false) {
        compat.supportsReasoningEffort = false
      }
      if (r.details?.rejectsReasoningContent) {
        compat.requiresReasoningContentOnAssistantMessages = false
        overrides.stripReasoningContent = true
      }
    }

    if (p['l4.promptCaching']?.status === 'fail' || p['l4.promptCaching']?.status === 'na') {
      compat.supportsLongCacheRetention = false
      overrides.stripCacheControl = true
    } else if (p['l4.promptCaching']?.status === 'pass') {
      compat.cacheControlFormat = 'anthropic'
    }
  } else if (api === 'openai-responses') {
    applySamplingSynthesis()
    if (p['l2.developerRole']?.status === 'fail' || p['l2.developerRole']?.status === 'warn') {
      compat.supportsDeveloperRole = false
      overrides.replaceDeveloperRole = true
    }
    if (p['l2.maxTokensField']?.status === 'fail') {
      compat.supportsMaxOutputTokens = false
    }
    if (p['l3.strictSchema']?.status === 'fail') {
      compat.supportsStrictMode = false
      overrides.disableStrictTools = true
    } else if (p['l3.strictSchema']?.status === 'pass') {
      compat.supportsStrictMode = true
    }
    if (p['l4.promptCaching']?.status === 'fail' || p['l4.promptCaching']?.status === 'na') {
      compat.supportsLongCacheRetention = false
      overrides.stripCacheControl = true
    }
  } else if (api === 'anthropic-messages') {
    applySamplingSynthesis()
    if (overrides.dropTemperature) {
      compat.supportsTemperature = false
    }
    if (p['l3.strictSchema']?.status === 'fail') {
      compat.supportsStrictTools = false
      overrides.disableStrictTools = true
    } else if (p['l3.strictSchema']?.status === 'pass') {
      compat.supportsStrictTools = true
    }
    if (p['l4.promptCaching']?.status === 'fail' || p['l4.promptCaching']?.status === 'na') {
      compat.supportsCacheControlOnTools = false
      compat.supportsLongCacheRetention = false
      overrides.stripCacheControl = true
    }
  }

  if (p['l1.stream']?.status === 'fail' && p['l1.nonStream']?.status === 'pass') {
    overrides.forceNonStream = true
  }

  return {
    compat: filterCompatForProtocol(api, compat),
    overrides,
  }
}

/**
 * Determine whether a cached profile is past its TTL.
 * @param {ReturnType<typeof createEmptyProfile> | undefined} profile
 * @param {number} [now]
 */
export function isProfileExpired(profile, now = Date.now()) {
  if (!profile || !profile.probedAt) return true
  const ttl = Number(profile.ttlMs ?? 0)
  if (!Number.isFinite(ttl) || ttl <= 0) return false
  return now - profile.probedAt > ttl
}
