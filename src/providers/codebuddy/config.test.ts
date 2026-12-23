import { test, expect, describe, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  buildAgentPrompt,
  loadCredentials,
  loadProductConfig,
  renderPrompt,
  resolveModel,
  selectPrompt,
} from "./config";
import type { ProductConfig, PromptEntry } from "./types";

const prompts: PromptEntry[] = [
  { name: "craft-agent-prompt", template: "default {{ ModelNamePrompt }}" },
  { name: "craft-agent-prompt", template: "gpt {{ ModelNamePrompt }}", tags: ["gpt-5.4"] },
  { name: "craft-agent-prompt", template: "claude", tags: ["claude-4.5"] },
  { name: "ask-agent-prompt", template: "ask" },
];

const baseConfig: ProductConfig = {
  endpoint: "https://example.test",
  productName: "CodeBuddy",
  platform: "CodeBuddyIDE",
  deploymentType: "SaaS",
  version: "3.10.0",
  models: [{ id: "hy4flash-free", name: "Hy4 flash" }],
  agents: [],
  prompts,
};

const oldEnv = { ...process.env };
afterEach(() => {
  process.env = { ...oldEnv };
});

describe("config", () => {
  test("renderPrompt strips comments and fills variables", () => {
    const out = renderPrompt("{# c #}\nHi {{ Name }}! {{ Missing }}", { Name: "X" });
    expect(out).toBe("\nHi X! ");
  });

  test("selectPrompt prefers tagged variants, then the untagged default", () => {
    expect(selectPrompt(prompts, "craft-agent-prompt", "gpt-5.4")?.template).toBe("gpt {{ ModelNamePrompt }}");
    expect(selectPrompt(prompts, "craft-agent-prompt", "hy4flash-free")?.template).toBe("default {{ ModelNamePrompt }}");
    expect(selectPrompt(prompts, "ask-agent-prompt", "hy4flash-free")?.template).toBe("ask");
    expect(selectPrompt(prompts, "missing", "hy4flash-free")).toBeUndefined();
  });

  test("buildAgentPrompt wraps craft/ask and skips chat", () => {
    const craft = buildAgentPrompt(baseConfig, "craft", { id: "hy4flash-free", name: "Hy4 flash" });
    expect(craft).toContain("<system_prompt>");
    expect(craft).toContain("powered by Hy4 flash model");
    expect(buildAgentPrompt(baseConfig, "ask", { id: "hy4flash-free", name: "Hy4 flash" })).toContain("ask");
    expect(buildAgentPrompt(baseConfig, "chat", { id: "hy4flash-free", name: "Hy4 flash" })).toBeUndefined();
  });

  test("loadProductConfig reads product.json and adds agent models", () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-genie-"));
    try {
      writeFileSync(join(dir, "product.json"), JSON.stringify({
        endpoint: "https://copilot.tencent.com",
        productName: "CodeBuddy",
        platform: "CodeBuddyIDE",
        deploymentType: "SaaS",
        models: [{ id: "m1", name: "M1", maxOutputTokens: 100 }],
        agents: [{ name: "craft", models: ["m2"] }],
        prompts: [],
      }));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
      process.env.CODEBUDDY_GENIE_HOME = dir;
      process.env.CODEBUDDY_STATE_DB = join(dir, "missing.vscdb");
      const cfg = loadProductConfig();
      expect(cfg.version).toBe("9.9.9");
      expect(cfg.models.map((m) => m.id)).toEqual(expect.arrayContaining(["m1", "m2", "hy4flash-free"]));
      expect(cfg.models.find((m) => m.id === "m1")?.maxOutputTokens).toBe(100);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadProductConfig merges the cloud product cache", () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-cache-"));
    try {
      const genie = join(dir, "genie");
      mkdirSync(genie);
      writeFileSync(join(genie, "product.json"), JSON.stringify({
        endpoint: "https://copilot.tencent.com", models: [], agents: [], prompts: [],
      }));
      writeFileSync(join(genie, "package.json"), JSON.stringify({ version: "3.10.0" }));
      const dbPath = join(dir, "state.vscdb");
      const db = new Database(dbPath);
      db.run("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)");
      db.run("INSERT INTO ItemTable (key, value) VALUES (?, ?)", [
        "Tencent-Cloud.coding-copilot",
        JSON.stringify({
          cloud_product_config_cache: [{
            userId: "u1",
            ts: 1,
            data: {
              models: [{ id: "cloud-model", name: "Cloud", maxOutputTokens: 100, supportsToolCall: true }],
              agents: [{ name: "craft", models: ["cloud-model"] }],
            },
          }],
        }),
      ]);
      db.close();

      process.env.CODEBUDDY_GENIE_HOME = genie;
      process.env.CODEBUDDY_STATE_DB = dbPath;
      delete process.env.CODEBUDDY_PRODUCT_CACHE;
      const cfg = loadProductConfig("u1");
      expect(cfg.models.map((m) => m.id)).toContain("cloud-model");
      expect(cfg.agents.find((a) => a.name === "craft")?.models).toContain("cloud-model");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadProductConfig reads ideVersion (genieVersion) and harnessVersion", () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-ver-"));
    try {
      writeFileSync(join(dir, "product.json"), JSON.stringify({
        endpoint: "https://copilot.tencent.com", genieVersion: "5.1.0", models: [], agents: [], prompts: [],
      }));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "3.10.0" }));
      mkdirSync(join(dir, "harness", "node_modules", "@tencent-ai", "agent-harness"), { recursive: true });
      writeFileSync(
        join(dir, "harness", "node_modules", "@tencent-ai", "agent-harness", "package.json"),
        JSON.stringify({ name: "@tencent-ai/agent-harness", version: "0.2.0-snapshot" }),
      );
      process.env.CODEBUDDY_GENIE_HOME = dir;
      process.env.CODEBUDDY_STATE_DB = join(dir, "missing.vscdb");
      const cfg = loadProductConfig();
      expect(cfg.version).toBe("3.10.0");
      expect(cfg.ideVersion).toBe("5.1.0");
      expect(cfg.harnessVersion).toBe("0.2.0-snapshot");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loadProductConfig falls back ideVersion to package version when genieVersion absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-ver2-"));
    try {
      writeFileSync(join(dir, "product.json"), JSON.stringify({ endpoint: "https://copilot.tencent.com", models: [], agents: [], prompts: [] }));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "4.0.0" }));
      process.env.CODEBUDDY_GENIE_HOME = dir;
      process.env.CODEBUDDY_STATE_DB = join(dir, "missing.vscdb");
      const cfg = loadProductConfig();
      expect(cfg.ideVersion).toBe("4.0.0");
      expect(cfg.harnessVersion).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveModel returns undefined for unknown models", () => {
    const models = [{ id: "hy4flash-free", name: "Hy4 flash" }];
    expect(resolveModel(models, "hy4flash-free")?.id).toBe("hy4flash-free");
    expect(resolveModel(models, "Hy4 flash")?.id).toBe("hy4flash-free");
    expect(resolveModel(models, "nope")).toBeUndefined();
  });

  test("loadCredentials prefers explicit env", () => {
    process.env.CODEBUDDY_TOKEN = "tok";
    process.env.CODEBUDDY_UID = "u1";
    process.env.CODEBUDDY_REFRESH_TOKEN = "ref";
    process.env.CODEBUDDY_ENTERPRISE_ID = "ent-9";
    const creds = loadCredentials();
    expect(creds.accessToken).toBe("tok");
    expect(creds.uid).toBe("u1");
    expect(creds.source).toBe("env");
    expect(creds.enterpriseId).toBe("ent-9");
  });
});