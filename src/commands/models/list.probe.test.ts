import fsSync from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import { importFreshModule } from "openclaw/plugin-sdk/test-fixtures";
import { afterAll, afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { ModelApi, ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { clearLiveCatalogCacheForTests } from "../../plugins/provider-live-catalog-cache.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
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

function privateMediaConfig(provider = "openai"): OpenClawConfig {
  return {
    tools: {
      media: {
        models: [
          {
            provider,
            profile: `${provider}:profile`,
            baseUrl: "https://speech.example.test/v1",
            capabilities: ["audio"],
          },
        ],
      },
    },
  };
}

it.each(["provider", "named", "mixed", "section routes", "disabled image"])(
  "keeps private media keys out of %s connection-check discovery",
  async (scope) => {
    clearLiveCatalogCacheForTests();
    if (scope === "mixed") {
      await state.writeAuthProfiles({
        version: 1,
        profiles: {
          "openai:profile": { type: "api_key", provider: "openai", key: "test-profile-key" },
          "openai:chat": { type: "api_key", provider: "openai", key: "test-chat-key" },
        },
      });
    }
    const sentKeys: Array<string | null> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const key = new Headers(init?.headers).get("authorization");
      sentKeys.push(key);
      return key === "Bearer test-chat-key"
        ? Response.json({ data: [{ id: "gpt-5.5", object: "model", owned_by: "openai" }] })
        : Response.json({ error: { message: "Invalid account key" } }, { status: 401 });
    });
    const cfg = privateMediaConfig();
    if (scope === "section routes" || scope === "disabled image") {
      const media = cfg.tools!.media!;
      delete media.models![0]!.baseUrl;
      if (scope === "disabled image") {
        delete media.models![0]!.capabilities;
      }
      media.audio = { baseUrl: "https://speech.example.test/v1" };
      media.image =
        scope === "disabled image"
          ? { enabled: false }
          : { baseUrl: "https://speech.example.test/v1" };
    }
    const input = probeInput(
      cfg,
      scope === "named" ? { profileIds: ["openai:profile"] } : { includeDirectKeys: true },
    );
    input.modelCandidates = [];
    const result = await probe.runAuthProbes(input);
    expect(sentKeys).not.toContain("Bearer test-profile-key");
    expect(result.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ profileId: "openai:profile", status: "skipped" }),
      ]),
    );
    expect(mocks.runner.mock.calls.map(([params]) => params.authProfileId)).toEqual(
      scope === "mixed" ? ["openai:chat"] : [],
    );
    if (scope === "mixed") {
      expect(sentKeys).toContain("Bearer test-chat-key");
      expect(result.results).toContainEqual(
        expect.objectContaining({ profileId: "openai:chat", status: "ok" }),
      );
    }
  },
);

it.each<{
  name: string;
  provider: string;
  api: ModelApi;
  modelBaseUrl?: string;
  mediaBaseUrl?: string;
  imageBaseUrl?: string;
  skipped: boolean;
}>([
  {
    name: "a private image model route",
    provider: "openai",
    api: "openai-completions",
    modelBaseUrl: "https://vision.example.test/v1",
    skipped: true,
  },
  {
    name: "an ignored image entry override",
    provider: "openai",
    api: "openai-completions",
    mediaBaseUrl: "https://vision.example.test/v1",
    skipped: false,
  },
  {
    name: "a native Ollama image override",
    provider: "ollama",
    api: "ollama",
    mediaBaseUrl: "https://vision.example.test/v1",
    skipped: true,
  },
  {
    name: "an ignored Ollama completions image section override",
    provider: "ollama",
    api: "openai-completions",
    imageBaseUrl: "https://vision.example.test/v1",
    skipped: false,
  },
])("respects $name when checking profiles", async (scenario) => {
  const { provider, api, modelBaseUrl, mediaBaseUrl, imageBaseUrl, skipped } = scenario;
  const profileId = provider + ":profile";
  const chatProfileId = provider + ":chat";
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      [profileId]: { type: "api_key", provider, key: "synthetic-image-key" },
      [chatProfileId]: { type: "api_key", provider, key: "synthetic-chat-key" },
    },
  });
  const cfg: OpenClawConfig = {
    auth: { order: { [provider]: [profileId, chatProfileId] } },
    models: {
      providers: {
        [provider]: providerConfig({
          baseUrl: "https://chat.example.test/v1",
          api,
          models: [
            {
              id: "chat-model",
              name: "Chat",
              input: ["text"],
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 4096,
            },
            {
              id: "vision-model",
              name: "Vision",
              input: ["text", "image"],
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              maxTokens: 4096,
              ...(modelBaseUrl ? { baseUrl: modelBaseUrl } : {}),
            },
          ],
        }),
      },
    },
    tools: {
      media: {
        ...(imageBaseUrl ? { image: { baseUrl: imageBaseUrl } } : {}),
        models: [
          {
            provider,
            model: "vision-model",
            profile: profileId,
            capabilities: ["image"],
            ...(mediaBaseUrl ? { baseUrl: mediaBaseUrl } : {}),
          },
        ],
      },
    },
  };
  const input = probeInput(cfg, { provider });
  input.providers = [provider];
  input.modelCandidates = [provider + "/chat-model"];
  const result = await probe.runAuthProbes(input);
  expect(result.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ profileId, status: skipped ? "skipped" : "ok" }),
      expect.objectContaining({ profileId: chatProfileId, status: "ok" }),
    ]),
  );
  const checkedProfiles = mocks.runner.mock.calls.map(([params]) => params.authProfileId);
  expect(checkedProfiles).toContain(chatProfileId);
  if (skipped) {
    expect(checkedProfiles).not.toContain(profileId);
  } else {
    expect(checkedProfiles).toContain(profileId);
  }
});

