# CodeBuddy CN 协议规格（genie 5.1.0 / 兼容 3.10.0 起的旧客户端）

> 证据基线：2026-11-20（旧，3.10.0）；2026-12-23 复核并升级到本机 CodeBuddy CN 5.1.0
> （`coding-copilot` 5.1.0，含内置 `@tencent/turing-shield-sdk` 1.6.3 / 原生库 2.81.5，
> `@tencent-ai/agent-harness` 0.2.0-snapshot）。扩展 bundle 静态还原 + 本机日志 + 代理实测
> （真实请求成功）。
> 标注：`【已知】` 有实测/代码证据；`【待验证】` 尚未确认；`【决策】` 本实现的选择。
> 本文是 codebuddy provider 的逐字规格；实现与本文冲突时，以实测为准并回写本文。

---

## 0. 最小可用调用

```http
POST https://copilot.tencent.com/v2/chat/completions
Content-Type: application/json
Content-Encoding: gzip
Accept: text/event-stream
Authorization: Bearer <accessToken>
X-User-Id: <uid>
X-Product: SaaS
X-Env-ID: production
X-IDE-Type: CodeBuddyIDE
X-IDE-Name: CodeBuddyIDE
X-IDE-Version: 1.106.1
X-Product-Version: 3.10.0
User-Agent: CodeBuddy/3.10.0
X-Trace-ID: <32hex>
X-Request-ID: <32hex>
X-Conversation-ID: <32hex>
X-Conversation-Request-ID: <32hex>
X-Conversation-Message-ID: <32hex>
X-Agent-Intent: chat
X-Model-ID: hy4flash-free
X-Domain: www.codebuddy.cn
```

Body（gzip 前）是标准 OpenAI Chat 请求；`stream` 必须为 `true`。实测：

- `stream:false` → HTTP 400，`code 11101`，`msg: "Non-stream chat request is currently not supported"`。
- `stream:true` → HTTP 200，`Content-Type: text/event-stream`，标准 `data:` 行，末尾 `[DONE]`。
- 不带 `X-Device-Token` 实测可成功（该账号/通道当前不强制）。

## 1. 端点

| 用途 | 方法与路径 | 证据 |
|---|---|---|
| 推理（agent） | `POST /v2/chat/completions` | 实测 200 |
| 代码补全 | `POST /v2/completions` | bundle |
| 向量 | `POST /v2/embeddings` | bundle |
| 云端产品配置 | `GET /v3/config?repos=` | 实测 200，返回 `enterpriseId/productFeatures/productFeaturesConfig`（不含 models） |
| Agent 列表 | `GET /v2/agents` | 实测 200，返回 craft/editAgent/tests/workspace 及其 commands |
| 消息中心 | `GET /v2/msg-center/message/summary` | 实测 200，`poll_interval:30` |
| 刷新 token | `POST /v2/plugin/auth/token/refresh` | bundle |
| 登录态 | `GET /v2/plugin/auth/token?state=`、`GET /v2/plugin/login/account?state=` | bundle |
| 排队 | `POST /v2/chat/queue/status`、`POST /v2/chat/queue/cancel` | bundle |
| 遥测 | `POST /v2/report`、`POST /llm/data/report`、`POST /v1/traces` | bundle |

`prefixPath` 只用于登录/刷新路径（`/v2/plugin/...`），不是 base path。

## 2. 鉴权与凭证

### 2.1 请求头

- `Authorization: Bearer <accessToken>`；`accessToken` 是 JWT（`eyJ...`）。
- `X-User-Id: <uid>`（uuid）。
- `X-Domain: <auth.domain>`（如 `www.codebuddy.cn`）。
- 企业账号额外：`X-Enterprise-Id`、`X-Tenant-Id`、`X-Department-Info`。

### 2.2 凭证存储（macOS）

- VSCode SecretStorage 密钥：`secret://{"extensionId":"tencent-cloud.coding-copilot","key":"planning-genie.new.accessTokencn"}`，存于
  `~/Library/Application Support/CodeBuddy CN/User/globalStorage/state.vscdb` 的 `ItemTable`。
