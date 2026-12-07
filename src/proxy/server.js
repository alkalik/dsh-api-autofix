/**
 * Lightweight Local Adaptive Proxy.
 * Features:
 *  - SSRF guard for dynamic upstream URLs (blocks private/loopback/metadata IPs unless explicitly allowed)
 *  - Proactive request payload sanitization using effective Capability Profile (with cooldown TTL)
 *  - Buffers initial SSE frames to catch HTTP 200 disguised errors and retry transparently
 *  - Retries 400/422 (never 413) with error-driven fallback
 *  - Line-buffered SSE normalizer for split JSON chunks & missing finish_reason/[DONE]
 */
import http from 'node:http'
import { isIP } from 'node:net'
import { createEmptyProfile } from '../core/compat-schema.js'
import { applyRemediationToProfile, matchErrorRule, resolveEffectiveProfile } from '../core/error-rules.js'
import { endpointFingerprint, normalizeApiProtocol, redactSecretText, sanitizeUrlForExport } from '../core/fingerprint.js'
import { createOpenAiSseNormalizer, createSseFrameReader, sanitizeRequestPayload } from '../core/sanitizer.js'

function readRawBody(req, maxBytes = 20 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function inferApiFromPath(pathname) {
  if (pathname.endsWith('/responses')) return 'openai-responses'
  if (pathname.endsWith('/messages')) return 'anthropic-messages'
  if (pathname.includes(':generateContent') || pathname.includes(':streamGenerateContent')) {
    return 'google-generative-ai'
  }
  return 'openai-completions'
}

function joinUpstreamUrl(baseURL, subpath, search) {
  const base = String(baseURL).replace(/\/+$/, '')
  let rel = subpath || ''
  if (base.endsWith('/v1') && rel.startsWith('/v1/')) {
    rel = rel.slice(3)
  } else if (base.endsWith('/v1') && rel === '/v1') {
    rel = ''
  }
  return `${base}${rel}${search || ''}`
}

function copyForwardHeaders(reqHeaders, apiKeyOverride) {
  const out = {}
  for (const [k, v] of Object.entries(reqHeaders ?? {})) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (['host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding', 'x-target-base-url'].includes(lower)) {
      continue
    }
    out[k] = Array.isArray(v) ? v.join(', ') : String(v)
  }
  if (apiKeyOverride) {
    if (out['x-api-key'] !== undefined || out['anthropic-version'] !== undefined) {
      out['x-api-key'] = apiKeyOverride
    } else {
      out.authorization = `Bearer ${apiKeyOverride}`
    }
  }
  return out
}

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true
  const ipVer = isIP(h)
  if (ipVer === 4) {
    const [a, b] = h.split('.').map(Number)
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (ipVer === 6) {
    if (h === '::1' || h === '::' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true
    if (h.startsWith('::ffff:')) return isPrivateOrLocalHostname(h.slice(7))
  }
  return false
}

/**
 * Validate dynamic upstream target URLs against SSRF rules.
 */
export function validateDynamicUpstreamUrl(rawUrl, allowPrivate = false) {
  let u
  try {
    u = new URL(String(rawUrl ?? '').trim())
  } catch {
    return { ok: false, reason: 'Invalid X-Target-Base-URL' }
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: `Unsupported protocol "${u.protocol}"` }
  }
  if (!allowPrivate && isPrivateOrLocalHostname(u.hostname)) {
    return { ok: false, reason: `Blocked private/loopback upstream host "${u.hostname}" (SSRF protection)` }
  }
  return { ok: true, url: u.toString().replace(/\/+$/, '') }
}

export class AdaptiveProxyServer {
  constructor(opts) {
    this.store = opts.store
    this.resolveRoute = opts.resolveRoute
    this.defaultUpstream = opts.defaultUpstream
    this.allowDynamicUpstream = Boolean(opts.allowDynamicUpstream ?? false)
    this.allowPrivateUpstream = Boolean(opts.allowPrivateUpstream ?? false)
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
    this.logger = opts.logger ?? console
    this.onProfileHealed = opts.onProfileHealed
    this.server = null
    this.boundAddress = null
    this.stats = {
      requests: 0,
      sanitized: 0,
      healedRetries: 0,
      errors: 0,
    }
  }