it.each([
  { provider: "openai" },
  { provider: "groq" },
  {
    provider: "openai",
    chatUrl: "https://example-chat.openai.azure.com",
    mediaUrl: "https://example-speech.openai.azure.com",
  },
])(
  "does not send a chat completion with a private $provider media profile ($chatUrl)",
  async ({ provider, chatUrl, mediaUrl }) => {
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [`${provider}:profile`]: { type: "api_key", provider, key: "private-media-key" },
      },
    });
    const cfg = privateMediaConfig(provider);
    if (chatUrl && mediaUrl) {
      cfg.models = { providers: { [provider]: providerConfig({ baseUrl: chatUrl }) } };
      cfg.tools!.media!.models![0]!.baseUrl = mediaUrl;
    }
    const input = probeInput(cfg, {
      provider,
      profileIds: [`${provider}:profile`],
    });
    input.providers = [provider];
    input.modelCandidates = [`${provider}/chat-model`];
    expect((await probe.runAuthProbes(input)).results).toMatchObject([
      { profileId: `${provider}:profile`, status: "skipped", reasonCode: "media_endpoint" },
    ]);
    expect(mocks.runner).not.toHaveBeenCalled();
  },
);

it.each(["media route", "provider binding", "chat pin", "subagent pin", "hook pin"])(
  "still checks a media profile shared with chat through a %s",
  async (selection) => {
    const cfg = privateMediaConfig();
    if (selection === "media route") {
      cfg.tools!.media!.models!.push({
        provider: "openai",
        profile: "openai:profile",
        baseUrl: "https://api.openai.com/v1/",
        capabilities: ["image"],
      });
    } else if (selection === "provider binding") {
      cfg.models = { providers: { openai: providerConfig({ apiKey: "openai:profile" }) } };
    } else if (selection === "hook pin") {
      cfg.agents = { entries: { main: {} } };
      cfg.hooks = {
        enabled: true,
        token: "synthetic-hook-secret",
        mappings: [
          {
            action: "agent",
            agentId: "main",
            model: "openai/gpt-5.5@openai:profile",
            messageTemplate: "Fixture message",
          },
        ],
      };
    } else if (selection === "subagent pin") {
      cfg.agents = { defaults: { subagents: { model: "openai/gpt-5.5@openai:profile" } } };
    } else {
      cfg.agents = {
        entries: {
          main: {
            utilityModel: {
              primary: "openai/gpt-5.5",
              fallbacks: ["openai/gpt-5.5@openai:profile"],
            },
          },
        },
      };
    }
    const result = await probe.runAuthProbes(probeInput(cfg, { profileIds: ["openai:profile"] }));
    expect(result.results).toMatchObject([{ profileId: "openai:profile", status: "ok" }]);
    expect(mocks.runner).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: "openai:profile" }),
    );
  },
);

it.each([true, false])(
  "uses the selected model endpoint for media eligibility (shared: %s)",
  async (shared) => {
    const mediaUrl = "https://speech.example.test/v1";
    const chatUrl = "https://api.openai.com/v1";
    const cfg = privateMediaConfig();
    cfg.models = {
      providers: {
        openai: providerConfig({
          baseUrl: shared ? chatUrl : mediaUrl,
          models: [
            {
              id: "chat-model",
              name: "Chat model",
              baseUrl: shared ? mediaUrl : chatUrl,
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 4096,
              maxTokens: 512,
            },
          ],
        }),
      },
    };
    const input = probeInput(cfg, { profileIds: ["openai:profile"] });
    input.modelCandidates = ["openai/chat-model"];
    expect((await probe.runAuthProbes(input)).results).toMatchObject([
      { profileId: "openai:profile", status: shared ? "ok" : "skipped" },
    ]);
    expect(mocks.runner).toHaveBeenCalledTimes(shared ? 1 : 0);
  },
);

