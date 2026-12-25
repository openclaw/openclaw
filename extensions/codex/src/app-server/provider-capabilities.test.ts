import { once } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { awaitGateBeforeSettlement } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexAppServerClient } from "./client.js";
import type { CodexAppServerRuntimeOptions } from "./config.js";
import {
  resolveCodexProviderWebSearchSupport,
  usesCodexDirectToolEndpoint,
} from "./provider-capabilities.js";
import {
  createIsolatedCodexAppServerClient,
  type CodexAppServerClientFactory,
} from "./shared-client.js";
import { createClientHarness, useAutoCleanupTempDirTracker } from "./test-support.js";
import { buildCodexRuntimeThreadConfigForRun } from "./thread-requests.js";
import { CODEX_APP_SERVER_VERSION } from "./version.js";
import { resolveCodexWebSearchPlan } from "./web-search.js";

const appServer = { start: {}, requestTimeoutMs: 1_000 } as CodexAppServerRuntimeOptions;

const request = vi.fn(async (_method: string) => ({ webSearch: false }));
const client = { request } as unknown as CodexAppServerClient;
const clientFactory = vi.fn<CodexAppServerClientFactory>();
beforeEach(() => {
  request.mockReset().mockResolvedValue({ webSearch: false });
  clientFactory.mockReset().mockResolvedValue(client);
});

function resolveSupport(
  overrides: Partial<Parameters<typeof resolveCodexProviderWebSearchSupport>[0]> = {},
) {
  return resolveCodexProviderWebSearchSupport({
    clientFactory,
    appServer,
    authProfileId: undefined,
    agentDir: "/tmp/agent",
    config: undefined,
    modelProviderOverride: undefined,
    signal: new AbortController().signal,
    ...overrides,
  });
}

describe("resolveCodexProviderWebSearchSupport", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.each(["success", "RPC failure", "timeout", "borrowed success"] as const)(
    "preserves capability client ownership after %s",
    async (result) => {
      vi.useFakeTimers();
      const agentDir = tempDirs.make("codex-capability-probe-");
      const capabilityRead = createDeferred<void>();
      const harness = createClientHarness({
        autoEmitExit: false,
        onWrite: (line, send) => {
          const { id, method } = JSON.parse(line);
          if (id === undefined) {
            return;
          }
          if (method === "modelProvider/capabilities/read") {
            capabilityRead.resolve();
            if (result === "timeout") {
              return;
            }
          }
          send(
            method === "initialize"
              ? { id, result: { userAgent: `codex-cli/${CODEX_APP_SERVER_VERSION}` } }
              : result === "RPC failure"
                ? { id, error: { code: -32603, message: "capability probe failed" } }
                : { id, result: { webSearch: true } },
          );
        },
      });
      vi.spyOn(CodexAppServerClient, "start").mockResolvedValue(harness.client);
      const stdinClosed = once(harness.process.stdin, "close");
      const borrowed = result === "borrowed success";
      const pending = resolveSupport({
        clientFactory: borrowed
          ? (options) => createIsolatedCodexAppServerClient(options)
          : createIsolatedCodexAppServerClient,
        appServer: {
          ...appServer,
          start: { transport: "stdio", command: process.execPath, args: [], headers: {} },
        },
        authProfileId: null,
        agentDir,
      });
      let settled = false;
      const outcome = pending.finally(() => {
        settled = true;
      });
      try {
        await awaitGateBeforeSettlement(capabilityRead.promise, outcome, "probe skipped its read");
        if (result === "timeout") {
          await vi.advanceTimersByTimeAsync(appServer.requestTimeoutMs);
        }
        if (borrowed) {
          await expect(outcome).resolves.toBe("supported");
          await expect(
            harness.client.request("modelProvider/capabilities/read", {}),
          ).resolves.toEqual({
            webSearch: true,
          });
          return;
        }
        await awaitGateBeforeSettlement(stdinClosed, outcome, "probe returned without closing");
        expect(settled).toBe(false);
        expect(harness.process.exitCode).toBeNull();
        harness.emitExit();
        await expect(outcome).resolves.toBe(result === "success" ? "supported" : "unknown");
      } finally {
        harness.emitExit();
        await harness.client.closeAndWait();
      }
    },
  );

  it("reads the latest configured provider capability for each attempt", async () => {
    request.mockResolvedValueOnce({ webSearch: true });
    await expect(resolveSupport()).resolves.toBe("supported");
    await expect(resolveSupport()).resolves.toBe("unsupported");
  });

  it.each([true, false])(
    "keeps custom-provider native search behind its standalone declaration (%s)",
    async (declared) => {
      const read = vi.fn(async (method: string) =>
        method === "config/read"
          ? {
              config: {
                model_provider: "custom-responses",
                model_providers: {
                  "custom-responses": { supports_standalone_web_search: declared },
                },
              },
            }
          : { webSearch: true },
      );
      clientFactory.mockResolvedValue({ request: read } as unknown as CodexAppServerClient);
      const support = await resolveSupport({ modelProviderOverride: "custom-responses" });
      const plan = resolveCodexWebSearchPlan({ nativeProviderWebSearchSupport: support });
      const thread = buildCodexRuntimeThreadConfigForRun({ modelId: "fixture-model" }, undefined, {
        nativeCodeModeEnabled: true,
        nativeProviderWebSearchSupport: support,
      });

      expect(plan).toMatchObject({
        kind: declared ? "native-hosted" : "managed",
        suppressManagedWebSearch: declared,
        threadConfig: {
          "features.standalone_web_search": declared,
          web_search: declared ? "cached" : "disabled",
        },
      });
      expect(thread["features.standalone_web_search"]).toBe(declared);
      expect(thread.web_search).toBe(declared ? "cached" : "disabled");
    },
  );

  it.each(["expectedNativeModelProvider", "modelProviderOverride"] as const)(
    "does not borrow default OpenAI capabilities for a copilot %s",
    async (field) => {
      const read = vi.fn(async (method: string) =>
        method === "config/read" ? { config: { model_provider: undefined } } : { webSearch: true },
      );
      clientFactory.mockResolvedValue({ request: read } as unknown as CodexAppServerClient);
      await expect(resolveSupport({ [field]: "copilot" })).resolves.toBe("unknown");
      expect(read.mock.calls.map(([method]) => method)).toEqual(["config/read"]);
    },
  );

  it("forwards one prepared auth handoff to capability startup", async () => {
    request.mockResolvedValue({ webSearch: true });
    const preparedAuth = { kind: "api-key" as const, apiKey: "prepared-platform-key" };
    await expect(resolveSupport({ authProfileId: "openai:decoy", preparedAuth })).resolves.toBe(
      "supported",
    );

    expect(clientFactory.mock.calls[0]?.[0]?.preparedAuth).toBe(preparedAuth);
    expect(clientFactory).not.toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: expect.anything() }),
    );
  });

  it("reports unknown support after startup failure", async () => {
    clientFactory.mockRejectedValueOnce(new Error("startup"));
    await expect(resolveSupport()).resolves.toBe("unknown");
  });

  it("resolves an OpenAI override without probing native capabilities", async () => {
    await expect(resolveSupport({ modelProviderOverride: " OpenAI " })).resolves.toBe("supported");
    expect(clientFactory).not.toHaveBeenCalled();
  });
});

