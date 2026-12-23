// 设备风险令牌（TuringShield / 图灵盾）— 对齐 CodeBuddy CN 5.x 的风控链路。
//
// 背景（证据：本机 CodeBuddy CN 5.1.0 扩展 + agent-harness 0.2.0-snapshot）：
// - 新版本对所有内置模型请求注入 `X-Device-Token`（TuringShield 风控 token）；
// - token 由扩展自带原生 SDK（@tencent/turing-shield-sdk，darwin/win32 预编译）产出，
//   `initialize({channelId})` + `fetchRiskDetect(true, true)` 得到 `v3:...` 串；
// - 缓存 5 分钟刷新；企业账号走 IP 白名单、不注入；仅官方 endpoint 注入；
// - IDE 会把 `x-device-token` 透传给 harness（日志 PassthroughPrefixSync）。
//
// 本模块尽力而为：加载/初始化/取 token 失败都不抛错、不阻断主流程，退化为「不带头」。
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { serviceLogger } from "../../shared/log";

export type DeviceTokenMode = "auto" | "off" | "env";

export interface DeviceTokenProvider {
  /** 返回可用于注入的请求头（{ "X-Device-Token": token } 或 {}）。不抛错。 */
  headers(opts?: { waitMs?: number; signal?: AbortSignal }): Promise<Record<string, string>>;
  /** 触发/预热首次 token（幂等，不抛错）。 */
  ready(): Promise<void>;
  /** 停止定时刷新（进程退出/测试清理）。 */
  dispose(): void;
}

export interface TuringOptions {
  /** genie 扩展根目录（含 out/extension/native/turing-shield）。 */
  genieHome: string;
  /** 端点，用于决定 channelId（国内 109137 / 海外 400101）。 */
  endpoint?: string;
  productName: string;
  productVersion: string;
  /** token 刷新间隔（默认 5 分钟，对齐 IDE）。 */
  refreshMs?: number;
  /** 单次 fetchRiskDetect 上限。 */
  timeoutMs?: number;
  /** 测试注入：替代原生 SDK 的 dynamic import。 */
  importModule?: () => Promise<any>;
  /** 测试注入：时钟。 */
  now?: () => number;
}

const DEFAULT_CHANNEL_ID_DOMESTIC = 109137;
const DEFAULT_CHANNEL_ID_OVERSEAS = 400101;
const DEFAULT_REFRESH_MS = 300_000;
const DEFAULT_TIMEOUT_MS = 22_000;
const MAX_TOKEN_LEN = 8192;

// 把解析模式集中在这里，便于测试与回滚（CODEBUDDY_DEVICE_TOKEN_MODE=off 即完全关闭）。
export function resolveDeviceTokenMode(env: Record<string, string | undefined> = process.env): DeviceTokenMode {
  const raw = (env.CODEBUDDY_DEVICE_TOKEN_MODE ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "env" || raw === "auto") return raw;
  // 未显式配置：若给了固定 token 则视为 env 模式，否则 auto。
  return env.CODEBUDDY_DEVICE_TOKEN ? "env" : "auto";
}

export function channelIdForEndpoint(endpoint?: string): number {
  return endpoint && endpoint.includes("codebuddy.ai") ? DEFAULT_CHANNEL_ID_OVERSEAS : DEFAULT_CHANNEL_ID_DOMESTIC;
}

/** 判断 endpoint 是否为官方网关（官方才注入设备令牌；自定义/私有化不注入）。 */
export function isOfficialEndpoint(endpoint: string | undefined, officialEndpoints?: string[]): boolean {
  if (!endpoint) return true;
  let host: string;
  try {
    host = new URL(endpoint).host.toLowerCase();
  } catch {
    return false;
  }
  const hosts = new Set<string>(["copilot.tencent.com", "www.codebuddy.ai"]);
  for (const e of officialEndpoints ?? []) {
    try {
      hosts.add(new URL(e).host.toLowerCase());
    } catch {
      // ignore malformed
    }
  }
  return hosts.has(host);
}

function sanitizeToken(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\r\n]/g, "").trim();
  if (!t || t.length > MAX_TOKEN_LEN) return undefined;
  // 只允许可打印 ASCII（与 IDE 的 header 校验一致）
  return /^[\x20-\x7E]+$/.test(t) ? t : undefined;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * 创建设备令牌 provider。返回对象不抛错：内部失败仅日志 + 退化为空头。
 */
