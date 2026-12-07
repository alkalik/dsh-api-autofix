import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

import {
  AdaptiveProxyServer,
  AdapterStore,
  apply,
  applyRemediationToProfile,
  compileCustomRules,
  Config,
  createOpenAiSseNormalizer,
  endpointFingerprint,
  filterCompatForProtocol,
  matchErrorRule,
  probeEndpoint,
  redactSecretText,
  resolveEffectiveProfile,
  sanitizeRequestPayload,
} from '../index.js'
import { validateDynamicUpstreamUrl } from '../src/proxy/server.js'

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
        url: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise(r => server.close(() => r())),
      })
    })
  })
}

test('L1-L4 tiered prober detects explicit 400s, silent usage swallow, 429 backoff, and synthesizes compat', async () => {
  let rateLimitedOnce = false
  const gw = await startMockGateway((req, res, body) => {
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
    // Check assistant replay requiring reasoning_content when reasoning_effort is set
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
      // Intentionally omit usage (silent swallow) and omit finish_reason
      if (body.reasoning_effort) {
        res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { reasoning_content: '17*19=323' } }] })}\n\n`)
      }
      res.write(`data: ${JSON.stringify({ id: 'c1', choices: [{ index: 0, delta: { content: 'OK' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    // Tool call responses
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
    assert.equal(profile.probes['l1.nonStream'].status, 'pass')
    assert.equal(profile.probes['l1.stream'].status, 'pass')
    assert.equal(profile.probes['l1.streamUsage'].status, 'warn') // silent swallow
    assert.equal(profile.probes['l1.finishReason'].status, 'warn')
    assert.equal(profile.probes['l2.store'].status, 'fail')
    assert.equal(profile.probes['l2.developerRole'].status, 'fail')
    assert.equal(profile.probes['l2.maxTokensField'].details.preferredField, 'max_tokens')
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
    assert.equal(profile.overrides.disableParallelToolCalls, true)
  } finally {
    await gw.close()
  }
})

test('Error rule engine & payload sanitizer handle max_tokens ceilings, strict, and custom rules', () => {
  const rMax = matchErrorRule({ api: 'openai-completions', status: 400, message: 'Range of max_tokens should be [1, 8192]' })
  assert.equal(rMax?.ruleId, 'max-tokens-ceiling')
  assert.equal(rMax?.overrides?.clampMaxTokens, 8192)

  // Auth / 429 must never match parameter rules
  assert.equal(matchErrorRule({ api: 'openai-completions', status: 429, message: 'store exceeded' }), null)

  const custom = compileCustomRules([{
    id: 'custom-vllm-stop',
    patterns: ['unknown field.*min_p'],
    overrides: { stripParams: ['min_p'] },
    description: 'Strip min_p',
  }])
  const rCustom = matchErrorRule({ api: 'openai-completions', status: 400, message: 'unknown field min_p' }, custom)
  assert.equal(rCustom?.ruleId, 'custom-vllm-stop')

  const fp = endpointFingerprint({ baseURL: 'https://gw.example/v1/', modelId: 'm1', api: 'openai-completions' })
  const profile = { fingerprint: fp.id, api: 'openai-completions', compat: {}, overrides: { stripParams: [] } }
  applyRemediationToProfile(profile, rMax)
  applyRemediationToProfile(profile, { ruleId: 'reject-developer-role', compat: { supportsDeveloperRole: false }, overrides: { replaceDeveloperRole: true }, description: 'dev->sys' })
  applyRemediationToProfile(profile, { ruleId: 'require-reasoning-content-on-assistant', compat: { requiresReasoningContentOnAssistantMessages: true }, overrides: { injectEmptyReasoningContent: true }, description: 'inject reasoning_content' })

  const { body, mutations } = sanitizeRequestPayload({
    model: 'm1',
    max_completion_tokens: 32000,
    store: false,
    messages: [
      { role: 'developer', content: 'System instruction' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } }] },
    ],
  }, {
    ...profile,
    compat: { ...profile.compat, maxTokensField: 'max_tokens', supportsStore: false },
  }, 'openai-completions')

  assert.equal(body.max_tokens, 8192)
  assert.equal('max_completion_tokens' in body, false)
  assert.equal('store' in body, false)
  assert.equal(body.messages[0].role, 'system')
  assert.equal(body.messages[1].reasoning_content, '')
  assert.ok(mutations.includes('clamped:max_tokens=8192'))
})