- 值是 `{"type":"Buffer","data":[...]}`；字节格式：`v10` + 16B IV + AES-128-CBC(PKCS7) 密文。
- key = `PBKDF2(Keychain 密码, "saltysalt", 1003, 16, SHA1)`；Keychain 条目 `CodeBuddy CN Safe Storage`（账户 `CodeBuddy CN Key`）。
- 明文包含会话 JSON（`account.uid`、`auth.accessToken`、`auth.refreshToken`、`auth.expiresAt`、`auth.domain`），
  并带有一段二进制信封；本实现用容错字段提取（见 `config.ts` 的 `extractSessionFields`），不依赖整体 JSON 解析。
- `auth.accessToken` 是裸 JWT；旧版顶层 `accessToken` 可能是 `<uid>+<jwt>`，提取时需过滤含 `+` 的值。

### 2.3 刷新

`POST {endpoint}/v2/plugin/auth/token/refresh`，头：

```
Content-Type: application/json
X-Refresh-Token: <refreshToken>
X-Auth-Refresh-Source: plugin
X-Domain: <domain>
```

响应 `data` 为新的 `{accessToken, refreshToken, expiresAt, ...}`。客户端侧限流 30s；`expiresAt` 前 300s 内可刷新。

### 2.4 设备令牌（TuringShield）

> 详见下方 §2.5（5.x 起为核心风控机制）。旧结论「不带该头仍 200」仅适用于 3.10.0 时段与当前账号，
> 5.x 起需对齐注入；本代理已实现（`turing.ts`）。

## 2.5 设备风险令牌（TuringShield，5.x 新增）

> 【已知】2026-12-23 复核：新版把「设备风险令牌」纳入模型请求链路。证据：
> 扩展 bundle `TuringShieldServiceImpl`（`initialize({channelId})` + `fetchRiskDetect(true,true)`）；
> 本机日志 `[TuringShieldService] SDK initialized, channelId=109137`；
> 以及 `[PassthroughPrefixSync] ...CODEBUDDY_PASSTHROUGH_HEADER_PREFIXES=x-device-token`
> （IDE 明确把 `x-device-token` 透传给内置 harness）。

- SDK：扩展自带 `native/turing-shield`（`@tencent/turing-shield-sdk` 1.6.3，darwin/win32 预编译；
  原生库 2.81.5）。无 Linux 预编译。
- 初始化：`channelId` 国内 SaaS=**109137**、海外（codebuddy.ai）=**400101**；
  `productName`、`productVersion`、`enableKeyChainStorage:false`。
- 取值：`fetchRiskDetect(true, true)` → `{ token, length }`，token 形如 `v3:...`（约 1KB）。
- 注入头：`X-Device-Token: <token>`；失败时可发 `X-Device-Token-Error`（客户端行为，代理可省略）。
- 刷新：IDE 侧缓存约 **300s** 刷新；企业账号**跳过**（走 IP 白名单）；仅对**官方 endpoint** 注入。
- 【决策】本代理 `src/providers/codebuddy/turing.ts` 复刻该行为：
  官方 endpoint 才注入；企业账号（`credentials.enterpriseId`）跳过；`CODEBUDDY_DEVICE_TOKEN`
  固定注入；`CODEBUDDY_DEVICE_TOKEN_MODE=auto|off|env` 控制；取不到则退化为不带头、**不阻断主流程**。

### 2.5.1 风控相关错误码

- `10081`【已知】：IP 访问受限（IDE 收到即登出，提示“IP Access Restricted…联系企业管理员”）。
  代理归一为 **403**，不自动重试、不刷 token（避免放大触发）。
- 【待验证】其它“风控/无设备令牌”类拦截的精确 code：本机账号/时段未复现（现网全 200），
  待补触发样本后追加精确识别。

## 3. 请求头集合（实测/代码确认）

