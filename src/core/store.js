/**
 * Persistent storage with serialized write mutex and atomic temp-file replacement
 * so concurrent subagent requests cannot corrupt or lose updates.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { compileCustomRules } from './error-rules.js'
import { sanitizeUrlForExport } from './fingerprint.js'

export const DEFAULT_SETTINGS = {
  enabled: true,
  autoHeal: true,
  autoApplyToDsh: true,
  maxHealsPerStep: 3,
  persistDowngradeAfterHits: 2,
  cooldownMinutes: 15,
  profileTtlHours: 24,
  probeMinDelayMs: 200,
  implicitTruncateHits: 3,
  minSafeMaxTokens: 2048,
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  let lastErr
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(tmp, filePath)
      return
    } catch (err) {
      lastErr = err
      if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') break
    }
  }
  try { rmSync(tmp, { force: true }) } catch {}
  if (lastErr) throw lastErr
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

export class AdapterStore {
  constructor(dataDir, initialSettings = {}) {
    this.dataDir = dataDir
    this.profilesPath = join(dataDir, 'profiles.json')
    this.eventsPath = join(dataDir, 'events.json')
    this.rulesPath = join(dataDir, 'custom-rules.json')
    this.settingsPath = join(dataDir, 'settings.json')

    this.profiles = readJsonSafe(this.profilesPath, {})
    this.events = readJsonSafe(this.eventsPath, [])
    this.rawCustomRules = readJsonSafe(this.rulesPath, [])
    this.compiledCustomRules = compileCustomRules(this.rawCustomRules)
    const persisted = readJsonSafe(this.settingsPath, {})
    const merged = {
      ...DEFAULT_SETTINGS,
      ...initialSettings,
      ...persisted,
    }
    // Strip legacy proxy settings keys if present in older settings.json
    delete merged.proxyEnabled
    delete merged.proxyHost
    delete merged.proxyPort
    this.settings = merged
    this._writeQueue = Promise.resolve()
  }

  /** Serialize async read-modify-write operations on store state. */
  withLock(fn) {
    const run = this._writeQueue.then(() => fn(), () => fn())
    this._writeQueue = run.catch(() => {})
    return run
  }

  getProfile(fingerprintId) {
    return this.profiles[fingerprintId]
  }

  listProfiles() {
    return Object.values(this.profiles).sort((a, b) => (b.lastUpdatedAt ?? 0) - (a.lastUpdatedAt ?? 0))
  }

  saveProfile(profile) {
    this.profiles[profile.fingerprint] = profile
    atomicWriteJson(this.profilesPath, this.profiles)
    return profile
  }

  deleteProfile(fingerprintId) {
    const existed = fingerprintId in this.profiles
    delete this.profiles[fingerprintId]
    if (existed) atomicWriteJson(this.profilesPath, this.profiles)
    return existed
  }

  clearAllProfiles() {
    this.profiles = {}
    atomicWriteJson(this.profilesPath, this.profiles)
  }

  recordEvent(event) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: Date.now(),
      ...event,
    }
    this.events.unshift(entry)
    if (this.events.length > 200) this.events.length = 200
    atomicWriteJson(this.eventsPath, this.events)
    return entry
  }

  listEvents(limit = 60) {
    return this.events.slice(0, limit)
  }

  updateSettings(patch) {
    const cleanPatch = { ...patch }
    delete cleanPatch.proxyEnabled
    delete cleanPatch.proxyHost
    delete cleanPatch.proxyPort
    this.settings = { ...this.settings, ...cleanPatch }
    atomicWriteJson(this.settingsPath, this.settings)
    return this.settings
  }

  importCustomRules(rawRules) {
    if (!Array.isArray(rawRules)) throw new Error('rules must be an array')
    const valid = rawRules.filter(r => r && typeof r.id === 'string' && Array.isArray(r.patterns))
    this.rawCustomRules = valid
    this.compiledCustomRules = compileCustomRules(valid)
    atomicWriteJson(this.rulesPath, valid)
    return this.compiledCustomRules.length
  }

  exportDiagnosticReport() {
    return {
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      settings: {
        autoHeal: this.settings.autoHeal,
        autoApplyToDsh: this.settings.autoApplyToDsh,
        persistDowngradeAfterHits: this.settings.persistDowngradeAfterHits,
        cooldownMinutes: this.settings.cooldownMinutes,
        profileTtlHours: this.settings.profileTtlHours,
        implicitTruncateHits: this.settings.implicitTruncateHits,
        minSafeMaxTokens: this.settings.minSafeMaxTokens,
      },
      profiles: this.listProfiles().map(p => ({
        fingerprint: p.fingerprint,
        api: p.api,
        baseURL: sanitizeUrlForExport(p.baseURL),
        modelId: p.modelId,
        status: p.status,
        latencyMs: p.latencyMs,
        probedAt: p.probedAt,
        lastHealedAt: p.lastHealedAt,
        driftCount: p.driftCount ?? 0,
        compat: p.compat,
        overrides: p.overrides,
        suggestions: p.suggestions,
        ruleHits: p.ruleHits,
        probes: Object.fromEntries(
          Object.entries(p.probes ?? {}).map(([k, v]) => [k, {
            status: v.status,
            summary: v.summary,
            httpStatus: v.httpStatus,
            latencyMs: v.latencyMs,
            details: v.details,
          }]),
        ),
        healHistory: (p.healHistory ?? []).slice(0, 10),
      })),
      recentEvents: this.events.slice(0, 50),
    }
  }
}