test('AdaptiveProxyServer heals 400 errors inline and normalizes SSE stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ma-proxy-'))
  let upstreamAttempts = 0
  const gw = await startMockGateway((_req, res, body) => {
    upstreamAttempts += 1
    if ('store' in body) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unrecognized request argument supplied: store' } }))
      return
    }
    if ('stream_options' in body) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unsupported parameter: stream_options' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ id: 'chat-1', model: 'm1', choices: [{ index: 0, delta: { content: 'Healed!' } }] })}\n\n`)
    // Deliberately omit finish_reason and [DONE] to verify normalizer
    res.end()
  })

  const store = new AdapterStore(dir)
  const proxy = new AdaptiveProxyServer({
    store,
    defaultUpstream: { baseURL: gw.url, api: 'openai-completions' },
  })

  try {
    const addr = await proxy.start('127.0.0.1', 0)
    const resp = await fetch(`http://${addr.host}:${addr.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-proxy-test' },
      body: JSON.stringify({
        model: 'm1',
        stream: true,
        store: false,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    assert.equal(resp.status, 200)
    const sseText = await resp.text()
    assert.equal(upstreamAttempts, 3) // 1: fail store -> 2: fail stream_options -> 3: succeed!
    assert.match(sseText, /"content":"Healed!"/)
    assert.match(sseText, /"finish_reason":"stop"/)
    assert.match(sseText, /data: \[DONE\]/)
    assert.equal(proxy.stats.healedRetries, 2)
  } finally {
    await proxy.stop()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SSE normalizer converts choice.usage and preserves tool_calls finish_reason', () => {
  const norm = createOpenAiSseNormalizer()
  const out1 = norm.push('data: {"id":"1","model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t1"}]},"usage":{"prompt_tokens":5}}]}\n\n')
  const out2 = norm.end()
  assert.match(out1, /"usage":\{"prompt_tokens":5\}/)
  assert.match(out2, /"finish_reason":"tool_calls"/)
  assert.match(out2, /data: \[DONE\]/)
})

test('DSH host plugin auto-heals agent/request-error, syncs llm-pi-ai settings, and redacts export', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ma-dsh-'))
  const prevDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir

  const handlers = new Map()
  const routes = []
  const mutatedCalls = []
  const piAiProviders = {
    'custom-gw': {
      displayName: 'Custom Gateway',
      api: 'openai-completions',
      baseURL: 'https://gw.local/v1',
      apiKeyEnv: 'GW_API_KEY',
      models: [{ id: 'deepseek-v4-flash', name: 'DS V4', maxTokens: 32000, compat: {} }],
    },
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(service) {
      if (service === 'settings') {
        return {
          describe: () => [{ ns: 'llm-pi-ai', value: { providers: piAiProviders } }],
          mutate: async (ns, ops) => {
            mutatedCalls.push({ ns, ops })
            for (const op of ops) {
              if (op.op === 'set' && op.path[0] === 'providers' && op.path[2] === 'models' && op.path[4] === 'compat') {
                piAiProviders['custom-gw'].models[0].compat[op.path[5]] = op.value
              }
            }
          },
        }
      }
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

  try {
    apply(ctx, { enabled: true, autoHeal: true, autoApplyToDsh: true })
    assert.ok(routes.some(r => r.path === '/api/model-adapter'))

    const errHandler = handlers.get('agent/request-error')[0]
    const decision = await errHandler({
      agent: { session: { id: 'sess-1', requestHeader: () => ({ config: { model: 'deepseek-v4-flash' } }) } },
      turn: 1,
      step: 1,
      provider: 'custom-gw',
      failure: {
        code: 'INVALID_REQUEST',
        status: 400,
        message: 'Unrecognized request argument supplied: store (sk-leak-check-12345678)',
      },
      signal: new AbortController().signal,
    }, async () => undefined)

    assert.deepEqual(decision, { kind: 'retry' })
    assert.equal(mutatedCalls.length, 1)
    assert.equal(piAiProviders['custom-gw'].models[0].compat.supportsStore, false)

    // Verify filterCompatForProtocol drops invalid keys for openai-responses
    const filtered = filterCompatForProtocol('openai-responses', {
      supportsDeveloperRole: false,
      supportsStore: false,
      thinkingFormat: 'deepseek',
    })
    assert.deepEqual(filtered, { supportsDeveloperRole: false })

    // Verify secret redaction
    assert.equal(redactSecretText('Bearer abcdefgh1234567890'), 'Bearer [REDACTED]')
    const saved = JSON.parse(readFileSync(join(dir, 'model-adapter', 'profiles.json'), 'utf8'))
    const profileValues = Object.values(saved)
    assert.equal(profileValues.length, 1)
    assert.doesNotMatch(JSON.stringify(profileValues[0]), /sk-leak-check-12345678/)
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevDshHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('client.js registers cleanly in DSH __ModuleLoader__ sandbox', () => {
  const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { loaded = spec },
      },
    },
    document: { documentElement: { lang: 'zh-CN' } },
  }
  vm.runInNewContext(code, sandbox)
  assert.equal(loaded.id, 'dsh-model-adapter')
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

test('L1-L3 probing works for openai-responses and anthropic-messages protocols', async () => {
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
    assert.equal(respProf.probes['l1.streamUsage'].status, 'pass')

    const anthProf = await probeEndpoint({
      baseURL: gw.url,
      api: 'anthropic-messages',
      apiKey: 'sk-anth',
      modelId: 'claude-test',
      minDelayMs: 0,
      maxTier: 3,
    })
    assert.equal(anthProf.compat.supportsStrictTools, false)
    assert.equal(anthProf.probes['l1.finishReason'].status, 'pass')
  } finally {
    await gw.close()
  }
})

test('Reasoning models widen token budget and avoid max_tokens=16 starvation', async () => {
  const observedBudgets = []
  const gw = await startMockGateway((_req, res, body) => {
    const budget = body.max_tokens ?? body.max_completion_tokens ?? 0
    observedBudgets.push(budget)
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: 'thinking...', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 20, total_tokens: 25 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    if (budget <= 16) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '', reasoning_content: 'cutoff...' }, finish_reason: 'length' }] }))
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
      choices: [{ index: 0, message: { role: 'assistant', content: isDev ? 'PINEAPPLE' : 'OK', reasoning_content: 'thought' }, finish_reason: 'stop' }],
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
    assert.equal(profile.probes['l2.developerRole'].status, 'pass')
    assert.equal(profile.probes['l3.singleToolCall'].status, 'pass')
  } finally {
    await gw.close()
  }
})

test('Line-buffered SSE normalizer handles arbitrary TCP chunk splits and CRLF', () => {
  const norm = createOpenAiSseNormalizer()
  const raw = 'data: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{"content":"Hi"}}]}\r\n\r\ndata: {"id":"c1","model":"m1","choices":[{"index":0,"delta":{"content":"!"}}]}\r\n\r\n'
  let out = ''
  // Feed 5-char chunks to split JSON across multiple TCP packets
  for (let i = 0; i < raw.length; i += 5) {
    out += norm.push(raw.slice(i, i + 5))
  }
  out += norm.end()
  assert.match(out, /"content":"Hi"/)
  assert.match(out, /"content":"!"/)
  assert.match(out, /"finish_reason":"stop"/)
  assert.match(out, /data: \[DONE\]/)
})

test('Proxy catches HTTP 200 disguised SSE errors, applies cooldown downgrade, and blocks SSRF', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ma-disguised-'))
  let attempts = 0
  const gw = await startMockGateway((_req, res, body) => {
    attempts += 1
    if ('store' in body) {
      // Disguised HTTP 200 SSE error split across chunks!
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"error":{"code":400,"message":"Unrecognized request')
      res.write(' argument supplied: store"}}\r\n\r\n')
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"id":"ok","choices":[{"index":0,"delta":{"content":"Recovered!"}}]}\n\n')
    res.end()
  })

  const store = new AdapterStore(dir, { persistDowngradeAfterHits: 2, cooldownMinutes: 15 })
  const proxy = new AdaptiveProxyServer({
    store,
    allowDynamicUpstream: true,
    allowPrivateUpstream: false,
    defaultUpstream: { baseURL: gw.url, api: 'openai-completions' },
  })

  try {
    const addr = await proxy.start('127.0.0.1', 0)

    // SSRF guard blocks metadata & loopback dynamic targets
    const ssrfRes = await fetch(`http://${addr.host}:${addr.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-target-base-url': 'http://169.254.169.254/latest/meta-data' },
      body: JSON.stringify({ model: 'm1', messages: [] }),
    })
    assert.equal(ssrfRes.status, 403)
    assert.equal(validateDynamicUpstreamUrl('http://127.0.0.1:8080/v1', false).ok, false)

    // Disguised 200 SSE error heals inline and retries transparently
    const resp = await fetch(`http://${addr.host}:${addr.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-test' },
      body: JSON.stringify({ model: 'm1', stream: true, store: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(resp.status, 200)
    const text = await resp.text()
    assert.equal(attempts, 2)
    assert.match(text, /"content":"Recovered!"/)
    assert.match(text, /"finish_reason":"stop"/)

    // Verify hit #1 stayed in temporary cooldown rather than permanently locking compat
    const prof = store.listProfiles()[0]
    assert.equal(prof.compat.supportsStore, undefined)
    assert.equal(prof.tempOverrides.length, 1)
    assert.equal(prof.tempOverrides[0].compat.supportsStore, false)
  } finally {
    await proxy.stop()
    await gw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('413 Payload Too Large is never misattributed, cooldown expires cleanly, and store lock serializes writes', async () => {
  assert.equal(
    matchErrorRule({ api: 'openai-completions', status: 413, message: 'Payload too large: max_tokens 4096 exceeded body limit 1024' }),
    null,
  )
  assert.equal(
    matchErrorRule({ api: 'openai-completions', status: 400, message: 'maximum context length is 8192 tokens, however your messages exceeded it' }),
    null,
  )

  const fp = endpointFingerprint({ baseURL: 'https://gw.example/v1', modelId: 'm1', api: 'openai-completions' })
  const profile = { fingerprint: fp.id, api: 'openai-completions', compat: {}, overrides: { stripParams: [] } }
  const outcome1 = applyRemediationToProfile(profile, {
    ruleId: 'reject-parallel-tool-calls',
    overrides: { disableParallelToolCalls: true },
    description: 'temp strip parallel_tool_calls',
  }, { persistThreshold: 2, cooldownMs: 50 })
  assert.equal(outcome1.temporary, true)
  assert.equal(resolveEffectiveProfile(profile).overrides.disableParallelToolCalls, true)

  // After cooldown expires, temporary override automatically clears
  const future = Date.now() + 1500
  assert.equal(resolveEffectiveProfile(profile, future).overrides.disableParallelToolCalls, undefined)

  // Concurrent serialized store writes keep all mutations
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
})

test('Config exports valid Standard Schema ~standard for Cordis resolveConfig()', () => {
  assert.equal(Config['~standard'].version, 1)
  const res = Config['~standard'].validate({ enabled: true, proxyPort: 19000 })
  assert.equal(res.value.enabled, true)
  assert.equal(res.value.proxyPort, 19000)
  assert.equal(res.value.persistDowngradeAfterHits, 2)
})