export function createTuringProvider(opts: TuringOptions): DeviceTokenProvider {
  const now = opts.now ?? Date.now;
  const refreshMs = opts.refreshMs ?? DEFAULT_REFRESH_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const channelId = channelIdForEndpoint(opts.endpoint);
  const modulePath = `${opts.genieHome}/out/extension/native/turing-shield/lib/index.js`;

  const mode = resolveDeviceTokenMode();
  const fixedToken = sanitizeToken(process.env.CODEBUDDY_DEVICE_TOKEN);

  let token: string | undefined;
  let tokenAt = 0;
  let sdk: any | null = null;
  let unavailable = false;
  let importPromise: Promise<any | null> | null = null;
  let initPromise: Promise<any | null> | null = null;
  let refreshInFlight: Promise<void> | null = null;
  let firstSettled: Promise<void> | null = null;
  let markFirstSettled: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let started = false;

  async function loadSdk(): Promise<any | null> {
    if (sdk) return sdk;
    if (unavailable) return null;
    if (importPromise) return importPromise;
    importPromise = (async () => {
      try {
        if (!opts.importModule && !existsSync(modulePath)) {
          serviceLogger.log(`[codebuddy] 设备令牌：未找到 TuringShield SDK（${modulePath}），跳过注入`);
          unavailable = true;
          return null;
        }
        const mod = opts.importModule
          ? await opts.importModule()
          : await import(pathToFileURL(modulePath).href);
        const cand = mod?.default ?? mod;
        if (!cand || typeof cand.initialize !== "function" || typeof cand.fetchRiskDetect !== "function") {
          serviceLogger.warn("[codebuddy] 设备令牌：TuringShield SDK 导出形状不符合预期，跳过注入");
          unavailable = true;
          return null;
        }
        sdk = cand;
        return sdk;
      } catch (e: any) {
        serviceLogger.warn(`[codebuddy] 设备令牌：加载 SDK 失败：${e?.message ?? e}`);
        unavailable = true;
        return null;
      }
    })();
    return importPromise;
  }

  async function ensureInit(): Promise<any | null> {
    const loaded = await loadSdk();
    if (!loaded) return null;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      try {
        await withTimeout(
          Promise.resolve(
            loaded.initialize({
              channelId,
              productName: opts.productName,
              productVersion: opts.productVersion,
              enableKeyChainStorage: false,
            }),
          ),
          timeoutMs,
          "turing initialize",
        );
        serviceLogger.log(`[codebuddy] 设备令牌：SDK 初始化完成 channelId=${channelId}`);
        return loaded;
      } catch (e: any) {
        serviceLogger.warn(`[codebuddy] 设备令牌：SDK 初始化失败：${e?.codeName ?? e?.code ?? ""} ${e?.message ?? e}`.trim());
        unavailable = true;
        return null;
      }
    })();
    return initPromise;
  }

  function settleFirst() {
    if (markFirstSettled) {
      const fn = markFirstSettled;
      markFirstSettled = null;
      fn();
    }
  }

  async function doRefresh(): Promise<void> {
    const inited = await ensureInit();
    if (!inited) {
      settleFirst();
      return;
    }
    try {
      const res = await withTimeout(Promise.resolve(inited.fetchRiskDetect(true, true)), timeoutMs, "turing fetchRiskDetect");
      const next = sanitizeToken(res?.token);
      if (next) {
        token = next;
        tokenAt = now();
        serviceLogger.log(`[codebuddy] 设备令牌：已刷新（len=${next.length}）`);
      } else {
        serviceLogger.warn("[codebuddy] 设备令牌：fetchRiskDetect 返回空 token");
      }
    } catch (e: any) {
      serviceLogger.warn(`[codebuddy] 设备令牌：获取 token 失败：${e?.codeName ?? e?.code ?? ""} ${e?.message ?? e}`.trim());
    } finally {
      settleFirst();
    }
  }

  function refresh(): Promise<void> {
    if (refreshInFlight) return refreshInFlight;
    const p = doRefresh().finally(() => {
      if (refreshInFlight === p) refreshInFlight = null;
    });
    refreshInFlight = p;
    return p;
  }

  function start(): void {
    if (started || mode !== "auto") return;
    started = true;
    firstSettled = new Promise<void>((resolve) => {
      markFirstSettled = resolve;
    });
    refresh().catch(() => {});
    timer = setInterval(() => {
      refresh().catch(() => {});
    }, refreshMs);
    // 不阻止进程退出
    (timer as any)?.unref?.();
  }

  return {
    async ready() {
      if (mode !== "auto") return;
      start();
      if (!firstSettled) return;
      // 预热：最多等一个 timeout，不抛错
      await withTimeout(firstSettled, timeoutMs, "turing first token").catch(() => {});
    },
    async headers({ waitMs = 0 } = {}): Promise<Record<string, string>> {
      if (mode === "off") return {};
      if (mode === "env") {
        return fixedToken ? { "X-Device-Token": fixedToken } : {};
      }
      start();
      const fresh = token && now() - tokenAt < refreshMs;
      if (!fresh && waitMs > 0 && firstSettled && !token) {
        await withTimeout(firstSettled, waitMs, "turing wait").catch(() => {});
      }
      if (token) return { "X-Device-Token": token };
      return {};
    },
    dispose() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      started = false;
    },
  };
}

/** 无操作 provider（mode=off 或测试用）。 */
export function noopDeviceTokenProvider(): DeviceTokenProvider {
  return {
    async headers() {
      return {};
    },
    async ready() {},
    dispose() {},
  };
}
