/**
 * Error-driven fallback rule engine with:
 *  - Strict 413 / body-size non-attribution boundary (never misattributes to max_tokens)
 *  - Passive contextWindow learning from overflow errors (noRetry to avoid compaction loops)
 *  - Vision / image_url unsupported rules & bidirectional reasoning_content rules
 *  - Enum role errors (detecting missing developer role without literal "developer" text)
 *  - Temporary cooldown overrides vs persistent downgrade after repeated hits
 */

/** Pure HTTP request-body / Nginx size errors — never adjust max_tokens or contextWindow. */
const BODY_SIZE_ONLY_PATTERNS = [
  /payload too large/i,
  /request body too large/i,
  /entity too large/i,
  /client_max_body_size/i,
  /failed to buffer the request body/i,
  /body limit exceeded/i,
  /length limit exceeded/i,
]

/** Context-window overflow phrases — blocked from matching max_tokens ceilings, handled by context-window-exceeded rule. */
const CONTEXT_OVERFLOW_PATTERNS = [
  /context_length_exceeded/i,
  /maximum context length/i,
  /context window(?:\s*(?:is|limit|exceeded))?/i,
  /prompt is too long/i,
  /max_seq_len/i,
  /exceeds the maximum number of tokens allowed/i,
]

/**
 * Classify 413 or request-body-size errors for clear diagnostics without mutating parameters.
 * @param {{ status?: number; message?: string }} ctx
 * @returns {{ kind: 'payload-too-large'; description: string } | null}
 */
export function classifyNonParamError(ctx) {
  const status = ctx?.status
  const msg = String(ctx?.message ?? '')
  if (status === 413 || BODY_SIZE_ONLY_PATTERNS.some(p => p.test(msg))) {
    return {
      kind: 'payload-too-large',
      description: '请求体/图片/上下文体积超限（413 Payload Too Large），请精简对话、移除大图或检查网关体积上限（已保护 maxTokens 不误下调）',
    }
  }
  return null
}

/** @type {Array<{
 *   id: string;
 *   label: string;
 *   protocols?: string[];
 *   patterns: RegExp[];
 *   statuses?: number[];
 *   allowContextOverflow?: boolean;
 *   resolve: (match: RegExpMatchArray, ctx: { api: string; message: string; status?: number }) => any;
 * }>} */
