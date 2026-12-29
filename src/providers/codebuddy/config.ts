// 凭证、模型目录与提示词加载 — 对应 RFC-0001 §5.2/§5.3/§5.7
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pbkdf2Sync, createDecipheriv } from "node:crypto";
import { Database } from "bun:sqlite";
import { Environment } from "nunjucks";
import type { Credentials, ModelInfo, ProductConfig, Profile, PromptEntry, AgentEntry } from "./types";

export const DEFAULT_ENDPOINT = "https://copilot.tencent.com";
export const DEFAULT_GENIE_HOME = "/Applications/CodeBuddy CN.app/Contents/Resources/app/extensions/genie";
export const DEFAULT_DATA_HOME = `${homedir()}/Library/Application Support/CodeBuddyExtension/Data/Public`;

function resolveDataHome(genieHome: string): string {
  if (process.env.CODEBUDDY_DATA_HOME) return process.env.CODEBUDDY_DATA_HOME;
  // 测试/自定义 genieHome 时不要把真实机器的新版数据混入临时环境。
  if (genieHome !== DEFAULT_GENIE_HOME) return join(genieHome, ".data");
  return DEFAULT_DATA_HOME;
}

const KEYCHAIN_SERVICE = "CodeBuddy CN Safe Storage";
const STORAGE_KEY = `secret://{"extensionId":"tencent-cloud.coding-copilot","key":"planning-genie.new.accessTokencn"}`;

const FALLBACK_MODELS: ModelInfo[] = [
  { id: "hy4flash-free", name: "Hy4 flash", maxOutputTokens: 64000, maxInputTokens: 960000, supportsToolCall: true, supportsReasoning: true, supportedEfforts: ["high"], contextLength: 960000, temperature: 0.9 },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash" },
  { id: "hy3", name: "Hunyuan 3" },
  { id: "gpt-5.3-codex", name: "GPT-5.3 Codex" },
  { id: "gpt-5.4", name: "GPT-5.4" },
];

function readJson(path: string): any | null {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

// ---------- 凭证 ----------

function fromSessionJson(raw: string): Credentials | null {
  try {
    let text = raw.trim();
    if (!text.startsWith("{")) text = Buffer.from(text, "base64").toString("utf8");
    const o = JSON.parse(text);
    const auth = o.auth ?? {};
    const account = o.account ?? {};
    const accessToken = auth.accessToken ?? o.accessToken;
    const uid = account.uid ?? o.uid;
    if (!accessToken || !uid) return null;
    return {
      accessToken,
      refreshToken: auth.refreshToken ?? o.refreshToken,
      uid,
      domain: auth.domain ?? o.domain,
      enterpriseId: account.enterpriseId ?? o.enterpriseId ?? undefined,
      expiresAt: auth.expiresAt ?? o.expiresAt,
      source: "session-json",
    };
  } catch {
    return null;
  }
}

function values(plaintext: string, jsonKey: string): string[] {
  const out: string[] = [];
  const pat = `"${jsonKey}":"`;
  let p = 0;
  while ((p = plaintext.indexOf(pat, p)) >= 0) {
    const start = p + pat.length;
    let end = start;
    while (end < plaintext.length && plaintext[end] !== '"') end++;
    out.push(plaintext.slice(start, end));
    p = end + 1;
  }
  return out;
}

function extractSessionFields(plaintext: string): Credentials | null {
  const uid = values(plaintext, "uid")[0];
  if (!uid) return null;
  const tokens = values(plaintext, "accessToken");
  const raw = tokens.find((t) => !t.includes("+")) ?? tokens[0];
  if (!raw) return null;
  const refreshToken = values(plaintext, "refreshToken")[0];
  const domain = values(plaintext, "domain").find((d) => d.includes("."));
  const enterpriseId = values(plaintext, "enterpriseId").find((v) => v.trim()) || undefined;
  const exp = [...plaintext.matchAll(/"expiresAt":(\d+)/g)].map((m) => Number(m[1]));
  return {
    accessToken: raw,
    refreshToken,
    uid,
    domain,
    enterpriseId,
    expiresAt: exp.length ? Math.max(...exp) : undefined,
    source: "keychain",
  };
}

// VSCode/Chromium safeStorage（macOS）：v10 + 16B IV + AES-128-CBC(PKCS7)，
// key = PBKDF2(Keychain 密码, "saltysalt", 1003, 16, SHA1)。
function decryptSafeStorage(blob: Buffer, password: string): string {
  if (blob.subarray(0, 3).toString("utf8") !== "v10") throw new Error("not a v10 safeStorage blob");
  const iv = blob.subarray(3, 19);
  const ct = blob.subarray(19);
  const key = pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
  const d = createDecipheriv("aes-128-cbc", key, iv);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}

function readSecretBlob(dbPath: string, key: string): Buffer | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query("SELECT value FROM ItemTable WHERE key=?").get(key) as { value: string } | undefined;
    if (!row?.value) return null;
    try {
      const outer = JSON.parse(row.value);
      if (outer?.type === "Buffer" && Array.isArray(outer.data)) return Buffer.from(outer.data);
    } catch {
      // 不是 {"type":"Buffer","data":[...]} 包装
    }
    return Buffer.from(row.value, "base64");
  } finally {
    db.close();
  }
}

