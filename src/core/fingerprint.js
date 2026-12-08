/**
 * Endpoint fingerprinting, base URL sanitization, and secret redaction utilities.
 * Generates deterministic fingerprints from (baseURL, modelId, api) while
 * ensuring API keys, bearer tokens, and sensitive headers never leak into
 * persisted profiles or exported diagnostic reports.
 */
import { createHash } from 'node:crypto'

export const SUPPORTED_APIS = [
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]

/**
 * Strip accidentally pasted endpoint path suffixes (such as `/chat/completions`,
 * `/responses`, `/messages`, `:generateContent`, `:streamGenerateContent`) and
 * trailing slashes so user-supplied base URLs normalize cleanly before probing.
 * @param {string} rawUrl
 * @returns {string}
 */
export function sanitizeInputBaseUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) return ''
  const stripSuffix = (pathStr) => pathStr
    .replace(/(?::generateContent|:streamGenerateContent)$/i, '')
    .replace(/\/+(?:chat\/completions|completions|responses|messages)\/*$/i, '')
    .replace(/\/+$/, '')

  try {
    const u = new URL(trimmed)
    const pathname = stripSuffix(u.pathname)
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}`
  } catch {
    return stripSuffix(trimmed)
  }
}

/**
 * Normalize a provider base URL for consistent fingerprinting.
 * Cleans pasted endpoint suffixes, strips trailing slashes, and lowercases scheme + host.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
  return sanitizeInputBaseUrl(rawUrl)
}

/**
 * Normalize API protocol identifier.
 * @param {string | undefined} api
 * @returns {'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai'}
 */
export function normalizeApiProtocol(api) {
  const value = String(api ?? 'openai-completions').trim()
  if (SUPPORTED_APIS.includes(value)) return value
  if (value.includes('responses')) return 'openai-responses'
  if (value.includes('anthropic')) return 'anthropic-messages'
  if (value.includes('google') || value.includes('gemini')) return 'google-generative-ai'
  return 'openai-completions'
}

/**
 * Compute stable endpoint fingerprint from (baseURL, modelId, api).
 * @param {{ baseURL?: string; modelId: string; api?: string }} target
 * @returns {{ id: string; key: string; baseURL: string; modelId: string; api: string }}
 */
export function endpointFingerprint({ baseURL, modelId, api }) {
  const normUrl = normalizeBaseUrl(baseURL ?? '')
  const normApi = normalizeApiProtocol(api)
  const normModel = String(modelId ?? '').trim()
  const key = `${normApi}|${normUrl}|${normModel}`
  const id = createHash('sha256').update(key).digest('hex').slice(0, 16)
  return { id, key, baseURL: normUrl, modelId: normModel, api: normApi }
}

const SECRET_TEXT_PATTERNS = [
  /\b(sk-[A-Za-z0-9_-]{8,})\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(x-api-key:\s*)[A-Za-z0-9._~+/=-]{8,}/gi,
  /([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi,
]

/**
 * Redact potential secrets from diagnostic strings before storage or export.
 * @param {unknown} input
 * @returns {string}
 */
export function redactSecretText(input) {
  let text = String(input ?? '')
  for (const pattern of SECRET_TEXT_PATTERNS) {
    text = text.replace(pattern, (_, prefix) => {
      if (prefix && /^(Bearer|x-api-key|[?&])/i.test(prefix)) return `${prefix}[REDACTED]`
      return `${String(prefix).slice(0, 6)}...[REDACTED]`
    })
  }
  return text
}

/**
 * Mask a URL for diagnostic export (preserves scheme, host, and path while
 * stripping query tokens or embedded userinfo).
 * @param {string} rawUrl
 * @returns {string}
 */
export function sanitizeUrlForExport(rawUrl) {
  if (!rawUrl) return ''
  try {
    const u = new URL(rawUrl)
    u.username = ''
    u.password = ''
    for (const key of [...u.searchParams.keys()]) {
      if (/key|token|secret|auth|sig/i.test(key)) u.searchParams.set(key, '[REDACTED]')
    }
    return u.toString().replace(/\/+$/, '')
  } catch {
    return redactSecretText(rawUrl)
  }
}

/**
 * Redact sensitive HTTP header values.
 * @param {Record<string, string> | undefined} headers
 * @returns {Record<string, string>}
 */
export function sanitizeHeaders(headers) {
  const out = {}
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (/auth|key|token|secret|cookie/i.test(k)) {
      out[k] = '[REDACTED]'
    } else {
      out[k] = redactSecretText(v)
    }
  }
  return out
}
