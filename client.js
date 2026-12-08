/**
 * dsh-model-adapter — DSH Browser Client UI (Pure DSH Native Mode).
 * Registers a Settings section ("模型参数适配 / Model Adapter") featuring:
 *  - L1-L4 Capability Matrix with Agent-readiness warning (L3 fail) and neutral L4 N/A styling
 *  - Pre-flight suggestions (normalized Base URL, fallback protocol switch, fuzzy Model ID hints)
 *  - One-click Tiered Probing & Live SSE progress
 *  - One-click Sync of synthesized `compat`, `maxTokens`, `contextWindow`, & `input` to `llm-pi-ai`
 *  - Custom Endpoint Probe Lab with `/v1/models` discovery picker
 *  - Runtime Self-Healing, 413 guard, contextWindow learning & drift logs + sanitized report export
 */
window.__ModuleLoader__.load({
  id: 'dsh-api-autofix',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const { createElement: h, Fragment, useState, useEffect, useCallback, useMemo } = React

    const NS = 'settings.modelAdapter'
    const API = '/api/model-adapter'
    const inject = ['slots', 'locale']

    const PROBE_ORDER = [
      { id: 'l1.nonStream', tier: 'L1', zh: '非流式连通', en: 'Non-stream' },
      { id: 'l1.stream', tier: 'L1', zh: 'SSE 流式', en: 'SSE Stream' },
      { id: 'l1.streamUsage', tier: 'L1', zh: '流式 Usage', en: 'Stream Usage' },
      { id: 'l1.finishReason', tier: 'L1', zh: 'Finish Reason', en: 'Finish Reason' },
      { id: 'l2.maxTokensField', tier: 'L2', zh: 'Tokens 字段', en: 'Tokens Field' },
      { id: 'l2.store', tier: 'L2', zh: 'Store 参数', en: 'Store Param' },
      { id: 'l2.developerRole', tier: 'L2', zh: 'Developer 角色', en: 'Developer Role' },
      { id: 'l2.temperature', tier: 'L2', zh: 'Temperature', en: 'Temperature' },
      { id: 'l2.topPMutualExclusion', tier: 'L2', zh: 'Temp+TopP共存', en: 'Temp+TopP' },
      { id: 'l2.visionInput', tier: 'L2', zh: '视觉输入', en: 'Vision Input' },
      { id: 'l3.singleToolCall', tier: 'L3', zh: '单工具调用', en: 'Single Tool' },
      { id: 'l3.toolChoice', tier: 'L3', zh: 'Tool Choice', en: 'Tool Choice' },
      { id: 'l3.parallelToolCalls', tier: 'L3', zh: '并行工具调用', en: 'Parallel Tools' },
      { id: 'l3.strictSchema', tier: 'L3', zh: 'Strict Schema', en: 'Strict Schema' },
      { id: 'l3.toolResultReplay', tier: 'L3', zh: '工具回放', en: 'Tool Replay' },
      { id: 'l4.reasoning', tier: 'L4', zh: '思考字段', en: 'Reasoning', optional: true },
      { id: 'l4.promptCaching', tier: 'L4', zh: 'Prompt 缓存', en: 'Prompt Cache', optional: true },
    ]

    const DICT = {
      zh: {
        nav: '模型参数适配',
        title: 'DSH 原生模型参数自适应引擎',
        sub: 'L1–L4 分级能力探测、接入前置纠错、运行时 400/422 无感降级与 llm-pi-ai 全链路热同步（纯 DSH 原生模式）。',
        refresh: '刷新',
        exportBtn: '导出脱敏报告',
        resetAll: '清空指纹缓存',
        tabModels: '已接入模型矩阵',
        tabLab: '自定义端点实验室',
        tabLogs: '自愈与漂移日志',
        autoHeal: '运行时 400/422 自动降级自愈',
        autoApply: '自愈/探测后自动同步到 DSH 模型配置',
        probeFast: 'L1–L3 快速探测',
        probeFull: 'L1–L4 全量探测',
        probing: '探测中…',
        applyCompat: '应用兼容配置到 DSH',
        resetOne: '重置指纹',
        statusProbed: '已完整适配',
        statusDegraded: '降级/自愈可用',
        statusFailed: '探测失败',
        statusUnknown: '未探测',
        noEndpoints: '暂未检测到 llm-pi-ai 自定义模型配置。你也可以切换到「自定义端点实验室」直接测试任意中转站。',
        labUrl: 'Base URL（支持自动清洗后缀并补全 /v1）',
        labApi: '协议类型',
        labModel: '模型 ID（如 deepseek-chat）',
        labKey: 'API Key（仅本次探测使用，不落盘）',
        labFetchModels: '拉取 /v1/models 列表',
        labFetchingModels: '拉取中…',
        labPickModel: '快速选择已发现的模型…',
        labRun: '开始 L1–L4 探测',
        labResult: '探测结果与推荐 compat 配置',
        noLogs: '暂无运行时自愈、上下文学习或探测事件。',
        statsProfiles: '已指纹化端点',
        statsHeals: '自愈与边界学习',
        statsDrifts: '渠道漂移累计',
        driftCount: '渠道漂移',
        ttlHours: '缓存 TTL (小时)',
        delayMs: '探测间隔 (ms)',
        compatTitle: '合成的兼容配置 (compat / overrides)',
        loadErr: '无法加载模型适配器状态：',
        syncedMsg: '已写入 DSH llm-pi-ai 配置（立即生效）',
        agentWarnBanner: '⚠️ 仅支持对话，不建议用于 Agent（L3 基础单工具调用失败）',
        l4NotApplicable: '不适用 / 未支持',
        suggestBaseUrl: '建议修正 Base URL：',
        suggestApi: '建议切换协议：',
        suggestModels: '未找到该模型，相近模型建议：',
        applySuggestion: '采纳切换',
        rollbackBtn: '还原适配前配置',
        revertedMsg: '已还原适配前原始配置',
      },
      en: {
        nav: 'Model Adapter',
        title: 'DSH Native Adaptive Model Parameter Engine',
        sub: 'L1–L4 capability probing, pre-flight endpoint diagnosis, runtime 400/422 self-healing, and live llm-pi-ai sync (Pure DSH Native Mode).',
        refresh: 'Refresh',
        exportBtn: 'Export Sanitized Report',
        resetAll: 'Clear Profiles',
        tabModels: 'Capability Matrix',
        tabLab: 'Custom Probe Lab',
        tabLogs: 'Self-Heal & Drift Log',
        autoHeal: 'Runtime 400/422 Auto-Fallback',
        autoApply: 'Auto-sync compat & limits to DSH settings',
        probeFast: 'Probe L1–L3',
        probeFull: 'Probe L1–L4',
        probing: 'Probing…',
        applyCompat: 'Apply Compat to DSH',
        resetOne: 'Reset',
        statusProbed: 'Verified',
        statusDegraded: 'Healed / Degraded',
        statusFailed: 'Failed',
        statusUnknown: 'Untested',
        noEndpoints: 'No llm-pi-ai routes found. Use "Custom Probe Lab" to test any gateway endpoint directly.',
        labUrl: 'Base URL (auto-strips endpoint suffixes & retries /v1 on 404)',
        labApi: 'Protocol',
        labModel: 'Model ID (e.g. deepseek-chat)',
        labKey: 'API Key (one-shot only, never saved)',
        labFetchModels: 'Fetch /v1/models',
        labFetchingModels: 'Fetching…',
        labPickModel: 'Select discovered model…',
        labRun: 'Run L1–L4 Probe',
        labResult: 'Probe Result & Synthesized Compat',
        noLogs: 'No self-healing, window-learning, or probe events recorded yet.',
        statsProfiles: 'Fingerprints',
        statsHeals: 'Heals & Limits',
        statsDrifts: 'Channel Drifts',
        driftCount: 'Channel Drift',
        ttlHours: 'Profile TTL (h)',
        delayMs: 'Probe Delay (ms)',
        compatTitle: 'Synthesized compat / overrides',
        loadErr: 'Failed to load model adapter state: ',
        syncedMsg: 'Synced to DSH llm-pi-ai settings (live)',
        agentWarnBanner: '⚠️ Chat only — not recommended for Agent workflows (L3 basic tool calling failed)',
        l4NotApplicable: 'N/A (optional)',
        suggestBaseUrl: 'Suggested Base URL: ',
        suggestApi: 'Suggested protocol switch: ',
        suggestModels: 'Similar available models: ',
        applySuggestion: 'Apply Switch',
        rollbackBtn: 'Revert Config',
        revertedMsg: 'Reverted to pre-adapter config',
      },
    }

    const CSS = `
.ma_wrap{width:100%;max-width:860px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary)}
.ma_card{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.ma_row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ma_between{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.ma_title{margin:0;font-size:15px;font-weight:600}
.ma_sub{margin:0;font-size:12px;color:var(--dsw-alias-label-tertiary);line-height:18px}
.ma_tabs{display:flex;gap:6px;border-bottom:1px solid var(--dsw-alias-border-l2);padding-bottom:8px}
.ma_tab{border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 12px;font:inherit;font-size:12px;cursor:pointer}
.ma_tab[data-active=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);background:var(--dsw-alias-bg-layer-2);font-weight:600}
.ma_btn{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:7px;padding:5px 11px;font:inherit;font-size:12px;cursor:pointer}
.ma_btn:hover:not(:disabled){border-color:var(--dsw-alias-state-business-primary)}
.ma_btn:disabled{opacity:.5;cursor:default}
.ma_btn[data-primary=true]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary);font-weight:600}
.ma_pill{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:2px 9px;font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.ma_pill[data-tone=ok]{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.ma_pill[data-tone=warn]{border-color:var(--dsw-alias-state-warning-primary);color:var(--dsw-alias-state-warning-primary)}
.ma_pill[data-tone=err]{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.ma_pill[data-tone=info]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.ma_banner{border:1px solid var(--dsw-alias-state-warning-primary);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-state-warning-primary);border-radius:8px;padding:7px 10px;font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.ma_matrix{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:6px}
.ma_cell{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:2px;background:var(--dsw-alias-bg-layer-2);min-width:0}
.ma_cell[data-status=pass]{border-color:var(--dsw-alias-state-success-primary)}
.ma_cell[data-status=warn]{border-color:var(--dsw-alias-state-warning-primary)}
.ma_cell[data-status=fail]{border-color:var(--dsw-alias-state-error-primary)}
.ma_cell[data-status=na]{border-color:var(--dsw-alias-border-l2);opacity:.86}
.ma_cellTop{display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:11px;font-weight:600}
.ma_cellSub{font-size:10px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ma_dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
.ma_cell[data-status=pass] .ma_dot{background:var(--dsw-alias-state-success-primary)}
.ma_cell[data-status=warn] .ma_dot{background:var(--dsw-alias-state-warning-primary)}
.ma_cell[data-status=fail] .ma_dot{background:var(--dsw-alias-state-error-primary)}
.ma_cell[data-status=na] .ma_dot{background:var(--dsw-alias-state-warning-primary);opacity:.65}
.ma_input,.ma_select{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 10px;font:inherit;font-size:12px;outline:none}
.ma_input:focus,.ma_select:focus{border-color:var(--dsw-alias-state-business-primary)}
.ma_pre{margin:0;padding:10px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);font-family:monospace;font-size:11px;overflow:auto;max-height:220px;white-space:pre-wrap;word-break:break-word}
.ma_switch{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer}
.ma_statGrid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.ma_stat{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 10px;background:var(--dsw-alias-bg-layer-2)}
.ma_statVal{font-size:16px;font-weight:700}
.ma_statLbl{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.ma_logRow{border-bottom:1px solid var(--dsw-alias-border-l2);padding:7px 0;display:flex;flex-direction:column;gap:3px;font-size:12px}
.ma_logRow:last-child{border-bottom:none}
`

    function isZh(ctx) {
      try {
        const snap = typeof ctx.locale?.getLocale === 'function' ? ctx.locale.getLocale() : ctx.locale?.getSnapshot?.()
        const tag = String(snap?.active ?? ctx.locale?.locale ?? document.documentElement.lang ?? 'en').toLowerCase()
        return tag.startsWith('zh')
      } catch {
        return true
      }
    }

    async function apiGet(path) {
      const res = await fetch(`${API}${path}`, { credentials: 'same-origin' })
      const json = await res.json()
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      return json
    }

    async function apiPost(path, body) {
      const res = await fetch(`${API}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
      return json
    }

    function statusTone(status) {
      if (status === 'probed') return 'ok'
      if (status === 'degraded') return 'warn'
      if (status === 'failed') return 'err'
      return undefined
    }

    function CapabilityMatrix({ probes, zh, t }) {
      return h('div', { className: 'ma_matrix' }, PROBE_ORDER.map((item) => {
        const res = probes?.[item.id]
        const rawStatus = res?.status ?? 'untested'
        // L4 advanced features use neutral gray/amber 'na' instead of error red when unsupported
        const uiStatus = item.optional && (rawStatus === 'fail' || rawStatus === 'warn' || rawStatus === 'na')
          ? 'na'
          : rawStatus
        const subText = uiStatus === 'na'
          ? `${t('l4NotApplicable')}${res?.summary ? ` · ${res.summary}` : ''}`
          : (res?.summary ?? '—')
        return h('div', {
          key: item.id,
          className: 'ma_cell',
          'data-status': uiStatus,
          title: res?.summary ?? (zh ? '尚未探测' : 'Not probed yet'),
        },
        h('div', { className: 'ma_cellTop' },
          h('span', null, `${item.tier} · ${zh ? item.zh : item.en}`),
          h('span', { className: 'ma_dot' })),
        h('div', { className: 'ma_cellSub' }, subText))
      }))
    }

    function SuggestionsBanner({ profile, ep, t, onApplySwitch }) {
      const s = profile?.suggestions
      if (!s || (!s.normalizedBaseURL && !s.recommendedApi && !s.similarModels?.length)) return null
      return h('div', { className: 'ma_banner' },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          s.normalizedBaseURL ? h('div', null, `${t('suggestBaseUrl')}${s.normalizedBaseURL}`) : null,
          s.recommendedApi ? h('div', null, `${t('suggestApi')}${s.recommendedApi}`) : null,
          s.similarModels?.length ? h('div', null, `${t('suggestModels')}${s.similarModels.join(', ')}`) : null),
        ep && (s.normalizedBaseURL || s.recommendedApi)
          ? h('button', {
            type: 'button',
            className: 'ma_btn',
            'data-primary': 'true',
            onClick: () => void onApplySwitch(ep, s),
          }, t('applySuggestion'))
          : null)
    }

    function ModelAdapterSection({ ctx }) {
      const t = ctx.locale.bind(NS)
      const zh = isZh(ctx)
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [tab, setTab] = useState('models')
      const [busyKey, setBusyKey] = useState('')
      const [liveProgress, setLiveProgress] = useState(null)

      // Lab state
      const [labUrl, setLabUrl] = useState('https://')
      const [labApi, setLabApi] = useState('openai-completions')
      const [labModel, setLabModel] = useState('')
      const [labKey, setLabKey] = useState('')
      const [labModels, setLabModels] = useState([])
      const [labResult, setLabResult] = useState(null)

      const load = useCallback(async () => {
        try {
          const data = await apiGet('/state')
          setState(data)
          setError('')
        } catch (err) {
          setError(String(err?.message ?? err))
        }
      }, [])

      useEffect(() => {
        void load()
        if (typeof EventSource !== 'function') return undefined
        const es = new EventSource(`${API}/events`)
        es.addEventListener('probe-progress', (ev) => {
          try {
            const d = JSON.parse(ev.data)
            setLiveProgress(`${d.modelId ?? ''}: [L${d.tier}] ${d.probeId} -> ${d.result?.status}`)
          } catch {}
        })
        es.addEventListener('probe-done', () => {
          setLiveProgress(null)
          void load()
        })
        es.addEventListener('heal', () => { void load() })
        es.addEventListener('drift', () => { void load() })
        return () => es.close()
      }, [load])

      const updateSetting = async (patch) => {
        try {
          await apiPost('/settings', patch)
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        }
      }

      const probeEndpointRow = async (ep, maxTier) => {
        const k = `${ep.providerId}/${ep.modelId}`
        setBusyKey(k)
        setNotice('')
        setError('')
        try {
          const res = await apiPost('/probe', {
            providerId: ep.providerId,
            modelId: ep.modelId,
            maxTier,
          })
          if (res?.syncResult?.applied) setNotice(`${k}: ${t('syncedMsg')}`)
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusyKey('')
        }
      }

      const applyCompatRow = async (ep, suggestionOverride) => {
        if (!ep.profile?.compat && !suggestionOverride) return
        const k = `apply:${ep.providerId}/${ep.modelId}`
        setBusyKey(k)
        try {
          const res = await apiPost('/apply-compat', {
            providerId: ep.providerId,
            modelId: ep.modelId,
            fingerprint: ep.fingerprint,
            ...(suggestionOverride?.normalizedBaseURL ? { nextBaseURL: suggestionOverride.normalizedBaseURL } : {}),
            ...(suggestionOverride?.recommendedApi ? { nextApi: suggestionOverride.recommendedApi } : {}),
          })
          setNotice(res.applied ? `${ep.providerId}/${ep.modelId}: ${t('syncedMsg')}` : (res.reason || 'OK'))
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusyKey('')
        }
      }

      const resetProfile = async (fingerprint) => {
        try {
          await apiPost('/profile/reset', fingerprint ? { fingerprint } : { all: true })
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        }
      }

      const rollbackRow = async (ep) => {
        if (!ep.fingerprint) return
        const k = `rollback:${ep.providerId}/${ep.modelId}`
        setBusyKey(k)
        setNotice('')
        setError('')
        try {
          const res = await apiPost('/rollback', {
            providerId: ep.providerId,
            modelId: ep.modelId,
            fingerprint: ep.fingerprint,
          })
          setNotice(res.reverted ? `${ep.providerId}/${ep.modelId}: ${t('revertedMsg')}` : (res.reason || 'OK'))
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusyKey('')
        }
      }

      const exportReport = async () => {
        try {
          const report = await apiGet('/export')
          const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = `dsh-api-autofix-report-${Date.now()}.json`
          a.click()
          URL.revokeObjectURL(url)
        } catch (err) {
          setError(String(err?.message ?? err))
        }
      }

      const fetchLabModels = async () => {
        setBusyKey('lab-models')
        setError('')
        try {
          const res = await apiPost('/models', {
            baseURL: labUrl.trim(),
            api: labApi,
            apiKey: labKey.trim() || undefined,
          })
          if (!res.ok) {
            setError(res.error || 'Failed to fetch /models')
            return
          }
          setLabModels(res.models ?? [])
          if (res.resolvedBaseURL && res.resolvedBaseURL !== labUrl.trim()) {
            setLabUrl(res.resolvedBaseURL)
          }
          if (!labModel.trim() && res.models?.length) {
            setLabModel(res.models[0])
          }
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusyKey('')
        }
      }

      const runLabProbe = async () => {
        setBusyKey('lab')
        setError('')
        setLabResult(null)
        try {
          const res = await apiPost('/probe', {
            baseURL: labUrl.trim(),
            api: labApi,
            modelId: labModel.trim(),
            apiKey: labKey.trim() || undefined,
            maxTier: 4,
            applyToDsh: false,
          })
          setLabResult(res.profile)
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusyKey('')
        }
      }

      const settings = state?.settings ?? {}
      const endpoints = state?.endpoints ?? []
      const events = state?.events ?? []
      const totalHeals = useMemo(
        () => events.filter(e => e.kind === 'runtime-heal' || e.kind === 'context-window-learned' || e.kind === 'implicit-max-tokens').length,
        [events],
      )
      const totalDrifts = useMemo(
        () => (state?.profiles ?? []).reduce((sum, p) => sum + Number(p?.driftCount ?? 0), 0),
        [state],
      )

      return h('div', { className: 'ma_wrap' },
        // Header Card
        h('div', { className: 'ma_card' },
          h('div', { className: 'ma_between' },
            h('div', null,
              h('h3', { className: 'ma_title' }, t('title')),
              h('p', { className: 'ma_sub' }, t('sub'))),
            h('div', { className: 'ma_row' },
              h('button', { type: 'button', className: 'ma_btn', onClick: () => void load() }, t('refresh')),
              h('button', { type: 'button', className: 'ma_btn', onClick: () => void exportReport() }, t('exportBtn')),
              h('button', { type: 'button', className: 'ma_btn', onClick: () => void resetProfile(null) }, t('resetAll')))),

          h('div', { className: 'ma_statGrid' },
            h('div', { className: 'ma_stat' },
              h('div', { className: 'ma_statVal' }, String((state?.profiles ?? []).length)),
              h('div', { className: 'ma_statLbl' }, t('statsProfiles'))),
            h('div', { className: 'ma_stat' },
              h('div', { className: 'ma_statVal' }, String(totalHeals)),
              h('div', { className: 'ma_statLbl' }, t('statsHeals'))),
            h('div', { className: 'ma_stat' },
              h('div', { className: 'ma_statVal' }, String(totalDrifts)),
              h('div', { className: 'ma_statLbl' }, t('statsDrifts')))),

          h('div', { className: 'ma_row' },
            h('label', { className: 'ma_switch' },
              h('input', { type: 'checkbox', checked: settings.autoHeal !== false, onChange: e => void updateSetting({ autoHeal: e.target.checked }) }),
              h('span', null, t('autoHeal'))),
            h('label', { className: 'ma_switch' },
              h('input', { type: 'checkbox', checked: settings.autoApplyToDsh !== false, onChange: e => void updateSetting({ autoApplyToDsh: e.target.checked }) }),
              h('span', null, t('autoApply'))),
            h('span', { className: 'ma_pill' }, `${t('ttlHours')}: ${settings.profileTtlHours ?? 24}`),
            h('span', { className: 'ma_pill' }, `${t('delayMs')}: ${settings.probeMinDelayMs ?? 200}`)),

          liveProgress ? h('div', { className: 'ma_pill', 'data-tone': 'info' }, `⚡ ${liveProgress}`) : null,
          notice ? h('div', { className: 'ma_pill', 'data-tone': 'ok' }, notice) : null,
          error ? h('div', { className: 'ma_pill', 'data-tone': 'err' }, `${t('loadErr')}${error}`) : null),

        // Tabs
        h('div', { className: 'ma_tabs' },
          h('button', { type: 'button', className: 'ma_tab', 'data-active': tab === 'models' ? 'true' : undefined, onClick: () => setTab('models') }, t('tabModels')),
          h('button', { type: 'button', className: 'ma_tab', 'data-active': tab === 'lab' ? 'true' : undefined, onClick: () => setTab('lab') }, t('tabLab')),
          h('button', { type: 'button', className: 'ma_tab', 'data-active': tab === 'logs' ? 'true' : undefined, onClick: () => setTab('logs') }, `${t('tabLogs')} (${events.length})`)),

        // Tab 1: Configured Models Capability Matrix
        tab === 'models' ? (
          endpoints.length === 0
            ? h('div', { className: 'ma_card' }, h('p', { className: 'ma_sub' }, t('noEndpoints')))
            : h(Fragment, null, endpoints.map((ep) => {
              const rowKey = `${ep.providerId}/${ep.modelId}`
              const p = ep.profile
              const status = p?.status ?? 'unknown'
              const statusLabel = status === 'probed' ? t('statusProbed') : status === 'degraded' ? t('statusDegraded') : status === 'failed' ? t('statusFailed') : t('statusUnknown')
              const isBusy = busyKey === rowKey || busyKey === `apply:${rowKey}` || busyKey === `rollback:${rowKey}`
              const agentBroken = p?.probes?.['l3.singleToolCall']?.status === 'fail'
              const hasImage = Array.isArray(ep.input) ? ep.input.includes('image') : false
              return h('div', { key: rowKey, className: 'ma_card' },
                h('div', { className: 'ma_between' },
                  h('div', { className: 'ma_row' },
                    h('strong', { style: { fontSize: 13 } }, `${ep.displayName} / ${ep.modelName}`),
                    h('span', { className: 'ma_pill' }, ep.api),
                    h('span', { className: 'ma_pill', 'data-tone': statusTone(status) }, statusLabel),
                    ep.contextWindow ? h('span', { className: 'ma_pill' }, `ctx ${ep.contextWindow}`) : null,
                    ep.maxTokens ? h('span', { className: 'ma_pill' }, `maxOut ${ep.maxTokens}`) : null,
                    h('span', { className: 'ma_pill' }, hasImage ? 'image' : 'text-only'),
                    p?.latencyMs ? h('span', { className: 'ma_pill' }, `${p.latencyMs}ms`) : null,
                    (p?.driftCount ?? 0) > 0 ? h('span', { className: 'ma_pill', 'data-tone': 'warn' }, `${t('driftCount')}: ${p.driftCount}`) : null),
                  h('div', { className: 'ma_row' },
                    ep.configurable ? h(Fragment, null,
                      h('button', { type: 'button', className: 'ma_btn', disabled: isBusy, onClick: () => void probeEndpointRow(ep, 3) }, isBusy ? t('probing') : t('probeFast')),
                      h('button', { type: 'button', className: 'ma_btn', 'data-primary': 'true', disabled: isBusy, onClick: () => void probeEndpointRow(ep, 4) }, isBusy ? t('probing') : t('probeFull')),
                      p?.compat ? h('button', { type: 'button', className: 'ma_btn', disabled: isBusy, onClick: () => void applyCompatRow(ep) }, t('applyCompat')) : null,
                      p?.originalSnapshot ? h('button', { type: 'button', className: 'ma_btn', disabled: isBusy, onClick: () => void rollbackRow(ep) }, t('rollbackBtn')) : null,
                      p ? h('button', { type: 'button', className: 'ma_btn', disabled: isBusy, onClick: () => void resetProfile(ep.fingerprint) }, t('resetOne')) : null) : null)),
                agentBroken ? h('div', { className: 'ma_banner' }, t('agentWarnBanner')) : null,
                p ? h(SuggestionsBanner, { profile: p, ep, t, onApplySwitch: applyCompatRow }) : null,
                ep.baseURL ? h('div', { className: 'ma_sub' }, `${ep.baseURL} · model=${ep.modelId}${ep.fingerprint ? ` · fp=${ep.fingerprint}` : ''}`) : null,
                p ? h(CapabilityMatrix, { probes: p.probes, zh, t }) : null,
                p && (Object.keys(p.compat ?? {}).length > 0 || p.overrides?.clampMaxTokens || p.overrides?.contextWindow)
                  ? h('details', null,
                    h('summary', { style: { fontSize: 11, cursor: 'pointer', color: 'var(--dsw-alias-label-tertiary)' } }, t('compatTitle')),
                    h('pre', { className: 'ma_pre', style: { marginTop: 6 } }, JSON.stringify({ compat: p.compat, overrides: p.overrides }, null, 2)))
                  : null)
            }))
        ) : null,

        // Tab 2: Custom Endpoint Probe Lab
        tab === 'lab' ? h('div', { className: 'ma_card' },
          h('label', { className: 'ma_sub' }, t('labUrl')),
          h('div', { className: 'ma_row' },
            h('input', { className: 'ma_input', style: { flex: 1 }, value: labUrl, onChange: e => setLabUrl(e.target.value), placeholder: 'https://api.example.com/v1' }),
            h('button', {
              type: 'button', className: 'ma_btn',
              disabled: busyKey === 'lab-models' || !labUrl.trim(),
              onClick: () => void fetchLabModels(),
            }, busyKey === 'lab-models' ? t('labFetchingModels') : t('labFetchModels'))),
          labModels.length > 0
            ? h('select', {
              className: 'ma_select',
              value: labModels.includes(labModel) ? labModel : '',
              onChange: e => { if (e.target.value) setLabModel(e.target.value) },
            },
            h('option', { value: '' }, `${t('labPickModel')} (${labModels.length})`),
            labModels.map(id => h('option', { key: id, value: id }, id)))
            : null,
          h('div', { className: 'ma_row' },
            h('div', { style: { flex: 1, display: 'flex', flexDirection: 'column', gap: 4 } },
              h('label', { className: 'ma_sub' }, t('labApi')),
              h('select', { className: 'ma_select', value: labApi, onChange: e => setLabApi(e.target.value) },
                h('option', { value: 'openai-completions' }, 'openai-completions'),
                h('option', { value: 'openai-responses' }, 'openai-responses'),
                h('option', { value: 'anthropic-messages' }, 'anthropic-messages'),
                h('option', { value: 'google-generative-ai' }, 'google-generative-ai'))),
            h('div', { style: { flex: 2, display: 'flex', flexDirection: 'column', gap: 4 } },
              h('label', { className: 'ma_sub' }, t('labModel')),
              h('input', { className: 'ma_input', value: labModel, onChange: e => setLabModel(e.target.value), placeholder: 'deepseek-chat' }))),
          h('label', { className: 'ma_sub' }, t('labKey')),
          h('input', { className: 'ma_input', type: 'password', value: labKey, onChange: e => setLabKey(e.target.value), placeholder: 'sk-...' }),
          h('div', { className: 'ma_row' },
            h('button', {
              type: 'button', className: 'ma_btn', 'data-primary': 'true',
              disabled: busyKey === 'lab' || !labModel.trim() || !labUrl.trim(),
              onClick: () => void runLabProbe(),
            }, busyKey === 'lab' ? t('probing') : t('labRun'))),
          labResult ? h(Fragment, null,
            h('strong', { style: { fontSize: 12 } }, t('labResult')),
            labResult.probes?.['l3.singleToolCall']?.status === 'fail' ? h('div', { className: 'ma_banner' }, t('agentWarnBanner')) : null,
            h(SuggestionsBanner, { profile: labResult, ep: null, t }),
            h(CapabilityMatrix, { probes: labResult.probes, zh, t }),
            h('pre', { className: 'ma_pre' }, JSON.stringify({ status: labResult.status, compat: labResult.compat, overrides: labResult.overrides, suggestions: labResult.suggestions }, null, 2))) : null) : null,

        // Tab 3: Self-Heal & Drift Logs
        tab === 'logs' ? h('div', { className: 'ma_card' },
          events.length === 0
            ? h('p', { className: 'ma_sub' }, t('noLogs'))
            : events.map(ev => h('div', { key: ev.id, className: 'ma_logRow' },
              h('div', { className: 'ma_between' },
                h('div', { className: 'ma_row' },
                  h('span', { className: 'ma_pill', 'data-tone': ev.kind === 'probe' ? 'info' : ev.kind === 'payload-too-large' ? 'err' : 'warn' }, ev.kind),
                  h('strong', null, `${ev.providerId ?? ev.routeId ?? 'custom'} / ${ev.modelId ?? ''}`),
                  ev.ruleId ? h('span', { className: 'ma_pill' }, ev.ruleId) : null),
                h('span', { className: 'ma_sub' }, new Date(ev.at).toLocaleString())),
              ev.description ? h('div', null, ev.description) : null,
              ev.errorSnippet ? h('div', { className: 'ma_sub' }, ev.errorSnippet) : null))) : null)
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS)
      ctx.effect(() => ctx.locale.register(NS, { zh: DICT.zh, en: DICT.en }), 'model-adapter: locale')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.setAttribute('data-plugin', 'dsh-api-autofix')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'model-adapter: styles')

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'model-adapter',
        order: 28,
        label: () => t('nav'),
        locale: NS,
      }, () => h(ModelAdapterSection, { ctx })))

      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'model-adapter',
        order: 28,
        inline: true,
      }, ({ size = 16 }) => h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83' }),
      h('circle', { cx: 12, cy: 12, r: 3 }))))
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = 'dsh-api-autofix'
    return module.exports
  },
})