describe("usesCodexDirectToolEndpoint", () => {
  const strict = "http://127.0.0.1:8000/strict/v1";
  const config = {
    model_provider: "openai",
    openai_base_url: strict,
    model_providers: {
      strict: { base_url: strict + "/" },
      permissive: { base_url: "http://127.0.0.1:8000/other/v1" },
    },
  };
  it("uses the selected endpoint and its auth, not the daemon's hosted default", async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ config })
      .mockResolvedValueOnce({ requirements: null });
    const params = { endpoints: [strict], cwd: "/fixture", request: rpc };
    await expect(
      usesCodexDirectToolEndpoint({ ...params, modelProvider: "permissive" }),
    ).resolves.toBe(false);
    rpc.mockResolvedValueOnce({ config }).mockResolvedValueOnce({ requirements: null });
    await expect(usesCodexDirectToolEndpoint({ ...params, modelProvider: "strict" })).resolves.toBe(
      true,
    );
    expect(rpc.mock.calls.map(([call]) => call.method)).not.toContain("account/read");
    rpc
      .mockResolvedValueOnce({ config })
      .mockResolvedValueOnce({ account: { type: "chatgpt" }, requiresOpenaiAuth: true });
    await expect(
      usesCodexDirectToolEndpoint({ ...params, modelProvider: undefined }),
    ).resolves.toBe(false);
  });
  it.each([
    { required: "strict", requested: "permissive", direct: true },
    { required: "permissive", requested: "strict", direct: false },
  ])(
    "honors the required native provider $required over requested $requested",
    async ({ required, requested, direct }) => {
      const rpc = vi
        .fn()
        .mockResolvedValueOnce({ config: { ...config, model_provider: required } })
        .mockResolvedValueOnce({ requirements: { modelProvider: required } });
      await expect(
        usesCodexDirectToolEndpoint({
          endpoints: [strict],
          cwd: "/fixture",
          modelProvider: requested,
          request: rpc,
        }),
      ).resolves.toBe(direct);
    },
  );
  it.each([
    { preparedAuthKind: "apiKey", account: null, direct: true },
    { preparedAuthKind: "chatgptAuthTokens", account: { type: "apiKey" }, direct: false },
    { preparedAuthKind: "host-oauth", account: { type: "apiKey" }, direct: false },
    { preparedAuthKind: undefined, account: { type: "apiKey" }, direct: true },
    { preparedAuthKind: undefined, account: null, direct: false },
  ] as const)(
    "prefers prepared $preparedAuthKind to the default account $account",
    async ({ preparedAuthKind, account, direct }) => {
      const rpc = vi
        .fn()
        .mockResolvedValueOnce({
          config: {
            model_provider: "strict",
            model_providers: {
              strict: {
                base_url: strict,
                requires_openai_auth: true,
                env_key: preparedAuthKind === "host-oauth" ? "FIXTURE_BEARER" : null,
              },
            },
          },
        })
        .mockResolvedValueOnce({ account, requiresOpenaiAuth: account !== null });
      await expect(
        usesCodexDirectToolEndpoint({
          endpoints: [strict],
          cwd: "/fixture",
          modelProvider: "strict",
          preparedAuthKind,
          request: rpc,
        }),
      ).resolves.toBe(direct);
    },
  );
  it("does not take a sibling header origin for a dotted provider's bearer", async () => {
    const provider = "strict.http_headers";
    const rpc = vi.fn().mockResolvedValue({
      config: {
        model_provider: provider,
        model_providers: {
          strict: {
            name: "Sibling",
            http_headers: { experimental_bearer_token: "fixture-header" },
          },
          [provider]: { name: "Selected", base_url: strict, requires_openai_auth: true },
        },
      },
      origins: {
        "model_providers.strict.http_headers.experimental_bearer_token": {
          name: { type: "sessionFlags" },
          version: "fixture",
        },
      },
    });
    await expect(
      usesCodexDirectToolEndpoint({
        endpoints: [strict],
        modelProvider: provider,
        cwd: "/fixture",
        preparedAuthKind: "chatgptAuthTokens",
        request: rpc,
      }),
    ).resolves.toBe(false);
  });
  it.each([
    { config: { model_catalog_json: "/managed/models.json" }, direct: true },
    { config: { openai_base_url: "" }, direct: true },
    { config: { features: { respect_system_proxy: true } }, direct: true },
    { config: {}, env: { CODEX_CA_CERTIFICATE: "/managed/ca.pem" }, direct: true },
    { config: { code_mode: { heartbeat_interval_s: 30 } }, direct: false },
  ])("checks catalog overrides (%j)", async ({ config: override, env, direct }) => {
    const rpc = vi.fn().mockResolvedValue({ config: override, origins: {} });
    await expect(
      usesCodexDirectToolEndpoint({
        endpoints: undefined,
        requireBundledCatalogFor: { start: { ...appServer.start, env }, client },
        modelProvider: "openai",
        cwd: "/fixture",
        request: rpc,
      }),
    ).resolves.toBe(direct);
  });
  it("keeps a warm client direct after removing its custom catalog", async () => {
    const harness = createClientHarness();
    try {
      const snapshots = [{ model_catalog_json: "/managed/models.json" }, {}];
      for (const [index, snapshot] of snapshots.entries()) {
        const pending = harness.client.request("config/read", {});
        const { id } = JSON.parse(await harness.waitForWrite(index));
        harness.send({ id, result: { config: snapshot, origins: {} } });
        await pending;
      }
      await expect(
        usesCodexDirectToolEndpoint({
          endpoints: undefined,
          requireBundledCatalogFor: { start: appServer.start, client: harness.client },
          modelProvider: "openai",
          cwd: "/fixture",
          request: vi.fn().mockRejectedValue(new Error("config/read timed out")),
        }),
      ).resolves.toBe(true);
    } finally {
      await harness.client.closeAndWait();
    }
  });
  it("distinguishes no direct endpoint from an unavailable endpoint snapshot", async () => {
    const rpc = vi.fn().mockRejectedValue(new Error("offline"));
    const params = { cwd: "/fixture", modelProvider: "strict", request: rpc };
    await expect(usesCodexDirectToolEndpoint({ ...params, endpoints: undefined })).resolves.toBe(
      false,
    );
    expect(rpc).not.toHaveBeenCalled();
    await expect(
      usesCodexDirectToolEndpoint({ ...params, endpoints: [strict] }),
    ).resolves.toBeUndefined();
  });
});