export const BUILTIN_ERROR_RULES = [
  {
    id: 'context-window-exceeded',
    label: 'Passive contextWindow learning from overflow error',
    allowContextOverflow: true,
    patterns: [
      /maximum context length(?:\s+of\s+this\s+model)?\s*(?:is|:)?\s*(\d+)\s*tokens?/i,
      /exceeds?\s+(?:the\s+)?maximum\s+context\s+length\s*(?:of|:)?\s*(\d+)/i,
      /context[_\s-]?length\s*(?:is|of|limit)?\s*[:=]?\s*(\d+)\s*tokens?/i,
      /max_seq_len\s*(?:\(|is|=|:)?\s*(\d+)/i,
      /prompt is too long:\s*\d+\s*(?:tokens?)?\s*>\s*(\d+)/i,
      /input token count\s*\(\d+\)\s*exceeds?\s*(?:the\s+)?maximum number of tokens allowed\s*\((\d+)\)/i,
      /context[_\s-]?window(?:\s*(?:is|of|limit|:))?\s*(\d+)/i,
    ],
    resolve(match, ctx) {
      if (ctx.status === 413 || BODY_SIZE_ONLY_PATTERNS.some(p => p.test(ctx.message))) return null
      const parsed = Number(match[1])
      if (!Number.isInteger(parsed) || parsed < 4096 || parsed > 10_000_000) return null
      return {
        overrides: { contextWindow: parsed },
        noRetry: true,
        forcePersist: true,
        description: `Learned true contextWindow=${parsed} from overflow error (compaction/new session required before continuing)`,
      }
    },
  },
  {
    id: 'max-tokens-ceiling',
    label: 'Max tokens ceiling exceeded',
    patterns: [
      /max_(?:completion_)?tokens[^0-9]{0,40}(?:must be|should be|cannot exceed|exceeds|less than or equal to|<=|at most|maximum(?: is|:)?|max(?:imum)?(?: value)?(?: is|:)?|range[^\]]*\[\s*\d+\s*,\s*)(\d+)/i,
      /range of max_tokens should be \[\s*\d+\s*,\s*(\d+)\s*\]/i,
      /`?max_tokens`?\s*(?:is too large|exceeds)[^0-9]*(\d+)/i,
      /invalid `?max_(?:completion_)?tokens`?[^0-9]*(?:max|limit|<=)\s*(\d+)/i,
    ],
    resolve(match, ctx) {
      if (ctx.status === 413) return null
      if (BODY_SIZE_ONLY_PATTERNS.some(p => p.test(ctx.message))) return null
      if (CONTEXT_OVERFLOW_PATTERNS.some(p => p.test(ctx.message))) return null
      const parsed = Number(match[1])
      if (!Number.isFinite(parsed) || parsed < 1) return null
      const safeMax = Math.max(2048, Math.min(parsed, 131072))
      return {
        overrides: { clampMaxTokens: safeMax },
        description: `Clamped maxTokens to gateway ceiling ${safeMax}`,
      }
    },
  },
  {
    id: 'reject-image-input',
    label: 'Unsupported vision / image_url input',
    patterns: [
      /image_url[^.\n]*(?:not supported|unsupported|invalid|unknown|disallowed)/i,
      /(?:multimodal|vision|image input|input_image)[^.\n]*(?:not supported|unsupported|invalid|disallowed)/i,
      /(?:does not|doesn't|not)\s+support\s+(?:image|images|vision|multimodal)/i,
      /(?:unrecognized|unsupported|unknown)[^.\n]*(?:image_url|input_image)/i,
      /cannot\s+(?:process|read|accept)\s+images?/i,
    ],
    resolve() {
      return {
        overrides: { supportsImageInput: false },
        description: 'Disabled image input modality (supportsImageInput: false)',
      }
    },
  },
  {
    id: 'reject-max-completion-tokens',
    label: 'Unsupported max_completion_tokens -> fallback to max_tokens',
    protocols: ['openai-completions'],
    patterns: [
      /unrecognized request argument[^]*max_completion_tokens/i,
      /extra inputs are not permitted[^]*max_completion_tokens/i,
      /unknown (?:field|parameter|argument)[^]*max_completion_tokens/i,
      /unsupported (?:field|parameter|argument)[^]*max_completion_tokens/i,
      /max_completion_tokens[^.\n]*(?:not supported|unexpected|unknown|invalid|disallowed)/i,
    ],
    resolve() {
      return {
        compat: { maxTokensField: 'max_tokens' },
        overrides: { maxTokensField: 'max_tokens' },
        description: 'Switched maxTokensField from max_completion_tokens to max_tokens',
      }
    },
  },
  {
    id: 'reject-max-tokens-use-completion',
    label: 'Unsupported max_tokens -> switch to max_completion_tokens',
    protocols: ['openai-completions'],
    patterns: [
      /max_tokens[^.\n]*not supported with this model[^.\n]*max_completion_tokens/i,
      /use ['"`]?max_completion_tokens['"`]? instead of ['"`]?max_tokens['"`]?/i,
      /unsupported parameter[^]*'max_tokens'[^]*max_completion_tokens/i,
    ],
    resolve() {
      return {
        compat: { maxTokensField: 'max_completion_tokens' },
        overrides: { maxTokensField: 'max_completion_tokens' },
        description: 'Switched maxTokensField from max_tokens to max_completion_tokens',
      }
    },
  },
  {
    id: 'reject-max-output-tokens',
    label: 'Unsupported max_output_tokens',
    protocols: ['openai-responses'],
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra)[^]*max_output_tokens/i,
      /max_output_tokens[^.\n]*(?:not supported|unexpected|unknown|disallowed)/i,
    ],
    resolve() {
      return {
        compat: { supportsMaxOutputTokens: false },
        overrides: { stripParams: ['max_output_tokens'] },
        description: 'Disabled max_output_tokens for openai-responses',
      }
    },
  },
  {
    id: 'reject-store',
    label: 'Unsupported store field',
    protocols: ['openai-completions'],
    patterns: [
      /unrecognized request argument[^]*\bstore\b/i,
      /extra inputs are not permitted[^]*\bstore\b/i,
      /unknown (?:field|parameter|argument)[^]*['"`]store['"`]/i,
      /unsupported (?:field|parameter|argument)[^]*['"`]store['"`]/i,
      /['"`]store['"`][^.\n]*(?:not supported|unexpected|unknown|invalid|disallowed)/i,
    ],
    resolve() {
      return {
        compat: { supportsStore: false },
        overrides: { stripParams: ['store'] },
        description: 'Disabled store parameter (supportsStore: false)',
      }
    },
  },
  {
    id: 'reject-stream-options',
    label: 'Unsupported stream_options / include_usage',
    protocols: ['openai-completions'],
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra|invalid)[^]*stream_options/i,
      /stream_options[^.\n]*(?:not supported|unexpected|unknown|disallowed)/i,
      /include_usage[^.\n]*(?:not supported|unexpected|unknown|invalid)/i,
    ],
    resolve() {
      return {
        compat: { supportsUsageInStreaming: false },
        overrides: { stripStreamOptions: true },
        description: 'Disabled stream_options.include_usage (supportsUsageInStreaming: false)',
      }
    },
  },
  {
    id: 'reject-developer-role',
    label: 'Unsupported developer message role',
    protocols: ['openai-completions', 'openai-responses'],
    patterns: [
      /invalid[^.\n]*role[^.\n]*developer/i,
      /developer role[^.\n]*(?:not supported|unsupported|invalid|disallowed)/i,
      /messages\[0\]\.role[^.\n]*developer/i,
      /role[^.\n]*(?:developer|expected[^.\n]*system)/i,
      /role[^.\n]*(?:must be one of|input should be|allowed values|valid values|invalid enum)([^\n]+)/i,
    ],
    resolve(match, ctx) {
      // Enum error without literal "developer" must mention 'system' in allowed roles and NOT list 'developer'
      if (match[1] !== undefined && !/developer/i.test(ctx.message)) {
        if (!/\bsystem\b/i.test(match[1])) return null
      }
      return {
        compat: { supportsDeveloperRole: false },
        overrides: { replaceDeveloperRole: true },
        description: 'Downgraded developer role to system role (supportsDeveloperRole: false)',
      }
    },
  },
  {
    id: 'reject-reasoning-effort',
    label: 'Unsupported reasoning_effort',
    protocols: ['openai-completions'],
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra|invalid)[^]*reasoning_effort/i,
      /reasoning_effort[^.\n]*(?:not supported|unexpected|unknown|disallowed|does not support)/i,
      /does not support parameter[^]*reasoning_effort/i,
    ],
    resolve() {
      return {
        compat: { supportsReasoningEffort: false },
        overrides: { stripParams: ['reasoning_effort'] },
        description: 'Disabled reasoning_effort (supportsReasoningEffort: false)',
      }
    },
  },
  {
    id: 'require-reasoning-content-on-assistant',
    label: 'Missing reasoning_content on assistant tool-call history',
    protocols: ['openai-completions'],
    patterns: [
      /missing\s+`?reasoning_content`?\s+field/i,
      /reasoning_content[^.\n]*(?:required|missing|must be present|cannot be empty)/i,
    ],
    resolve() {
      return {
        compat: { requiresReasoningContentOnAssistantMessages: true },
        overrides: { injectEmptyReasoningContent: true, stripReasoningContent: false },
        description: 'Enabled requiresReasoningContentOnAssistantMessages: true for tool-call replay',
      }
    },
  },
  {
    id: 'reject-reasoning-content-on-input',
    label: 'Unsupported reasoning_content on assistant input messages',
    protocols: ['openai-completions'],
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra|unexpected|disallowed|not permitted)[^.\n]*reasoning_content/i,
      /reasoning_content[^.\n]*(?:not supported|unexpected|unknown|not allowed|disallowed|forbidden)/i,
    ],
    resolve() {
      return {
        compat: { requiresReasoningContentOnAssistantMessages: false },
        overrides: { stripReasoningContent: true, injectEmptyReasoningContent: false },
        description: 'Stripped unsupported reasoning_content from assistant history messages',
      }
    },
  },
  {
    id: 'reject-thinking-param',
    label: 'Unsupported thinking / enable_thinking / reasoning object',
    protocols: ['openai-completions'],
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra)[^]*(?:\bthinking\b|\benable_thinking\b|\bchat_template_kwargs\b)/i,
      /(?:\bthinking\b|\benable_thinking\b)[^.\n]*(?:not supported|unexpected|unknown|disallowed)/i,
    ],
    resolve(_match, ctx) {
      const msg = ctx.message
      const strip = []
      if (/enable_thinking/i.test(msg)) strip.push('enable_thinking')
      if (/chat_template_kwargs/i.test(msg)) strip.push('chat_template_kwargs')
      if (/\bthinking\b/i.test(msg)) strip.push('thinking')
      return {
        compat: { thinkingFormat: 'openai', supportsReasoningEffort: false },
        overrides: { stripParams: strip.length ? strip : ['thinking', 'enable_thinking'] },
        description: `Stripped unsupported thinking parameters (${strip.join(', ') || 'thinking'})`,
      }
    },
  },
  {
    id: 'reject-strict-tools',
    label: 'Unsupported strict tool schema flag',
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra|invalid)[^]*\bstrict\b/i,
      /tools\[[^\]]*\]\.(?:function\.)?strict/i,
      /strict mode[^.\n]*(?:not supported|invalid)/i,
    ],
    resolve(_match, ctx) {
      if (ctx.api === 'anthropic-messages') {
        return {
          compat: { supportsStrictTools: false },
          overrides: { disableStrictTools: true },
          description: 'Disabled Anthropic strict tool schemas (supportsStrictTools: false)',
        }
      }
      return {
        compat: { supportsStrictMode: false },
        overrides: { disableStrictTools: true },
        description: 'Disabled strict tool schema mode (supportsStrictMode: false)',
      }
    },
  },
  {
    id: 'reject-parallel-tool-calls',
    label: 'Unsupported parallel_tool_calls',
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra|invalid)[^]*parallel_tool_calls/i,
      /parallel_tool_calls[^.\n]*(?:not supported|unexpected|unknown|disallowed)/i,
    ],
    resolve() {
      return {
        overrides: { disableParallelToolCalls: true, stripParams: ['parallel_tool_calls'] },
        description: 'Stripped unsupported parallel_tool_calls parameter',
      }
    },
  },
  {
    id: 'reject-tool-choice',
    label: 'Unsupported tool_choice constraint',
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra|invalid)[^]*tool_choice/i,
      /tool_choice[^.\n]*(?:not supported|unexpected|unknown|disallowed|cannot be used)/i,
    ],
    resolve() {
      return {
        overrides: { disableToolChoice: true, stripParams: ['tool_choice'] },
        description: 'Stripped unsupported tool_choice parameter',
      }
    },
  },
  {
    id: 'reject-temperature-or-top-p',
    label: 'Unsupported temperature or temperature/top_p mutual exclusion',
    patterns: [
      /temperature[^.\n]*(?:not supported|unsupported|cannot be modified|only 1|must be 1|disallowed|invalid value)/i,
      /both temperature and top_p/i,
      /cannot specify both.*temperature.*top_p/i,
      /(?:unrecognized|unsupported|extra)[^]*\btemperature\b/i,
      /(?:unrecognized|unsupported|extra)[^]*\btop_p\b/i,
    ],
    resolve(_match, ctx) {
      const hasTemp = /temperature/i.test(ctx.message)
      const hasTopP = /top_p/i.test(ctx.message)
      if (hasTemp && hasTopP) {
        return {
          overrides: { dropTopP: true, stripParams: ['top_p'] },
          description: 'Dropped top_p to resolve temperature/top_p mutual exclusion',
        }
      }
      if (hasTopP && !hasTemp) {
        return {
          overrides: { dropTopP: true, stripParams: ['top_p'] },
          description: 'Stripped unsupported top_p parameter',
        }
      }
      return {
        compat: ctx.api === 'anthropic-messages' ? { supportsTemperature: false } : {},
        overrides: { dropTemperature: true, stripParams: ['temperature'] },
        description: 'Stripped unsupported temperature parameter',
      }
    },
  },
  {
    id: 'reject-cache-control',
    label: 'Unsupported cache_control or prompt_cache_*',
    patterns: [
      /(?:unrecognized|unsupported|unknown|extra)[^]*(?:cache_control|prompt_cache_key|prompt_cache_retention)/i,
      /(?:cache_control|prompt_cache_retention)[^.\n]*(?:not supported|unexpected|unknown|invalid)/i,
    ],
    resolve(_match, ctx) {
      const compat = ctx.api === 'anthropic-messages'
        ? { supportsCacheControlOnTools: false, supportsLongCacheRetention: false }
        : { supportsLongCacheRetention: false }
      return {
        compat,
        overrides: {
          stripCacheControl: true,
          stripParams: ['prompt_cache_key', 'prompt_cache_retention'],
        },
        description: 'Stripped unsupported cache_control / prompt_cache_* fields',
      }
    },
  },
  {
    id: 'require-tool-result-name',
    label: 'Tool role message requires name field',
    protocols: ['openai-completions'],
    patterns: [
      /tool[^.\n]*message[^.\n]*requires?\s+['"`]?name['"`]?/i,
      /messages\[[^\]]*\]\.name[^.\n]*(?:required|missing)/i,
    ],
    resolve() {
      return {
        compat: { requiresToolResultName: true },
        description: 'Enabled requiresToolResultName: true',
      }
    },
  },
  {
    id: 'require-assistant-after-tool-result',
    label: 'Requires assistant message after tool result before user message',
    protocols: ['openai-completions'],
    patterns: [
      /user[^.\n]*(?:cannot|must not|may not)[^.\n]*follow[^.\n]*tool/i,
      /assistant[^.\n]*after[^.\n]*tool/i,
    ],
    resolve() {
      return {
        compat: { requiresAssistantAfterToolResult: true },
        description: 'Enabled requiresAssistantAfterToolResult: true',
      }
    },
  },
  {
    id: 'reject-non-stream-only-or-sse-unsupported',
    label: 'Streaming unsupported for model/gateway',
    patterns: [
      /stream(?:ing)?[^.\n]*(?:is )?not supported/i,
    ],
    resolve() {
      return {
        overrides: { forceNonStream: true },
        description: 'Switched endpoint to non-streaming fallback mode',
      }
    },
  },
]

