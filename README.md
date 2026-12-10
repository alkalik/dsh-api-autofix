<div align="center">

# 🩺 dsh-api-autofix

[English](./README.en.md)

**装上就少踩 90% 的坑：自动适配中转 API 参数，和模型报错说再见**

告别模型调用报错！自动适配第三方中转 API 参数，遇到常见报错无感自动修复，装上就能安心用。<br/>
不用折腾复杂配置，也不用懂技术细节——发消息前帮你把接口查清楚，聊到一半报错自动帮你修好并悄悄重发。

[![npm version](https://img.shields.io/npm/v/dsh-api-autofix?color=cb3837&label=npm)](https://www.npmjs.com/package/dsh-api-autofix)
[![GitHub release](https://img.shields.io/github/v/release/alkalik/dsh-api-autofix?color=blue)](https://github.com/alkalik/dsh-api-autofix/releases)
[![DSH Compatibility](https://img.shields.io/badge/DSH-0.2.0%2B-10b981)](https://github.com/deepseek-ai/deepseek-harness)
[![Tests](https://img.shields.io/badge/tests-13%2F13%20passing-brightgreen)](#%EF%B8%8F-开发与测试)
[![License](https://img.shields.io/github/license/alkalik/dsh-api-autofix)](./LICENSE)

[快速开始](#-快速开始) · [核心能力](#-全量探测与自适应矩阵) · [工作原理](#%EF%B8%8F-工作原理) · [常见问题](#-设计边界与-faq)

</div>

---

## 💡 装上之后能帮你解决什么？

接第三方中转站（OneAPI / NewAPI / 公益站 / 自定义接口）总是动不动报错？不知道怎么调 `max_tokens`、协议和模型参数？**装上它就能自动帮你兜底：**

* ✅ **和各种模型报错说再见**：遇到常见的参数不兼容（`400`/`422`）、地址填错（`404`）等问题，自动识别原因并修复重发，对话不用重来。
* ✅ **全自动无感适配参数**：中转站支持什么、不支持什么（深度思考、工具调用、上下文上限等），自动帮你对齐到最稳的配置，不用自己一个个试。
* ✅ **一键体检，提前避雷**：新接一个中转站，点一下就能测出它到底能不能正常跑 Agent、有没有“表面正常实际吞参数”的暗坑。
* ✅ **零配置、可随时还原**：装上即生效，不需要改代理或端口；不满意随时在设置里**一键还原**原来的配置。

<details>
<summary>🔍 展开查看常见的 5 类中转 API 踩坑场景（技术细节）</summary>

普通聊天网页只发最基础的 `model` + `messages`，几乎不踩坑；但 **DeepSeek Harness** 作为 Coding Agent，每次对话都会把**流式计费、系统角色、严格 JSON Schema 工具调用、深度思考、提示词缓存、视觉输入**拉满，导致第三方中转站容易出现：

* ❌ **刚填完就 404/405**：Base URL 多粘了 `/chat/completions` 或漏了 `/v1`，协议选错，或者模型名和站内差一个版本号。
* ❌ **发第一句话就 400**：`max_tokens` 填大了、`store` 不认识、`temperature` 和 `top_p` 互斥、发了 `developer` 角色被拒。
* ❌ **表面 200，背地“阳奉阴违”**：中转站悄悄吞掉 `developer` 系统指令、`stream_options` 账单或 `tool_choice`；甚至在 HTTP 200 流式响应里塞一条 `{"error": ...}`。
* ❌ **能聊天，但一改代码/调工具就崩**：不支持 `strict: true` / `parallel_tool_calls`，或者深度思考模型多轮回放时 `reasoning_content` 缺失/多余。
* ❌ **聊到第 20 轮突然翻车**：中转站后台切换渠道导致参数突然不兼容，或者标称 128K 上下文实际只有 32K。

> **核心理念：Best-Effort（尽力而为）对齐真实链路**  
> 不盲信源模型官方文档，而是把 DSH 配置精准对齐到**当前中转站真实支持的能力交集**——能开的高级特性尽量开，不支持的自动降级保底，并支持**一键还原适配前原始配置**，确保任何可用 API 都能稳定、放心地跑起来。

</details>

---

## ✨ 四大核心特性

### 1. 接入前置纠错（少走 80% 配置弯路）
* **URL 自动清洗与补全**：自动剥离误粘贴的 `/chat/completions`、`/responses`、`/messages`、`:generateContent` 后缀与多余斜杠；遇 `404` 自动试探补全 `/v1`。
* **协议自动回退建议**：配置的协议（如 `openai-responses`）返回 `404/405` 时，自动试探备选协议并在面板给出一键切换建议。
* **模型选型与纠错**：实验室支持一键拉取 `/v1/models` 下拉选型；Model ID 报 `404` 时自动给出 Top 3 相似模型名建议。

### 2. L1–L4 分级体检引擎（低成本 + 抓“静默失效”）
* **极低探测成本**：基础探针仅发送极短文本与 `max_tokens=16`；按依赖树自动剪枝（L1 不通则跳过后续），默认间隔 `200ms` 并尊重 `429 Retry-After` 指数退避，防止触发风控。
* **防推理/工具假红灯**：L3（工具）与 L4（深度思考）探针自动放宽至 `128–256` Token 预算，兼容仅输出 `reasoning_content` 的思考模型。
* **对照实验抓静默失效**：不只看 HTTP 状态码——实测流尾是否真返回 `usage`、通过同指令对照实验验证 `developer` 是否被静默忽略、检查强制 `tool_choice` 是否真触发 `tool_calls`、识别流内 HTTP 200 伪装报错。
* **清晰分级提示**：L3 基础单工具失败时顶部直接警示「仅支持对话，不建议用于 Agent」；L4 进阶能力不支持时以灰/黄灯标为「不适用」，避免与故障红灯混淆。

### 3. 运行期无感自愈与被动学习（纯 DSH 原生零代理）
* **零端口、零配置**：直接挂载 DSH 原生 Cordis 钩子（`agent/request`、`llm/stream`、`agent/request-error`），无需启动本地代理或修改 Base URL。
* **报错无感续命**：长对话中遇到中转站突发 `400/422`，规则引擎秒级定位肇事参数 → 经过协议白名单安全校验 → 热更新 DSH `llm-pi-ai` 配置（含禁用无效 `cacheRetention`）→ 触发 `{ kind: 'retry' }` 悄悄重发当前步，对话不中断。
* **双轨上限自适应**：
  * **`maxTokens` 显式 + 隐式同化**：报错时直接提取上限；若中转站静默削平输出长度（多次低位命中 `finish_reason: length` 且远未触及总窗口），自动同化为真实上限（安全底线 `≥ 2048`），替你匀出更多 `input_tokens` 记忆空间。
  * **`contextWindow` 被动学习**：严禁烧钱发大文本探测，仅在运行期捕获超限报错时提取真实窗口上限并同步配置（不触发原地死循环重试）。
* **多渠道防抖动 + 一键回滚**：支持冷却恢复机制（连续命中阈值前仅做临时覆盖，默认 15 分钟冷却自动恢复），避免单次渠道抽风永久锁死能力；每次修改前自动保存原始配置快照，面板可**一键还原适配前配置**。

### 4. 安全与可分享诊断
* **协议白名单门控**：严格对齐 `@deepseek-ai/dsh-llm-pi-ai` 的 4 大协议白名单，绝不向宿主写入非法配置字段；并发写操作采用串行队列与临时文件原子落盘，无惧多子 Agent 并发冲突。
* **零泄露脱敏导出**：一键导出 JSON 兼容性诊断报告，自动脱敏所有 `sk-` 密钥、`Bearer Token`、`x-api-key` 及 URL Query Key，放心发群排查或提 Issue。

---

## ⚙️ 工作原理

插件以 **纯 DSH 原生双链路** 运行，覆盖 **4 种主流协议**（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`）：

```mermaid
flowchart LR
    subgraph Control["控制面 · 事前体检与实验室"]
        UI["DSH 设置面板<br/>红/黄/绿矩阵 & 实验室"] -->|SSE 实时进度| Prober["分级探针 prober.js<br/>前置纠错 + L1~L4 剪枝"]
        Prober --> Store["本地档案库<br/>~/.dsh/model-adapter/"]
    end

    subgraph Runtime["数据面 · DSH 原生运行时钩子"]
        Req["agent/request<br/>钳制 maxTokens & 深层清洗"] --> LLM["中转站 / LLM"]
        LLM --> Stream["llm/stream<br/>漂移监测 / 伪装200报错 / 隐式上限同化"]
        LLM -.->|400 / 422 报错| Err["agent/request-error<br/>规则归因 + 冷却防抖 + 413保护"]
    end

    Store <--> Schema["compat-schema.js<br/>协议白名单门控"]
    Err --> Schema
    Schema -->|串行队列热更新 + 原始快照| DSH["DSH llm-pi-ai 配置"]
    Err -.->|"{ kind: 'retry' } 无感重发"| Req
```

---

## 📊 全量探测与自适应矩阵

| 层级 / 阶段 | 覆盖项 | 判定方式 | 自动修复 / 适配动作 |
| :--- | :--- | :--- | :--- |
| **前置纠错** | `baseURL`、协议方言、`modelId` | 规则清洗 + 404/405 回退试探 + `/v1/models` 模糊匹配 | 面板一键切换正确地址、协议与模型名 |
| **L1 基础协议** | 非流式 / SSE 连通、`finish_reason`、`stream_options.include_usage`、流内伪装报错 | 显式报错 + 流尾 `usage` 实测 + 行缓冲 JSON 解析 | 关闭不支持的 `include_usage`，标记异常流协议 |
| **L2 参数与模态** | `max_tokens` vs `max_completion_tokens`、`store`、`developer` vs `system`、`temperature`/`top_p` 互斥、视觉 `1x1 PNG` | 显式报错 + 同指令对照实验 + 强制非默认采样测试 (`0.7`/`0.9`) | 字段切换、角色降级、优先保留 `temperature` 剥离 `top_p`、关闭不支持的视觉 `input` |
| **L3 Agent 工具** | 单工具调用、`tool_choice`、`parallel_tool_calls`、`strict: true`、多轮工具回放（如 `requiresToolResultName`） | 放宽 Token 预算实测 + 校验真实 `tool_calls` 结构 | 同步 `compat` 并清洗不支持的工具高级开关；基础工具不可用时顶部警示 |
| **L4 思考与缓存** | `reasoning_effort` / `thinking` 方言、双向 `reasoning_content` 回放、`cache_control` | 放宽至 256 Token 实测 + 多轮带思考工具回放 | 对齐思考方言与双向回放策略；关闭 `cacheRetention` 并移除 `cacheControlFormat` |
| **运行期自愈** | `maxTokens` 超标与静默削平、`contextWindow` 超限、`413` 体积超限、多渠道漂移 (`driftCount`)、自定义正则规则 | 报错提取 + `llm/stream` 旁路观测 + 冷却防抖 | 热更新 `llm-pi-ai` 并触发 `{ kind: 'retry' }`；`413` 独立诊断绝不误降 `maxTokens` |

---

## 🚀 快速开始

### 环境要求
* **DeepSeek Harness**：`0.2.0-rc.1` 及以上版本（兼容 `0.2.x` 与正式版）

### 安装方式

**方式一：通过 DSH 插件市场安装**
1. 打开 DeepSeek Harness → 进入 **插件** 页面。
2. 搜索 `dsh-api-autofix`（或「API 兼容体检与自愈」）并点击安装。
3. 重载 / 重启 DSH 即可生效。

**方式二：命令行安装**
```bash
# 从 npm 或 GitHub 安装到 DSH
dsh plugin add dsh-api-autofix
# 或
dsh plugin add github:alkalik/dsh-api-autofix
```
安装后确保插件已加入当前 Profile 的 `dsh.profile.bundles` 并重启 DSH。

### 3 步上手使用
1. 打开 DSH **设置 → 模型参数适配（Model Adapter）**。
2. 在已配置模型列表中点击 **「L1–L4 全量探测」**（或在下方 **「自定义端点实验室」** 中先拉取 `/v1/models` 实测，确认无坑再保存）。
3. 查看红/黄/绿能力矩阵，点击 **「应用兼容配置到 DSH」**；此后正常写代码即可，运行期遇到中转站突然抽风报错，插件会自动在后台接管自愈（如需撤销改动，可随时点击「还原适配前配置」）。

---

## 🤔 设计边界与 FAQ

<details>
<summary><b>1. 装了这个插件，以后就再也不会遇到任何报错了吗？</b></summary>

不是的。插件专注解决**参数与协议不兼容**问题（各类 `400`/`422` 与静默失效）。以下问题属于服务本身故障，插件会如实提示，无法凭空修复：
* `401` API Key 错误、`402/403` 余额不足或无权限；
* `500/502/503` 中转站服务器崩溃、断网超时；
* 中转站底层模型本身彻底不支持工具调用（插件会在面板提示「仅支持对话，不建议用于 Agent」帮你止损）。
</details>

<details>
<summary><b>2. 为什么不在体检时直接测出真实的 <code>contextWindow</code>（上下文窗口）？</b></summary>

主动探测 64K / 128K 上下文需要构造数万 Token 的垃圾文本去撞墙，单次体检就会烧掉大量额度且极易触发中转站风控封号。因此本插件采用**零成本被动学习**：仅当日常长对话真实触发上下文超限报错时，从报错信息中精准提取真实上限并写入配置，同时禁用原地重试以防死循环。
</details>

<details>
<summary><b>3. 遇到 <code>413 Payload Too Large</code> 会不会把我的 <code>maxTokens</code> 越改越小？</b></summary>

不会。`413` 通常是由中转站前置 Nginx 限制单次请求体大小（例如发送高清大图或超长上下文）引起的，插件内置了独立的非参数错误分类器（`classifyNonParamError`），严禁将 `413` 误归因到 `maxTokens`。
</details>

<details>
<summary><b>4. 插件会上传我的 API Key 或对话内容吗？</b></summary>

**绝不上传任何数据。** 所有探测请求均从你的本地 DSH 直接发往你自己配置的中转站；所有档案和日志仅保存在本地 `~/.dsh/model-adapter/`；导出诊断报告时会自动剥离 `sk-`、`Bearer`、`x-api-key` 与 URL 鉴权参数。
</details>

---

## 🛠️ 开发与测试

```bash
# 克隆仓库
git clone https://github.com/alkalik/dsh-api-autofix.git
cd dsh-api-autofix

# 运行单元测试（覆盖 L1-L4 探针、前置纠错、自愈规则、配置快照回滚与并发写锁）
node --test --test-reporter=spec test/*.test.js
```

### 核心模块一览
```text
dsh-api-autofix/
├── index.js                 # 插件主入口与 Cordis 导出
├── client.js                # DSH 设置页可视化诊断面板与实验室 UI
├── cordis.patch.yml         # DSH Bundle Cordis 注册清单
├── locale/                  # zh.json / en.json 中英文本地化元数据
├── src/
│   ├── core/
│   │   ├── prober.js        # 前置纠错 + L1–L4 分级探测引擎
│   │   ├── error-rules.js   # 错误驱动自愈规则库、413 保护与冷却防抖
│   │   ├── compat-schema.js # 4 大协议白名单门控与配置合成
│   │   ├── fingerprint.js   # Base URL 规范化、SHA256 指纹与脱敏
│   │   └── store.js         # 原子落盘持久化与脱敏报告导出
│   └── dsh/
│       ├── plugin.js        # DSH 原生三钩子挂载、回滚与 Loopback SSE API
│       └── settings-sync.js # llm-pi-ai 串行化热更新队列与快照回滚
└── test/adapter.test.js     # 13 项单元与模拟网关集成测试
```

---

## 🤝 反馈与贡献

遇到没见过的奇葩中转站报错？欢迎提交 Issue 一起完善内置规则库！  
建议直接点击插件面板中的 **「导出脱敏报告」**，将生成的 JSON 粘贴到 Issue 中（已自动去除密钥），可以极快定位并补充对应规则。

## 📄 License

[MIT](./LICENSE)
