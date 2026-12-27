import { once } from "node:events";
import fsSync from "node:fs";
import fsPromises from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { IsolatedCompletionError } from "../../agents/isolated-completion-error.js";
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
  requestOwner: vi.fn(async (_method: string, _params: Record<string, unknown>) => ({})),
  ownerConfigPath: vi.fn(() => process.env.OPENCLAW_CONFIG_PATH),
}));

// mock-isolation: Present a running Gateway without opening a socket or taking the state lock.
vi.doMock("../../cli/local-state-owner.js", () => ({
  runWithLocalStateOwner: (params: {
    onForeignOwner: (scope: { requestOwner: typeof mocks.requestOwner }) => Promise<unknown>;
  }) =>
    params.onForeignOwner({
      requestOwner: vi.fn(async (method, request) =>
        method === "config.get"
          ? { path: mocks.ownerConfigPath() }
          : mocks.requestOwner(method, request),
      ),
    }),
}));

// mock-isolation: Probe tests use fixture-owned credentials, catalog rows, and inference dispatch without provider calls.
vi.doMock("../../agents/isolated-completion.js", () => {
  assert(mocks.allowInferenceImport, "isolated-completion should stay lazy for probe imports");
  return { runIsolatedCompletion: mocks.runner };
});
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
  vi.doUnmock("../../cli/local-state-owner.js");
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

it("sends a requested check for a rate-limited key and clears only that model's cooldown after a reply", async () => {
  const profileId = "openai:profile";
  const agentDir = state.agentDir();
  const load = () => authProfiles.ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
  const store = await load();
  for (const modelId of ["gpt-5.5", "gpt-5.4"]) {
    await authProfiles.markAuthProfileFailure({
      store,
      agentDir,
      profileId,
      modelId,
      reason: "rate_limit",
      retryAfterMs: 3_600_000,
    });
  }
  const cooling = async (modelId: string) =>
    authProfiles.isProfileInCooldown(await load(), profileId, undefined, modelId);

  for (const [failure, status] of [
    [{ reason: "rate_limit" }, "rate_limit"],
    [{ reason: "format", code: "no_visible_text" }, "format"],
  ] as const) {
    mocks.runner.mockRejectedValueOnce({ name: "FailoverError", ...failure });
    const failed = await probe.runAuthProbes(probeInput({}, {}));
    expect(failed.results).toMatchObject([{ profileId, status }]);
    expect(await cooling("gpt-5.5")).toBe(true);
  }

  mocks.runner.mockImplementationOnce(async ({ accountProbe }) => {
    const view = accountProbe!.authStore;
    expect(authProfiles.isProfileInCooldown(view, profileId, undefined, "gpt-5.5")).toBe(false);
    expect(authProfiles.isProfileInCooldown(view, profileId, undefined, "gpt-5.4")).toBe(true);
    await (accountProbe as { settle: () => Promise<void> }).settle();
    return { text: "OK" };
  });
  const recovered = await probe.runAuthProbes(probeInput({}, {}));
  expect(recovered.results).toMatchObject([{ profileId, status: "ok" }]);
  expect([await cooling("gpt-5.5"), await cooling("gpt-5.4")]).toEqual([false, true]);
});