export function compileCustomRules(rawRules) {
  if (!Array.isArray(rawRules)) return []
  const compiled = []
  for (const item of rawRules) {
    if (!item || typeof item.id !== 'string' || !Array.isArray(item.patterns)) continue
    const regexes = []
    for (const p of item.patterns) {
      if (typeof p !== 'string' || !p) continue
      try { regexes.push(new RegExp(p, 'i')) } catch {}
    }
    if (regexes.length === 0) continue
    compiled.push({
      id: item.id,
      label: item.label || item.id,
      protocols: Array.isArray(item.protocols) ? item.protocols : undefined,
      patterns: regexes,
      resolve() {
        return {
          compat: item.compat ?? {},
          overrides: item.overrides ?? {},
          description: item.description || `Applied custom rule ${item.id}`,
        }
      },
    })
  }
  return compiled
}

/**
 * Match a provider error against built-in + custom rules.
 * Never triggers on 401/403/413/429 or pure body-size errors; context-window overflows
 * only match rules with `allowContextOverflow: true`.
 */
export function matchErrorRule(ctx, customRules = []) {
  const message = String(ctx?.message ?? '')
  if (!message) return null
  const api = String(ctx?.api ?? 'openai-completions')
  const status = ctx?.status
  if (status === 401 || status === 403 || status === 413 || status === 429) return null
  if (BODY_SIZE_ONLY_PATTERNS.some(p => p.test(message))) return null
  const isContextOverflowMsg = CONTEXT_OVERFLOW_PATTERNS.some(p => p.test(message))

  const rules = [...customRules, ...BUILTIN_ERROR_RULES]
  for (const rule of rules) {
    if (isContextOverflowMsg && !rule.allowContextOverflow) continue
    if (rule.protocols && !rule.protocols.includes(api)) continue
    if (rule.statuses && status !== undefined && !rule.statuses.includes(status)) continue
    for (const pattern of rule.patterns) {
      const m = message.match(pattern)
      if (!m) continue
      const resolution = rule.resolve(m, { api, message, status })
      if (!resolution) continue
      return { ruleId: rule.id, label: rule.label, ...resolution }
    }
  }
  return null
}