it.each([
  "agent model",
  "hook model",
  "global hook owner",
  "voice account",
  "voice default",
  "voice catch-all",
  "voice target",
  "voice self-target",
  "overridden defaults",
  "ignored selectors",
  "gmail owner",
])("does not borrow another agent's profile through a %s", async (selection) => {
  await state.writeAuthProfiles(
    {
      version: 1,
      profiles: {
        "openai:profile": { type: "api_key", provider: "openai", key: "other-agent-chat-key" },
      },
    },
    "helper",
  );
  const cfg = privateMediaConfig();
  cfg.agents = {
    entries: {
      main: {},
      helper:
        selection === "agent model" || selection === "ignored selectors"
          ? { model: "openai/gpt-5.5@openai:profile" }
          : {},
    },
  };
  if (selection === "hook model" || selection === "global hook owner") {
    cfg.hooks = {
      enabled: true,
      token: "synthetic-hook-secret",
      mappings: [
        {
          action: "agent",
          ...(selection === "hook model" ? { agentId: "helper" } : {}),
          model: "openai/gpt-5.5@openai:profile",
          messageTemplate: "Fixture message",
        },
      ],
    };
  }
  if (selection === "global hook owner") {
    cfg.session = { scope: "global", store: path.join(state.workspaceDir, "shared.sqlite") };
    cfg.agents.ownership = "explicit";
    cfg.agents.defaults = {
      systemAgent: { agentId: "main" },
      sessionStore: { agentId: "helper" },
    };
  }
  if (selection === "gmail owner") {
    cfg.agents.ownership = "explicit";
    cfg.agents.defaults = { systemAgent: { agentId: "main" } };
    cfg.hooks = {
      enabled: true,
      token: "synthetic-hook-secret",
      gmail: { model: "openai/gpt-5.5@openai:profile" },
      mappings: [
        {
          match: { path: "gmail" },
          action: "agent",
          agentId: "helper",
          messageTemplate: "Fixture email",
        },
      ],
    };
  }
  if (selection === "ignored selectors") {
    const ignored = "openai/gpt-5.5@openai:profile";
    cfg.agents.defaults = { imageModel: ignored, pdfModel: ignored };
    cfg.tts = { summaryModel: ignored };
  }
  if (selection === "overridden defaults") {
    const pinned = "openai/gpt-5.5@openai:profile";
    const unpinned = "openai/gpt-5.5";
    cfg.agents.defaults = { model: pinned, utilityModel: pinned, subagents: { model: pinned } };
    cfg.agents.entries!.main = {
      model: unpinned,
      utilityModel: unpinned,
      subagents: { model: unpinned },
      tts: { summaryModel: unpinned },
      tools: { exec: { reviewer: { model: unpinned } } },
    };
    cfg.tts = { summaryModel: pinned };
    cfg.tools!.exec = { reviewer: { model: pinned } };
  }
  if (selection.startsWith("voice ")) {
    const { discordSetupPlugin } = await loadBundledPluginFacade<{
      discordSetupPlugin: ChannelPlugin;
    }>({
      pluginId: "discord",
      artifactBasename: "setup-plugin-api.js",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "discord", plugin: discordSetupPlugin, source: "test" }]),
    );
    const target =
      selection === "voice target"
        ? "user:123456789012345678"
        : selection === "voice self-target"
          ? "channel:123456789012345678"
          : undefined;
    const voice = {
      enabled: true,
      model: "openai/gpt-5.5@openai:profile",
      ...(target ? { agentSession: { mode: "target" as const, target } } : {}),
      ...(selection === "voice self-target"
        ? { allowedChannels: [{ guildId: "guild-1", channelId: "123456789012345678" }] }
        : {}),
    };
    cfg.channels = {
      discord: {
        enabled: true,
        ...(selection === "voice default" ? { voice } : {}),
        accounts: {
          "helper-bot": {
            enabled: true,
            token: "synthetic-bot-token",
            ...(selection !== "voice default" ? { voice } : {}),
          },
        },
      },
    };
    cfg.bindings =
      selection === "voice catch-all"
        ? [
            ...(["group", "direct"] as const).map((kind) => ({
              agentId: "helper",
              match: { channel: "discord", accountId: "helper-bot", peer: { kind, id: "*" } },
            })),
            { agentId: "main", match: { channel: "discord", accountId: "helper-bot" } },
          ]
        : target
          ? [
              {
                agentId: "helper",
                match: {
                  channel: "discord",
                  accountId: "helper-bot",
                  ...(selection === "voice self-target" ? { guildId: "guild-1" } : {}),
                  peer: {
                    kind: selection === "voice self-target" ? "channel" : "direct",
                    id: "123456789012345678",
                  },
                },
              },
              { agentId: "main", match: { channel: "discord", accountId: "helper-bot" } },
            ]
          : [{ agentId: "helper", match: { channel: "discord", accountId: "helper-bot" } }];
  }
  const input = probeInput(cfg, { profileIds: ["openai:profile"] });
  expect((await probe.runAuthProbes(input)).results).toMatchObject([
    { profileId: "openai:profile", status: "skipped" },
  ]);
  expect(mocks.runner).not.toHaveBeenCalled();
  expect(
    (
      await probe.runAuthProbes({
        ...input,
        agentId: "helper",
        agentDir: state.agentDir("helper"),
      })
    ).results,
  ).toMatchObject([{ profileId: "openai:profile", status: "ok" }]);
});

