import fsSync from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import type { ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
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

const audioProfileId = "openai:transcription";
const audioBaseUrl = "https://transcription.example.test/v1";
function privateAudioConfig(): OpenClawConfig {
  return {
    tools: {
      media: {
        models: [
          {
            provider: "openai",
            profile: audioProfileId,
            capabilities: ["audio"],
            baseUrl: audioBaseUrl,
          },
        ],
      },
    },
  };
}

function configuredChatModel(id: string, baseUrl: string): ModelProviderConfig["models"][number] {
  return {
    id,
    name: id,
    baseUrl,
    api: "openai-completions",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 16384,
    maxTokens: 1024,
  };
}

it.each<{
  name: string;
  mixed: boolean;
  named: boolean;
  candidate: boolean;
  replace?: boolean;
  allowed?: boolean;
  declaredOnly?: boolean;
}>([
  { name: "provider", mixed: false, named: false, candidate: true },
  { name: "provider without candidate", mixed: false, named: false, candidate: false },
  { name: "named without candidate", mixed: true, named: true, candidate: false },
  { name: "mixed without candidate", mixed: true, named: false, candidate: false },
  { name: "mixed replace mode", mixed: true, named: false, candidate: false, replace: true },
  { name: "excluded normal account", mixed: true, named: false, candidate: false, allowed: false },
  {
    name: "declared profile preference",
    mixed: true,
    named: false,
    candidate: false,
    declaredOnly: true,
  },
])(
  "does not use an audio-only credential for $name checks",
  async ({ mixed, named, candidate, replace = false, allowed = true, declaredOnly = false }) => {
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [audioProfileId]: { type: "api_key", provider: "openai", key: "test-audio-only-key" },
        ...(mixed
          ? {
              "openai:profile": {
                type: "api_key",
                provider: "openai",
                key: "test-public-check-key",
              },
            }
          : {}),
      },
      ...(declaredOnly
        ? {}
        : { order: { openai: [audioProfileId, ...(mixed && allowed ? ["openai:profile"] : [])] } }),
    });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      const url =
        typeof request === "string" ? request : request instanceof URL ? request.href : request.url;
      expect(url.startsWith("https://api.openai.com/v1/")).toBe(true);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-public-check-key");
      return Response.json({
        data: [{ id: "gpt-5.5", object: "model", capabilities: { chat: true } }],
      });
    });
    const cfg = privateAudioConfig();
    if (replace || declaredOnly) {
      cfg.models = {
        mode: replace ? "replace" : "merge",
        providers: {
          openai: providerConfig({
            models: [configuredChatModel("gpt-5.5", "https://api.openai.com/v1")],
          }),
        },
      };
    }
    if (declaredOnly) {
      cfg.auth = { profiles: { [audioProfileId]: { provider: "openai", mode: "api_key" } } };
    }
    const input = probeInput(
      cfg,
      named ? { profileIds: [audioProfileId] } : { includeDirectKeys: true },
    );
    input.modelCandidates = candidate ? input.modelCandidates : [];
    const report = await probe.runAuthProbes(input);
    expect(report.results.find((result) => result.profileId === audioProfileId)).toMatchObject({
      status: "skipped",
      reasonCode: "media_endpoint",
    });
    expect(mocks.runner.mock.calls.map(([request]) => request.authProfileId)).toEqual(
      mixed && !named && allowed ? ["openai:profile"] : [],
    );
    if (mixed && !named) {
      expect(report.results.find((result) => result.profileId === "openai:profile")).toMatchObject(
        allowed
          ? { status: "ok", model: "openai/gpt-5.5" }
          : { status: "unknown", reasonCode: "excluded_by_auth_order" },
      );
    }
    if (mixed && !named && !candidate && !replace && allowed) {
      expect(fetch).toHaveBeenCalled();
    } else {
      expect(fetch).not.toHaveBeenCalled();
    }
  },
);