function mergeOverrides(target, source) {
  let changed = false
  target.stripParams ??= []
  for (const [k, v] of Object.entries(source ?? {})) {
    if (v === undefined) continue
    if (k === 'stripParams' && Array.isArray(v)) {
      for (const param of v) {
        if (!target.stripParams.includes(param)) {
          target.stripParams.push(param)
          changed = true
        }
      }
    } else if (k === 'clampMaxTokens' && typeof v === 'number') {
      const prev = target.clampMaxTokens
      const next = prev === undefined ? v : Math.min(prev, v)
      if (prev !== next) {
        target.clampMaxTokens = next
        changed = true
      }
    } else if (k === 'contextWindow' && typeof v === 'number') {
      const prev = target.contextWindow
      const next = prev === undefined ? v : Math.min(prev, v)
      if (prev !== next) {
        target.contextWindow = next
        changed = true
      }
    } else if (target[k] !== v) {
      target[k] = v
      changed = true
    }
  }
  return changed
}

function mergeCompat(target, source) {
  let changed = false
  for (const [k, v] of Object.entries(source ?? {})) {
    if (v !== undefined && target[k] !== v) {
      target[k] = v
      changed = true
    }
  }
  return changed
}

/**
 * Resolve effective profile by merging persistent `compat`/`overrides` with any
 * unexpired temporary cooldown overrides (`tempOverrides`). Prunes expired entries.
 */