it.each([false, true])(
  "uses environment-selected endpoints for connection checks (shared: %s)",
  async (shared) => {
    vi.stubEnv("OPENAI_BASE_URL", "https://speech.example.test/v1");
    const cfg = privateMediaConfig();
    if (!shared) {
      cfg.tools!.media!.models![0]!.baseUrl = "https://api.openai.com/v1";
    }
    const input = probeInput(cfg, { profileIds: ["openai:profile"] });
    expect((await probe.runAuthProbes(input)).results).toMatchObject([
      { profileId: "openai:profile", status: shared ? "ok" : "skipped" },
    ]);
    expect(mocks.runner).toHaveBeenCalledTimes(shared ? 1 : 0);
  },
);

it.each(["subagent", "gmail"])(
  "keeps a private %s pin from authorizing another endpoint",
  async (source) => {
    const cfg = privateMediaConfig();
    cfg.agents = {
      defaults: {
        model: "openai/gpt-5.5",
        ...(source === "subagent"
          ? { subagents: { model: "openai/private-chat@openai:profile" } }
          : { models: { "openai/private-chat": { alias: "mail" } } }),
      },
      ...(source === "gmail"
        ? { entries: { main: { models: { "openai/gpt-5.5": { alias: "mail" } } } } }
        : {}),
    };
    if (source === "gmail") {
      cfg.hooks = {
        enabled: true,
        token: "synthetic-hook-secret",
        presets: ["gmail"],
        gmail: { model: "mail@openai:profile" },
      };
    }
    cfg.models = {
      providers: {
        openai: providerConfig({
          models: [
            {
              id: "private-chat",
              name: "Private chat",
              baseUrl: "https://speech.example.test/v1",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 4096,
              maxTokens: 512,
            },
          ],
        }),
      },
    };
    const input = probeInput(cfg, { profileIds: ["openai:profile"] });
    expect((await probe.runAuthProbes(input)).results).toMatchObject([
      { profileId: "openai:profile", status: "skipped" },
    ]);
    expect(mocks.runner).not.toHaveBeenCalled();
    input.modelCandidates = ["openai/private-chat"];
    expect((await probe.runAuthProbes(input)).results).toMatchObject([
      { profileId: "openai:profile", status: "ok" },
    ]);
  },
);

it("does not classify an unused video preference as a media-only profile", async () => {
  await state.writeAuthProfiles({
    version: 1,
    profiles: {
      "google:profile": { type: "api_key", provider: "google", key: "chat-key" },
    },
  });
  const cfg = privateMediaConfig("google");
  const entry = cfg.tools!.media!.models![0]!;
  delete entry.profile;
  entry.preferredProfile = "google:profile";
  entry.capabilities = ["video"];
  cfg.models = {
    providers: {
      google: providerConfig({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKey: "configured-video-key",
      }),
    },
  };
  const { resolveProviderExecutionAuth } =
    await import("../../media-understanding/provider-execution.js");
  const auth = await resolveProviderExecutionAuth({
    cfg,
    entry,
    providerId: "google",
    capability: "video",
    agentDir: state.agentDir(),
  });
  expect(auth.kind === "api-key" ? auth.apiKeys[0] : undefined).toBe("configured-video-key");
  const input = probeInput(cfg, { provider: "google", profileIds: ["google:profile"] });
  input.providers = ["google"];
  input.modelCandidates = ["google/chat-model"];
  expect((await probe.runAuthProbes(input)).results).toMatchObject([
    { profileId: "google:profile", status: "ok" },
  ]);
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
