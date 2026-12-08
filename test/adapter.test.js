import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

import {
  AdapterStore,
  apply,
  applyRemediationToProfile,
  classifyNonParamError,
  compileCustomRules,
  Config,
  endpointFingerprint,
  fetchAvailableModels,
  filterCompatForProtocol,
  findSimilarModels,
  matchErrorRule,
  probeEndpoint,
  redactSecretText,
  resolveEffectiveProfile,
  sanitizeDshRequestConfig,
  sanitizeInputBaseUrl,
} from '../index.js'
import {
  applyCompatToDshSettings,
  captureEndpointSnapshot,
  rollbackEndpointConfig,
} from '../src/dsh/settings-sync.js'

function startMockGateway(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body = {}
        try { body = raw ? JSON.parse(raw) : {} } catch {}
        handler(req, res, body)
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise(r => server.close(() => r())),
      })
    })
  })
}

function createMockDshCtx(piAiProviders) {
  const handlers = new Map()
  const routes = []
  const mutatedCalls = []
  let activeMutates = 0
  let maxConcurrentMutates = 0

  const setByPath = (root, path, value) => {
    let cur = root
    for (let i = 0; i < path.length - 1; i++) {
      const seg = path[i]
      if (cur[seg] === undefined || typeof cur[seg] !== 'object') cur[seg] = {}
      cur = cur[seg]
    }
    cur[path[path.length - 1]] = value
  }

  const unsetByPath = (root, path) => {
    let cur = root
    for (let i = 0; i < path.length - 1; i++) {
      cur = cur?.[path[i]]
      if (!cur || typeof cur !== 'object') return
    }
    delete cur[path[path.length - 1]]
  }

  const settingsService = {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers: piAiProviders } }],
    mutate: async (ns, ops) => {
      activeMutates += 1
      if (activeMutates > maxConcurrentMutates) maxConcurrentMutates = activeMutates
      await new Promise(r => setTimeout(r, 10))
      mutatedCalls.push({ ns, ops })
      for (const op of ops) {
        if (op.op === 'set') setByPath({ providers: piAiProviders }, op.path, op.value)
        else if (op.op === 'unset') unsetByPath({ providers: piAiProviders }, op.path)
      }
      activeMutates -= 1
    },
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(service) {
      if (service === 'settings') return settingsService
      if (service === 'credentials') {
        return { resolve: async () => ({ value: 'sk-super-secret-value-999999' }) }
      }
      if (service === 'llm') {
        return { listProviders: () => [], listModels: async () => [] }
      }
      return undefined
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          effect: (fn) => fn(),
          webServer: { register: (route) => { routes.push(route); return () => {} } },
        })
      }
    },
    effect() { return () => {} },
    on(event, fn) {
      const list = handlers.get(event) ?? []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
  }

  return { ctx, handlers, routes, mutatedCalls, getMaxConcurrentMutates: () => maxConcurrentMutates }
}

