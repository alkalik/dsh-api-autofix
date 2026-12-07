# dsh-model-adapter

[中文说明](./README.md)

Adaptive LLM Parameter Prober, Runtime Self-Healing Middleware, and Local Compatibility Proxy for **DeepSeek Harness (DSH)**, Cursor, Claude Code, Cline, and any OneAPI / NewAPI / LiteLLM / custom model gateway.

## Why?

Third-party LLM gateways and multi-channel relays frequently alter OpenAI / Anthropic / Gemini protocol behavior:
- Rejecting `store`, `developer` role, `max_completion_tokens`, `stream_options`, `parallel_tool_calls`, or `strict: true` JSON schemas with `400/422` (or **HTTP 200 disguised JSON errors**).
- **Silent failures**: returning HTTP `200` while dropping streaming `usage`, ignoring `tool_choice`, or eating all `max_tokens` during reasoning.
- **Channel drift**: a single model alias polling across heterogeneous upstreams changes behavior mid-session.

`dsh-model-adapter` solves this with **L1–L4 capability probing + runtime error-driven self-healing + optional local adaptive proxy**.

## Architecture

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness Native Mode"]
    A["Agent Loop"] -->|"agent/request"| B["MaxTokens Clamp"]
    B -->|"llm.prepareCall"| C["llm-pi-ai Adapter"]
    C -->|"llm/stream"| D["Silent-Drift Observer"]
    D -->|"400/422 Error"| E["agent/request-error Self-Heal"]
    E -->|"1st hit: Cooldown TTL<br/>N hits: Persist"| F["Serialized Store +<br/>ctx.settings.mutate"]
    F -.->|"Live Hot-Patch & Retry"| A
  end

  subgraph Proxy["Standalone / Proxy Mode (Cursor, Claude Code, Cline)"]
    G["External Client"] -->|"http://127.0.0.1:18432/v1"| H["Sanitizer + SSRF Guard"]
    H --> I["Upstream Gateway"]
    I -->|"400/422 or HTTP 200 Error"| J["Inline Error-Rule Retry"]
    J -.-> H
    I -->|"Split/CRLF SSE"| K["Line-Buffered SSE Normalizer"]
    K --> G
  end
```

## Tiered Capability Probing (L1–L4)

| Tier | Probes | What It Catches |
| --- | --- | --- |
| **L1 Basic** | `nonStream`, `stream`, `streamUsage`, `finishReason` | Connectivity, HTTP 200 disguised errors, missing `finish_reason`, silent `stream_options.include_usage` swallow |
| **L2 Params** | `maxTokensField`, `store`, `developerRole`, `temperature`, `topPMutualExclusion` | `max_completion_tokens` vs `max_tokens`, `developer` role rejection or silent instruction ignore, `temperature + top_p` conflict |
| **L3 Agent** | `singleToolCall`, `toolChoice`, `parallelToolCalls`, `strictSchema`, `toolResultReplay` | Rejected `strict: true`, rejected `parallel_tool_calls`, silent `tool_choice` ignore, missing `tool.name` on replay |
| **L4 Advanced** | `reasoning`, `promptCaching` | `reasoning_effort` vs DeepSeek `thinking` dialect, assistant `reasoning_content` replay requirement, `cache_control` rejection |

## Standalone Proxy Usage

```bash
node bin/proxy.js --upstream https://your-gateway.example/v1 --port 18432
node bin/proxy.js --probe https://your-gateway.example/v1 --model deepseek-v4-flash --key $API_KEY
```

## Testing

```bash
node --test --test-reporter=spec test/*.test.js
```
