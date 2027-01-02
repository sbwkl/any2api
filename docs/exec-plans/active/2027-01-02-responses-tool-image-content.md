# 修复 Responses function_call_output 图片被序列化成文本导致 11115

类型：CHG
状态：开发中（本地验证通过，未合并）
Owner：wayne
所属模块/入口：`src/protocols/responses.ts`
功能卡：[REQ-0001](../../product-specs/codebuddy-provider.md)
关联：[CHG-0008](CHG-0008-responses-parallel-tool-calls.md)、[2026-11-24-anthropic-tool-assembly](2026-11-24-anthropic-tool-assembly.md)

## 1. 摘要

Codex 的 `view_image` 工具把图片放在 `function_call_output.output` 数组里（元素为 `input_image` + base64 data URL）。旧转换器对非字符串 `output` 直接 `JSON.stringify`，把整张图片变成一条普通文本 tool 消息：图片既没有真正送达上游，base64 字符串还按字符被计入 token，上下文迅速膨胀，最终触发 CodeBuddy `code 11115 Content too long. Please shorten it or start a new task`。

修复：`function_call_output.output` 为数组时复用 `messageContentToOpenAi`，把其中的 `input_image` 映射为 `image_url` content part；纯文本数组仍压成字符串，非数组/非字符串对象保持原 JSON 序列化。

## 2. 变更理由与证据

- **真实故障会话**：`~/.codex/sessions/2027/01/02/rollout-2027-01-02T09-42-08-01a2d40f-b256-7011-8484-c859f1a97769.jsonl`，cwd `/Users/wayne/workspace/AI-beginner`，model `deepseek-v4.1-flash`（后切 `deepseek-v4.1-flash-paid`）。
- **图片导致 token 暴涨**：
  - 第 1926 条 `function_call_output` 为 610,126 字符的 `input_image` base64；下一次 `token_count`（第 1936 条）`input_tokens` 从 **292,122 → 713,835（+421,713）**。
  - 第 2132 条第二个 `function_call_output` 为 311,306 字符的 `input_image`；下一次请求立即失败（第 2134 条），`error.message` 含 `Content too long... code 11115`；随后第 2152 / 2158 条同样 11115（含切到 paid 模型）。
  - 全部图片条目累计 921KB，占 session 历史 ~1.47MB 工具输出的大部分；若按 `image_url` 发送，不会以 base64 文本计入 token。
- **代码位置**：旧 `inputItemsToMessages` 对 `function_call_output` 写 `typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "")`；Anthropic 适配层（R40）此前已把 `tool_result` 内嵌图片映射为 `image_url`，Responses 路径遗漏。

## 3. 行为 / AC delta

- **新增 R44**：When Responses `function_call_output.output` 为内容数组, the system shall 将其按 OpenAI chat 多模态 content parts 映射（`input_text` → 文本、`input_image` → `image_url`），不得把 `input_image`/base64 整体 `JSON.stringify` 成普通文本；纯文本数组压成字符串；非数组/非字符串对象保持 JSON 序列化。
- **修改**：`src/protocols/responses.ts` 的 `inputItemsToMessages`。
- **不改变**：字符串 `output`、`function_call` 合并分组、Anthropic/OpenAI Chat 适配、工具 schema。

## 4. 影响范围与非目标

**受影响**

- `src/protocols/responses.ts`：`inputItemsToMessages`。
- `src/protocols/protocols.test.ts`：新增 3 条回归测试（纯图片数组、文本+图片数组、纯文本数组）。
- 产品规格新增 R44，并更新变更索引。

**本次明确不做**

- 不做图片压缩/降采样或历史图片丢弃策略。
- 不改 provider 私有层；不改变 CodeBuddy 请求信封。
- 不处理 `custom_tool_call_output`（本次故障为 `function_call_output`；如后续出现再补）。

## 5. 验证与观测

- **失败测试先行**：新增 3 条测试在修复前 `bun test src/protocols/protocols.test.ts` → **3 fail**（纯图片数组、文本+图片数组、纯文本数组）；修复后 35 pass / 0 fail。
- **完整门禁**：`bun test` → **451 pass / 0 fail / 1799 expect() calls（43 个文件）**；`bun build src/index.ts --target=bun` 成功；`tsc --noEmit` 0 错误；`bun scripts/check-docs-links.ts` 全部本地链接有效。
- **真实上游 e2e 待验证**：本机 CodeBuddy 当前账号触发频率限制（`code 6004`，2027-01-03 08:10:26 UTC+8 重置），无法完成 `deepseek-v4.1-flash` 实弹验证；修复后相同历史应把两张图片改为 `image_url`，token 从 ~73 万回落，待限流恢复后验证旧会话恢复/新会话请求 200。
- **临时缓解**：修复部署前，用户可在 Codex 中新建任务（`/new`）或压缩上下文，避免继续携带超长 base64 文本历史；不要在新的长会话中反复 `view_image`。

## 6. 回滚方案

- 恢复 `function_call_output` 的 `JSON.stringify` 逻辑与测试；无持久化状态或配置变更。
- 回滚后行为回到图片按 base64 文本发送，长会话会再次触发 11115。

## 7. 风险与未决问题

| 风险 / 未决 | 影响 | 处理 |
|---|---|---|
| CodeBuddy 上游是否接受 tool 消息内的 `image_url` content part | 若拒绝，需改为相邻 user 图片消息等策略 | Anthropic 路径已用同一形态；真实 e2e 待限流恢复后确认（**待验证**） |
| 历史中的大截图仍会随每次请求回放 | 请求体体积较大、可能变慢 | 本次不压缩；如仍超限另开变更做降采样/丢弃旧图 |
| 已有故障会话能否直接恢复 | 取决于客户端是否保留原始 `input_image` 条目 | 该 Codex 会话 JSONL 保留原始数组，理论上修复后可直接恢复；**待验证** |

## 8. 关联与证据

- 故障会话：`~/.codex/sessions/2027/01/02/rollout-2027-01-02T09-42-08-01a2d40f-b256-7011-8484-c859f1a97769.jsonl`
- 功能卡：[REQ-0001](../../product-specs/codebuddy-provider.md)
- 代码：`src/protocols/responses.ts`
- 测试：`src/protocols/protocols.test.ts`
