import { Client, defaultHttpInstance } from "@larksuiteoapi/node-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as clients from "./client.js";
import { probeFeishu, registerFeishuAiAgent } from "./probe.js";

const FEISHU_PROBE_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CREDS = { accountId: "probe-0", appId: "cli_123", appSecret: "secret" }; // pragma: allowlist secret
let defaultAccountSequence = 0;

function setupClient(response: Record<string, unknown> | Error) {
  const requestFn = vi.spyOn(Client.prototype, "request");
  if (response instanceof Error) {
    requestFn.mockRejectedValue(response);
  } else {
    requestFn.mockResolvedValue(response);
  }
  return requestFn;
}

describe("probeFeishu", () => {
  beforeEach(() => {
    defaultAccountSequence += 1;
    DEFAULT_CREDS.accountId = `probe-${defaultAccountSequence}`;
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("returns error when appSecret is missing", async () => {
    const result = await probeFeishu({ appId: "cli_123" } as never);
    expect(result).toEqual({ ok: false, error: "missing credentials (appId, appSecret)" });
  });

  it.each([
    ["probe", probeFeishu, { ok: false, appId: "cli_123", error: "check timed out after 1000ms" }],
    ["AI-agent registration", registerFeishuAiAgent, { ok: false, reason: "timeout" }],
  ] as const)("bounds %s request timeouts", async (_name, run, expected) => {
    vi.spyOn(Client.prototype, "request").mockImplementation(() => new Promise(() => {}));
    const promise = run(DEFAULT_CREDS, run === probeFeishu ? { timeoutMs: 1_000 } : {});
    await vi.advanceTimersByTimeAsync(FEISHU_PROBE_REQUEST_TIMEOUT_MS);
    await expect(promise).resolves.toEqual(expected);
  });

  it.each([
    ["probe", probeFeishu, { ok: false, appId: "cli_123", error: "check aborted" }],
    ["AI-agent registration", registerFeishuAiAgent, { ok: false, reason: "aborted" }],
  ] as const)("does not start %s after abort", async (_name, run, expected) => {
    using createClient = vi.spyOn(clients, "createFeishuClient");
    await expect(run(DEFAULT_CREDS, { abortSignal: AbortSignal.abort() })).resolves.toEqual(
      expected,
    );
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 99, msg: "token expired" }, "API error: token expired"],
    [new Error("network error"), "network error"],
    [{ code: 0, bot: { app_name: "MissingId" } }, "API response missing bot open_id"],
  ] as const)("caches failed probes for the error TTL: %s", async (response, error) => {
    const request = setupClient(response);
    const expected = { ok: false, appId: "cli_123", error };
    await expect(probeFeishu(DEFAULT_CREDS)).resolves.toEqual(expected);
    vi.setSystemTime(Date.now() + 20 * 60_000);
    await expect(probeFeishu(DEFAULT_CREDS)).resolves.toEqual(expected);
    expect(request).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_001);
    await probeFeishu(DEFAULT_CREDS);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not reuse cached identity when an account is reassigned to another app", async () => {
    const requestFn = setupClient({});
    requestFn
      .mockResolvedValueOnce({ code: 0, bot: { app_name: "OldBot", open_id: "ou_old" } })
      .mockResolvedValueOnce({ code: 0, bot: { app_name: "NewBot", open_id: "ou_new" } });
    for (const version of ["old", "new"]) {
      const appId = `cli_${version}`;
      await expect(
        probeFeishu({ accountId: "acct-switch", appId, appSecret: `secret_${version}` }), // pragma: allowlist secret
      ).resolves.toMatchObject({ ok: true, appId, botOpenId: `ou_${version}` });
    }
    expect(requestFn).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "nested bot info",
      probeFeishu,
      { code: 0, data: { bot: { app_name: "DataBot", open_id: "ou_data" } } },
      { ok: true, appId: "cli_123", botName: "DataBot", botOpenId: "ou_data" },
      { method: "GET", url: "/open-apis/bot/v3/info" },
    ],
    [
      "separate AI-agent registration",
      registerFeishuAiAgent,
      { code: 0 },
      { ok: true },
      { method: "POST", url: "/open-apis/bot/v1/openclaw_bot/ping", data: { needBotInfo: true } },
    ],
  ] as const)("requests %s", async (_name, run, response, expected, request) => {
    const requestFn = setupClient(response);
    await expect(run(DEFAULT_CREDS)).resolves.toEqual(expected);
    expect(requestFn).toHaveBeenCalledWith({
      ...request,
      timeout: FEISHU_PROBE_REQUEST_TIMEOUT_MS,
    });
  });

  it.each([
    ["startup", 500, 30_000, 500, 29_800],
    ["registration", 500, 10_000, 500, 9_800],
    ["startup", 60_000, 1_500, 1_500, 1_300],
    ["registration", 60_000, 45_000, 45_000, 44_800],
    ["startup", undefined, 60_000, 30_000, 59_800],
    ["registration", undefined, 1_500, 1_500, 1_300],
  ] as const)(
    "%s uses separate cold-token and API budgets: saved HTTP %s, operation %i",
    async (operation, httpTimeoutMs, timeoutMs, tokenTimeout, apiTimeout) => {
      vi.stubEnv("OPENCLAW_FEISHU_HTTP_TIMEOUT_MS", undefined);
      vi.stubEnv("OPENCLAW_TIMEOUTS", undefined);
      const startup = operation === "startup";
      const creds = {
        ...DEFAULT_CREDS,
        appId: DEFAULT_CREDS.accountId,
        config: { httpTimeoutMs },
        timeoutConfig: { timeouts: { "plugin.feishu.ai-agent-registration": timeoutMs } },
      };
      const tokenPath = "/open-apis/auth/v3/tenant_access_token/internal";
      const apiPath = startup ? "/open-apis/bot/v3/info" : "/open-apis/bot/v1/openclaw_bot/ping";
      const requests: [string, number | undefined][] = [];
      const { defaults } = defaultHttpInstance;
      const adapter = defaults.adapter;
      defaults.adapter = async (config) => {
        const path = new URL(config.url!).pathname;
        requests.push([path, config.timeout]);
        const token = path === tokenPath;
        if (token) {
          vi.advanceTimersByTime(200);
        }
        const data = token
          ? { code: 0, tenant_access_token: "fixture-token", expire: 7_200 }
          : { code: 0, bot: { open_id: "ou_fixture" } };
        return { config, data, headers: {}, status: 200, statusText: "OK" };
      };
      try {
        const result = startup
          ? await probeFeishu(creds, { timeoutMs })
          : await registerFeishuAiAgent(creds);
        expect(result.ok).toBe(true);
        expect(requests).toEqual([
          [tokenPath, tokenTimeout],
          [apiPath, apiTimeout],
        ]);
      } finally {
        defaults.adapter = adapter;
      }
    },
  );

  it.each(["api-error", "request-error"])("contains AI-agent registration %s", async (reason) => {
    const request = setupClient({ code: 99991403, msg: "quota exhausted" });
    if (reason === "request-error") {
      request.mockRejectedValueOnce(new Error("network error"));
    }
    await expect(registerFeishuAiAgent(DEFAULT_CREDS)).resolves.toEqual({ ok: false, reason });
  });
});