| 头 | 值 | 说明 |
|---|---|---|
| `Content-Type` | `application/json` | 固定 |
| `Content-Encoding` | `gzip` | 启用 gzip 时固定；body 始终压缩（小 body 同步、≥65536 异步） |
| `Accept` | `text/event-stream` | chat 路径 |
| `Authorization` | `Bearer <token>` | 鉴权 |
| `X-User-Id` | `<uid>` | 鉴权 |
| `X-Product` | `SaaS` / `enterprise` | deploymentType |
| `X-Env-ID` | `production` | 环境路由 |
| `X-IDE-Type` | `CodeBuddyIDE` | 由 platform 推导 |
| `X-IDE-Name` | `CodeBuddyIDE` | platform |
| `X-IDE-Version` | `1.106.1` | IDE 版本 |
| `X-Product-Version` | `3.10.0` | 扩展版本 |
| `User-Agent` | `CodeBuddy/3.10.0` | `/v3/config` 会校验 UA 中的产品版本；`CodeBuddy/<v>` 与 `CodeBuddyIDE/<v>` 实测均 200 |
| `X-Trace-ID` | 32hex | 每次请求 |
| `X-Request-ID` | 32hex | 用户回合 |
| `X-Conversation-ID` | 32hex | 会话 |
| `X-Conversation-Request-ID` | 32hex | 同 requestId |
| `X-Conversation-Message-ID` | 32hex | 每条消息/step |
| `X-Agent-Intent` | `chat` / `ask` / `craft` / 自定义 | agent 名 |
| `X-Model-ID` | 模型 id | 直接透传 |
| `X-Domain` | `<domain>` | 有值时 |
| `X-Device-Token` | `<token>` | 可选 |
| `X-Agent-Type` / `X-Root-Request-ID` / `X-Parent-Conversation-ID` | 子 agent 才用 | 顶层不发 |
| `X-Session-ID` | 补全路径用 | agent 路径不发 |
| `X-Private-Data` | `true`（内置模型默认；自定义/selfhosted 删除） | 5.x 新增；本代理默认发 `true` |
| `X-Agent-Purpose` | `conversation` 等（按场景） | 5.x 新增 |
| `X-Agent-Runtime` | `local-agent`/`cloud-agent`/`agent-agent` | 5.x 新增 |
| `X-Agent-Core` | `agent-cli` | 5.x 新增 |
| `X-Agent-Type` | `main`/`subagent`/`auxiliary`/`compaction`/`team` | 5.x 新增 |
| `X-Feature-Module` | 由 ideType/ideName 推导 | 5.x 新增（本代理暂未发，待验证） |
| `traceparent` / `b3` / `X-B3-TraceId` / `X-B3-SpanId` / `X-B3-Sampled` | OTel/W3C tracing | 5.x 新增；本代理按 X-Trace-ID 派生 |
| `X-Request-Trace-Id` | 每请求 uuid | 5.x 扩展拦截器注入；本代理用 messageId |

`X-IDE-Type`、`X-IDE-Name`、`X-IDE-Version`、`X-Product-Version` 由 `CustomHeadersHttpProxyInterceptor` 注入；
`X-Request-Trace-Id` 是另一个每请求 uuid（axios 拦截器），与 `X-Trace-ID` 不同。

## 4. 请求体

- 标准 OpenAI `ChatCompletionRequest`：`model`、`messages`、`tools`、`tool_choice`、`stream`、`max_tokens` /
  `max_completion_tokens`、`temperature`、`top_p`、`frequency_penalty`、`presence_penalty`、`seed`、`stop`、
  `response_format`、`reasoning_effort`、`parallel_tool_calls`、`user`、`metadata`、`store`、`extra` 等。
- `messages`：`system` / `user` / `assistant` / `tool`；assistant 可带 `tool_calls`；tool 带 `tool_call_id`、`name`。
- `stream` 恒为 `true`；`stream_options` 不发送（客户端 `includeUsage` 未配置）。
- `max_tokens` 对 `gpt-5*`、`o1/o3/o4`、`gpt-4.1` 改为 `max_completion_tokens`。
- `temperature`：模型有 `temperature` 时透传（如 `hy4flash-free` 0.9）；纯推理模型无值时不发送。
- 不发送 conversationId / requestId / messageId / agent / 工作区信息；这些只在头里。
- gzip：`enableRequestBodyGzip` 为真时始终压缩，头 `Content-Encoding: gzip`；阈值 65536 只影响同步/异步实现。