  get running() {
    return this.server !== null && this.boundAddress !== null
  }

  url(routeId) {
    if (!this.boundAddress) return null
    const base = `http://${this.boundAddress.host}:${this.boundAddress.port}`
    return routeId ? `${base}/proxy/${encodeURIComponent(routeId)}/v1` : `${base}/v1`
  }

  async start(host = '127.0.0.1', port = 18432) {
    if (this.server) return this.boundAddress
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res)
    })
    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.off('listening', onListen)
        reject(err)
      }
      const onListen = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListen)
      server.listen(port, host)
    })
    const addr = server.address()
    this.server = server
    this.boundAddress = {
      host: typeof addr === 'object' && addr ? (addr.address === '::' ? '127.0.0.1' : addr.address) : host,
      port: typeof addr === 'object' && addr ? addr.port : port,
    }
    return this.boundAddress
  }

  async stop() {
    if (!this.server) return
    const srv = this.server
    this.server = null
    this.boundAddress = null
    await new Promise((resolve) => srv.close(() => resolve()))
  }

  resolveTarget(req, urlObj) {
    const pathname = urlObj.pathname
    const proxyMatch = /^\/proxy\/([^/]+)(\/.*)?$/.exec(pathname)
    if (proxyMatch) {
      const routeId = decodeURIComponent(proxyMatch[1])
      const subpath = proxyMatch[2] || '/v1/chat/completions'
      const route = this.resolveRoute?.(routeId)
      if (route?.baseURL) return { routeId, subpath, ...route }
    }
    const headerTarget = req.headers['x-target-base-url']
    if (typeof headerTarget === 'string' && headerTarget.trim()) {
      if (!this.allowDynamicUpstream) {
        return { blockedError: 'Dynamic X-Target-Base-URL routing is disabled' }
      }
      const checked = validateDynamicUpstreamUrl(headerTarget, this.allowPrivateUpstream)
      if (!checked.ok) {
        return { blockedError: checked.reason }
      }
      return { routeId: undefined, subpath: pathname, baseURL: checked.url }
    }
    if (this.defaultUpstream?.baseURL) {
      return { routeId: undefined, subpath: pathname, ...this.defaultUpstream }
    }
    return null
  }

  async tryApplyRuleAndRecord({ profile, parsedBody, api, errMsg, status, routeId, modelId }) {
    const rule = matchErrorRule({ api, message: String(errMsg), status }, this.store.compiledCustomRules)
    if (!rule) return { healed: false, rule: null }

    const persistThreshold = Number(this.store.settings.persistDowngradeAfterHits ?? 2)
    const cooldownMs = Number(this.store.settings.cooldownMinutes ?? 15) * 60 * 1000
    const resHeal = await this.store.withLock(() => {
      const outcome = applyRemediationToProfile(profile, rule, {
        errorSnippet: redactSecretText(errMsg),
        persistThreshold,
        cooldownMs,
      })
      this.store.saveProfile(profile)
      this.store.recordEvent({
        kind: 'proxy-heal',
        routeId,
        baseURL: sanitizeUrlForExport(profile.baseURL),
        fingerprint: profile.fingerprint,
        modelId,
        api,
        ruleId: rule.ruleId,
        description: rule.description,
        persisted: outcome.persisted,
        temporary: outcome.temporary,
        status,
      })
      return outcome
    })
    if (!resHeal.changed && !resHeal.temporary) return { healed: false, rule }
    this.stats.healedRetries += 1
    this.onProfileHealed?.({ routeId, profile, rule })
    return { healed: true, rule }
  }

  async handleRequest(req, res) {
    try {
      const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && urlObj.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, stats: this.stats, address: this.boundAddress }))
        return
      }
      if (req.method === 'GET' && urlObj.pathname === '/profiles') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ profiles: this.store.listProfiles() }))
        return
      }
      if (req.method === 'GET' && urlObj.pathname === '/events') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ events: this.store.listEvents() }))
        return
      }

      const target = this.resolveTarget(req, urlObj)
      if (!target) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unknown proxy route or missing upstream baseURL' } }))
        return
      }
      if (target.blockedError) {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: target.blockedError } }))
        return
      }

      this.stats.requests += 1
      const upstreamUrl = joinUpstreamUrl(target.baseURL, target.subpath, urlObj.search)
      const api = normalizeApiProtocol(target.api ?? inferApiFromPath(target.subpath))
      const rawBodyText = req.method === 'GET' || req.method === 'HEAD' ? '' : await readRawBody(req)
      const forwardHeaders = {
        ...copyForwardHeaders(req.headers, target.apiKey),
        ...(target.headers ?? {}),
      }

      let parsedBody = null
      if (rawBodyText) {
        try { parsedBody = JSON.parse(rawBodyText) } catch {}
      }

      if (!parsedBody || typeof parsedBody !== 'object') {
        const resp = await this.fetchImpl(upstreamUrl, {
          method: req.method,
          headers: forwardHeaders,
          ...(rawBodyText ? { body: rawBodyText } : {}),
        })
        const outHeaders = Object.fromEntries(resp.headers.entries())
        delete outHeaders['content-encoding']
        delete outHeaders['content-length']
        res.writeHead(resp.status, outHeaders)
        res.end(Buffer.from(await resp.arrayBuffer()))
        return
      }

      const modelId = String(parsedBody.model ?? 'default')
      const fp = endpointFingerprint({ baseURL: target.baseURL, modelId, api })
      let profile = this.store.getProfile(fp.id)
      if (!profile) {
        profile = createEmptyProfile(fp, (this.store.settings.profileTtlHours ?? 24) * 3600 * 1000)
      }

      const maxHeals = Math.max(0, Math.min(5, Number(this.store.settings.maxHealsPerStep ?? 3)))
      const seenRuleIds = new Set()
      let attempt = 0

      while (true) {
        const effectiveProfile = resolveEffectiveProfile(profile)
        const sanitized = sanitizeRequestPayload(parsedBody, effectiveProfile, api)
        if (sanitized.mutations.length > 0) this.stats.sanitized += 1

        const reqHeaders = { ...forwardHeaders, 'content-type': 'application/json' }
        const resp = await this.fetchImpl(upstreamUrl, {
          method: req.method,
          headers: reqHeaders,
          body: JSON.stringify(sanitized.body),
        })

        // Recoverable HTTP 400 / 422 (never 413!)
        if ((resp.status === 400 || resp.status === 422) && this.store.settings.autoHeal !== false && attempt < maxHeals) {
          const errText = await resp.text().catch(() => '')
          let errJson
          try { errJson = JSON.parse(errText) } catch {}
          const errMsg = errJson?.error?.message ?? errJson?.message ?? errText
          const healRes = await this.tryApplyRuleAndRecord({
            profile, parsedBody, api, errMsg, status: resp.status, routeId: target.routeId, modelId,
          })
          if (healRes.healed && healRes.rule && !seenRuleIds.has(healRes.rule.ruleId)) {
            seenRuleIds.add(healRes.rule.ruleId)
            attempt += 1
            continue
          }
          res.writeHead(resp.status, { 'content-type': resp.headers.get('content-type') || 'application/json' })
          res.end(errText)
          this.stats.errors += 1
          return
        }

        const ct = String(resp.headers.get('content-type') ?? '').toLowerCase()
        const outHeaders = Object.fromEntries(resp.headers.entries())
        delete outHeaders['content-encoding']
        delete outHeaders['content-length']
        if (sanitized.mutations.length > 0) {
          outHeaders['x-dsh-adapter-mutations'] = sanitized.mutations.join(',')
        }

        // HTTP 200 SSE: buffer initial frame(s) to catch disguised in-band JSON errors
        if (resp.ok && ct.includes('text/event-stream') && resp.body) {
          const reader = resp.body.getReader()
          const decoder = new TextDecoder()
          const frameReader = createSseFrameReader()
          const normalizer = api === 'openai-completions' ? createOpenAiSseNormalizer() : null

          let headerFlushed = false
          let retriedDisguised = false

          while (true) {
            const { value, done } = await reader.read()
            const textChunk = done ? decoder.decode() : decoder.decode(value, { stream: true })

            if (!headerFlushed) {
              const frames = done
                ? [...(textChunk ? frameReader.push(textChunk) : []), ...frameReader.end()]
                : frameReader.push(textChunk)

              // Check if first frame is an HTTP 200 disguised JSON error
              const errFrame = frames.find(f => f.data?.error || (f.event === 'error' && f.data))
              if (errFrame && this.store.settings.autoHeal !== false && attempt < maxHeals) {
                const errMsg = errFrame.data?.error?.message ?? errFrame.data?.message ?? JSON.stringify(errFrame.data)
                const st = Number(errFrame.data?.error?.code ?? 400)
                const healRes = await this.tryApplyRuleAndRecord({
                  profile,
                  parsedBody,
                  api,
                  errMsg,
                  status: Number.isInteger(st) && st >= 400 && st < 600 ? st : 400,
                  routeId: target.routeId,
                  modelId,
                })
                if (healRes.healed && healRes.rule && !seenRuleIds.has(healRes.rule.ruleId)) {
                  seenRuleIds.add(healRes.rule.ruleId)
                  try { await reader.cancel() } catch {}
                  attempt += 1
                  retriedDisguised = true
                  break
                }
              }

              // Wait until at least one complete frame or EOF before committing headers
              if (frames.length === 0 && !done) continue

              // Check if upstream actually sent raw JSON error instead of SSE frames
              const pending = frameReader.pendingText().trim()
              if (done && frames.length === 0 && pending.startsWith('{')) {
                try {
                  const rawJson = JSON.parse(pending)
                  if (rawJson?.error && this.store.settings.autoHeal !== false && attempt < maxHeals) {
                    const errMsg = rawJson.error.message ?? JSON.stringify(rawJson.error)
                    const healRes = await this.tryApplyRuleAndRecord({
                      profile, parsedBody, api, errMsg, status: 400, routeId: target.routeId, modelId,
                    })
                    if (healRes.healed && healRes.rule && !seenRuleIds.has(healRes.rule.ruleId)) {
                      seenRuleIds.add(healRes.rule.ruleId)
                      attempt += 1
                      retriedDisguised = true
                      break
                    }
                  }
                } catch {}
              }

              headerFlushed = true
              res.writeHead(resp.status, outHeaders)
              for (const f of frames) {
                res.write(normalizer ? normalizer.push(f.raw) : f.raw)
              }
              if (done) {
                if (pending) res.write(normalizer ? normalizer.push(pending) : pending)
                if (normalizer) {
                  const tail = normalizer.end()
                  if (tail) res.write(tail)
                }
                res.end()
                return
              }
              continue
            }

            if (done) {
              if (textChunk) res.write(normalizer ? normalizer.push(textChunk) : textChunk)
              if (normalizer) {
                const tail = normalizer.end()
                if (tail) res.write(tail)
              }
              res.end()
              return
            }

            if (textChunk) {
              res.write(normalizer ? normalizer.push(textChunk) : textChunk)
            }
          }

          if (retriedDisguised) continue
          return
        }

        // Non-SSE HTTP 200 disguised JSON error body
        const buf = Buffer.from(await resp.arrayBuffer())
        if (resp.ok && this.store.settings.autoHeal !== false && attempt < maxHeals) {
          const textBody = buf.toString('utf8').trim()
          if (textBody.startsWith('{')) {
            try {
              const parsed = JSON.parse(textBody)
              if (parsed?.error) {
                const errMsg = parsed.error.message ?? JSON.stringify(parsed.error)
                const healRes = await this.tryApplyRuleAndRecord({
                  profile, parsedBody, api, errMsg, status: 400, routeId: target.routeId, modelId,
                })
                if (healRes.healed && healRes.rule && !seenRuleIds.has(healRes.rule.ruleId)) {
                  seenRuleIds.add(healRes.rule.ruleId)
                  attempt += 1
                  continue
                }
              }
            } catch {}
          }
        }

        res.writeHead(resp.status, outHeaders)
        res.end(buf)
        if (!resp.ok) this.stats.errors += 1
        return
      }
    } catch (error) {
      this.stats.errors += 1
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
      }
      res.end(JSON.stringify({
        error: { message: `Adaptive proxy error: ${redactSecretText(error instanceof Error ? error.message : String(error))}` },
      }))
    }
  }
}