export function resolveEffectiveProfile(profile, now = Date.now()) {
  if (!profile) return profile
  const tempList = Array.isArray(profile.tempOverrides) ? profile.tempOverrides : []
  const activeTemp = tempList.filter(item => Number(item?.expiresAt ?? 0) > now)
  if (activeTemp.length !== tempList.length) {
    profile.tempOverrides = activeTemp
  }
  if (activeTemp.length === 0) return profile

  const compat = { ...(profile.compat ?? {}) }
  const overrides = {
    ...(profile.overrides ?? {}),
    stripParams: [...(profile.overrides?.stripParams ?? [])],
  }
  for (const item of activeTemp) {
    mergeCompat(compat, item.compat)
    mergeOverrides(overrides, item.overrides)
  }
  return { ...profile, compat, overrides }
}

/**
 * Apply a matched rule remediation to `profile`.
 * Supports temporary cooldown downgrades (`persistThreshold > 1`) so a single
 * transient upstream channel jitter does not permanently disable a feature.
 * @param {any} profile
 * @param {{ ruleId: string; compat?: Record<string, unknown>; overrides?: Record<string, unknown>; description: string; forcePersist?: boolean }} match
 * @param {{ errorSnippet?: string; persistThreshold?: number; cooldownMs?: number; hitWindowMs?: number; forcePersist?: boolean }} [meta]
 * @returns {{ changed: boolean; persisted: boolean; temporary: boolean; hitCount: number }}
 */