export function loadCredentials(): Credentials {
  if (process.env.CODEBUDDY_SESSION_JSON) {
    const c = fromSessionJson(process.env.CODEBUDDY_SESSION_JSON);
    if (c) return c;
  }
  if (process.env.CODEBUDDY_TOKEN) {
    const uid = process.env.CODEBUDDY_UID;
    if (!uid) throw new Error("CODEBUDDY_TOKEN 已设置但缺少 CODEBUDDY_UID");
    return {
      accessToken: process.env.CODEBUDDY_TOKEN,
      refreshToken: process.env.CODEBUDDY_REFRESH_TOKEN,
      uid,
      domain: process.env.CODEBUDDY_DOMAIN,
      enterpriseId: process.env.CODEBUDDY_ENTERPRISE_ID,
      source: "env",
    };
  }

  const dbPath = process.env.CODEBUDDY_STATE_DB
    ?? `${homedir()}/Library/Application Support/CodeBuddy CN/User/globalStorage/state.vscdb`;
  const pwRes = Bun.spawnSync(["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]);
  if (pwRes.exitCode === 0) {
    const password = pwRes.stdout.toString().trim();
    const blob = password ? readSecretBlob(dbPath, STORAGE_KEY) : null;
    if (blob) {
      const plaintext = decryptSafeStorage(blob, password);
      const creds = extractSessionFields(plaintext);
      if (creds?.accessToken && creds.uid) return creds;
    }
  }

  throw new Error(
    "未找到 CodeBuddy 凭证：请在 CodeBuddy CN 登录一次（代理会从 Keychain + state.vscdb 提取），" +
    "或设置 CODEBUDDY_TOKEN / CODEBUDDY_UID / CODEBUDDY_REFRESH_TOKEN 环境变量",
  );
}

// ---------- 产品配置 / 模型 / 提示词 ----------

function mapModels(rawModels: any[], agents: AgentEntry[]): ModelInfo[] {
  const out = new Map<string, ModelInfo>();
  for (const m of rawModels ?? []) {
    if (!m?.id) continue;
    out.set(m.id, {
      id: m.id,
      name: m.name || m.id,
      vendor: m.vendor,
      maxOutputTokens: m.maxOutputTokens,
      maxInputTokens: m.maxInputTokens,
      supportsToolCall: m.supportsToolCall,
      supportsReasoning: m.supportsReasoning ?? m.onlyReasoning,
      supportedEfforts: m.reasoning?.supportedEfforts,
      contextLength: m.maxInputTokens,
      temperature: m.temperature,
      tags: m.tags,
    });
  }
  for (const a of agents ?? []) {
    for (const id of a.models ?? []) {
      if (!out.has(id)) out.set(id, { id, name: id });
    }
  }
  if (!out.has("hy4flash-free")) {
    const observed = FALLBACK_MODELS.find((m) => m.id === "hy4flash-free")!;
    out.set(observed.id, observed);
  }
  return [...out.values()];
}

// 新版 CodeBuddy 的云端产品缓存（非密钥）优先读 CodeBuddyExtension/Data/Public/cloud-product-cache，
// 旧版才回退 state.vscdb 的 Tencent-Cloud.coding-copilot.cloud_product_config_cache。
function readLatestJson(dir: string): { path: string; data: any } | null {
  if (!existsSync(dir)) return null;
  try {
    const candidates = readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const path = join(dir, name);
        return { path, mtimeMs: statSync(path).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const c of candidates) {
      const data = readJson(c.path);
      if (data) return { path: c.path, data };
    }
  } catch {
    // fall through
  }
  return null;
}

function readCloudProductCacheFile(dataHome: string, uid?: string): any | null {
  const latest = readLatestJson(join(dataHome, "cloud-product-cache"));
  if (!latest) return null;
  const payload = latest.data;
  const scope = typeof payload?.scope === "string" ? payload.scope : "";
  if (uid && scope && !scope.includes(uid)) return null;
  return payload?.data ?? payload ?? null;
}

function readLegacyCloudProductCache(dbPath: string, uid?: string): any | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query("SELECT value FROM ItemTable WHERE key=?").get("Tencent-Cloud.coding-copilot") as { value: string } | undefined;
    if (!row?.value) return null;
    const outer = JSON.parse(row.value);
    const raw = outer?.cloud_product_config_cache;
    const cache = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(cache) || !cache.length) return null;
    const entry = (uid ? cache.find((e: any) => e?.userId === uid) : null)
      ?? cache.reduce((a: any, b: any) => ((b?.ts ?? 0) > (a?.ts ?? 0) ? b : a));
    return entry?.data ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function readCloudProductCache(dbPath: string, uid: string | undefined, dataHome: string, harnessConfig: any | null): any | null {
  if (process.env.CODEBUDDY_PRODUCT_CACHE === "0") return null;
  const fresh = readCloudProductCacheFile(dataHome, uid);
  if (fresh) return fresh;
  // 5.1.1 已有 resolved product config 时忽略旧 vscdb 里的 5.1.0 遗留缓存；
  // 仅当新版配置和云端缓存都不存在时才回退旧路径（兼容 5.1.0 及更早客户端）。
  if (harnessConfig) return null;
  return readLegacyCloudProductCache(dbPath, uid);
}

// 5.1.1 起扩展把 resolved product 写到 agent-harness/product/product-config-*.json；
// 该文件包含 models/agents/prompts 与 productVersion/platformVersion，优先使用最新一份。
function readHarnessProductConfig(dataHome: string): any | null {
  const latest = readLatestJson(join(dataHome, "agent-harness", "product"));
  const cfg = latest?.data?.configuration;
  return cfg && typeof cfg === "object" ? cfg : null;
}

function mapCloudModels(rawModels: any[]): ModelInfo[] {
  const out = new Map<string, ModelInfo>();
  for (const m of rawModels ?? []) {
    if (!m?.id) continue;
    const cw = m.contextWindow ?? {};
    const input = m.maxInputTokens ?? cw.defaultLength ?? cw.max;
    out.set(m.id, {
      id: m.id,
      name: m.name || m.id,
      vendor: m.vendor,
      maxOutputTokens: m.maxOutputTokens,
      maxInputTokens: input,
      supportsToolCall: m.supportsToolCall,
      supportsReasoning: m.supportsReasoning ?? m.onlyReasoning,
      supportedEfforts: m.reasoning?.supportedEfforts,
      contextLength: input,
      temperature: m.temperature,
      tags: m.tags,
    });
  }
  return [...out.values()];
}

function mapCloudAgents(rawAgents: any[]): AgentEntry[] {
  return (rawAgents ?? [])
    .filter((a: any) => a?.name)
    .map((a: any) => ({
      name: a.name,
      description: a.description,
      instructions: a.instructions,
      models: Array.isArray(a.models) ? a.models : undefined,
      tools: Array.isArray(a.tools) ? a.tools : undefined,
    }));
}

// 读取客户端 IDE 版本（product.json.genieVersion，如 5.1.0）。
// 5.1.1 的 genie 扩展 product.json 也移除了 genieVersion，因此缺失时回退 package.json/运行时配置。
function readIdeVersion(raw: any): string | undefined {
  const v = raw?.genieVersion;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

// 读取内置 agent-harness 版本（用于 User-Agent 的 Agent/CBC 段）。取不到返回 undefined。
function readHarnessVersion(home: string): string | undefined {
  const pkg = readJson(`${home}/harness/node_modules/@tencent-ai/agent-harness/package.json`);
  const v = pkg?.version;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export function loadProductConfig(uid?: string): ProductConfig {
  const home = process.env.CODEBUDDY_GENIE_HOME ?? DEFAULT_GENIE_HOME;
  const raw = readJson(`${home}/product.json`);
  const pkg = readJson(`${home}/package.json`);
  const dataHome = resolveDataHome(home);
  const dbPath = process.env.CODEBUDDY_STATE_DB
    ?? `${homedir()}/Library/Application Support/CodeBuddy CN/User/globalStorage/state.vscdb`;
  const harnessConfig = readHarnessProductConfig(dataHome);
  const cloud = readCloudProductCache(dbPath, uid, dataHome, harnessConfig);

  const sourceAgents = Array.isArray(harnessConfig?.agents) ? harnessConfig.agents : raw?.agents;
  const sourcePrompts = Array.isArray(harnessConfig?.prompts) ? harnessConfig.prompts : raw?.prompts;
  const localAgents: AgentEntry[] = Array.isArray(sourceAgents)
    ? sourceAgents.map((a: any) => ({
        name: a.name,
        description: a.description,
        instructions: a.instructions,
        models: Array.isArray(a.models) ? a.models : undefined,
        tools: Array.isArray(a.tools) ? a.tools : undefined,
      }))
    : [];
  const prompts: PromptEntry[] = Array.isArray(sourcePrompts)
    ? sourcePrompts.filter((p: any) => typeof p?.template === "string").map((p: any) => ({
        name: p.name,
        template: p.template,
        tags: Array.isArray(p.tags) ? p.tags : undefined,
      }))
    : [];
  const localModels = mapModels(harnessConfig?.models ?? raw?.models, localAgents);
  const cloudModels = cloud?.models?.length ? mapCloudModels(cloud.models) : [];
  const models = cloudModels.length ? cloudModels : localModels;
  const cloudAgents = cloud?.agents?.length ? mapCloudAgents(cloud.agents) : [];
  const agents = cloudAgents.length
    ? Array.from(new Map([...localAgents, ...cloudAgents].map((a) => [a.name, a])).values())
    : localAgents;
  const version = harnessConfig?.productVersion ?? pkg?.version ?? "0.0.0";
  const ideVersion = harnessConfig?.platformVersion ?? readIdeVersion(raw) ?? pkg?.version ?? undefined;

  if (!raw) {
    return {
      endpoint: DEFAULT_ENDPOINT,
      productName: "CodeBuddy",
      platform: "CodeBuddyIDE",
      deploymentType: "SaaS",
      version,
      ideVersion,
      harnessVersion: readHarnessVersion(home),
      models: models.length ? models : FALLBACK_MODELS.slice(),
      agents,
      prompts,
    };
  }
  return {
    endpoint: raw.endpoint ?? DEFAULT_ENDPOINT,
    productName: raw.productName ?? "CodeBuddy",
    platform: raw.platform ?? "CodeBuddyIDE",
    deploymentType: raw.deploymentType ?? "SaaS",
    version,
    ideVersion,
    harnessVersion: readHarnessVersion(home),
    models: models.length ? models : localModels,
    agents,
    prompts,
    authentication: raw.authentication,
  };
}

export function selectPrompt(prompts: PromptEntry[], name: string, modelId: string): PromptEntry | undefined {
  const candidates = prompts.filter((p) => p.name === name);
  if (!candidates.length) return undefined;
  const tagged = candidates.find((p) => p.tags?.some((t) => modelId === t || modelId.startsWith(t)));
  if (tagged) return tagged;
  return candidates.find((p) => !p.tags || p.tags.length === 0) ?? candidates[0];
}

const promptEnv = new Environment(null, { autoescape: false });

export function renderPrompt(template: string, vars: Record<string, unknown>): string {
  return promptEnv.renderString(template, vars);
}

// 生成 IDE 的系统提示词信封。chat profile 对应 IDE 的 chat agent（无 instructions）。
export function buildAgentPrompt(config: ProductConfig, profile: Profile, model: ModelInfo): string | undefined {
  if (profile === "chat") return undefined;
  let name = profile === "ask" ? "ask-agent-prompt" : "craft-agent-prompt";
  if (profile === "craft" && process.env.CODEBUDDY_TODO === "1") name = "craft-agent-prompt-with-todo";
  const prompt = selectPrompt(config.prompts, name, model.id);
  if (!prompt) return undefined;
  const vars: Record<string, unknown> = {
    // 5.1.1 的模板变量名；旧变量继续保留，兼容 5.1.0 及更早模板。
    modelName: model.name,
    modelId: model.id,
    language: "zh-CN",
    settings: {
      enabledPlugins: {
        [profile === "ask" ? "codebuddy-ask@codebuddy-builtin" : "codebuddy-craft@codebuddy-builtin"]: true,
      },
      sandbox: { enabled: true },
    },
    platform: process.platform,
    genieProcessFold: "folded",
    PluginAgentPrompt: "",
    ModelNamePrompt: ` powered by ${model.name} model`,
    SafetyPrompt: "",
    ModelSpecialPrompt: "",
    subAgentPrompt: "",
    CodebaseSearchContext: "",
    AgentsArtifactsPrompt: "",
    ResultPresentationPrompt: "",
    ToolResultPresentationPrompt: "",
    ClawMemory_1: "",
    ClawMemory_2: "",
    ClawMemory_3: "",
    WorkingMemoryContent: "",
    UserMemoryContent: "",
  };
  const body = renderPrompt(prompt.template, vars).trim();
  let out = `<system_prompt>\n${body}\n</system_prompt>`;
  if (vars.SafetyPrompt) out += `\n<special_instructions>\n${vars.SafetyPrompt}\n</special_instructions>`;
  return out;
}

export function resolveModel(models: ModelInfo[], name?: string): ModelInfo | undefined {
  if (!name) return models[0];
  const lower = name.toLowerCase();
  return (
    models.find((m) => m.id.toLowerCase() === lower)
    ?? models.find((m) => m.name.toLowerCase() === lower)
    ?? models.find((m) => m.id.toLowerCase().includes(lower) || lower.includes(m.id.toLowerCase()))
  );
}