test('L1-L4 tiered prober detects explicit 400s, silent usage swallow, 429 backoff, generous L3/L4 budgets, and synthesizes compat', async () => {
  let rateLimitedOnce = false
  let minToolBudgetSeen = Infinity
  let l4BudgetSeen = 0
  const gw = await startMockGateway((_req, res, body) => {
    if (!rateLimitedOnce) {
      rateLimitedOnce = true
      res.writeHead(429, { 'retry-after': '0', 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'rate limit' } }))
      return
    }
    if ('store' in body) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: store' } }))
      return
    }
    if ('max_completion_tokens' in body) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Extra inputs are not permitted: max_completion_tokens' } }))
      return
    }
    if (Array.isArray(body.messages) && body.messages.some(m => m.role === 'developer')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid role: developer is not supported' } }))
      return
    }
    if (Array.isArray(body.tools) && body.tools.some(t => t.function?.strict === true)) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'tools[0].function.strict is not supported' } }))
      return
    }
    if ('parallel_tool_calls' in body) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unsupported parameter: parallel_tool_calls' } }))
      return
    }
    if (Array.isArray(body.tools)) {
      minToolBudgetSeen = Math.min(minToolBudgetSeen, Number(body.max_tokens ?? 0))
    }
    if (body.reasoning_effort) {
      l4BudgetSeen = Number(body.max_tokens ?? 0)
    }
    if (body.reasoning_effort && Array.isArray(body.messages)) {
      const badAsst = body.messages.find(m => m.role === 'assistant' && m.tool_calls && m.reasoning_content === undefined)
      if (badAsst) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Missing `reasoning_content` field in the assistant message' } }))
        return
      }
    }

    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (body.reasoning_effort) {
        res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { reasoning_content: '17*19=323' } }] })}\n\n`)
      }
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'OK' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    if (Array.isArray(body.tools) && !body.messages.some(m => m.role === 'tool')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'tc1',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo_probe', arguments: '{"text":"ok"}' } }],
          },
          finish_reason: 'tool_calls',
        }],
      }))
      return
    }

    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'ok1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }))
  })

  try {
    const profile = await probeEndpoint({
      baseURL: gw.url,
      api: 'openai-completions',
      apiKey: 'sk-test-secret-123456',
      modelId: 'deepseek-v4-flash',
      minDelayMs: 0,
      maxTier: 4,
    })

    assert.equal(profile.status, 'degraded')
    assert.ok(minToolBudgetSeen >= 128, `L3 tool probes must use >=128 tokens, got ${minToolBudgetSeen}`)
    assert.ok(l4BudgetSeen >= 192, `L4 reasoning probe must use >=192 tokens, got ${l4BudgetSeen}`)
    assert.equal(profile.probes['l1.nonStream'].status, 'pass')
    assert.equal(profile.probes['l1.stream'].status, 'pass')
    assert.equal(profile.probes['l1.streamUsage'].status, 'warn')
    assert.equal(profile.probes['l1.finishReason'].status, 'warn')
    assert.equal(profile.probes['l2.store'].status, 'fail')
    assert.equal(profile.probes['l2.developerRole'].status, 'fail')
    assert.equal(profile.probes['l2.visionInput'].status, 'pass')
    assert.equal(profile.probes['l3.singleToolCall'].status, 'pass')
    assert.equal(profile.probes['l3.strictSchema'].status, 'fail')
    assert.equal(profile.probes['l3.parallelToolCalls'].status, 'fail')
    assert.equal(profile.probes['l4.reasoning'].status, 'pass')
    assert.equal(profile.probes['l4.reasoning'].details.requiresReasoningContentOnAssistantMessages, true)
    assert.equal(profile.compat.supportsStore, false)
    assert.equal(profile.compat.supportsDeveloperRole, false)
    assert.equal(profile.compat.maxTokensField, 'max_tokens')
    assert.equal(profile.compat.supportsStrictMode, false)
    assert.equal(profile.compat.supportsFinishReason, false)
    assert.equal(profile.compat.requiresReasoningContentOnAssistantMessages, true)
    assert.equal(profile.overrides.supportsImageInput, true)
    assert.equal(profile.overrides.disableParallelToolCalls, true)
  } finally {
    await gw.close()
  }
})

test('Pre-flight correction normalizes pasted baseURL, appends /v1 on 404, suggests fallback protocol, and fuzzy-matches models', async () => {
  assert.equal(sanitizeInputBaseUrl('https://gw.example/v1/chat/completions/'), 'https://gw.example/v1')
  assert.equal(sanitizeInputBaseUrl('https://gw.example/messages'), 'https://gw.example')

  // Case A: gateway mounts OpenAI routes at /v1 while caller omitted /v1, and rejects Responses API with 404
  const gw = await startMockGateway((req, res, body) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }, { id: 'qwen-plus' }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      if (body.model === 'deepseek-chta') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'model_not_found: deepseek-chta does not exist' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Not Found' } }))
  })

  try {
    // 1. Pasted /chat/completions suffix without /v1 -> strips suffix, hits 404, auto-appends /v1 and succeeds!
    const profV1 = await probeEndpoint({
      baseURL: `${gw.origin}/chat/completions`,
      api: 'openai-completions',
      modelId: 'deepseek-chat',
      minDelayMs: 0,
      maxTier: 1,
    })
    assert.equal(profV1.probes['l1.nonStream'].status, 'pass')
    assert.equal(profV1.suggestions.normalizedBaseURL, `${gw.origin}/v1`)

    // 2. Wrong protocol openai-responses -> 404 -> probes fallback openai-completions and suggests switch
    const profProto = await probeEndpoint({
      baseURL: gw.url,
      api: 'openai-responses',
      modelId: 'deepseek-chat',
      minDelayMs: 0,
      maxTier: 1,
    })
    assert.equal(profProto.probes['l1.nonStream'].status, 'fail')
    assert.equal(profProto.suggestions.recommendedApi, 'openai-completions')

    // 3. Typo Model ID -> 404 -> fetches /v1/models and suggests similar models
    const profModel = await probeEndpoint({
      baseURL: gw.url,
      api: 'openai-completions',
      modelId: 'deepseek-chta',
      minDelayMs: 0,
      maxTier: 1,
    })
    assert.equal(profModel.suggestions.similarModels[0], 'deepseek-chat')

    // 4. Direct /v1/models helper
    const listRes = await fetchAvailableModels({ baseURL: gw.origin, api: 'openai-completions' })
    assert.equal(listRes.ok, true)
    assert.deepEqual(listRes.models, ['deepseek-chat', 'deepseek-reasoner', 'qwen-plus'])
    assert.deepEqual(findSimilarModels('deepseek-chta', listRes.models), ['deepseek-chat', 'deepseek-reasoner', 'qwen-plus'])
  } finally {
    await gw.close()
  }
})

test('Sampling parameters test non-default temperature=0.7 & top_p=0.9 with explicit mutual exclusion policy', async () => {
  // Gateway A: rejects temperature + top_p together, keeps temperature
  const gwBothReject = await startMockGateway((_req, res, body) => {
    if (body.temperature !== undefined && body.top_p !== undefined) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Cannot specify both temperature and top_p' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }))
  })

  // Gateway B: reasoning-like model that rejects non-default temperature=0.7 but accepts top_p=0.9
  const gwTempReject = await startMockGateway((_req, res, body) => {
    if (body.temperature !== undefined) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'temperature must be 1 for this model' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }))
  })

  try {
    const pA = await probeEndpoint({ baseURL: gwBothReject.url, api: 'openai-completions', modelId: 'm-a', minDelayMs: 0, maxTier: 2 })
    assert.equal(pA.probes['l2.temperature'].status, 'pass')
    assert.equal(pA.probes['l2.topPMutualExclusion'].status, 'fail')
    assert.equal(pA.overrides.dropTemperature, false)
    assert.equal(pA.overrides.dropTopP, true)

    const pB = await probeEndpoint({ baseURL: gwTempReject.url, api: 'openai-completions', modelId: 'm-b', minDelayMs: 0, maxTier: 2 })
    assert.equal(pB.probes['l2.temperature'].status, 'fail')
    assert.equal(pB.probes['l2.topPMutualExclusion'].details.topPOnlyPass, true)
    assert.equal(pB.overrides.dropTemperature, true)
    assert.equal(pB.overrides.dropTopP, false)
  } finally {
    await gwBothReject.close()
    await gwTempReject.close()
  }
})

test('Developer role probe runs system-control comparison and recognizes enum role errors', async () => {
  // Gateway ignores verbatim instruction for BOTH developer and system -> should NOT falsely flag role failure
  const gwBothIgnore = await startMockGateway((_req, res, _body) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' }] }))
  })
  // Gateway obeys system role but ignores developer role -> confirms silent swallow!
  const gwDevSwallowed = await startMockGateway((_req, res, body) => {
    const hasSys = Array.isArray(body.messages) && body.messages.some(m => m.role === 'system')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: hasSys ? 'PINEAPPLE' : 'Sure, how can I help?' }, finish_reason: 'stop' }],
    }))
  })

  try {
    const pBoth = await probeEndpoint({ baseURL: gwBothIgnore.url, api: 'openai-completions', modelId: 'weak-m', minDelayMs: 0, maxTier: 2 })
    assert.equal(pBoth.probes['l2.developerRole'].status, 'pass')
    assert.equal(pBoth.overrides.replaceDeveloperRole, false)

    const pSwallow = await probeEndpoint({ baseURL: gwDevSwallowed.url, api: 'openai-completions', modelId: 'swallow-m', minDelayMs: 0, maxTier: 2 })
    assert.equal(pSwallow.probes['l2.developerRole'].status, 'warn')
    assert.equal(pSwallow.compat.supportsDeveloperRole, false)
    assert.equal(pSwallow.overrides.replaceDeveloperRole, true)

    // Enum-style role rejection that does NOT literally mention "developer"
    const enumMatch = matchErrorRule({
      api: 'openai-completions',
      status: 400,
      message: "messages.0.role: Input should be 'system', 'assistant', 'user' or 'tool'",
    })
    assert.equal(enumMatch?.ruleId, 'reject-developer-role')
    assert.equal(enumMatch?.compat?.supportsDeveloperRole, false)
  } finally {
    await gwBothIgnore.close()
    await gwDevSwallowed.close()
  }
})

test('Bidirectional reasoning_content compatibility and agent/request nested sanitization', async () => {
  // Gateway rejects reasoning_content in assistant replay
  const gw = await startMockGateway((_req, res, body) => {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'step' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 10 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (Array.isArray(body.messages) && body.messages.some(m => m.reasoning_content !== undefined)) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Extra inputs are not permitted: reasoning_content' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'OK', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo_probe', arguments: '{}' } }] },
        finish_reason: 'stop',
      }],
    }))
  })

  try {
    const prof = await probeEndpoint({ baseURL: gw.url, api: 'openai-completions', modelId: 'strict-ds', minDelayMs: 0, maxTier: 4 })
    assert.equal(prof.probes['l4.reasoning'].details.rejectsReasoningContent, true)
    assert.equal(prof.compat.requiresReasoningContentOnAssistantMessages, false)
    assert.equal(prof.overrides.stripReasoningContent, true)

    // Verify sanitizeDshRequestConfig strips disallowed params + nested cache_control + tool.strict + reasoning_content
    const cleaned = sanitizeDshRequestConfig({
      provider: 'gw',
      model: 'm1',
      temperature: 0.7,
      top_p: 0.9,
      maxTokens: 64000,
      parallel_tool_calls: true,
      tool_choice: 'auto',
      cacheRetention: 'long',
      tools: [{ name: 't1', strict: true, function: { name: 't1', strict: true }, cache_control: { type: 'ephemeral' } }],
      messages: [
        { role: 'developer', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }] },
        { role: 'assistant', content: null, reasoning_content: 'bad' },
      ],
    }, {
      compat: { supportsLongCacheRetention: false, supportsStrictMode: false },
      overrides: {
        clampMaxTokens: 8192,
        dropTemperature: true,
        dropTopP: true,
        disableParallelToolCalls: true,
        disableToolChoice: true,
        disableStrictTools: true,
        stripCacheControl: true,
        replaceDeveloperRole: true,
        stripReasoningContent: true,
        stripParams: ['temperature', 'top_p'],
      },
    })

    assert.equal(cleaned.maxTokens, 8192)
    assert.equal('temperature' in cleaned, false)
    assert.equal('top_p' in cleaned, false)
    assert.equal('parallel_tool_calls' in cleaned, false)
    assert.equal('tool_choice' in cleaned, false)
    assert.equal('cacheRetention' in cleaned, false)
    assert.equal('strict' in cleaned.tools[0], false)
    assert.equal('strict' in cleaned.tools[0].function, false)
    assert.equal('cache_control' in cleaned.tools[0], false)
    assert.equal(cleaned.messages[0].role, 'system')
    assert.equal('cache_control' in cleaned.messages[0].content[0], false)
    assert.equal('reasoning_content' in cleaned.messages[1], false)
  } finally {
    await gw.close()
  }
})

test('DSH plugin learns contextWindow passively (no compaction-loop retry), assimilates implicit maxTokens, syncs vision input, and guards 413', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ma-dsh-v2-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir

  const piAiProviders = {
    'custom-gw': {
      displayName: 'Custom Gateway',
      api: 'openai-completions',
      baseURL: 'https://gw.local/v1',
      apiKeyEnv: 'GW_API_KEY',
      models: [{
        id: 'deepseek-v4-flash',
        name: 'DS V4',
        contextWindow: 128000,
        maxTokens: 32000,
        input: ['text', 'image'],
        compat: {},
      }],
    },
  }
  const { ctx, handlers, routes, mutatedCalls, getMaxConcurrentMutates } = createMockDshCtx(piAiProviders)

  try {
    apply(ctx, { enabled: true, autoHeal: true, autoApplyToDsh: true, implicitTruncateHits: 3, minSafeMaxTokens: 2048 })
    assert.ok(routes.some(r => r.path === '/api/model-adapter'))

    const errHandler = handlers.get('agent/request-error')[0]
    const streamHandler = handlers.get('llm/stream')[0]
    const reqHandler = handlers.get('agent/request')[0]

    // 1. 413 Payload Too Large must NEVER reduce maxTokens or trigger retry
    const res413 = await errHandler({
      agent: { session: { id: 's1', requestHeader: () => ({ config: { model: 'deepseek-v4-flash' } }) } },
      turn: 1,
      step: 1,
      provider: 'custom-gw',
      failure: { code: 'INVALID_REQUEST', status: 413, message: '413 Payload Too Large: max_tokens 4096' },
      signal: new AbortController().signal,
    }, async () => 'TERMINAL')
    assert.equal(res413, 'TERMINAL')
    assert.equal(piAiProviders['custom-gw'].models[0].maxTokens, 32000)

    // 2. Context overflow error learns true contextWindow=32768, updates llm-pi-ai, and DOES NOT return { kind: 'retry' }
    const resCtx = await errHandler({
      agent: { session: { id: 's1', requestHeader: () => ({ config: { model: 'deepseek-v4-flash' } }) } },
      turn: 1,
      step: 2,
      provider: 'custom-gw',
      failure: {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        status: 400,
        message: 'maximum context length is 32768 tokens, however you requested 45000 tokens',
      },
      signal: new AbortController().signal,
    }, async () => 'NO_RETRY_WITHOUT_COMPACTION')
    assert.equal(resCtx, 'NO_RETRY_WITHOUT_COMPACTION')
    assert.equal(piAiProviders['custom-gw'].models[0].contextWindow, 32768)

    // 3. Reject image input syncs input: ['text']
    const resImg = await errHandler({
      agent: { session: { id: 's1', requestHeader: () => ({ config: { model: 'deepseek-v4-flash' } }) } },
      turn: 1,
      step: 3,
      provider: 'custom-gw',
      failure: { code: 'INVALID_REQUEST', status: 400, message: 'image_url is not supported by this model' },
      signal: new AbortController().signal,
    }, async () => undefined)
    assert.deepEqual(resImg, { kind: 'retry' })
    assert.deepEqual(piAiProviders['custom-gw'].models[0].input, ['text'])

    // 4. Implicit maxTokens silent truncation in llm/stream after 3 consistent low length stops
    for (const outTok of [4090, 4096, 4092]) {
      const iter = streamHandler(
        { provider: 'custom-gw', model: 'deepseek-v4-flash', maxTokens: 32000 },
        async function* () {
          yield { type: 'text-delta', index: 0, text: 'chunk' }
          yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: outTok, totalTokens: 1000 + outTok } }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        },
      )
      for await (const _chunk of iter) { /* consume */ }
    }
    assert.equal(piAiProviders['custom-gw'].models[0].maxTokens, 4092)

    // 5. agent/request clamps proposed maxTokens to assimilated cap
    const nextCfg = await reqHandler({}, async () => Object.freeze({
      provider: 'custom-gw',
      model: 'deepseek-v4-flash',
      maxTokens: 16000,
    }))
    assert.equal(nextCfg.maxTokens, 4092)

    // 6. Concurrent applyCompatToDshSettings mutations are strictly serialized
    await Promise.all([
      applyCompatToDshSettings(ctx, { providerId: 'custom-gw', modelId: 'deepseek-v4-flash', compat: { supportsStore: false } }),
      applyCompatToDshSettings(ctx, { providerId: 'custom-gw', modelId: 'deepseek-v4-flash', compat: { supportsStrictMode: false } }),
      applyCompatToDshSettings(ctx, { providerId: 'custom-gw', modelId: 'deepseek-v4-flash', compat: { supportsFinishReason: false } }),
    ])
    assert.equal(getMaxConcurrentMutates(), 1)
    assert.equal(piAiProviders['custom-gw'].models[0].compat.supportsStore, false)
    assert.equal(piAiProviders['custom-gw'].models[0].compat.supportsStrictMode, false)
    assert.equal(piAiProviders['custom-gw'].models[0].compat.supportsFinishReason, false)
    assert.ok(mutatedCalls.length >= 4)
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HTTP 200 disguised SSE errors (split chunks) are caught cleanly in prober & llm/stream', async () => {
  const gw = await startMockGateway((_req, res, body) => {
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Split across chunks with CRLF
      res.write('data: {"error":{"code":400,"message":"Unrecognized request')
      res.write(' argument supplied: stream_options"}}\r\n\r\n')
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] }))
  })

  try {
    const prof = await probeEndpoint({
      baseURL: gw.url,
      api: 'openai-completions',
      modelId: 'm-disguised',
      minDelayMs: 0,
      maxTier: 1,
    })
    assert.equal(prof.probes['l1.stream'].status, 'fail')
    assert.match(prof.probes['l1.stream'].summary, /stream_options/)
  } finally {
    await gw.close()
  }
})

test('error-rules contextWindow patterns match OpenAI, Anthropic, and generic formats safely', () => {
  const oai = matchErrorRule({ api: 'openai-completions', status: 400, message: 'This model maximum context length is 16384 tokens.' })
  assert.equal(oai?.overrides?.contextWindow, 16384)
  assert.equal(oai?.noRetry, true)

  const ant = matchErrorRule({ api: 'anthropic-messages', status: 400, message: 'prompt is too long: 205000 tokens > 200000 maximum' })
  assert.equal(ant?.overrides?.contextWindow, 200000)

  const gen = matchErrorRule({ api: 'openai-completions', status: 400, message: 'Input exceeds max_seq_len (8192)' })
  assert.equal(gen?.overrides?.contextWindow, 8192)

  // Safety bound rejects absurdly small window numbers (<4096) and 413 body size errors
  assert.equal(matchErrorRule({ api: 'openai-completions', status: 400, message: 'maximum context length is 512 tokens' }), null)
  assert.equal(classifyNonParamError({ status: 413, message: '413 Request Entity Too Large' })?.kind, 'payload-too-large')

  const custom = compileCustomRules([{ id: 'c1', patterns: ['unknown field.*min_p'], overrides: { stripParams: ['min_p'] } }])
  assert.equal(matchErrorRule({ api: 'openai-completions', status: 400, message: 'unknown field min_p' }, custom)?.ruleId, 'c1')
  assert.deepEqual(filterCompatForProtocol('openai-responses', { supportsDeveloperRole: false, supportsStore: false }), { supportsDeveloperRole: false })
  assert.equal(redactSecretText('Bearer secret_token_123456'), 'Bearer [REDACTED]')
})

test('client.js registers cleanly in DSH __ModuleLoader__ sandbox without legacy proxy artifacts', () => {
  const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.doesNotMatch(code, /\/proxy\/toggle/)
  assert.match(code, /l2\.visionInput/)
  assert.match(code, /labFetchModels/)

  let loaded = null
  const sandbox = {
    window: { __ModuleLoader__: { load(spec) { loaded = spec } } },
    document: { documentElement: { lang: 'zh-CN' } },
  }
  vm.runInNewContext(code, sandbox)
  assert.equal(loaded.id, 'dsh-api-autofix')
  const mod = loaded.factory((id) => {
    if (id === 'react') {
      return {
        createElement: () => null,
        Fragment: Symbol('Fragment'),
        useState: (x) => [x, () => {}],
        useEffect: () => {},
        useCallback: (fn) => fn,
        useMemo: (fn) => fn(),
      }
    }
    throw new Error(`Unexpected require: ${id}`)
  })
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual([...mod.inject], ['slots', 'locale'])
})

test('L1-L3 probing works for openai-responses and anthropic-messages (including vision input)', async () => {
  const gw = await startMockGateway((req, res, body) => {
    if (req.url.endsWith('/responses')) {
      if (Array.isArray(body.input) && body.input.some(m => m.role === 'developer')) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'developer role unsupported' } }))
        return
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 4, output_tokens: 2 } } })}\n\n`)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'resp_1', output_text: 'OK' }))
      return
    }
    if (req.url.endsWith('/messages')) {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'message_stop', usage: { input_tokens: 4, output_tokens: 2 } })}\n\n`)
        res.end()
        return
      }
      if (Array.isArray(body.messages) && body.messages.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'image'))) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'image input is not supported on this gateway' } }))
        return
      }
      if (Array.isArray(body.tools) && body.tools.some(t => t.strict === true)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'strict not supported' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'msg_1', content: [{ type: 'text', text: 'OK' }] }))
      return
    }
    res.writeHead(404)
    res.end()
  })

  try {
    const respProf = await probeEndpoint({
      baseURL: gw.url,
      api: 'openai-responses',
      apiKey: 'sk-resp',
      modelId: 'gpt-6.1-sol',
      minDelayMs: 0,
      maxTier: 3,
    })
    assert.equal(respProf.compat.supportsDeveloperRole, false)
    assert.equal(respProf.probes['l2.visionInput'].status, 'pass')

    const anthProf = await probeEndpoint({
      baseURL: gw.url,
      api: 'anthropic-messages',
      apiKey: 'sk-anth',
      modelId: 'claude-test',
      minDelayMs: 0,
      maxTier: 3,
    })
    assert.equal(anthProf.compat.supportsStrictTools, false)
    assert.equal(anthProf.probes['l2.visionInput'].status, 'fail')
    assert.equal(anthProf.overrides.supportsImageInput, false)
  } finally {
    await gw.close()
  }
})

test('Reasoning models widen token budget and recognize reasoning_content-only outputs', async () => {
  const observedBudgets = []
  const gw = await startMockGateway((_req, res, body) => {
    const budget = body.max_tokens ?? body.max_completion_tokens ?? 0
    observedBudgets.push(budget)
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'thinking...' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 20, total_tokens: 25 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (Array.isArray(body.tools)) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{
          index: 0,
          message: { role: 'assistant', content: null, reasoning_content: 'calling tool', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'echo_probe', arguments: '{"text":"ok"}' } }] },
          finish_reason: 'tool_calls',
        }],
      }))
      return
    }
    const isDev = Array.isArray(body.messages) && body.messages.some(m => m.role === 'developer')
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: isDev ? 'PINEAPPLE' : '', reasoning_content: 'thought only' }, finish_reason: 'stop' }],
    }))
  })

  try {
    const profile = await probeEndpoint({
      baseURL: gw.url,
      api: 'openai-completions',
      apiKey: 'sk-r1-test',
      modelId: 'deepseek-r1',
      minDelayMs: 0,
      maxTier: 3,
    })
    assert.ok(observedBudgets.every(b => b >= 128), `Expected reasoning budgets >= 128, got ${observedBudgets.join(',')}`)
    assert.equal(profile.probes['l1.nonStream'].status, 'pass')
    assert.equal(profile.probes['l1.stream'].status, 'pass')
    assert.equal(profile.probes['l2.developerRole'].status, 'pass')
    assert.equal(profile.probes['l3.singleToolCall'].status, 'pass')
  } finally {
    await gw.close()
  }
})

test('Cooldown expires cleanly, store lock serializes writes, and Config ~standard validates pure native settings', async () => {
  const fp = endpointFingerprint({ baseURL: 'https://gw.example/v1', modelId: 'm1', api: 'openai-completions' })
  const profile = { fingerprint: fp.id, api: 'openai-completions', compat: {}, overrides: { stripParams: [] } }
  const outcome1 = applyRemediationToProfile(profile, {
    ruleId: 'reject-parallel-tool-calls',
    overrides: { disableParallelToolCalls: true },
    description: 'temp strip parallel_tool_calls',
  }, { persistThreshold: 2, cooldownMs: 50 })
  assert.equal(outcome1.temporary, true)
  assert.equal(resolveEffectiveProfile(profile).overrides.disableParallelToolCalls, true)

  const future = Date.now() + 1500
  assert.equal(resolveEffectiveProfile(profile, future).overrides.disableParallelToolCalls, undefined)

  const dir = mkdtempSync(join(tmpdir(), 'ma-lock-'))
  try {
    const store = new AdapterStore(dir)
    await Promise.all([1, 2, 3, 4, 5].map(i => store.withLock(async () => {
      await new Promise(r => setTimeout(r, 5))
      store.recordEvent({ kind: 'concurrent-test', seq: i })
    })))
    assert.equal(store.listEvents().length, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  assert.equal(Config['~standard'].version, 1)
  const cfg = Config['~standard'].validate({ enabled: true, implicitTruncateHits: 2, minSafeMaxTokens: 4096 })
  assert.equal(cfg.value.enabled, true)
  assert.equal(cfg.value.implicitTruncateHits, 2)
  assert.equal(cfg.value.minSafeMaxTokens, 4096)
  assert.equal('proxyPort' in cfg.value, false)
})

test('captureEndpointSnapshot + rollbackEndpointConfig cleanly restore pre-adapter settings & stripCacheControl disables cacheRetention', async () => {
  const piAiProviders = {
    gw1: {
      api: 'openai-completions',
      baseURL: 'https://gw.local/v1',
      cacheRetention: 'short',
      models: [{
        id: 'm1',
        name: 'Model 1',
        contextWindow: 128000,
        maxTokens: 16384,
        input: ['text', 'image'],
        compat: { cacheControlFormat: 'anthropic' },
      }],
    },
  }
  const { ctx } = createMockDshCtx(piAiProviders)

  const snap = captureEndpointSnapshot(ctx, { providerId: 'gw1', modelId: 'm1' })
  assert.equal(snap.contextWindow, 128000)
  assert.equal(snap.maxTokens, 16384)
  assert.equal(snap.cacheRetention, 'short')
  assert.deepEqual(snap.input, ['text', 'image'])
  assert.equal(snap.compat.cacheControlFormat, 'anthropic')

  // Apply destructive mutations (strip cacheControl, shrink limits, disable image, set store=false)
  const res = await applyCompatToDshSettings(ctx, {
    providerId: 'gw1',
    modelId: 'm1',
    compat: { supportsStore: false, supportsStrictMode: false },
    clampMaxTokens: 4096,
    contextWindow: 32768,
    supportsImageInput: false,
    stripCacheControl: true,
  })
  assert.equal(res.applied, true)
  assert.equal(piAiProviders.gw1.cacheRetention, 'none')
  assert.equal('cacheControlFormat' in piAiProviders.gw1.models[0].compat, false)
  assert.equal(piAiProviders.gw1.models[0].compat.supportsStore, false)
  assert.equal(piAiProviders.gw1.models[0].maxTokens, 4096)
  assert.equal(piAiProviders.gw1.models[0].contextWindow, 32768)
  assert.deepEqual(piAiProviders.gw1.models[0].input, ['text'])

  // Rollback must restore every field to pre-adapter state
  const rb = await rollbackEndpointConfig(ctx, { providerId: 'gw1', modelId: 'm1', snapshot: snap })
  assert.equal(rb.reverted, true)
  assert.equal(piAiProviders.gw1.cacheRetention, 'short')
  assert.equal(piAiProviders.gw1.models[0].compat.cacheControlFormat, 'anthropic')
  assert.equal('supportsStore' in piAiProviders.gw1.models[0].compat, false)
  assert.equal(piAiProviders.gw1.models[0].maxTokens, 16384)
  assert.equal(piAiProviders.gw1.models[0].contextWindow, 128000)
  assert.deepEqual(piAiProviders.gw1.models[0].input, ['text', 'image'])
})
