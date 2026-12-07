/**
 * @local/dsh-model-adapter — DSH Browser Client UI.
 * Registers a Settings section ("模型适配 / Model Adapter") featuring:
 *  - L1-L4 Red/Yellow/Green Capability Matrix for all configured DSH models
 *  - One-click Tiered Probing & Live SSE progress
 *  - One-click Sync of synthesized `compat` & safe `maxTokens` into `llm-pi-ai`
 *  - Custom Endpoint Probe Lab (test arbitrary baseURL + key before saving)
 *  - Local Adaptive Proxy toggle + copyable endpoint URL for external clients
 *  - Runtime Self-Healing event log & sanitized JSON report export
 */
window.__ModuleLoader__.load({
  id: 'dsh-model-adapter',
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
      { id: 'l3.singleToolCall', tier: 'L3', zh: '单工具调用', en: 'Single Tool' },
      { id: 'l3.toolChoice', tier: 'L3', zh: 'Tool Choice', en: 'Tool Choice' },
      { id: 'l3.parallelToolCalls', tier: 'L3', zh: '并行工具调用', en: 'Parallel Tools' },
      { id: 'l3.strictSchema', tier: 'L3', zh: 'Strict Schema', en: 'Strict Schema' },
      { id: 'l3.toolResultReplay', tier: 'L3', zh: '工具回放', en: 'Tool Replay' },
      { id: 'l4.reasoning', tier: 'L4', zh: '思考字段', en: 'Reasoning' },
      { id: 'l4.promptCaching', tier: 'L4', zh: 'Prompt 缓存', en: 'Prompt Cache' },
    ]

    const DICT = {
      zh: {
        nav: '模型参数适配',
        title: '模型参数自适应引擎',
        sub: '针对中转站 / 聚合网关的 L1–L4 分级能力探测、400/422 运行时无感自愈，以及独立适配代理。',
        refresh: '刷新',
        exportBtn: '导出脱敏报告',
        resetAll: '清空指纹缓存',
        tabModels: '已接入模型矩阵',
        tabLab: '自定义端点实验室',
        tabLogs: '自愈与漂移日志',
        autoHeal: '运行时 400/422 自动降级自愈',
        autoApply: '自愈/探测后自动同步到 DSH 模型配置',
        proxyTitle: '本地适配代理（可供 Cursor / Claude Code / Cline 或 DSH 接入）',
        proxyStart: '启动代理',
        proxyStop: '停止代理',
        proxyRunning: '运行中',
        proxyStopped: '已停止',
        copyUrl: '复制代理地址',
        copied: '已复制',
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
        labUrl: 'Base URL（如 https://gateway.example/v1）',
        labApi: '协议类型',
        labModel: '模型 ID（如 deepseek-v4-flash）',
        labKey: 'API Key（仅本次探测使用，不落盘）',
        labRun: '开始 L1–L4 探测',
        labResult: '探测结果与推荐 compat 配置',
        noLogs: '暂无运行时自愈或探测事件。',
        statsRequests: '代理请求',
        statsHeals: '自愈拦截',
        statsProfiles: '已指纹化端点',
        driftCount: '渠道漂移',
        ttlHours: '缓存 TTL (小时)',
        delayMs: '探测间隔 (ms)',
        compatTitle: '合成的兼容配置 (compat / overrides)',
        loadErr: '无法加载模型适配器状态：',
        syncedMsg: '已写入 DSH llm-pi-ai 配置（立即生效）',
      },
      en: {
        nav: 'Model Adapter',
        title: 'Adaptive Model Parameter Engine',
        sub: 'L1–L4 capability probing for third-party gateways, runtime 400/422 self-healing, and local adaptive proxy.',
        refresh: 'Refresh',
        exportBtn: 'Export Sanitized Report',
        resetAll: 'Clear Profiles',
        tabModels: 'Capability Matrix',
        tabLab: 'Custom Probe Lab',
        tabLogs: 'Self-Heal & Drift Log',
        autoHeal: 'Runtime 400/422 Auto-Fallback',
        autoApply: 'Auto-sync compat to DSH settings',
        proxyTitle: 'Local Adaptive Proxy (for Cursor / Claude Code / Cline or DSH)',
        proxyStart: 'Start Proxy',
        proxyStop: 'Stop Proxy',
        proxyRunning: 'Running',
        proxyStopped: 'Stopped',
        copyUrl: 'Copy Proxy URL',
        copied: 'Copied',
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
        labUrl: 'Base URL (e.g. https://gateway.example/v1)',
        labApi: 'Protocol',
        labModel: 'Model ID (e.g. deepseek-v4-flash)',
        labKey: 'API Key (one-shot only, never saved)',
        labRun: 'Run L1–L4 Probe',
        labResult: 'Probe Result & Synthesized Compat',
        noLogs: 'No self-healing or probe events recorded yet.',
        statsRequests: 'Proxy Requests',
        statsHeals: 'Healed Retries',
        statsProfiles: 'Fingerprints',
        driftCount: 'Channel Drift',
        ttlHours: 'Profile TTL (h)',
        delayMs: 'Probe Delay (ms)',
        compatTitle: 'Synthesized compat / overrides',
        loadErr: 'Failed to load model adapter state: ',
        syncedMsg: 'Synced to DSH llm-pi-ai settings (live)',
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
.ma_matrix{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:6px}
.ma_cell{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:6px 8px;display:flex;flex-direction:column;gap:2px;background:var(--dsw-alias-bg-layer-2);min-width:0}
.ma_cell[data-status=pass]{border-color:var(--dsw-alias-state-success-primary)}
.ma_cell[data-status=warn]{border-color:var(--dsw-alias-state-warning-primary)}
.ma_cell[data-status=fail]{border-color:var(--dsw-alias-state-error-primary)}
.ma_cellTop{display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:11px;font-weight:600}
.ma_cellSub{font-size:10px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ma_dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}
.ma_cell[data-status=pass] .ma_dot{background:var(--dsw-alias-state-success-primary)}
.ma_cell[data-status=warn] .ma_dot{background:var(--dsw-alias-state-warning-primary)}
.ma_cell[data-status=fail] .ma_dot{background:var(--dsw-alias-state-error-primary)}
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

    function CapabilityMatrix({ probes, zh }) {
      return h('div', { className: 'ma_matrix' }, PROBE_ORDER.map((item) => {
        const res = probes?.[item.id]
        const st = res?.status ?? 'untested'
        return h('div', {
          key: item.id,
          className: 'ma_cell',
          'data-status': st,
          title: res?.summary ?? (zh ? '尚未探测' : 'Not probed yet'),
        },
        h('div', { className: 'ma_cellTop' },
          h('span', null, `${item.tier} · ${zh ? item.zh : item.en}`),
          h('span', { className: 'ma_dot' })),
        h('div', { className: 'ma_cellSub' }, res?.summary ?? '—'))
      }))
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
      const [copiedKey, setCopiedKey] = useState('')

      // Lab state
      const [labUrl, setLabUrl] = useState('https://')
      const [labApi, setLabApi] = useState('openai-completions')
      const [labModel, setLabModel] = useState('')
      const [labKey, setLabKey] = useState('')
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

      const toggleProxy = async () => {
        setBusyKey('proxy')
        try {
          await apiPost('/proxy/toggle', { enabled: !state?.proxy?.running })
          await load()
        } catch (err) {
          setError(String(err?.message ?? err))
        } finally {
          setBusyKey('')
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

      const applyCompatRow = async (ep) => {
        if (!ep.profile?.compat) return
        const k = `apply:${ep.providerId}/${ep.modelId}`
        setBusyKey(k)
        try {
          const res = await apiPost('/apply-compat', {
            providerId: ep.providerId,
            modelId: ep.modelId,
            fingerprint: ep.fingerprint,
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

      const exportReport = async () => {
        try {
          const report = await apiGet('/export')
          const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = `dsh-model-adapter-report-${Date.now()}.json`
          a.click()
          URL.revokeObjectURL(url)
        } catch (err) {
          setError(String(err?.message ?? err))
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

      const copyText = (key, text) => {
        try {
          void navigator.clipboard.writeText(text)
          setCopiedKey(key)
          setTimeout(() => setCopiedKey(''), 1800)
        } catch {}
      }

      const settings = state?.settings ?? {}
      const endpoints = state?.endpoints ?? []
      const events = state?.events ?? []
      const proxy = state?.proxy ?? { running: false, stats: {} }
      const totalHeals = useMemo(() => events.filter(e => e.kind === 'runtime-heal' || e.kind === 'proxy-heal').length, [events])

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
              h('div', { className: 'ma_statVal' }, String(proxy.stats?.requests ?? 0)),
              h('div', { className: 'ma_statLbl' }, t('statsRequests')))),

          h('div', { className: 'ma_row' },
            h('label', { className: 'ma_switch' },
              h('input', { type: 'checkbox', checked: settings.autoHeal !== false, onChange: e => void updateSetting({ autoHeal: e.target.checked }) }),
              h('span', null, t('autoHeal'))),
            h('label', { className: 'ma_switch' },
              h('input', { type: 'checkbox', checked: settings.autoApplyToDsh !== false, onChange: e => void updateSetting({ autoApplyToDsh: e.target.checked }) }),
              h('span', null, t('autoApply'))),
            h('span', { className: 'ma_pill' }, `${t('ttlHours')}: ${settings.profileTtlHours ?? 24}`),
            h('span', { className: 'ma_pill' }, `${t('delayMs')}: ${settings.probeMinDelayMs ?? 200}`)),

          // Local Adaptive Proxy Bar
          h('div', { className: 'ma_between', style: { borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: 10 } },
            h('div', { className: 'ma_row' },
              h('span', { style: { fontSize: 12, fontWeight: 600 } }, t('proxyTitle')),
              h('span', { className: 'ma_pill', 'data-tone': proxy.running ? 'ok' : undefined },
                proxy.running ? `${t('proxyRunning')} http://${proxy.address?.host}:${proxy.address?.port}` : t('proxyStopped'))),
            h('div', { className: 'ma_row' },
              proxy.running ? h('button', {
                type: 'button', className: 'ma_btn',
                onClick: () => copyText('proxy-root', `http://${proxy.address?.host}:${proxy.address?.port}/v1`),
              }, copiedKey === 'proxy-root' ? t('copied') : t('copyUrl')) : null,
              h('button', {
                type: 'button', className: 'ma_btn', 'data-primary': !proxy.running ? 'true' : undefined,
                disabled: busyKey === 'proxy', onClick: () => void toggleProxy(),
              }, proxy.running ? t('proxyStop') : t('proxyStart')))),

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
              const isBusy = busyKey === rowKey || busyKey === `apply:${rowKey}`
              return h('div', { key: rowKey, className: 'ma_card' },
                h('div', { className: 'ma_between' },
                  h('div', { className: 'ma_row' },
                    h('strong', { style: { fontSize: 13 } }, `${ep.displayName} / ${ep.modelName}`),
                    h('span', { className: 'ma_pill' }, ep.api),
                    h('span', { className: 'ma_pill', 'data-tone': statusTone(status) }, statusLabel),
                    p?.latencyMs ? h('span', { className: 'ma_pill' }, `${p.latencyMs}ms`) : null,
                    (p?.driftCount ?? 0) > 0 ? h('span', { className: 'ma_pill', 'data-tone': 'warn' }, `${t('driftCount')}: ${p.driftCount}`) : null),
                  h('div', { className: 'ma_row' },
                    ep.configurable ? h(Fragment, null,
                      h('button', { type: 'button', className: 'ma_btn', disabled: isBusy, onClick: () => void probeEndpointRow(ep, 3) }, isBusy ? t('probing') : t('probeFast')),
                      h('button', { type: 'button', className: 'ma_btn', 'data-primary': 'true', disabled: isBusy, onClick: () => void probeEndpointRow(ep, 4) }, isBusy ? t('probing') : t('probeFull')),
                      p?.compat ? h('button', { type: 'button', className: 'ma_btn', disabled: isBusy, onClick: () => void applyCompatRow(ep) }, t('applyCompat')) : null,
                      ep.proxyUrl ? h('button', { type: 'button', className: 'ma_btn', onClick: () => copyText(rowKey, ep.proxyUrl) }, copiedKey === rowKey ? t('copied') : t('copyUrl')) : null,
                      p ? h('button', { type: 'button', className: 'ma_btn', onClick: () => void resetProfile(ep.fingerprint) }, t('resetOne')) : null) : null)),
                ep.baseURL ? h('div', { className: 'ma_sub' }, `${ep.baseURL} · model=${ep.modelId}${ep.fingerprint ? ` · fp=${ep.fingerprint}` : ''}`) : null,
                p ? h(CapabilityMatrix, { probes: p.probes, zh }) : null,
                p && (Object.keys(p.compat ?? {}).length > 0 || p.overrides?.clampMaxTokens)
                  ? h('details', null,
                    h('summary', { style: { fontSize: 11, cursor: 'pointer', color: 'var(--dsw-alias-label-tertiary)' } }, t('compatTitle')),
                    h('pre', { className: 'ma_pre', style: { marginTop: 6 } }, JSON.stringify({ compat: p.compat, overrides: p.overrides }, null, 2)))
                  : null)
            }))
        ) : null,

        // Tab 2: Custom Endpoint Probe Lab
        tab === 'lab' ? h('div', { className: 'ma_card' },
          h('label', { className: 'ma_sub' }, t('labUrl')),
          h('input', { className: 'ma_input', value: labUrl, onChange: e => setLabUrl(e.target.value), placeholder: 'https://api.example.com/v1' }),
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
              h('input', { className: 'ma_input', value: labModel, onChange: e => setLabModel(e.target.value), placeholder: 'deepseek-v4-flash' }))),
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
            h(CapabilityMatrix, { probes: labResult.probes, zh }),
            h('pre', { className: 'ma_pre' }, JSON.stringify({ status: labResult.status, compat: labResult.compat, overrides: labResult.overrides }, null, 2))) : null) : null,

        // Tab 3: Self-Heal & Drift Logs
        tab === 'logs' ? h('div', { className: 'ma_card' },
          events.length === 0
            ? h('p', { className: 'ma_sub' }, t('noLogs'))
            : events.map(ev => h('div', { key: ev.id, className: 'ma_logRow' },
              h('div', { className: 'ma_between' },
                h('div', { className: 'ma_row' },
                  h('span', { className: 'ma_pill', 'data-tone': ev.kind === 'probe' ? 'info' : 'warn' }, ev.kind),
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
        style.setAttribute('data-plugin', 'dsh-model-adapter')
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
    exports.name = 'dsh-model-adapter'
    return module.exports
  },
})
