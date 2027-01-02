# 2026-12-29 provider 启动隔离（codearts 失败不阻断 codebuddy）

类型：变更
状态：已验证
Owner：wayne
所属模块/入口：`src/providers/codearts/index.ts`、`src/providers/codearts/startup.test.ts`
功能卡：[codebuddy-provider](../../product-specs/codebuddy-provider.md)（R16）

## 1. 摘要

`codeartsProvider` 由 `required: true` 改为 `required: false`。codearts 初始化失败（凭证缺失、模型发现异常等）时只让 `/codearts/*` 返回 503，不再让整个进程退出；同进程的 `codebuddy` 等其他 provider 正常提供服务。

## 2. 变更理由与证据

- 2026-12-28 22:35 CST 起，服务进入启动失败循环（`logs/any2api.err.log` 约每 10s 一次，累计 3700+ 次）：
  ```
  [codearts] snap 键凭证不可用：未找到凭证…
  [any2api] 启动失败: 未找到凭证：请先打开码道 CodeArts Agent 登录一次…
  ```
- 直接原因：CodeArts Agent 认证扩展因 `Refresh token has been used` 在 `08:50:06` 删除登录（`Delete authentication`）；`state.vscdb` 无 `HuaweiCloudSession`、`userInfoKey: null`；`codearts` 是 `required` provider，`create()` 抛错后 `main()` 退出，launchd 反复拉起失败，`codebuddy` 也被连带不可用。
- 不做的后果：任一 provider 的凭证/初始化问题会拖垮整个 any2api 进程（所有 provider）。

## 3. 行为 / 变更点

- `codeartsProvider.required: true` → `false`。
- codearts 创建失败时：注册表继续启动其他 provider；`/codearts/*` 返回 503 `provider_unavailable`（错误信息带原始原因）；`/healthz` 中 codearts 为 `ok:false`（聚合 `ok:false`），codebuddy 健康信息照常返回。
- 注册表 `required` 语义不变（`required: true` 创建失败仍退出进程）；当前 codearts 与 codebuddy 均为可选。
- 不做启动失败的自动重试：codearts 恢复后需重启服务（`launchctl kickstart -k gui/$(id -u)/cn.wayne.any2api`）。

## 4. 影响范围与非目标

**受影响**：`src/providers/codearts/index.ts`、`src/providers/codearts/startup.test.ts`、`README.md`、`docs/product-specs/codebuddy-provider.md`（R16）、本文件。

**本次不做**：provider 失败后的自动重试/热恢复；codearts 与 CodeArts Agent 的 refresh_token 轮换竞态修复；codearts 凭证语义变更。

## 5. 验证与观测

- 新增单测（`startup.test.ts`「provider isolation」）：断言 `codeartsProvider` 非 required，并模拟 codearts `create()` 抛「未找到凭证」时 `/codebuddy/v1/models` 200、`/codearts/v1/models` 503 `provider_unavailable`。
- 全量门禁：`bun run check`（测试 / build / `tsc --noEmit` / 文档链接）通过。
- 生产（2026-12-29 部署验证）：`launchctl kickstart` 后 `/healthz` 中 codebuddy `ok:true`、codearts `ok:false`；`/codebuddy/v1/models` 200（30 个模型），`/codearts/v1/models` 503 `provider_unavailable`；服务保持 running。

## 6. 回滚方案

回退本变更（`required: false` 改回 `true`）即可；无数据或配置迁移。

## 7. 风险与未决问题

- codearts 创建失败后状态固化到进程重启，凭证恢复后需要手动重启服务。
- 导致 CodeArts Agent 删除登录的 refresh_token 轮换竞态未在本次修复，仍可能复发；复发时 codearts 降级为 503，codebuddy 不受影响。