it("keeps a model-specific private route out of public catalog authentication", async () => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      "groq:transcription": { type: "api_key", provider: "groq", key: "test-audio-only-key" },
      "groq:normal-account": { type: "api_key", provider: "groq", key: "test-public-check-key" },
    },
    order: { groq: ["groq:transcription", "groq:normal-account"] },
  });
  const baseUrl = "https://api.groq.com/openai/v1";
  const cfg = privateAudioConfig();
  cfg.plugins = { allow: ["groq"], entries: { groq: { enabled: true } } };
  cfg.tools!.media!.models = [
    { provider: "groq", profile: "groq:transcription", baseUrl: audioBaseUrl },
  ];
  cfg.models = {
    mode: "merge",
    providers: {
      groq: {
        baseUrl,
        api: "openai-completions",
        models: [
          configuredChatModel("synthetic-cold-public-chat", baseUrl),
          configuredChatModel("synthetic-cold-private-chat", audioBaseUrl),
        ],
      },
    },
  };
  const requests: Array<{ url: string; authorization: string | null }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    requests.push({
      url:
        typeof request === "string" ? request : request instanceof URL ? request.href : request.url,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return Response.json({ data: [{ id: "synthetic-cold-public-chat", object: "model" }] });
  });
  const [
    { acquirePluginRegistryForInspection },
    { resolvePluginMetadataSnapshot },
    { withPluginRuntimeGenerationScope },
  ] = await Promise.all([
    import("../../plugins/loader.js"),
    import("../../plugins/plugin-metadata-snapshot.js"),
    import("../../plugins/runtime/generation-scope.js"),
  ]);
  const context = { config: cfg, workspaceDir: state.workspaceDir, env: process.env };
  const metadataSnapshot = resolvePluginMetadataSnapshot(context);
  const owner = await acquirePluginRegistryForInspection({
    ...context,
    metadataSnapshot,
    onlyPluginIds: ["groq"],
    throwOnLoadError: true,
  });
  try {
    const input = probeInput(cfg, { provider: "groq" });
    input.providers = ["groq"];
    input.modelCandidates = [];
    const report = await withPluginRuntimeGenerationScope(
      { metadataSnapshot, pluginRegistry: owner.registry },
      () => probe.runAuthProbes(input),
    );
    expect(requests).toContainEqual({
      url: `${baseUrl}/models`,
      authorization: "Bearer test-public-check-key",
    });
    expect(requests.map((request) => request.authorization)).not.toContain(
      "Bearer test-audio-only-key",
    );
    expect(
      report.results.find((result) => result.profileId === "groq:normal-account"),
    ).toMatchObject({
      status: "ok",
    });
  } finally {
    await owner.release();
  }
});

it.each([
  "discovery",
  "public target",
  "shared target",
  "token public target",
  "token shared target",
] as const)("uses the inferred audio binding for %s", async (scenario) => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      "groq:transcription": scenario.startsWith("token ")
        ? { type: "token", provider: "groq", token: "test-audio-only-token" }
        : { type: "api_key", provider: "groq", key: "test-audio-only-key" },
    },
  });
  const cfg = privateAudioConfig();
  cfg.tools!.media!.models = [
    { provider: "groq", profile: "groq:transcription", baseUrl: audioBaseUrl },
  ];
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const input = probeInput(cfg, { provider: "groq", profileIds: ["groq:transcription"] });
  input.providers = ["groq"];
  input.modelCandidates = [];
  const shared = scenario.endsWith("shared target");
  if (scenario !== "discovery") {
    cfg.models = {
      providers: {
        groq: {
          baseUrl: "https://api.groq.com/openai/v1",
          api: "openai-completions",
          models: [
            configuredChatModel("public-chat", "https://api.groq.com/openai/v1"),
            configuredChatModel("private-chat", audioBaseUrl),
          ],
        },
      },
    };
    input.modelCandidates = [shared ? "groq/private-chat" : "groq/public-chat"];
  }
  expect((await probe.runAuthProbes(input)).results).toMatchObject([
    {
      profileId: "groq:transcription",
      ...(shared ? { status: "ok" } : { status: "skipped", reasonCode: "media_endpoint" }),
    },
  ]);
  expect(fetch).not.toHaveBeenCalled();
  if (shared) {
    expect(mocks.runner).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId: "groq:transcription",
        provider: "groq",
        model: "private-chat",
      }),
    );
  } else {
    expect(mocks.runner).not.toHaveBeenCalled();
  }
});

