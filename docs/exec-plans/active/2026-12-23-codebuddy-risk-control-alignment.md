# 2026-12-23 CodeBuddy 5.x 风控升级对齐（设备令牌 + 拟真头）

类型：变更
状态：开发中
Owner：wayne
所属模块/入口：`src/providers/codebuddy/turing.ts`（新增）、`client.ts`、`config.ts`、`openai.ts`、`index.ts`、`types.ts`
功能卡：[codebuddy-provider](../../product-specs/codebuddy-provider.md)
分支：`feat/codebuddy-risk-control-alignment`

## 1. 摘要

CodeBuddy CN 升级到 **5.1.0**（扩展 `coding-copilot` 5.1.0，内置 `@tencent/turing-shield-sdk`
1.6.3 / 原生库 2.81.5、`@tencent-ai/agent-harness` 0.2.0-snapshot）。新版在模型请求链路上
引入**设备风险令牌（TuringShield）**与一批**拟真请求头**。本变更让代理对齐这两块，避免被上游
风控判定为非官方客户端。

## 2. 变更理由与证据

- **设备令牌【已知】**：扩展 bundle `TuringShieldServiceImpl` 调 `initialize({channelId})` +
  `fetchRiskDetect(true,true)`，把 token 放 `X-Device-Token`；本机日志出现
  `[TuringShieldService] SDK initialized, channelId=109137`。
- **设备令牌透传【已知】**：5.1.0 日志 `[PassthroughPrefixSync] ...CODEBUDDY_PASSTHROUGH_HEADER_PREFIXES=x-device-token`
  贯穿 `main.log` 与每个窗口的 `codebuddyNativeChatWorker.log`，证明 `x-device-token` 是新版
  请求链一等公民。
- **拟真头【已知】**：harness `244.cjs` 的 `prepareContext` 会设置
  `X-Agent-Purpose/Runtime/Core/Type`、`X-Private-Data`、`traceparent`/`b3`/`X-B3-*`、
  `X-Request-Trace-Id`；`X-IDE-Version` 取 `product.json.genieVersion`（=5.1.0）。本机日志
  `IDE headers set: Type=CodeBuddyIDE, Name=CodeBuddyIDE, Version=5.1.0` 佐证。
- **IP 受限错误码【已知】**：`index.js` 对 `code 10081` 执行 `showMessageAndLogout`
  （"IP Access Restricted…联系企业管理员"）→ 视为 IP 白名单/风控拦截。
- **本地日志现状【已知】**：`logs/any2api*.log` 与 CodeBuddy 应用日志中**没有** `10081`/`Request blocked`/
  「风控」记录；出现的上游错误是 codearts 的 `429 APIG.0308`、`401 APIG.0301`、CodeBuddy 的
  `401 Session has been revoked`、`1001 AGENT_INVOKABLE_CUSTOM_MODEL_NOT_FOUND`、
  `getaddrinfo ENOTFOUND` 等，均非风控。**说明「一调用就触发风控」未能在本机账号复现**，
  推测按账号/地区/模式灰度生效。

## 3. 行为 / 变更点

- **新增 `turing.ts`**：`createTuringProvider()` 复刻设备令牌：
  - 官方 endpoint 才启用；`channelId` 国内 109137 / 海外 400101；
  - `initialize` + `fetchRiskDetect(true,true)`，缓存约 5 分钟刷新；
  - 失败/超时/无 token 一律**退化不带头、不抛错、不阻断主流程**；
  - 模式：`CODEBUDDY_DEVICE_TOKEN_MODE=auto|env|off`；`CODEBUDDY_DEVICE_TOKEN` 固定注入。
- **`client.ts` / `buildHeaders`**：
  - `X-IDE-Version` 改用真实 `ideVersion`（genieVersion），不再硬编码 `1.106.1`；
  - `User-Agent` 三段式 `CodeBuddyIDE/<ide> CodeBuddy/<product>[ Agent/CBC/<harness>]`；
  - 新增 `X-Agent-Purpose/Runtime/Core/Type`、`X-Private-Data:true`、`traceparent`/`b3`/`X-B3-*`、
    `X-Request-Trace-Id`（`CODEBUDDY_HEADER_FIDELITY=0` 可关闭）；企业账号补 `X-Enterprise-Id`/`X-Tenant-Id`。