示例（gzip 前）：

```json
{
  "model": "hy4flash-free",
  "messages": [
    {"role": "system", "content": "<system_prompt>...</system_prompt>"},
    {"role": "user", "content": "hello"}
  ],
  "stream": true,
  "max_tokens": 4096,
  "temperature": 0.9,
  "tools": [{"type": "function", "function": {"name": "read_file", "description": "...", "parameters": {"type": "object"}}}],
  "tool_choice": "auto"
}
```

## 5. 响应（SSE）

标准 OpenAI chunk：

```json
data: {"id":"gen-...","model":"hy4-flash-free","object":"chat.completion.chunk","created":1795185090,"choices":[{"index":0,"delta":{"role":"assistant","content":"","reasoning_content":"...","function_call":null,"refusal":"","tool_calls":[],"extra_fields":null},"logprobs":null,"finish_reason":""}],"usage":null}

data: {"id":"gen-...","model":"hy4-flash-free","object":"chat.completion.chunk","created":1795185090,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"chatcmpl-tool-...","type":"function","function":{"name":"get_weather","arguments":""}}]},"finish_reason":""}],"usage":null}

data: {"id":"gen-...","model":"hy4-flash-free","object":"chat.completion.chunk","created":1795185090,"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":198,"completion_tokens":56,"total_tokens":254,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":41}}}

data: [DONE]
```

- `reasoning_content`：思考增量（`hy4flash-free` 只有 reasoning + content 两段）。
- `tool_calls`：首帧给 `id` + `function.name`，后续帧给 `arguments` 分片；`finish_reason:"tool_calls"`。
- `usage`：最后一帧；`prompt_tokens_details.cached_tokens`、`completion_tokens_details.reasoning_tokens`。`prompt_tokens` 为**总输入**，下游转 Anthropic 时必须扣除缓存分项得到 `input_tokens`（见 R37）。
- `prompt_tokens_details.cache_creation_tokens`：【待验证】上游规格未记录；若缺失按 0 处理，不伪造数值。
- 模型名会被服务端归一化（请求 `hy4flash-free` → 响应 `hy4-flash-free`），属正常。

## 6. ID 与会话

| ID | 生成 | 粒度 | 复用 |
|---|---|---|---|
| `conversationId` | 32hex（uuid v4 去连字符） | 一个本地会话 | 会话内复用 |
| `requestId` | 32hex | 一个用户回合（可含多 step） | 同回合内复用 |
| `messageId` | 32hex | 一条 assistant 消息 / 一次 step | 每次请求新生成 |
| `X-Trace-ID` | 32hex | 每次请求 | 新生成 |

- 会话历史本地保存（`genie-history`），服务端无 conversation API；代理无需同步会话。
- 代理用 `x-codebuddy-session`（或 `body.user`）映射到 `conversationId`；新 user 消息 → 新 `requestId`。

## 7. Agent 提示词

- 模板源在 5.1.1+ 为 `CodeBuddyExtension/Data/Public/agent-harness/product/product-config-*.json.configuration.prompts`（回退 `product.json.prompts`），按 `tags` 选模型变体；`craft-agent-prompt` / `ask-agent-prompt`。
- 5.1.1 使用 Nunjucks 模板（`{% set/if %}`，`autoescape:false`）；`ask-agent-prompt` 与 `craft-agent-prompt` 含条件块。
- 变量：5.1.1 为 `modelName`、`modelId`、`language`、`settings`（含 `enabledPlugins`/`sandbox`）、
  `platform`、`genieProcessFold`、`PluginAgentPrompt`；旧版 `ModelNamePrompt`、`ClawMemory_1..3`、
  `CodebaseSearchContext`、`AgentsArtifactsPrompt`、`ResultPresentationPrompt`、
  `ToolResultPresentationPrompt`、`subAgentPrompt` 仍兼容填充。
