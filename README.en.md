# 🩺 dsh-api-autofix

[中文文档](./README.md)

**Say goodbye to model API errors! Automatically adapts third-party relay parameters and silently self-heals common errors out of the box.**

No manual parameter tuning or technical setup required — checks your relay endpoint before you chat, and automatically fixes & retries mid-conversation `400`/`404`/`422` errors without losing progress.

## What It Solves Out of the Box

* ✅ **Automatic Error Self-Healing**: Detects and fixes common parameter mismatches (`400`/`422`) and URL/protocol mistakes (`404`) and silently retries your turn.
* ✅ **Zero-Effort Parameter Adaptation**: Automatically aligns `maxTokens`, `contextWindow`, tool calling, and reasoning settings to what your relay actually supports.
* ✅ **One-Click Health Check**: Probes relay compatibility across OneAPI, NewAPI, LiteLLM, and custom endpoints before running full Agent tasks.
* ✅ **Zero Config & One-Click Rollback**: Works natively inside DSH (no external proxy or port needed), with instant one-click snapshot rollback in Settings.

## Technical Highlights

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
