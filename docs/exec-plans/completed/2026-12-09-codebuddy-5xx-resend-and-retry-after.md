# CodeBuddy 5xx 重发与配额 429 Retry-After

类型：变更（CodeBuddy provider 传输层与门面）
状态：已实现并验证（`bun run check` 通过）
Owner：wayne
所属模块/入口：`src/providers/codebuddy/client.ts`、`src/providers/codebuddy/openai.ts`
功能卡：无（可靠性修复，不新增产品能力）
关联：[codebuddy 上游规格 §9](../../../src/providers/codebuddy/protocol-spec.md)
验证命令：`bun run check`（`bun test` + `bun build src/index.ts --target=bun` + `tsc --noEmit` + `bun scripts/check-docs-links.ts`）

## 1. 摘要

对 `~/logs/request-records/`（2026-11-27 ~ 12-09，4462 条请求记录）做全量分析后确认的两处可靠性缺口：

1. **上游 5xx 不重试**：4 次上游 520（APISIX 网关空 body、13–32ms 内返回，请求未进入模型执行）被直接归一为 502 透传客户端，且错误 message 为空字符串。
2. **配额 429 无退避信号**：6 次 429（body `code 6004`，含 `resetAt`）返回客户端时不带 `Retry-After`，客户端只能盲重试（实测 30–90s 内同尺寸重发，甚至 1.2MB 请求体在 79ms 被拒）。

## 2. 证据

| 现象 | 数量 | 日志定位 |
|---|---:|---|
| 上游 520（空 body）→ 客户端 502，message 为空 | 4 | `capture-2026-12-05.jsonl#42`、`capture-2026-12-06.jsonl#297`、`#363`、`capture-2026-12-07.jsonl#44` |
| 上游 429（`code 6004`，带 `resetAt`）无 `Retry-After` | 6 | `capture-2026-12-06.jsonl#400`–`#404`、`capture-2026-12-07.jsonl#495` |

## 3. 变更

- `client.ts`：`postChat` 在 401 刷新与排队处理之后新增 5xx 重发循环——`502/503/520` 首次之外再重发 2 次，500ms 起指数退避（上限 5s）+ 0–200ms jitter；每次重发是独立的 L2/L3 上游记录，headers 沿用（401 刷新后的新凭证不回退）。`500/504` 不重发：504 表示网关未在时限内拿到响应、模型可能已执行，避免重复消耗配额。排队检测抽为 `handleQueue`，在首次发送与 5xx 重发终态各跑一次——重发返回 200+`code 6020` 时仍走排队等待，而不是被当作错误上抛。`readUpstreamError` 暴露 `resetAt`。`sleepImpl` 注入供测试消除真实等待。
- `openai.ts`：429 归一为 429 并附 `Retry-After`（`resetAt` 换算，钳制 1–300s；缺 `resetAt` 时省略）；5xx 终态 502 的 message 在空文本时回填 `upstream error <status>`；facade 透传 `sleepImpl`。
- `protocol-spec.md` §9 同步实现语义。

重发边界：仅 `502/503/520` 传输层状态；4xx、401（走既有刷新链）、HTTP 200 帧内错误、裸网络异常均不在重发范围（网络异常由 `postChat` 直接抛出，与既有行为一致）。

待验证：上游对携带相同 `X-Conversation-Request-ID` 的重发是否有去重语义（日志中无 502/503 样本）；若确认去重，可评估把 500/504 纳入重发。

## 4. 验证

- 新增单测：
  - `client.test.ts`：5xx（520）重发后恢复（2 次调用、间隔 ≥500ms）、预算耗尽（3 次调用后返回 520）、4xx 不重发、500/504 不重发、520→200+6020→200 走排队等待后成功。
  - `openai.test.ts`：`Retry-After` 120s 精确值、远期 `resetAt` 钳制到 300s、无 `resetAt` 省略头、空 5xx 重发 3 次后得命名 502（`upstream error 520`）。
- `bun run check`：431 tests pass、0 fail；build、`tsc --noEmit`、docs-links 全部通过。
