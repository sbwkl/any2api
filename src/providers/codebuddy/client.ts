// 传输层：头集合、gzip、401 刷新重试、5xx 重发 — 对应 RFC-0001 §5.2/§5.7/§5.9
import { gzipSync } from "node:zlib";
import { serviceLogger } from "../../shared/log";
import { dumpUpstream, traceUpstream } from "../../shared/trace";
import type { Credentials, ProductConfig } from "./types";

export interface HeaderContext {
  credentials: Credentials;
  config: ProductConfig;
  agentIntent: string;
  modelId: string;
  conversationId: string;
  requestId: string;
  messageId: string;
  traceId: string;
  deviceToken?: string;
}

const IDE_VERSION = process.env.CODEBUDDY_IDE_VERSION ?? "1.106.1";
const IDE_TYPE = process.env.CODEBUDDY_IDE_TYPE ?? "CodeBuddyIDE";
const ENV_ID = process.env.CODEBUDDY_ENV_ID ?? "production";

export function buildHeaders(ctx: HeaderContext): Record<string, string> {
  const version = ctx.config.version || "3.10.0";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Accept": "text/event-stream",
    "Authorization": `Bearer ${ctx.credentials.accessToken}`,
    "X-User-Id": ctx.credentials.uid,
    "X-Product": ctx.config.deploymentType || "SaaS",
    "X-Env-ID": ENV_ID,
    "X-IDE-Type": IDE_TYPE,
    "X-IDE-Name": ctx.config.platform || "CodeBuddyIDE",
    "X-IDE-Version": IDE_VERSION,
    "X-Product-Version": version,
    "User-Agent": `CodeBuddy/${version}`,
    "X-Trace-ID": ctx.traceId,
    "X-Request-ID": ctx.requestId,
    "X-Conversation-ID": ctx.conversationId,
    "X-Conversation-Request-ID": ctx.requestId,
    "X-Conversation-Message-ID": ctx.messageId,
    "X-Agent-Intent": ctx.agentIntent,
    "X-Model-ID": ctx.modelId,
  };
  if (ctx.credentials.domain) headers["X-Domain"] = ctx.credentials.domain;
  if (ctx.deviceToken) headers["X-Device-Token"] = ctx.deviceToken;
  return headers;
}

