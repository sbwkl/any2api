import { test, expect, describe, afterEach } from "bun:test";
import {
  createTuringProvider,
  channelIdForEndpoint,
  isOfficialEndpoint,
  resolveDeviceTokenMode,
  type TuringOptions,
} from "./turing";

const oldEnv = { ...process.env };
afterEach(() => {
  process.env = { ...oldEnv };
});

// 受控的假 SDK：可配置 init/fetch 行为，并记录调用。
function fakeSdk(opts: { token?: string; failInit?: boolean; failFetch?: boolean; len?: number } = {}) {
  const calls = { initialize: 0, fetchRiskDetect: 0 };
  const sdk = {
    async initialize(cfg: any) {
      calls.initialize++;
      if (opts.failInit) throw Object.assign(new Error("init boom"), { codeName: "EXCEPTION_NETWORK_CALL" });
      (sdk as any).lastConfig = cfg;
    },
    async fetchRiskDetect(_cache: boolean, _include: boolean) {
      calls.fetchRiskDetect++;
      if (opts.failFetch) throw Object.assign(new Error("fetch boom"), { codeName: "ERROR_SERVER_RESPONSE" });
      const token = opts.token ?? "v3:AAAAfaketoken";
      return { token, length: opts.len ?? token.length };
    },
  };
  return { sdk, calls };
}

function baseOpts(over: Partial<TuringOptions> = {}): TuringOptions {
  return {
    genieHome: "/nonexistent-genie-home",
    endpoint: "https://copilot.tencent.com",
    productName: "CodeBuddy",
    productVersion: "5.1.0",
    refreshMs: 60_000,
    timeoutMs: 500,
    ...over,
  };
}

describe("turing provider", () => {
  test("channelIdForEndpoint: domestic vs overseas", () => {
    expect(channelIdForEndpoint("https://copilot.tencent.com")).toBe(109137);
    expect(channelIdForEndpoint("https://www.codebuddy.ai")).toBe(400101);
    expect(channelIdForEndpoint(undefined)).toBe(109137);
  });

  test("isOfficialEndpoint matches official hosts only", () => {
    expect(isOfficialEndpoint("https://copilot.tencent.com")).toBe(true);
    expect(isOfficialEndpoint("https://www.codebuddy.ai")).toBe(true);
    expect(isOfficialEndpoint("https://staging-copilot.tencent.com", ["https://staging-copilot.tencent.com"])).toBe(true);
    expect(isOfficialEndpoint("https://my-private-gw.example.com")).toBe(false);
    expect(isOfficialEndpoint("not a url")).toBe(false);
    expect(isOfficialEndpoint(undefined)).toBe(true);
  });

  test("resolveDeviceTokenMode reads env with safe defaults", () => {
    expect(resolveDeviceTokenMode({})).toBe("auto");
    expect(resolveDeviceTokenMode({ CODEBUDDY_DEVICE_TOKEN: "x" })).toBe("env");
    expect(resolveDeviceTokenMode({ CODEBUDDY_DEVICE_TOKEN_MODE: "off" })).toBe("off");
    expect(resolveDeviceTokenMode({ CODEBUDDY_DEVICE_TOKEN_MODE: "AUTO" })).toBe("auto");
    expect(resolveDeviceTokenMode({ CODEBUDDY_DEVICE_TOKEN_MODE: "junk" })).toBe("auto");
  });

  test("auto mode: initializes with correct channelId and returns token", async () => {
    delete process.env.CODEBUDDY_DEVICE_TOKEN;
    delete process.env.CODEBUDDY_DEVICE_TOKEN_MODE;
    const { sdk, calls } = fakeSdk({ token: "v3:abc" });
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    await p.ready();
    const h = await p.headers();
    expect(h["X-Device-Token"]).toBe("v3:abc");
    expect(calls.initialize).toBe(1);
    expect((sdk as any).lastConfig.channelId).toBe(109137);
    expect((sdk as any).lastConfig.enableKeyChainStorage).toBe(false);
    p.dispose();
  });

  test("auto mode caches token across requests (no refetch within refresh window)", async () => {
    delete process.env.CODEBUDDY_DEVICE_TOKEN_MODE;
    const { sdk, calls } = fakeSdk();
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    await p.ready();
    await p.headers();
    await p.headers();
    await p.headers();
    expect(calls.fetchRiskDetect).toBe(1);
    p.dispose();
  });

  test("auto mode degrades to {} when init fails (no throw)", async () => {
    delete process.env.CODEBUDDY_DEVICE_TOKEN_MODE;
    const { sdk } = fakeSdk({ failInit: true });
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    await p.ready();
    const h = await p.headers();
    expect(h["X-Device-Token"]).toBeUndefined();
    p.dispose();
  });

  test("auto mode degrades when token empty", async () => {
    delete process.env.CODEBUDDY_DEVICE_TOKEN_MODE;
    const { sdk } = fakeSdk({ token: "" });
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    await p.ready();
    const h = await p.headers();
    expect(h["X-Device-Token"]).toBeUndefined();
    p.dispose();
  });

  test("env mode returns fixed token without loading SDK", async () => {
    process.env.CODEBUDDY_DEVICE_TOKEN_MODE = "env";
    process.env.CODEBUDDY_DEVICE_TOKEN = "v3:fixed";
    const { sdk, calls } = fakeSdk();
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    const h = await p.headers();
    expect(h["X-Device-Token"]).toBe("v3:fixed");
    expect(calls.initialize).toBe(0);
    expect(calls.fetchRiskDetect).toBe(0);
    p.dispose();
  });

  test("off mode returns {} and never loads SDK", async () => {
    process.env.CODEBUDDY_DEVICE_TOKEN_MODE = "off";
    const { sdk, calls } = fakeSdk();
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    const h = await p.headers();
    expect(h).toEqual({});
    expect(calls.initialize).toBe(0);
    p.dispose();
  });

  test("missing SDK path degrades to {}", async () => {
    delete process.env.CODEBUDDY_DEVICE_TOKEN_MODE;
    delete process.env.CODEBUDDY_DEVICE_TOKEN;
    // no importModule + nonexistent path
    const p = createTuringProvider(baseOpts());
    const h = await p.headers({ waitMs: 50 });
    expect(h["X-Device-Token"]).toBeUndefined();
    p.dispose();
  });

  test("CR/LF in token is stripped (matches IDE header sanitizing)", async () => {
    delete process.env.CODEBUDDY_DEVICE_TOKEN_MODE;
    const { sdk } = fakeSdk({ token: "v3:a\r\nb" });
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    await p.ready();
    const h = await p.headers();
    expect(h["X-Device-Token"]).toBe("v3:ab");
    p.dispose();
  });

  test("token with non-printable control chars is rejected (no header)", async () => {
    delete process.env.CODEBUDDY_DEVICE_TOKEN_MODE;
    const { sdk } = fakeSdk({ token: "v3:bad\x01token" });
    const p = createTuringProvider(baseOpts({ importModule: async () => ({ default: sdk }) }));
    await p.ready();
    const h = await p.headers();
    expect(h["X-Device-Token"]).toBeUndefined();
    p.dispose();
  });
});
