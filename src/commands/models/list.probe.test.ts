import { once } from "node:events";
import { createServer } from "node:http";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { IsolatedCompletionError } from "../../agents/isolated-completion-output.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import type { ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { setActiveDegradedSecretOwners } from "../../secrets/runtime-degraded-state.js";
import { runtimeMemorySecretOwnerId } from "../../secrets/runtime-memory-secret-owner.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";

type ProbeModule = typeof import("./list.probe.js");
type ProbeParams = Parameters<ProbeModule["runAuthProbes"]>[0];
type RunnerParams = Parameters<
  typeof import("../../agents/isolated-completion.js").runIsolatedCompletion
>[0];
const mocks = vi.hoisted(() => ({
  allowInferenceImport: false,
  runner: vi.fn<(params: RunnerParams) => Promise<{ text: string }>>(),
}));

// The factory must remain unloaded until a probe actually dispatches inference.
// mock-isolation: Probe tests use fixture-owned credentials, catalog rows, and inference dispatch without provider calls.
vi.doMock("../../agents/isolated-completion.js", () => {
  assert(mocks.allowInferenceImport, "isolated-completion should stay lazy for probe imports");
  return { runIsolatedCompletion: mocks.runner };
});
// Keep real persisted credentials, but never discover host CLI or provider credentials.
vi.doMock("../../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles.js")>();
  return {
    ...actual,
    externalCliDiscoveryScoped: () => ({ mode: "none", allowKeychainPrompt: false }),
    ensureAuthProfileStoreAsync: actual.ensureAuthProfileStoreWithoutExternalProfilesAsync,
  };
});
const authProfiles = await import("../../agents/auth-profiles.js");
const probe = await importFreshModule<ProbeModule>(
  import.meta.url,
  `./list.probe.js?scope=${Math.random().toString(36).slice(2)}`,
);
mocks.allowInferenceImport = true;
let state: Awaited<ReturnType<typeof createOpenClawTestState>>;
beforeEach(async () => {
  vi.clearAllMocks();
  state = await createOpenClawTestState({
    prepareProfileCatalog: true,
    env: { OPENAI_API_KEY: undefined },
  });
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      "openai:profile": { type: "api_key", provider: "openai", key: "test-profile-key" },
    },
  });
  mocks.runner.mockReset().mockImplementation(async (params) => {
    params.onRequestComplete?.(13);
    return { text: "OK" };
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await state.cleanup();
});
afterAll(() => {
  vi.doUnmock("../../agents/isolated-completion.js");
  vi.doUnmock("../../agents/auth-profiles.js");
});

function providerConfig(overrides: Partial<ModelProviderConfig>): ModelProviderConfig {
  return { baseUrl: "https://api.openai.com/v1", models: [], ...overrides };
}
const config = (provider: ModelProviderConfig): OpenClawConfig => ({
  models: { providers: { openai: provider } },
});
function probeInput(cfg: OpenClawConfig, options: Partial<ProbeParams["options"]>): ProbeParams {
  return {
    cfg,
    agentId: "main",
    agentDir: state.agentDir(),
    workspaceDir: state.workspaceDir,
    providers: ["openai"],
    modelCandidates: ["openai/gpt-5.5"],
    options: { provider: "openai", timeoutMs: 5_000, concurrency: 1, maxTokens: 8, ...options },
  };
}

it("reports failover reasons through probe results", async () => {
  for (const [reason, expected] of [
    ["auth_permanent", "auth"],
    ["auth", "auth"],
    ["rate_limit", "rate_limit"],
    ["overloaded", "rate_limit"],
    ["billing", "billing"],
    ["timeout", "timeout"],
    ["model_not_found", "format"],
    ["format", "format"],
    [undefined, "unknown"],
    [null, "unknown"],
    ["something_else", "unknown"],
  ]) {
    mocks.runner.mockRejectedValueOnce({ name: "FailoverError", reason, message: "probe failed" });
    const report = await probe.runAuthProbes(probeInput({}, { profileIds: ["openai:profile"] }));
    expect(report.results).toMatchObject([{ status: expected, error: "probe failed" }]);
  }
});