- 发送前包一层：`<system_prompt>\n...\n</system_prompt>`（可选 `<special_instructions>`）。
- `chat` agent 无 `instructions`；代理的 `chat` profile 不注入系统提示词。
- 实测 craft profile：`hy4flash-free` + 默认 craft 模板 → `prompt_tokens≈1550`，请求成功。

## 8. 模型目录

- 真实客户端的数据源是运行时产品配置与云端产品配置合并。5.1.1 起：
  - `CodeBuddyExtension/Data/Public/cloud-product-cache/*.json` 保存云端模型/agents（本机 30 个模型）；
  - `CodeBuddyExtension/Data/Public/agent-harness/product/product-config-*.json` 保存 resolved product
    （`configuration.models`/`agents`/`prompts`/`productVersion`/`platformVersion`）；
  - 旧版 `state.vscdb` 的 `cloud_product_config_cache` 仅作 5.1.0 及更早回退。
- `/v3/config` 实测只返回 `enterpriseId/productFeatures/productFeaturesConfig`；`/v2/agents` 返回
  agent 配置但不含 models；因此模型目录以云端/运行时产品配置为主。
- 代理加载顺序：新版 `cloud-product-cache`（按 uid/scope）→ 新版 `product-config-*.json` →
  旧 vscdb 缓存 → `product.json.models` + agent models + 观测模型。`CODEBUDDY_PRODUCT_CACHE=0` 可强制回退。
- 未知模型名仍透传给上游，由上游校验。

## 9. 错误与重试

| 场景 | 上游 | 代理行为 |
|---|---|---|
| 非流式请求 | 400 `code 11101` | 归一为 400 + 原文 message |
| 401 | 401 / body code 401 | 刷新 token 重试一次；失败返回 401 + 重新登录提示 |
| 429 | 429 / `code 14003` 等 | 归一为 429；首版不自动退避 |
| 排队 | `code 6020/6021/6022` | 首版返回错误；后续可接 `/v2/chat/queue/status` |
| 5xx | 5xx | 归一为 502 |

错误体常见字段：`code`、`msg`、`displayMsg.{en,zh,zh-hant}`、`requestId`、`retry_policy`、`actions`。

## 10. 拟真度检查单

- [x] URL `/v2/chat/completions`、gzip body、`Content-Type/Accept`
- [x] Bearer + `X-User-Id` + `X-Domain`
- [x] `X-IDE-*`、`X-Product-Version`、`X-Product`、`X-Env-ID`
- [x] `User-Agent: CodeBuddy/<version>`
- [x] `X-Trace-ID`/`X-Request-ID`/`X-Conversation-ID`/`X-Conversation-Request-ID`/`X-Conversation-Message-ID`
- [x] `X-Agent-Intent` + `X-Model-ID`
- [x] 32hex ID 格式与会话复用
- [x] craft/ask 系统提示词信封
- [x] `X-Device-Token`（5.x：默认注入 TuringShield token；企业/非官方 endpoint 跳过）
- [x] 5.x 场景头 `X-Agent-Purpose/Runtime/Core/Type` + `X-Private-Data` + tracing 段
- [x] 真实 `X-IDE-Version`（genieVersion）与三段式 `User-Agent`
- [ ] `X-Feature-Module` 精确取值（待验证）
- [ ] TLS/JA3 指纹（Bun vs Electron，残余）
- [ ] 遥测/消息中心轮询（首版未做）

## 11. 未决问题

1. ~~模型目录（23 个）的真实下发接口~~：已从本机 `cloud_product_config_cache` 读取（24 个）；云端独立 HTTP 列表端点仍未发现。
2. ~~`X-Device-Token` 的生成~~：已用扩展自带 `native/turing-shield` 在 Bun 下验证可产出 token；
   是否对所有账号成为硬门槛仍【待验证】（本机当前非硬门槛）。
3. `ResultPresentationPrompt` / `ToolResultPresentationPrompt` / `AgentsArtifactsPrompt` 的取值。
4. 请求头完整顺序与 `X-Request-Trace-Id` 的关系（HTTP/2 hpack 层不可见）。
5. 多账号/企业账号的差异化头（`X-Enterprise-Id` 等）。
6. 排队协议的 `retry_after` / `queue_position` 结构。