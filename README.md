# dsh-model-adapter

[English](./README.en.md)

面向 **DeepSeek Harness (DSH)** 以及各类 **OneAPI / NewAPI / LiteLLM / 自定义中转站** 的 **模型能力分级探测 + 运行时无感自愈 + 本地适配代理**。

## 为什么需要它？

接入第三方中转站或层层嵌套的聚合网关时，官方 API 文档几乎失效，Agent 跑着跑着极易遇到三类问题：

- **显式 400/422 报错（甚至 HTTP 200 伪装报错）**：拒绝 `store`、`developer` 角色、`max_completion_tokens`、`stream_options`、`parallel_tool_calls` 或 `strict: true` JSON Schema，导致多轮 Agent 对话直接中断。
- **静默失效（Silent Failure）**：网关返回 `HTTP 200`，但流式里吞掉 `usage`、忽略 `tool_choice`、省略 `finish_reason`，或思考模型把 `max_tokens` 全部耗在推理阶段导致正文为空。
- **多渠道轮询漂移**：同一个模型名背后混用了官方直连 / Vertex / Bedrock / 逆向渠道，刚探测通过的参数几分钟后又报错。

`dsh-model-adapter` 通过 **「L1–L4 分级主动探测 + 错误驱动运行时自愈 + 本地轻量适配代理」** 一次性解决上述痛点。

## 架构概览

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness 原生插件模式"]
    A["Agent Loop"] -->|"agent/request"| B["maxTokens 上限钳制"]
    B -->|"llm.prepareCall"| C["llm-pi-ai 适配器"]
    C -->|"llm/stream"| D["静默漂移观测"]
    D -->|"400/422 参数报错"| E["agent/request-error 自愈"]
    E -->|"首次命中: 临时冷却 TTL<br/>连续命中: 固化降级"| F["串行持久化存储 +<br/>ctx.settings.mutate 热更新"]
    F -.->|"自动热改写并重试当前步"| A
  end

  subgraph Proxy["独立代理模式（Cursor / Claude Code / Cline）"]
    G["外部客户端"] -->|"http://127.0.0.1:18432/v1"| H["请求清洗 + SSRF 防护"]
    H --> I["上游中转网关"]
    I -->|"400/422 或 HTTP 200 伪装报错"| J["同请求内联降级重试"]
    J -.-> H
    I -->|"跨包截断 / CRLF 流"| K["行缓冲 SSE 流修复器"]
    K --> G
  end
```

## 分级能力探测矩阵（L1–L4）

| 探测层级 | 检测项 | 解决的问题 |
| --- | --- | --- |
| **L1 基础协议** | `nonStream`、`stream`、`streamUsage`、`finishReason` | 连通性、HTTP 200 伪装报错、缺失 `finish_reason`、静默吞掉 `stream_options.include_usage` |
| **L2 参数边界** | `maxTokensField`、`store`、`developerRole`、`temperature`、`topPMutualExclusion` | `max_completion_tokens` vs `max_tokens`、`developer` 角色报错或静默失效、`temperature + top_p` 互斥 |
| **L3 Agent 核心** | `singleToolCall`、`toolChoice`、`parallelToolCalls`、`strictSchema`、`toolResultReplay` | 拒绝 `strict: true`、拒绝 `parallel_tool_calls`、静默忽略 `tool_choice`、回放缺少 `tool.name` |
| **L4 进阶特性** | `reasoning`、`promptCaching` | `reasoning_effort` 与 DeepSeek `thinking` 方言识别、历史消息 `reasoning_content` 补全、`cache_control` 拒绝 |

### 核心工程特性

- **思考模型预算自适应**：自动识别推理模型（DeepSeek-R1/V4、o1/o3/o4、Claude Thinking、Gemini 2.5+），动态放宽探测 Token 预算（`128–256`），避免思考链吃光额度造成假阴性。
- **依赖树剪枝与 429 退避**：基础流式或单工具不通时自动跳过子探针；遇到 `429` 按 `Retry-After` 指数退避，低配中转站也能稳定探测。
- **临时冷却 vs 固化降级**：单次渠道抖动触发自愈时，默认先进入 **15 分钟临时冷却（TTL）** 保证当前轮次续命而不锁死能力；同一规则连续命中 `persistDowngradeAfterHits`（默认 2 次）后才持久化写入 DSH `llm-pi-ai` 配置。
- **413 归因边界隔离**：绝不将 `413 Payload Too Large` 或上下文超长错误误判为 `max_tokens` 上限。

## 在 DeepSeek Harness 中使用

1. 打开设置 → **「模型参数适配」** 面板。
2. 在 **「已接入模型矩阵」** 中点击 **L1–L3 快速探测** 或 **L1–L4 全量探测**，即可生成红/黄/绿能力矩阵并一键应用到 DSH 的 `llm-pi-ai` 兼容配置（支持热更新，无需重启）。
3. 可使用 **「自定义端点实验室」** 在正式接入前直接输入 `Base URL + API Key + 模型 ID` 做全套兼容排查。
4. 开启 **「本地适配代理」** 后可复制代理地址给外部客户端复用。

## 独立代理 CLI（Cursor / Claude Code / Cline 通用）

```bash
# 为任意中转站启动本地自适应适配代理
node bin/proxy.js --upstream https://your-gateway.example/v1 --port 18432

# 直接从命令行对某个模型运行 L1–L4 分级探测
node bin/proxy.js --probe https://your-gateway.example/v1 --model deepseek-v4-flash --key $API_KEY
```

## 安全与隐私保障

- **密钥零落盘**：API Key、`Bearer` Token 与鉴权请求头在写入 `profiles.json`、`events.json` 及导出诊断报告前全部自动脱敏。
- **环回与跨站防护**：DSH HTTP API（`/api/model-adapter/*`）严格校验本机环回来源、`Host` 与同源 `Origin` / `Sec-Fetch-Site`。
- **SSRF 防护**：代理默认关闭动态 `X-Target-Base-URL` 路由；开启后默认拦截环回、私网与云元数据地址（`169.254.169.254`）。

## 运行测试

```bash
node --test --test-reporter=spec test/*.test.js
```