it.each(["private", "shared", "inherited"] as const)(
  "checks the catalog-selected endpoint (%s)",
  async (scenario) => {
    const shared = scenario === "shared";
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [audioProfileId]: { type: "api_key", provider: "openai", key: "test-audio-only-key" },
      },
    });
    const cfg = privateAudioConfig();
    if (scenario === "inherited") {
      delete cfg.tools!.media!.models![0]!.baseUrl;
    }
    cfg.models = {
      mode: "replace",
      providers: {
        openai: providerConfig({
          baseUrl: shared ? "https://api.openai.com/v1" : audioBaseUrl,
          models: [
            configuredChatModel(
              "declared-chat",
              shared ? audioBaseUrl : "https://api.openai.com/v1",
            ),
          ],
        }),
      },
    };
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Unexpected discovery"));
    const input = probeInput(cfg, { profileIds: [audioProfileId] });
    input.modelCandidates = [];
    expect((await probe.runAuthProbes(input)).results).toMatchObject([
      {
        profileId: audioProfileId,
        ...(shared ? { status: "ok" } : { status: "skipped", reasonCode: "media_endpoint" }),
      },
    ]);
    expect(fetch).not.toHaveBeenCalled();
    if (shared) {
      expect(mocks.runner).toHaveBeenCalledWith(
        expect.objectContaining({ authProfileId: audioProfileId, model: "declared-chat" }),
      );
    } else {
      expect(mocks.runner).not.toHaveBeenCalled();
    }
  },
);

it("skips private audio SecretRefs before resolving them", async () => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      [audioProfileId]: {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "env", provider: "default", id: "MISSING_AUDIO_CHECK_KEY" },
      },
    },
  });
  vi.stubEnv("MISSING_AUDIO_CHECK_KEY", undefined);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const input = probeInput(privateAudioConfig(), { profileIds: [audioProfileId] });
  input.modelCandidates = [];
  expect((await probe.runAuthProbes(input)).results).toMatchObject([
    { profileId: audioProfileId, status: "skipped", reasonCode: "media_endpoint" },
  ]);
  expect(fetch).not.toHaveBeenCalled();
  expect(mocks.runner).not.toHaveBeenCalled();
});

it.each([
  "public endpoint",
  "shared private endpoint",
  "primary pin",
  "fallback pin",
  "utility pin",
] as const)("keeps an explicitly shared audio credential checkable: %s", async (sharing) => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: { [audioProfileId]: { type: "api_key", provider: "openai", key: "test-shared-key" } },
  });
  const cfg = privateAudioConfig();
  const pinned = `openai/gpt-5.5@${audioProfileId}`;
  if (sharing === "public endpoint") {
    cfg.tools!.media!.models![0]!.baseUrl = "https://api.openai.com/v1/";
  } else if (sharing === "shared private endpoint") {
    cfg.models = { providers: { openai: providerConfig({ baseUrl: `${audioBaseUrl}/` }) } };
  } else {
    cfg.agents = {
      defaults:
        sharing === "primary pin"
          ? { model: pinned }
          : sharing === "fallback pin"
            ? { model: { fallbacks: [pinned] } }
            : { utilityModel: pinned },
    };
  }
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected discovery"));
  const report = await probe.runAuthProbes(probeInput(cfg, { profileIds: [audioProfileId] }));
  expect(report.results).toMatchObject([{ profileId: audioProfileId, status: "ok" }]);
  expect(mocks.runner).toHaveBeenCalledWith(
    expect.objectContaining({ authProfileId: audioProfileId }),
  );
  expect(fetch).not.toHaveBeenCalled();
});