- **`config.ts`**：读 `product.json.genieVersion`→`ideVersion`、读 harness package 版本→`harnessVersion`；
  从会话/环境提取 `enterpriseId`。
- **`openai.ts`**：按当前凭证解析设备令牌（企业账号 / 非官方 endpoint 跳过）；`10081` 归一为 403
  （不重试、不刷 token）。
- **`index.ts`**：官方 endpoint + `auto` 模式挂载 provider 并预热。

## 4. 影响范围与非目标

**受影响**：`src/providers/codebuddy/{turing.ts,client.ts,config.ts,openai.ts,index.ts,types.ts}`、
`*.test.ts`、`protocol-spec.md`、`README.md`、本文件。

**本次不做**：`X-Feature-Module` 精确值（待验证）；请求体 `extra_vars`/`extra_fields._meta` 注入
（实测非必需，列待验证）；TLS/JA3 指纹；Linux 设备令牌（无预编译，优雅降级）。

## 5. 验证与观测

- `bun test` → **442 pass / 0 fail**（含新增 `turing.test.ts` 12 例、`client.test.ts` 拟真头/回滚 4 例、
  `config.test.ts` 版本提取 2 例）。
- `bun build src/index.ts --target=bun`、`tsc --noEmit`、`bun scripts/check-docs-links.ts` 全过（`bun run check`）。
- 端到端（临时 :8788 实例，真实凭证）：启动即 `设备令牌：SDK 初始化完成 channelId=109137` +
  `已刷新（len≈1030）`；`/codebuddy/v1/chat/completions` → **200**（`content: OK`）。
- Wire 头抽查（脱敏）：`X-Device-Token: v3:…(1030)`、`X-IDE-Version: 5.1.0`、
  `User-Agent: CodeBuddyIDE/5.1.0 CodeBuddy/5.1.0 Agent/CBC/0.2.0-snapshot-…`、`traceparent`/`b3`/`X-B3-*` 齐全。
- 不改变 codearts；不改变 codebuddy 请求/响应体语义与流式/非流式行为。

## 6. 回滚方案

- `CODEBUDDY_DEVICE_TOKEN_MODE=off` 关闭设备令牌；`CODEBUDDY_HEADER_FIDELITY=0` 关拟真头
  → 回到旧头集合；删除 provider 挂载即完全回退。无持久化状态。

## 7. 风险与未决问题

| 风险 / 未决 | 影响 | 处理 |
|---|---|---|
| 风控触发的精确 code 未知（本机未复现） | 无法精确识别非 10081 的风控码 | 已实现 10081 + 通用 4xx/429 归一；待补触发样本 |
| 设备令牌是否对所有账号成为硬门槛 | 拿不准是否必带 | 默认带；`off` 可关；企业跳过 |
| `X-Feature-Module` 取值未定 | 拟真度略低 | 暂不发送，标【待验证】 |
| Linux 无 TuringShield 预编译 | Linux 部署无设备令牌 | 自动降级不带头；README 标注平台边界 |
| 设备指纹属敏感机制 | 合规边界 | 仅对齐官方客户端行为，不伪造 |

## 8. 关联与证据

- 代码：`src/providers/codebuddy/turing.ts`、`client.ts`、`config.ts`、`openai.ts`、`index.ts`、`types.ts`
- 规格：`src/providers/codebuddy/protocol-spec.md` §2.5、§3、§10、§11
- 本机证据：CodeBuddy CN 5.1.0 扩展 bundle / harness `244.cjs`、`agent-server.cjs`；
  `~/Library/Application Support/CodeBuddy CN/logs/*` 的 `TuringShieldService` 与 `PassthroughPrefixSync`