export function applyRemediationToProfile(profile, match, meta = {}) {
  const now = Date.now()
  const persistThreshold = Math.max(1, Number(meta.persistThreshold ?? 1))
  const cooldownMs = Math.max(1000, Number(meta.cooldownMs ?? 15 * 60 * 1000))
  const hitWindowMs = Math.max(cooldownMs, Number(meta.hitWindowMs ?? 30 * 60 * 1000))

  profile.compat ??= {}
  profile.overrides ??= { stripParams: [] }
  profile.overrides.stripParams ??= []
  profile.ruleHits ??= {}
  profile.tempOverrides ??= []

  const prevHit = profile.ruleHits[match.ruleId]
  const withinWindow = prevHit && (now - (prevHit.lastHitAt ?? 0) <= hitWindowMs)
  const hitCount = withinWindow ? (prevHit.count ?? 0) + 1 : 1
  profile.ruleHits[match.ruleId] = {
    count: hitCount,
    lastHitAt: now,
    cooldownUntil: now + cooldownMs,
  }

  const shouldPersist = meta.forcePersist === true || match.forcePersist === true || hitCount >= persistThreshold
  let changed = false
  let persisted = false

  if (shouldPersist) {
    if (mergeCompat(profile.compat, match.compat)) changed = true
    if (mergeOverrides(profile.overrides, match.overrides)) changed = true
    profile.tempOverrides = profile.tempOverrides.filter(item => item.ruleId !== match.ruleId)
    persisted = true
  } else {
    // Store as temporary cooldown override instead of permanent lock-out
    const existingIdx = profile.tempOverrides.findIndex(item => item.ruleId === match.ruleId)
    const entry = {
      ruleId: match.ruleId,
      compat: match.compat ?? {},
      overrides: match.overrides ?? {},
      expiresAt: now + cooldownMs,
    }
    if (existingIdx >= 0) {
      profile.tempOverrides[existingIdx] = entry
    } else {
      profile.tempOverrides.push(entry)
      changed = true
    }
  }

  profile.lastHealedAt = now
  profile.lastUpdatedAt = now
  if (profile.status === 'unknown') profile.status = 'degraded'
  else if (profile.status === 'probed' && changed) profile.status = 'degraded'
  if (changed && profile.probedAt) profile.driftCount = (profile.driftCount ?? 0) + 1

  profile.healHistory ??= []
  profile.healHistory.unshift({
    at: now,
    ruleId: match.ruleId,
    description: match.description,
    changed,
    persisted,
    hitCount,
    errorSnippet: String(meta.errorSnippet ?? '').slice(0, 260),
  })
  if (profile.healHistory.length > 30) profile.healHistory.length = 30

  return { changed, persisted, temporary: !persisted, hitCount }
}