it("does not use a private fallback pin for a public primary", async () => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      [audioProfileId]: { type: "api_key", provider: "openai", key: "test-audio-only-key" },
      "openai:profile": { type: "api_key", provider: "openai", key: "test-public-check-key" },
    },
  });
  const cfg = privateAudioConfig();
  const pinned = `openai/private-relay@${audioProfileId}`;
  cfg.agents = { defaults: { model: { primary: "openai/gpt-5.5", fallbacks: [pinned] } } };
  cfg.models = {
    providers: {
      openai: providerConfig({
        models: [
          configuredChatModel("gpt-5.5", "https://api.openai.com/v1"),
          configuredChatModel("private-relay", audioBaseUrl),
        ],
      }),
    },
  };
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected discovery"));
  const input = probeInput(cfg, {});
  input.modelCandidates.push("openai/private-relay");
  const report = await probe.runAuthProbes(input);
  expect(report.results.find((result) => result.profileId === audioProfileId)).toMatchObject({
    status: "skipped",
    reasonCode: "media_endpoint",
  });
  expect(report.results.find((result) => result.profileId === "openai:profile")).toMatchObject({
    status: "ok",
    model: "openai/gpt-5.5",
  });
  expect(mocks.runner.mock.calls.map(([request]) => request.authProfileId)).toEqual([
    "openai:profile",
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { name: "does not substitute a model when the remaining account's listing fails", relay: false },
  { name: "checks a custom relay without requiring a live listing", relay: true },
])("$name", async ({ relay }) => {
  if (relay) {
    vi.stubEnv("OPENAI_BASE_URL", "https://chat-relay.example.test/v1");
  }
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      [audioProfileId]: { type: "api_key", provider: "openai", key: "test-audio-only-key" },
      "openai:profile": { type: "api_key", provider: "openai", key: "test-failed-listing-key" },
    },
    order: { openai: [audioProfileId, "openai:profile"] },
  });
  const headers: Array<string | null> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
    headers.push(new Headers(init?.headers).get("authorization"));
    return Response.json({ error: "unavailable" }, { status: 503 });
  });
  const input = probeInput(privateAudioConfig(), { profileIds: ["openai:profile"] });
  input.modelCandidates = [];
  expect((await probe.runAuthProbes(input)).results).toMatchObject([
    { status: relay ? "ok" : "no_model" },
  ]);
  expect(headers).not.toContain("Bearer test-audio-only-key");
  if (relay) {
    expect(headers).toEqual([]);
    expect(mocks.runner).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: "openai:profile" }),
    );
  } else {
    expect(headers).toContain("Bearer test-failed-listing-key");
    expect(mocks.runner).not.toHaveBeenCalled();
  }
});

it("lists a config-bound profile even when stored order excludes it", async () => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      [audioProfileId]: { type: "api_key", provider: "openai", key: "test-config-bound-key" },
    },
    order: { openai: [] },
  });
  const cfg = privateAudioConfig();
  cfg.models = { providers: { openai: providerConfig({ apiKey: audioProfileId }) } };
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_request, init) => {
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-config-bound-key");
    return Response.json({
      data: [{ id: "gpt-5.5", object: "model", capabilities: { chat: true } }],
    });
  });
  const input = probeInput(cfg, { profileIds: [audioProfileId] });
  input.modelCandidates = [];
  expect((await probe.runAuthProbes(input)).results).toMatchObject([
    { profileId: audioProfileId, model: "openai/gpt-5.5", status: "ok" },
  ]);
  expect(fetch).toHaveBeenCalled();
  expect(mocks.runner).toHaveBeenCalledWith(
    expect.objectContaining({ authProfileId: audioProfileId }),
  );
});