export function gzipBody(body: any): Uint8Array<ArrayBuffer> {
  // gzipSync 的 Buffer 由 ArrayBuffer 支撑；BodyInit 只接受 ArrayBuffer-backed 视图
  return gzipSync(JSON.stringify(body)) as Uint8Array<ArrayBuffer>;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 排队状态：POST /v2/chat/queue/status（model + X-Conversation-Request-ID）
export async function fetchQueueStatus(opts: {
  config: ProductConfig;
  credentials: Credentials;
  model: string;
  requestId: string;
  fetchImpl?: typeof fetch;
}): Promise<{ retryAfterMs: number; queuePosition?: number; queueSize?: number } | null> {
  const version = opts.config.version || "3.10.0";
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${opts.credentials.accessToken}`,
    "X-User-Id": opts.credentials.uid,
    "X-Product": opts.config.deploymentType || "SaaS",
    "X-Product-Version": version,
    "User-Agent": `CodeBuddy/${version}`,
    "X-Conversation-Request-ID": opts.requestId,
  };
  if (opts.credentials.domain) headers["X-Domain"] = opts.credentials.domain;
  const body = { model: opts.model };
  const resp = await traceUpstream(
    {
      method: "POST",
      url: `${opts.config.endpoint}/v2/chat/queue/status`,
      headers,
      body: JSON.stringify(body),
      recordBody: body,
    },
    { fetch: opts.fetchImpl ?? fetch },
  );
  if (!resp.ok) {
    await resp.text().catch(() => {});
    return null;
  }
  const json: any = await resp.json().catch(() => null);
  const data = json?.data ?? {};
  const retryAfter = Number(data.retry_after ?? data.retryAfter ?? json?.retry_after ?? 5);
  return {
    retryAfterMs: Math.max(0, retryAfter * 1000),
    queuePosition: data.queue_position,
    queueSize: data.queue_size,
  };
}

// 5xx 重发策略：首次之外再重发 2 次，500ms 起指数退避（上限 5s）+ 0–200ms jitter。
// 仅网关/代理侧失败（520 实测空 body、毫秒级返回；502/503 为网关拒绝）——
// 请求大概率未进入模型执行。500/504 不重发：模型可能已执行，避免重复消耗配额。
const RESEND_STATUS = new Set([502, 503, 520]);
const RESEND_MAX_ATTEMPTS = 3;
const RESEND_BASE_DELAY_MS = 500;
const RESEND_MAX_DELAY_MS = 5000;
const RESEND_JITTER_MS = 200;

function resendDelayMs(attempt: number): number {
  const exponential = Math.min(RESEND_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1), RESEND_MAX_DELAY_MS);
  return exponential + Math.floor(Math.random() * (RESEND_JITTER_MS + 1));
}

export async function postChat(opts: {
  url: string;
  headers: Record<string, string>;
  body: any;
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => Promise<Record<string, string> | null>;
  /** 收到 6020 排队中时调用；返回 true 表示已等待并允许重试一次 */
  onQueue?: (peek: any) => Promise<boolean>;
  /** 5xx 重发的等待实现；测试注入以消除真实等待 */
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<Response> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  dumpUpstream("codebuddy", opts.url, opts.body);
  const payload = gzipBody(opts.body);
  // 每次实际发送是一次独立尝试；L2 body 记 gzip 前明文，wire body 仍是 gzip。
  const send = (headers: Record<string, string>) =>
    traceUpstream(
      { method: "POST", url: opts.url, headers, body: payload, recordBody: opts.body },
      { fetch: fetchImpl },
    );

  let headers = { ...opts.headers, "Content-Encoding": "gzip" };
  let resp = await send(headers);
  if (resp.status === 401 && opts.onUnauthorized) {
    const refreshed = await opts.onUnauthorized();
    if (refreshed) {
      headers = { ...refreshed, "Content-Encoding": "gzip" };
      resp = await send(headers);
    }
  }
  // 排队 6020：首次返回与 5xx 重发后的终态共用同一段等待；
  // 排队重发若再次 5xx，由下面的重发循环接手。
  const handleQueue = async (): Promise<void> => {
    if (!opts.onQueue || !resp.ok) return;
    const ct = resp.headers.get("content-type") ?? "";
    if (!ct.includes("application/json")) return;
    const peek = await resp.clone().json().catch(() => null);
    if (peek?.code !== 6020) return;
    const retry = await opts.onQueue(peek);
    if (retry) resp = await send(headers);
  };
  await handleQueue();
  // 5xx 重发：网关/代理错误说明请求大概率未进入模型执行，重发安全；
  // 4xx 与 200 帧内错误不在此列。
  for (let attempt = 1; RESEND_STATUS.has(resp.status) && attempt < RESEND_MAX_ATTEMPTS; attempt++) {
    const delay = resendDelayMs(attempt);
    serviceLogger.warn(
      `[codebuddy] 重试 class=server attempt=${attempt}/${RESEND_MAX_ATTEMPTS - 1} delay=${delay}ms status=${resp.status}`,
    );
    await (opts.sleepImpl ?? sleep)(delay);
    resp = await send(headers);
  }
  // 5xx 重发后可能转为 200+6020：补跑一次排队等待，避免 6020 被上层当作错误上抛。
  await handleQueue();
  return resp;
}

// POST /v2/plugin/auth/token/refresh（RFC-0001 §5.7）
export async function refreshAccessToken(opts: {
  config: ProductConfig;
  credentials: Credentials;
  fetchImpl?: typeof fetch;
}): Promise<Credentials | null> {
  if (!opts.credentials.refreshToken) return null;
  const url = `${opts.config.endpoint}/v2/plugin/auth/token/refresh`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Refresh-Token": opts.credentials.refreshToken,
    "X-Auth-Refresh-Source": "plugin",
    "X-User-Id": opts.credentials.uid,
    "X-Product": opts.config.deploymentType || "SaaS",
    "X-Product-Version": opts.config.version || "3.10.0",
    "User-Agent": `CodeBuddy/${opts.config.version || "3.10.0"}`,
  };
  if (opts.credentials.domain) headers["X-Domain"] = opts.credentials.domain;
  try {
    const resp = await traceUpstream(
      { method: "POST", url, headers, body: "{}", recordBody: {} },
      { fetch: opts.fetchImpl ?? fetch },
    );
    if (!resp.ok) return null;
    const json: any = await resp.json();
    const data = json?.data;
    if (!data?.accessToken) return null;
    return {
      accessToken: data.accessToken,
      refreshToken: data.refreshToken ?? opts.credentials.refreshToken,
      uid: data.uid ?? opts.credentials.uid,
      domain: data.domain ?? opts.credentials.domain,
      expiresAt: data.expiresAt,
      source: opts.credentials.source,
    };
  } catch {
    return null;
  }
}

export interface UpstreamError {
  status: number;
  message: string;
  code?: number;
  /** 429 配额耗尽时的重置时刻（epoch 秒）；其它错误为 undefined */
  resetAt?: number;
}

export async function readUpstreamError(resp: Response): Promise<UpstreamError> {
  let body: any = null;
  try {
    const text = await resp.text();
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text.slice(0, 500) };
    }
  } catch {
    // ignore
  }
  const message = body?.displayMsg?.en ?? body?.msg ?? body?.message ?? `upstream ${resp.status}`;
  return {
    status: resp.status,
    message,
    code: body?.code ?? body?.error?.code,
    resetAt: typeof body?.resetAt === "number" ? body.resetAt : undefined,
  };
}