# 🩺 dsh-api-autofix

[中文文档](./README.md)

**Relay API Compatibility Prober & Runtime Self-Healer for DeepSeek Harness (DSH)**

Eliminate `400` parameter errors, broken tool calls, and silent gateway failures across OneAPI, NewAPI, LiteLLM, and custom relays — via **pure DSH native integration** (zero external proxy).

## Highlights

1. **Pre-Flight Endpoint Diagnostics**: Strips pasted `/chat/completions`, `/responses`, `/messages` suffixes; auto-retries `/v1` on `404`; suggests fallback protocols on `404/405`; fetches `/v1/models` with Top-3 fuzzy model matching.
2. **Tiered L1–L4 Capability Prober**: Low-cost text probes (`max_tokens=16`), generous `128–256` budgets for L3/L4 reasoning & tool probes, non-default sampling exclusion (`0.7`/`0.9`), controlled `developer` vs `system` experiments, `1x1 PNG` vision probes (`l2.visionInput`), and HTTP 200 disguised SSE error detection.
3. **Runtime Native Hooks + Live `llm-pi-ai` Sync**:
   - `agent/request`: Clamps `maxTokens` and strips unsupported `temperature`, `top_p`, `parallel_tool_calls`, `tool_choice`, tool `strict`, and nested `cache_control`.
   - `llm/stream`: Detects in-band errors, usage/reasoning drift, and assimilates silent `maxTokens` truncation (`>= 2048` floor).
   - `agent/request-error`: Cooldown-protected 400/422 self-healing (`{ kind: 'retry' }`), passive `contextWindow` learning without compaction-loop retries, strict `413` protection, and `cacheRetention: 'none'` disabling.
   - **One-Click Snapshot Rollback**: Automatically snapshots pre-adapter `llm-pi-ai` settings for instant rollback from the Settings UI.

## Install & Test

```bash
dsh plugin add dsh-api-autofix
# or
node --test --test-reporter=spec test/*.test.js
```