it("checks the Memory embedding model with an embeddings request when its credential is configured or absent", async () => {
  const requests: string[] = [];
  let response: "normal" | "empty" | "stall" = "normal";
  let requestBody: unknown;
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.authorization ?? "no-auth"}`);
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      requestBody = JSON.parse(body);
      if (response === "stall") {
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ data: [{ index: 0, embedding: response === "empty" ? [] : [0.1, 0.2] }] }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const cfg = (params: {
    apiKey?: string;
    memoryModel?: string;
    primary?: string;
    proxy?: boolean;
    memoryDisabled?: boolean;
  }): OpenClawConfig => ({
    ...(params.primary ? { agents: { defaults: { model: params.primary } } } : {}),
    models: {
      providers: {
        embedding: {
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          api: "openai-completions",
          ...(params.apiKey ? { apiKey: params.apiKey } : {}),
          ...(params.proxy
            ? {
                request: {
                  proxy: { mode: "explicit-proxy" as const, url: "http://127.0.0.1:9/" },
                },
              }
            : {}),
          models: [modelDefinition("bge-m3")],
        },
      },
    },
    memory: {
      search: {
        provider: "embedding",
        model: params.memoryModel ?? "bge-m3",
        ...(params.memoryDisabled ? { enabled: false } : {}),
      },
    },
  });
  const check = async (probeConfig: OpenClawConfig, options: Partial<ProbeParams["options"]>) => {
    requests.length = 0;
    mocks.runner.mockClear();
    return (
      await probe.runAuthProbes({
        ...probeInput(probeConfig, { provider: "embedding", timeoutMs: 30_000, ...options }),
        providers: ["embedding"],
        modelCandidates: ["embedding/bge-m3"],
      })
    ).results;
  };
  try {
    const { loadBundledPluginPublicSurfaceModuleSyncCore } =
      await import("../../plugin-sdk/facade-loader.js");
    loadBundledPluginPublicSurfaceModuleSyncCore({
      dirName: "memory-core",
      artifactBasename: "runtime-api.js",
    });
    const keyless = await check(cfg({}), {});
    expect(keyless).toMatchObject([{ model: "embedding/bge-m3", status: "ok" }]);
    expect(keyless[0]?.latencyMs).toBeUndefined();
    expect([requests, mocks.runner.mock.calls.length]).toEqual([
      ["POST /v1/embeddings no-auth"],
      0,
    ]);

    expect(requestBody).toMatchObject({ model: "bge-m3", input: [expect.any(String)] });
    response = "empty";
    expect((await check(cfg({}), {}))[0]?.status).not.toBe("ok");
    response = "stall";
    expect((await check(cfg({}), { timeoutMs: 250 }))[0]?.status).not.toBe("ok");
    expect(mocks.runner).not.toHaveBeenCalled();
    response = "normal";
    for (const keepsChat of [
      cfg({ apiKey: "configured-embedding-key", primary: "embedding/bge-m3" }),
      cfg({ apiKey: "configured-embedding-key", proxy: true }),
      cfg({ apiKey: "configured-embedding-key", memoryDisabled: true }),
    ]) {
      expect(await check(keepsChat, { includeDirectKeys: true })).toMatchObject([
        { source: "models.json", status: "ok" },
      ]);
      expect([requests, mocks.runner.mock.calls.length]).toEqual([[], 1]);
    }

    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        "embedding:saved": { type: "api_key", provider: "embedding", key: "saved-embedding-key" },
      },
    });
    expect(
      await check(cfg({ apiKey: "configured-embedding-key", memoryModel: "embedding/bge-m3" }), {
        includeDirectKeys: true,
      }),
    ).toMatchObject([
      { profileId: "embedding:saved", status: "ok" },
      { source: "models.json", status: "ok" },
    ]);
    expect(requests).toEqual(["POST /v1/embeddings Bearer configured-embedding-key"]);
    expect(mocks.runner).toHaveBeenCalledOnce();
    expect(mocks.runner.mock.calls[0]?.[0].authProfileId).toBe("embedding:saved");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("keeps chat checks working while the agent's Memory secret is unavailable", async () => {
  setActiveDegradedSecretOwners([
    {
      ownerKind: "capability",
      ownerId: runtimeMemorySecretOwnerId("main"),
      state: "unavailable",
      paths: ["memory.search.remote.apiKey"],
      refKeys: ["env:default:MISSING_MEMORY_KEY"],
      reason: "secret reference was not found",
    },
  ]);
  try {
    const report = await probe.runAuthProbes(
      probeInput(
        { memory: { search: { provider: "embedding", model: "bge-m3" } } },
        { profileIds: ["openai:profile"] },
      ),
    );
    expect(report.results).toMatchObject([{ model: "openai/gpt-5.5", status: "ok" }]);
    expect(mocks.runner).toHaveBeenCalledOnce();
  } finally {
    setActiveDegradedSecretOwners([]);
  }
});

it("distinguishes plan exhaustion from an ordinary 429", async () => {
  for (const errorType of ["usage_limit_reached", undefined]) {
    mocks.runner.mockRejectedValueOnce(
      new IsolatedCompletionError("output-rejected", "HTTP 429", {
        cause: { status: 429, errorType },
      }),
    );
    const report = await probe.runAuthProbes(probeInput({}, { profileIds: ["openai:profile"] }));
    expect(report.results).toMatchObject([{ status: "rate_limit" }]);
    expect(report.results[0]?.reasonCode).toBe(errorType);
  }
});

it.each([false, true])("reports request-only timing (provider config: %s)", async (configured) => {
  const input = probeInput(
    configured ? config(providerConfig({ agentRuntime: { id: "codex" } })) : {},
    { profileIds: ["openai:profile"] },
  );
  expect((await probe.runAuthProbes(input)).results[0]).toMatchObject({
    status: "ok",
    latencyMs: 13,
  });
  expect(mocks.runner).toHaveBeenCalledWith(
    expect.objectContaining({
      authProfileId: "openai:profile",
      outputTextPolicy: "strict-visible",
      agentHarnessRuntimeOverride: "openclaw",
      thinkLevel: "off",
    }),
  );
  expect(mocks.runner.mock.calls[0]?.[0].preparedModelRuntimeMode).toBeUndefined();
  mocks.runner.mockRejectedValueOnce(
    new Error(configured ? "LLM request timed out." : "Credential preparation failed"),
  );
  const failed = (await probe.runAuthProbes(input)).results[0];
  expect(failed).toMatchObject({ status: configured ? "timeout" : "unknown" });
  expect(failed?.latencyMs).toBeUndefined();
});

it("isolates runtime-resolved marker credentials without writing a synthetic profile", async () => {
  const upsert = vi.spyOn(authProfiles, "upsertAuthProfileWithLock");
  await state.writeAuthProfiles({ version: 1, profiles: {} });
  vi.stubEnv("OPENAI_API_KEY", "envkey");
  const provider = providerConfig({
    api: "openai-responses",
    apiKey: ["OPENAI", "API", "KEY"].join("_"),
  });
  await probe.runAuthProbes(probeInput(config(provider), { includeDirectKeys: true }));
  const call = mocks.runner.mock.calls[0]?.[0];
  assert(call?.agentDir);
  expect(call.agentDir).not.toBe(state.agentDir());
  expect(call).toMatchObject({
    preparedModelRuntimeMode: "isolated-read-only",
    config: { models: { providers: { openai: provider } }, auth: { order: { openai: [] } } },
  });
  expect(call.agentDir).toContain("openclaw-auth-probe-");
  expect(call.authProfileId).toBeUndefined();
  expect(upsert).not.toHaveBeenCalled();
});