it("checks the selected models through the running Gateway and reports another sign-in folder", async () => {
  const agentDir = state.agentDir();
  const online = () =>
    probe.runAuthProbes({
      ...probeInput({}, { profileIds: ["openai:profile"] }),
      agentId: "main",
      agentDir,
      modelCandidates: ["openai/gpt-5.4"],
      stateOwnership: { mode: "exclusive" },
    });
  await online();
  expect(mocks.requestOwner).toHaveBeenCalledExactlyOnceWith("models.probeBatch", {
    agentId: "main",
    agentDir,
    providers: ["openai"],
    modelCandidates: ["openai/gpt-5.4"],
    provider: "openai",
    profileIds: ["openai:profile"],
    timeoutMs: 5_000,
    concurrency: 1,
    maxTokens: 8,
  });
  const cause = Object.assign(new Error("refused"), { details: { agentDir: "/agents/active" } });
  mocks.requestOwner.mockRejectedValueOnce(new Error("Gateway request failed", { cause }));
  await expect(online()).rejects.toMatchObject({
    name: "ExpectedCliError",
    humanOutput: expect.stringContaining("uses the sign-ins in /agents/active"),
  });
  mocks.requestOwner.mockClear();
  mocks.ownerConfigPath.mockReturnValueOnce("/state/another.json");
  await expect(online()).rejects.toMatchObject({
    name: "ExpectedCliError",
    humanOutput: expect.stringContaining("uses config file /state/another.json"),
  });
  expect(mocks.requestOwner).not.toHaveBeenCalled();
  expect(mocks.runner).not.toHaveBeenCalled();
});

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
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.authorization ?? "no-auth"}`);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }));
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

it("distinguishes private and shared endpoints with inferred audio capabilities", async () => {
  const profile = "groq:transcription";
  await state.writeAuthProfiles({
    version: 1,
    profiles: { [profile]: { type: "token", provider: "groq", token: "synthetic-audio" } },
  });
  const entry = { provider: "groq", profile, baseUrl: "https://transcription.example.test/v1" };
  const model = "groq/openai/gpt-oss-120b";
  const input = {
    ...probeInput(
      { agents: { defaults: { model } }, tools: { media: { models: [entry] } } },
      { provider: "groq", profileIds: [profile] },
    ),
    providers: ["groq"],
    modelCandidates: [model],
  };
  const report = await probe.runAuthProbes(input);
  expect(report.results).toMatchObject([{ profileId: profile, status: "skipped" }]);
  expect(mocks.runner).not.toHaveBeenCalled();
  entry.baseUrl = "https://api.groq.com/openai/v1";
  expect((await probe.runAuthProbes(input)).results).toMatchObject([
    { profileId: profile, status: "ok" },
  ]);
});

it("checks the automatic chat key unless chat or audio has a separate connection", async () => {
  const profile = "openai:shared";
  await state.writeAuthProfiles({
    version: 1,
    profiles: { [profile]: { type: "api_key", provider: "openai", key: "synthetic-shared" } },
  });
  const model = "openai/gpt-5.5";
  const audio = { provider: "openai", profile, capabilities: ["audio" as const] };
  const cfg: OpenClawConfig = {
    agents: { defaults: { model } },
    tools: { media: { models: [audio] } },
  };
  const check = async (settings: OpenClawConfig, status: "ok" | "skipped") => {
    const report = await probe.runAuthProbes(probeInput(settings, {}));
    expect.soft(report.results).toMatchObject([{ profileId: profile, status }]);
  };
  await check(cfg, "ok");
  await check(
    {
      ...cfg,
      agents: { defaults: { model: "anthropic/claude-sonnet-4-6", utilityModel: model } },
    },
    "ok",
  );
  await check(
    { ...cfg, ...config(providerConfig({ auth: "api-key", apiKey: "synthetic-chat" })) },
    "skipped",
  );
  const media = cfg.tools!.media!;
  media.audio = { baseUrl: "https://api.openai.com/v1" };
  await check(cfg, "ok");
  await check(
    {
      ...cfg,
      agents: { defaults: { model: "anthropic/claude-sonnet-4-6", subagents: { model } } },
    },
    "ok",
  );
  const otherModel = modelDefinition("gpt-5.5", { baseUrl: "https://chat.example.test/v1" });
  const customChat = { ...cfg, ...config(providerConfig({ models: [otherModel] })) };
  await check(customChat, "skipped");
  await check(
    { ...customChat, agents: { defaults: { model, utilityModel: "openai/gpt-5.4" } } },
    "skipped",
  );
  await check(
    { ...customChat, tools: { media: { models: [{ ...audio, baseUrl: otherModel.baseUrl }] } } },
    "ok",
  );
  media.audio = { baseUrl: "https://transcription.example.test/v1" };
  await check(cfg, "skipped");
  expect(mocks.runner).toHaveBeenCalledTimes(5);
});

it("checks a native subscription alongside a dedicated transcription key", async () => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      plan: { type: "token", provider: "openai", token: "synthetic-plan" },
      audio: { type: "api_key", provider: "openai", key: "synthetic-audio" },
    },
  });
  const models = ["plan", "audio"].map((profile) => ({
    provider: "openai",
    profile,
    capabilities: ["audio" as const],
  }));
  mocks.runner.mockRejectedValueOnce({
    name: "FailoverError",
    reason: "billing",
    message: "billing",
  });
  const report = await probe.runAuthProbes(probeInput({ tools: { media: { models } } }, {}));
  expect(report.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ profileId: "audio", status: "skipped" }),
      expect.objectContaining({ profileId: "plan", status: "billing" }),
    ]),
  );
  expect(mocks.runner).toHaveBeenCalledOnce();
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

function setupIsolatedProbeTmpDir(subdir: string) {
  const isolatedTmpDir = path.join(state.workspaceDir, subdir);
  fsSync.mkdirSync(isolatedTmpDir, { recursive: true });
  vi.stubEnv("TMPDIR", isolatedTmpDir);
  vi.stubEnv("TEMP", isolatedTmpDir);
  vi.stubEnv("TMP", isolatedTmpDir);

  const realMkdtemp = fsPromises.mkdtemp.bind(fsPromises);
  const probePrefix = path.join(isolatedTmpDir, "openclaw-auth-probe-");
  let createdDir: string | undefined;
  vi.spyOn(fsPromises, "mkdtemp").mockImplementation(async (prefix, options) => {
    const dir = await realMkdtemp(prefix, options as never);
    if (prefix === probePrefix && typeof dir === "string") {
      createdDir = dir;
    }
    return dir;
  });
  return {
    isolatedTmpDir,
    getCreatedDir: () => createdDir,
    resetCreatedDir: () => {
      createdDir = undefined;
    },
  };
}

it("removes the temporary probe directory when fs.realpath rejects after fs.mkdtemp", async () => {
  await state.writeAuthProfiles({ version: 1, profiles: {} });
  const tmp = setupIsolatedProbeTmpDir("probe-tmpdir");
  const realRealpath = fsPromises.realpath.bind(fsPromises);
  let shouldFailRealpath = true;
  let existedBeforeRealpath = false;
  vi.spyOn(fsPromises, "realpath").mockImplementation((async (
    targetPath: fsSync.PathLike,
    options?: unknown,
  ) => {
    const createdDir = tmp.getCreatedDir();
    if (createdDir && String(targetPath) === createdDir) {
      existedBeforeRealpath = fsSync.existsSync(createdDir);
      if (shouldFailRealpath) {
        throw Object.assign(new Error("EIO: i/o error, realpath"), { code: "EIO" });
      }
    }
    return await realRealpath(targetPath, options as never);
  }) as typeof fsPromises.realpath);

  const input = probeInput(config(providerConfig({ apiKey: "direct-probe-key" })), {
    includeDirectKeys: true,
  });

  const failedReport = await probe.runAuthProbes(input);
  const failedDir = tmp.getCreatedDir();
  assert(failedDir);
  expect(existedBeforeRealpath).toBe(true);
  expect(failedDir).toContain("openclaw-auth-probe-");
  expect(fsSync.existsSync(failedDir)).toBe(false);
  expect(fsSync.readdirSync(tmp.isolatedTmpDir)).toEqual([]);
  expect(failedReport.results).toMatchObject([
    { status: "unknown", error: expect.stringContaining("EIO: i/o error, realpath") },
  ]);
  expect(mocks.runner).not.toHaveBeenCalled();

  tmp.resetCreatedDir();
  existedBeforeRealpath = false;
  shouldFailRealpath = false;
  const okReport = await probe.runAuthProbes(input);
  const okDir = tmp.getCreatedDir();
  assert(okDir);
  expect(existedBeforeRealpath).toBe(true);
  expect(okReport.results).toMatchObject([{ status: "ok", latencyMs: 13 }]);
  expect(mocks.runner).toHaveBeenCalledTimes(1);
  expect(fsSync.existsSync(okDir)).toBe(false);
  expect(fsSync.readdirSync(tmp.isolatedTmpDir)).toEqual([]);
});

it("preserves the original fs.realpath error when temporary probe directory removal also rejects", async () => {
  await state.writeAuthProfiles({ version: 1, profiles: {} });
  const tmp = setupIsolatedProbeTmpDir("probe-tmpdir-rm-fail");
  const realRealpath = fsPromises.realpath.bind(fsPromises);
  const realRm = fsPromises.rm.bind(fsPromises);
  let rmAttempted = false;
  vi.spyOn(fsPromises, "realpath").mockImplementation((async (
    targetPath: fsSync.PathLike,
    options?: unknown,
  ) => {
    const createdDir = tmp.getCreatedDir();
    if (createdDir && String(targetPath) === createdDir) {
      throw Object.assign(new Error("EIO: primary realpath failure"), { code: "EIO" });
    }
    return await realRealpath(targetPath, options as never);
  }) as typeof fsPromises.realpath);
  vi.spyOn(fsPromises, "rm").mockImplementation(async (targetPath, options) => {
    const createdDir = tmp.getCreatedDir();
    if (createdDir && String(targetPath) === createdDir) {
      rmAttempted = true;
      throw Object.assign(new Error("EPERM: secondary rm failure"), { code: "EPERM" });
    }
    return await realRm(targetPath, options);
  });

  const report = await probe.runAuthProbes(
    probeInput(config(providerConfig({ apiKey: "direct-probe-key" })), {
      includeDirectKeys: true,
    }),
  );
  assert(tmp.getCreatedDir());
  expect(rmAttempted).toBe(true);
  expect(report.results).toMatchObject([
    { status: "unknown", error: expect.stringContaining("EIO: primary realpath failure") },
  ]);
  expect(report.results[0]?.error).not.toContain("EPERM: secondary rm failure");
});
