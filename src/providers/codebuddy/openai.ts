// OpenAI 兼容门面 — /v1/models、/v1/chat/completions
// 内部 respond() 是跨协议（OpenAI Chat / Anthropic Messages / Responses）的共享管线。
import { newId, SessionRegistry } from "./ids";
import { buildHeaders, postChat, readUpstreamError, refreshAccessToken, fetchQueueStatus, sleep } from "./client";
import { buildAgentPrompt, resolveModel } from "./config";
import { buildRequestBody, mapTools, mergeAgentPrompt, normalizeMessages } from "./envelope";
import { aggregateSseToCompletion, normalizeChatSseUsage } from "../../shared/sse";
import { applyPromptCacheControl } from "../../shared/cache";
import { errorTypeForStatus } from "../../shared/errors";
import type { CredentialSource } from "./credentials";
import type { Credentials, ProductConfig, Profile } from "./types";
import type { DeviceTokenProvider } from "./turing";

const PROFILES = new Set<Profile>(["chat", "ask", "craft"]);

function jsonError(status: number, message: string, code?: any): Response {
  return new Response(JSON.stringify({ error: { message, type: errorTypeForStatus(status), code: code ?? null } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// 10081 = IP 访问受限：对齐 IDE 行为（提示管理员/登出），代理侧不重试、不刷 token。
function ipRestricted(): Response {
  return jsonError(
    403,
    "CodeBuddy 上游拒绝：IP 访问受限（可能需要企业 IP 白名单，或当前网络被风控拦截）。请更换网络或联系管理员。",
    10081,
  );
}

export class CodeBuddyFacade {
  private sessions = new SessionRegistry();
  private source: CredentialSource;
  // 回源单飞：进行中的 reload 由并发请求共享，settle 后清空以便下次按需重新回源
  private reloadPromise: Promise<Credentials | null> | null = null;

  constructor(
    private config: ProductConfig,
    source: CredentialSource,
    private opts: {
      /** 静态设备令牌（env 注入/调试用）；与 deviceTokenProvider 互斥优先于 provider。 */
      deviceToken?: string;
      /** 动态设备令牌 provider（TuringShield）；企业账号/非官方 endpoint 不注入。 */
      deviceTokenProvider?: DeviceTokenProvider;
      fetchImpl?: typeof fetch;
    } = {},
  ) {
    this.source = source;
  }

  /** 解析本次请求应注入的设备令牌：静态 token 优先；否则按账号/endpoint 门控后向 provider 取。 */
  private async resolveDeviceToken(creds: Credentials, waitMs: number): Promise<string | undefined> {
    if (this.opts.deviceToken) return this.opts.deviceToken;
    if (!this.opts.deviceTokenProvider) return undefined;
    // 企业账号走 IP 白名单，IDE 不注入设备令牌。
    if (creds.enterpriseId) return undefined;
    const provider = this.opts.deviceTokenProvider;
    const headers = await provider.headers({ waitMs });
    return headers["X-Device-Token"];
  }

  // 当前凭证：按请求从凭证源读取；凭证未就绪时为 null。
  private currentCredentials(): Credentials | null {
    return this.source.get();
  }

  // 按需回源（单飞合并）：并发请求同时触发时共享同一次 reload()
  private reloadOnce(): Promise<Credentials | null> {
    if (!this.reloadPromise) {
      this.reloadPromise = this.source.reload().finally(() => {
        this.reloadPromise = null;
      });
    }
    return this.reloadPromise;
  }

  modelsPayload() {
    return {
      object: "list",
      data: this.config.models.map((m) => ({
        id: m.id,
        object: "model",
        created: 0,
        owned_by: "codebuddy",
        ...(m.contextLength ? { context_length: m.contextLength } : {}),
      })),
    };
  }

  healthPayload() {
    const credentials = this.currentCredentials();
    if (!credentials) {
      // 凭证未就绪：降级态而非服务故障，healthz 不抛错。
      return {
        ok: false,
        provider: "codebuddy",
        credentialsReady: false,
        models: this.config.models.length,
      };
    }
    return {
      ok: true,
      provider: "codebuddy",
      models: this.config.models.length,
      credentialSource: credentials.source,
      uid: `${credentials.uid.slice(0, 8)}...`,
    };
  }

  getCredentials(): Credentials | null {
    return this.currentCredentials();
  }

  async handleModels(): Promise<Response> {
    return Response.json(this.modelsPayload());
  }

  profileFor(req: Request): Profile {
    const raw = (req.headers.get("x-codebuddy-agent") || process.env.CODEBUDDY_AGENT || "chat").toLowerCase();
    return (PROFILES.has(raw as Profile) ? raw : "chat") as Profile;
  }

  async handleChat(req: Request): Promise<Response> {
    let body: any;
    try {
      body = await req.json();
    } catch {
      return jsonError(400, "invalid JSON body");
    }
    if (!body || !Array.isArray(body.messages)) return jsonError(400, "messages is required");
    for (const m of body.messages) {
      if (!m || typeof m !== "object" || Array.isArray(m) || typeof m.role !== "string") {
        return jsonError(400, "invalid message");
      }
    }
    if (body.tools !== undefined && !Array.isArray(body.tools)) return jsonError(400, "tools must be an array");

    let messages: any[];
    try {
      messages = normalizeMessages(body.messages);
    } catch (e: any) {
      return jsonError(400, e?.message ?? "invalid messages");
    }

    const sessionKey = (
      req.headers.get("x-codebuddy-session") ||
      (typeof body.user === "string" ? body.user : "") ||
      "default"
    ).slice(0, 128);

    return this.respond(
      { ...body, messages },
      body.stream === true,
      sessionKey,
      this.profileFor(req),
    );
  }

  // 跨协议共享管线：body 为 OpenAI chat 形态；wantStream 决定响应格式（上游始终流式）。
  async respond(body: any, wantStream: boolean, sessionKey: string, profile: Profile): Promise<Response> {
    try {
      return await this.respondInner(body, wantStream, sessionKey, profile);
    } catch (e: any) {
      return jsonError(502, `upstream_error: ${e?.message ?? String(e)}`);
    }
  }

  private async respondInner(body: any, wantStream: boolean, sessionKey: string, profile: Profile): Promise<Response> {
    // 按需回源（惰性）：当前无凭证时先读一次凭证源再判定，登录后下一个请求即恢复、无需重启。
    let creds = this.currentCredentials();
    if (!creds) {
      const candidate = await this.reloadOnce();
      // 回源候选是纯读结果：仅当当前无凭证时采纳——磁盘可能比内存旧（内置刷新成功不落盘），避免旧值覆盖新凭证
      if (candidate) {
        this.source.adopt(candidate);
        creds = candidate;
      }
    }
    if (!creds) return jsonError(401, "请登录 CodeBuddy CN", "credentials_not_ready");

    let messages: any[];
    try {
      messages = normalizeMessages(body.messages ?? []);
    } catch (e: any) {
      return jsonError(400, e?.message ?? "invalid messages");
    }
    const model = resolveModel(this.config.models, typeof body.model === "string" ? body.model : undefined);
    if (!model) {
      return jsonError(404, `model_not_found: ${typeof body.model === "string" && body.model ? body.model : "(missing)"}`, "model_not_found");
    }
    const conversationId = this.sessions.conversationFor(sessionKey);
    const { requestId } = this.sessions.requestIdFor(conversationId, messages);
    const messageId = newId();
    const traceId = newId();

    const agentPrompt = buildAgentPrompt(this.config, profile, model);
    const merged = mergeAgentPrompt(messages, agentPrompt);
    const cacheControlled = applyPromptCacheControl(merged);
    const tools = mapTools(body.tools);

    const requestBody = buildRequestBody({
      model,
      messages: cacheControlled,
      tools,
      toolChoice: body.tool_choice,
      maxTokens: typeof body.max_tokens === "number"
        ? body.max_tokens
        : typeof body.max_completion_tokens === "number"
          ? body.max_completion_tokens
          : undefined,
      temperature: typeof body.temperature === "number" ? body.temperature : undefined,
      topP: typeof body.top_p === "number" ? body.top_p : undefined,
      reasoningEffort: typeof body.reasoning_effort === "string" ? body.reasoning_effort : undefined,
      frequencyPenalty: typeof body.frequency_penalty === "number" ? body.frequency_penalty : undefined,
      presencePenalty: typeof body.presence_penalty === "number" ? body.presence_penalty : undefined,
      stop: body.stop,
      seed: typeof body.seed === "number" ? body.seed : undefined,
      responseFormat: body.response_format,
      parallelToolCalls: typeof body.parallel_tool_calls === "boolean" ? body.parallel_tool_calls : undefined,
      streamOptions: body.stream_options,
      metadata: body.metadata,
      store: typeof body.store === "boolean" ? body.store : undefined,
      user: body.user,
      serviceTier: body.service_tier,
      maxCompletionTokens: typeof body.max_completion_tokens === "number" ? body.max_completion_tokens : undefined,
    });

    // 设备令牌按当前凭证门控（企业账号/非官方 endpoint 不注入）；发起前解析一次并复用。
    const deviceToken = await this.resolveDeviceToken(creds, 3000);
    const makeHeaders = (creds: Credentials, dt: string | undefined = deviceToken) => buildHeaders({
      credentials: creds,
      config: this.config,
      agentIntent: profile,
      modelId: model.id,
      conversationId,
      requestId,
      messageId,
      traceId,
      deviceToken: dt,
    });

    const url = `${this.config.endpoint}/v2/chat/completions`;
    // 本次发送所用凭证：401 后的内置刷新与回源判定都以它为基线，而非 401 时刻的源现值——
    // 并发交错下另一请求可能已采纳新凭证，若与源现值比对，会把「本次所用旧 token + 回源同一新 token」误判为无新凭证而放弃本可成功的重试。
    const sent = creds;
    // 内置刷新失败后经回源判定仍无新凭证（含磁盘无凭证）→ 401 终态指向「请登录 CodeBuddy CN」
    let reauthStale = false;
    // 回源候选只用于本次重试：磁盘可能比内存旧（内置刷新成功只进内存、不落盘），
    // 「候选与本次发送不同」不代表候选更新——重试成功才采纳，失败保持 current 不变
    let pendingAdopt: Credentials | null = null;
    const resp = await postChat({
      url,
      headers: makeHeaders(creds),
      body: requestBody,
      fetchImpl: this.opts.fetchImpl,
      onUnauthorized: process.env.CODEBUDDY_AUTO_REFRESH === "0"
        ? undefined
        : async () => {
          const next = await refreshAccessToken({
            config: this.config,
            credentials: sent,
            fetchImpl: this.opts.fetchImpl,
          });
          if (!next) {
            // 并发兄弟请求可能已把刷新成功的新凭证 adopt 进内存：优先用内存现值重试（零磁盘成本，且必不比磁盘候选旧）
            const current = this.currentCredentials();
            if (current && (current.accessToken !== sent.accessToken || current.uid !== sent.uid)) {
              return makeHeaders(current);
            }
            // 内存无新凭证 → 按需回源：候选的 accessToken 或 uid 与本次发送所用不同才重试，成功后再采纳
            const reloaded = await this.reloadOnce();
            if (reloaded && (reloaded.accessToken !== sent.accessToken || reloaded.uid !== sent.uid)) {
              pendingAdopt = reloaded;
              return makeHeaders(reloaded);
            }
            reauthStale = true;
            return null;
          }
          this.source.adopt(next);
          return makeHeaders(next);
        },
      onQueue: async (peek) => {
        const creds = this.currentCredentials();
        if (!creds) return false;
        const timeout = Number(process.env.CODEBUDDY_QUEUE_TIMEOUT_MS ?? 120000);
        const retryAfterMs = Number(peek?.data?.retry_after ?? peek?.retry_after ?? 5) * 1000;
        const status = await fetchQueueStatus({
          config: this.config,
          credentials: creds,
          model: model.id,
          requestId,
          fetchImpl: this.opts.fetchImpl,
        });
        const waitMs = Math.min(status?.retryAfterMs ?? retryAfterMs, timeout);
        if (waitMs >= timeout) return false;
        await sleep(waitMs);
        return true;
      },
    });

    // 候选重试成功才采纳：失败时 current 保持不变（可能是内存中较新的凭证，留给下一次刷新自愈）
    if (resp.ok && pendingAdopt) {
      this.source.adopt(pendingAdopt);
      pendingAdopt = null;
    }

    // 上游业务错误码（可能以 200/JSON 形式返回）：排队/额度/风控/IP 受限。
    // 10081 = IP 访问受限（IDE 收到即登出；此处不重试、不刷 token，避免放大触发）。
    if (resp.ok && (resp.headers.get("content-type") ?? "").includes("application/json")) {
      const peek = await resp.clone().json().catch(() => null);
      if (peek?.code === 10081) return ipRestricted();
      if (peek?.code === 6020) return jsonError(429, "queue wait timeout", 6020);
      if (peek?.code === 6021) return jsonError(429, peek.msg ?? "queue full", 6021);
      if (peek?.code === 6022) return jsonError(429, peek.msg ?? "user limit", 6022);
      if (peek?.code === 14003) return jsonError(429, peek.msg ?? "model resource limit", 14003);
    }

    if (!resp.ok) {
      const err = await readUpstreamError(resp);
      if (err.code === 10081) return ipRestricted();
      if (resp.status === 401) {
        if (reauthStale) return jsonError(401, "请登录 CodeBuddy CN", "credentials_not_ready");
        return jsonError(401, `CodeBuddy 鉴权失败，请重新登录或更新凭证：${err.message}`, err.code);
      }
      if (resp.status === 429) return jsonError(429, err.message, err.code);
      if (resp.status >= 400 && resp.status < 500) return jsonError(resp.status, err.message, err.code);
      return jsonError(502, err.message, err.code);
    }

    if (wantStream) {
      return new Response(resp.body ? normalizeChatSseUsage(resp.body) : resp.body, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        },
      });
    }

    if (!resp.body) return jsonError(502, "upstream returned an empty body");
    const completion = await aggregateSseToCompletion(resp.body);
    return new Response(JSON.stringify(completion), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
}