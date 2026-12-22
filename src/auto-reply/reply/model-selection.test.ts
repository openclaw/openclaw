import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { getContextWindowCaches } from "../../agents/context-cache.js";
import { loadProviderScopedThinkingCatalog } from "../../agents/model-catalog.runtime.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import {
  prepareProfileOwnedThinkingRow,
  prepareThinkingProfileFixture,
} from "../../agents/model-profile-thinking.test-support.js";
import * as builtInProfiles from "../../agents/model-profiles/built-in.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { makeConfiguredModel } from "../../agents/test-helpers/provider-model-fixture.js";
import type { OpenClawConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import * as activeThinkingPolicy from "../../plugins/provider-thinking-active.js";
import {
  PREPARED_THINKING_POLICY,
  type PreparedThinkingPolicy,
} from "../../plugins/provider-thinking-catalog.js";
import { isThinkingLevelSupported } from "../thinking.js";
import { prepareModelSelectionRuntime } from "./model-runtime-normalization.js";
import { createInitialState, makeEntry } from "./model-selection.inputs.test-support.js";
import { createModelSelectionState } from "./model-selection.js";

type PersistReplySessionEntry =
  (typeof import("./session-entry-persistence.js"))["persistReplySessionEntry"];

const { persist } = vi.hoisted(() => ({ persist: vi.fn<PersistReplySessionEntry>() }));

const catalogMocks = vi.hoisted(() => ({
  loadModelCatalogSnapshot: vi.fn(async () => ({
    entries: [],
    routeVariants: [],
    authoritative: true,
  })),
}));

// mock-isolation: Model selection consumes this fixture's prepared catalog without provider discovery.
vi.mock("../../agents/model-catalog.runtime.js", () => ({
  loadProviderScopedThinkingCatalog: vi.fn(async () => []),
  readPreparedModelCatalog: async () => [],
  loadPreparedModelCatalogSnapshot: catalogMocks.loadModelCatalogSnapshot,
}));

vi.mock("../../agents/provider-model-normalization.runtime.js", () => ({
  normalizeProviderModelIdWithRuntime: () => undefined,
}));

vi.mock("../../channels/plugins/session-conversation.js", () => ({
  resolveSessionParentSessionKey: (sessionKey?: string) =>
    sessionKey?.replace(/:thread:[^:]+$/, "").replace(/:topic:[^:]+$/, "") ?? null,
}));

vi.mock("../../plugins/current-plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/current-plugin-metadata-snapshot.js")>()),
  getCurrentPluginMetadataSnapshot: () => createPluginMetadataSnapshotFixture(),
}));

// mock-isolation: Selection assertions observe persistence requests without writing operator state.
vi.mock("./session-entry-persistence.js", () => ({
  persistReplySessionEntry: persist,
}));

const authMocks = vi.hoisted(() => {
  const state: { store: AuthProfileStore } = { store: { version: 1, profiles: {} } };
  const prepareAuthProfileProvider = vi.fn(async (): Promise<{ provider: string | undefined }> => ({
    provider: undefined,
  }));
  return Object.assign(state, {
    ensureAuthProfileStoreAsync: () => state.store,
    prepareAuthProfileProvider,
    reset() {
      state.store = { version: 1, profiles: {} };
      prepareAuthProfileProvider.mockReset().mockResolvedValue({ provider: undefined });
    },
  });
});

vi.mock("../../agents/auth-profiles.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.runtime.js")>()),
  ensureAuthProfileStoreAsync: authMocks.ensureAuthProfileStoreAsync,
  prepareAuthProfileProvider: authMocks.prepareAuthProfileProvider,
}));

afterEach(() => {
  getContextWindowCaches().discoveredTokenCache.clear();
  persist.mockReset();
  authMocks.reset();
  vi.mocked(loadProviderScopedThinkingCatalog).mockReset().mockResolvedValue([]);
});

const sessionKey = "agent:main:telegram:direct:1";
type SelectionOptions = Partial<Parameters<typeof createModelSelectionState>[0]>;
type Defaults = NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>;
function selectionConfig(
  defaults: Defaults,
  providers?: NonNullable<OpenClawConfig["models"]>["providers"],
): OpenClawConfig {
  return { agents: { defaults }, ...(providers ? { models: { providers } } : {}) };
}

function preparedCatalog(entries: ModelCatalogSnapshot["entries"]): ModelCatalogSnapshot {
  return { entries, routeVariants: [] };
}

function configuredProvider(letter: string) {
  return {
    api: "openai-responses" as const,
    baseUrl: `https://provider-${letter}.example/v1`,
    models: [
      makeConfiguredModel({ id: `model-${letter}1`, name: `Provider ${letter.toUpperCase()}` }),
    ],
  };
}

function expectUnset<T>(value: T, ...keys: (keyof T)[]) {
  for (const key of keys) {
    expect(value[key], String(key)).toBeUndefined();
  }
}

const userPin = (
  providerOverride: string,
  modelOverride: string,
  overrides: Partial<SessionEntry> = {},
) => makeEntry({ providerOverride, modelOverride, modelOverrideSource: "user", ...overrides });

it.each([undefined, ["synthetic/chat", "synthetic/voice"]])(
  "preserves a non-chat pin under policy %j and rejects before execution",
  async (allow) => {
    const entry = userPin("synthetic", "voice");
    const before = { ...entry };
    const cfg = selectionConfig({
      model: "synthetic/chat",
      ...(allow ? { modelPolicy: { allow } } : {}),
    });
    await expect(
      selectSession(cfg, "synthetic", "chat", entry, {
        preparedModelCatalog: preparedCatalog([
          { provider: "synthetic", id: "chat", name: "Chat" },
          { provider: "synthetic", id: "voice", name: "Voice", inference: { chat: false } },
        ]),
      }),
    ).rejects.toMatchObject({
      reason: "format",
      code: "model_chat_unsupported",
      message: "This model doesn't support chat; pick another model.",
    });
    expect(entry).toEqual(before);
    expect(persist).not.toHaveBeenCalled();
  },
);

function selectSession(
  cfg: OpenClawConfig,
  provider: string,
  model: string,
  entry: SessionEntry,
  options: SelectionOptions = {},
) {
  const key = options.sessionKey ?? sessionKey;
  return createInitialState(cfg, provider, model, {
    sessionEntry: entry,
    sessionStore: { [key]: entry },
    sessionKey: key,
    ...options,
  });
}

describe("catalog and thinking selection", () => {
  it.each([true, false])(
    "uses only the refreshed row's default provenance (marked=%s)",
    async (marked) => {
      const initial = prepareProfileOwnedThinkingRow();
      const refreshed = marked ? prepareProfileOwnedThinkingRow() : structuredClone(initial);
      vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue([refreshed]);
      const state = await createInitialState({}, initial.provider, initial.id, {
        hasModelDirective: true,
        preparedModelCatalog: preparedCatalog([initial]),
      });
      const preparedModelProfile = prepareThinkingProfileFixture({
        provider: initial.provider,
        modelId: initial.id,
        wireModelId: initial.id,
        level: "high",
      });
      const selection = { provider: initial.provider, model: initial.id, agentRuntime: "openclaw" };
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await state.resolvePreparedThinkingDefault(selection, preparedModelProfile);
        expect(result.level).toBe(marked ? "high" : "medium");
        expect(result.preparedThinkingCatalog?.[0]?.compat?.defaultThinkingLevel).toBe("medium");
      }
      expect(loadProviderScopedThinkingCatalog).toHaveBeenCalledOnce();
    },
  );

  it("chooses the first allowed catalog row when the configured default is unavailable", async () => {
    const state = await createInitialState(
      selectionConfig({
        model: { primary: "custom/blocked", fallbacks: ["remote/z-first"] },
        modelPolicy: { allow: ["remote/*"] },
      }),
      "custom",
      "blocked",
      {
        preparedModelCatalog: preparedCatalog([
          { provider: "remote", id: "z-first", name: "First" },
          { provider: "remote", id: "a-second", name: "Second" },
        ]),
      },
    );
    expect(state).toMatchObject({ provider: "remote", model: "z-first" });
  });

  it.each(["observed thinking", "automatic-primary thinking"] as const)(
    "uses prepared %s metadata",
    async (kind) => {
      const automatic = kind === "automatic-primary thinking";
      const id = automatic ? "automatic" : "reasoner";
      const model = {
        provider: "fixture",
        id,
        name: id,
        api: "openai-completions" as const,
        baseUrl: "https://fixture.invalid/v1",
        reasoning: true,
        ...(automatic
          ? { compat: { supportedReasoningEfforts: ["xhigh"] } }
          : { thinkingLevelMap: { max: null } }),
      };
      const cfg = selectionConfig(
        {
          model: `fixture/${id}`,
          modelPolicy: automatic ? { allow: ["fixture/manual"] } : undefined,
        },
        automatic
          ? {
              fixture: {
                api: "openai-completions",
                baseUrl: "https://fixture.invalid/v1",
                models: [makeConfiguredModel({ id: "manual", name: "Manual", reasoning: false })],
              },
            }
          : undefined,
      );
      vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue([
        automatic ? model : { ...model, thinkingLevelMap: { max: "max" } },
      ]);
      const state = await createInitialState(cfg, "fixture", id, {
        preparedModelCatalog: preparedCatalog([model]),
      });
      expect(
        isThinkingLevelSupported({
          provider: "fixture",
          model: id,
          level: automatic ? "xhigh" : "max",
          catalog: await state.resolveThinkingCatalog(),
        }),
      ).toBe(true);
      if (automatic) {
        expect(state.modelPolicy.allows({ provider: "fixture", model: id })).toBe(false);
        await expect(state.resolveDefaultReasoningLevel()).resolves.toBe("on");
      }
    },
  );

  it.each([true, false])(
    "retains the selected thinking row during partial refresh (nested=%s)",
    async (nested) => {
      const provider = "lab";
      const selected = {
        provider,
        id: nested ? "lab/vision" : "vision",
        name: "Selected",
        parameterCount: 1_000_000_000,
      };
      const sibling = {
        provider,
        id: nested ? "vision" : "lab/vision",
        name: "Other",
        parameterCount: 70_000_000_000,
      };
      const model = selected.id;
      const catalog = [selected, sibling];
      vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue([sibling]);
      const runtime = await prepareModelSelectionRuntime({
        cfg: {},
        agentId: "main",
        provider,
        model,
        catalog,
      });
      expect(runtime).toMatchObject({ status: "ready", catalog });
      const state = await createInitialState({}, provider, model, {
        hasModelDirective: true,
        preparedModelCatalog: preparedCatalog(catalog),
      });
      const previous = prepareCandidateModelProfile({
        provider,
        modelId: model,
        wireModelId: model,
        runtime: "openclaw",
        selectedModel: selected,
      });
      const admission = await state.resolvePreparedThinkingDefault(
        { provider, model, agentRuntime: "openclaw" },
        previous,
      );
      expect(admission.preparedModelProfile?.modelProfile.resolved.context).toMatchObject({
        wireModelId: model,
        modelSizeClass: "tiny",
      });
    },
  );

  it("reloads embedded metadata when clearing a native runtime pin", async () => {
    const embedded = {
      provider: "openai",
      id: "gpt-5.4",
      name: "GPT-5.4",
      api: "openai-responses" as const,
      baseUrl: "https://api.openai.com/v1",
      reasoning: false,
    };
    const sessionEntry = { agentRuntimeOverride: "codex" };
    vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValueOnce([embedded]);
    const prepared = await prepareModelSelectionRuntime({
      cfg: selectionConfig({ models: { "openai/gpt-5.4": { agentRuntime: { id: "openclaw" } } } }),
      agentId: "main",
      provider: "openai",
      model: "gpt-5.4",
      rawRuntime: "default",
      sessionEntry,
      catalog: [{ ...embedded, nativeRuntime: "codex", reasoning: true }],
    });
    expect(prepared).toMatchObject({ status: "ready", runtime: { kind: "clear" } });
    if (prepared.status !== "ready") {
      throw new Error(prepared.message);
    }
    expect(prepared.catalog).toEqual([embedded]);
    expect(sessionEntry.agentRuntimeOverride).toBe("codex");
  });

  it.each([
    [undefined, undefined, "max"],
    ["auto", undefined, "off"],
    [undefined, "low", "low"],
  ] as const)(
    "uses the named profile for a bare thinking query (agent %s, configured %s)",
    async (agentProfile, thinkingDefault, want) => {
      const provider = "zai";
      const model = "glm-5.2";
      const policy: PreparedThinkingPolicy = {
        resolve: ({ modelProfileDefaultThinkingLevel }) => ({
          levels: [{ id: "off" }, { id: "low" }, { id: "max" }],
          defaultLevel: modelProfileDefaultThinkingLevel ?? "off",
          requestedDefaultLevel: modelProfileDefaultThinkingLevel,
        }),
      };
      const row = {
        provider,
        id: model,
        name: "GLM",
        reasoning: true,
        parameterCount: 25_000_000_000,
        [PREPARED_THINKING_POLICY]: policy,
      };
      vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue([row]);
      const cfg: OpenClawConfig = {
        agents: {
          defaults: { modelProfile: "openclaw/zai-glm-5-3", thinkingDefault },
          entries: { main: { modelProfile: agentProfile } },
        },
      };
      const state = await createInitialState(cfg, provider, model, {
        agentId: "main",
        hasModelDirective: true,
        preparedModelCatalog: preparedCatalog([row]),
      });
      await expect(state.resolveDefaultThinkingLevel()).resolves.toBe(want);
      await expect(state.resolveDefaultThinkingLevel()).resolves.toBe(want);
      expect(loadProviderScopedThinkingCatalog).toHaveBeenCalledTimes(thinkingDefault ? 0 : 1);
    },
  );

  it.each(["automatic", "pinned"])(
    "defers %s profile selection before preparation",
    async (mode) => {
      const row = prepareProfileOwnedThinkingRow();
      vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue([row]);
      const pinned = mode === "pinned";
      const state = await createInitialState(
        pinned ? { agents: { defaults: { modelProfile: "openclaw/base" } } } : {},
        row.provider,
        row.id,
        {
          hasModelDirective: true,
          preparedModelCatalog: preparedCatalog([row]),
          sessionEntry: pinned
            ? {
                sessionId: "pinned",
                updatedAt: 0,
                agentHarnessId: "fixture",
                modelSelectionLocked: true,
              }
            : undefined,
        },
      );
      const result = await state.resolvePreparedThinkingDefault({
        provider: row.provider,
        model: row.id,
        agentRuntime: "openclaw",
      });
      expect(result.preparedModelProfile).toBeUndefined();
      expect(result.preparedThinkingCatalog).toBeUndefined();
    },
  );

  it("keeps prepared thinking ownership", async () => {
    const provider = "fixture-provider";
    const model = "fixture-model";
    const policy: PreparedThinkingPolicy = {
      resolve: () => ({
        levels: [{ id: "off" }, { id: "max" }, { id: "ultra" }],
        defaultLevel: "ultra",
      }),
    };
    const row = {
      provider,
      id: model,
      name: "Fixture",
      reasoning: true,
      [PREPARED_THINKING_POLICY]: policy,
    };
    using ambient = vi
      .spyOn(activeThinkingPolicy, "resolveActiveProviderThinkingProfile")
      .mockReturnValue({ levels: [{ id: "off" }], defaultLevel: "off" });

    const state = await createInitialState({}, provider, model, {
      hasModelDirective: true,
      preparedModelCatalog: preparedCatalog([row]),
    });
    await expect(
      state.resolveDefaultThinkingLevel({ provider, model, agentRuntime: "codex" }),
    ).resolves.toBe("ultra");
    expect(ambient).not.toHaveBeenCalled();
  });

  it("keeps profile defaults and declared backing identities apart in the reply cache", async () => {
    const provider = "fixture-provider";
    const model = "fixture-model";
    const resolve = vi.fn<PreparedThinkingPolicy["resolve"]>((context) => ({
      levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      defaultLevel: context.modelProfileDefaultThinkingLevel ?? "medium",
      requestedDefaultLevel: context.modelProfileDefaultThinkingLevel,
    }));
    const row = {
      provider,
      id: model,
      name: "Fixture",
      reasoning: true,
      params: { canonicalModelId: "current" },
      thinkingLevelMap: { high: null },
      [PREPARED_THINKING_POLICY]: { resolve },
    };
    const state = await createInitialState({}, provider, model, {
      hasModelDirective: true,
      preparedModelCatalog: preparedCatalog([row]),
    });
    resolve.mockClear();
    const selection = { provider, model, agentRuntime: "openclaw" };
    const fixture = {
      provider,
      modelId: model,
      wireModelId: model,
      catalogCanonicalModelId: "current",
    };
    const high = prepareThinkingProfileFixture({ ...fixture, level: "high" });
    const low = prepareThinkingProfileFixture({ ...fixture, level: "low" });
    const stale = { ...high, catalogCanonicalModelId: "previous" };

    await expect(state.resolvePreparedThinkingDefault(selection, high)).resolves.toMatchObject({
      level: "high",
    });
    await expect(state.resolvePreparedThinkingDefault(selection, low)).resolves.toMatchObject({
      level: "low",
    });
    await expect(state.resolvePreparedThinkingDefault(selection, stale)).resolves.toMatchObject({
      level: "medium",
    });
    await expect(state.resolvePreparedThinkingDefault(selection, high)).resolves.toMatchObject({
      level: "high",
    });
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["probe-provider", "fallback-model"],
    ["fixture-provider", "probe-model"],
  ])(
    "keeps defaults separate from a probe carrier for %s/%s",
    async (probeProvider, probeModel) => {
      const provider = "fixture-provider";
      const model = "fallback-model";
      const row = { provider, id: model, name: "Fallback", reasoning: false };
      const state = await createInitialState({}, provider, model, {
        hasModelDirective: true,
        preparedModelCatalog: preparedCatalog([row]),
      });
      const resolveModelProfileClasses = vi.fn(() => []);
      const probeProfile = {
        ...prepareThinkingProfileFixture({
          provider: probeProvider,
          modelId: probeModel,
          wireModelId: probeModel,
          level: "high",
        }),
        policy: { resolveModelProfileClasses },
      };

      const defaults = await state.resolvePreparedThinkingDefault(
        { provider, model, agentRuntime: "openclaw" },
        probeProfile,
      );

      expect(defaults).toEqual({
        level: "off",
        preparedModelProfile: undefined,
        preparedThinkingCatalog: undefined,
      });
      expect(resolveModelProfileClasses).not.toHaveBeenCalled();
    },
  );

  it.each([
    [20_000_000_001, "medium"],
    [undefined, undefined],
  ] as const)("refreshes the selected profile with the hydrated total %s", async (total, size) => {
    const provider = "fixture-provider";
    const model = "fixture-model";
    const row = { provider, id: model, name: "Fixture", reasoning: false };
    const allowed = { ...row, parameterCount: 1_000_000_000 };
    vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue([
      { ...row, parameterCount: total },
    ]);
    const state = await createInitialState({}, provider, model, {
      hasModelDirective: true,
      preparedModelCatalog: preparedCatalog([allowed]),
    });
    const early = prepareCandidateModelProfile({
      provider,
      modelId: model,
      wireModelId: model,
      runtime: "openclaw",
      selectedModel: allowed,
    });
    const admission = await state.resolvePreparedThinkingDefault(
      { provider, model, agentRuntime: "openclaw" },
      early,
    );
    expect(admission.preparedModelProfile).toBeDefined();
    expect(admission.preparedModelProfile?.modelProfile.resolved.context.modelSizeClass).toBe(size);
    expect(early.modelProfile.resolved.context.modelSizeClass).toBe("tiny");
  });

  it.each(["high", undefined] as const)(
    "keeps the hydrated scope when its profile default is %s",
    async (runtimeLevel) => {
      const provider = "fixture-provider";
      const model = "fixture-model";
      const resolve: PreparedThinkingPolicy["resolve"] = (context) => ({
        levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        defaultLevel: context.modelProfileDefaultThinkingLevel ?? "medium",
      });
      const allowed = {
        provider,
        id: model,
        name: "Fixture",
        reasoning: true,
        params: { canonicalModelId: "allowed-A" },
        [PREPARED_THINKING_POLICY]: { resolve },
      };
      const hydrated = { ...allowed, params: { canonicalModelId: "runtime-B" } };
      vi.mocked(loadProviderScopedThinkingCatalog).mockResolvedValue([hydrated]);
      const state = await createInitialState({}, provider, model, {
        hasModelDirective: true,
        preparedModelCatalog: preparedCatalog([allowed]),
      });
      vi.mocked(loadProviderScopedThinkingCatalog).mockClear();
      const fixture = { provider, modelId: model, wireModelId: model };
      const early = prepareThinkingProfileFixture({
        ...fixture,
        catalogCanonicalModelId: "allowed-A",
        level: "low",
      });
      const final = runtimeLevel
        ? prepareThinkingProfileFixture({
            ...fixture,
            catalogCanonicalModelId: "runtime-B",
            level: runtimeLevel,
          }).modelProfile
        : builtInProfiles.resolveBuiltInModelProfile({
            providerId: provider,
            canonicalModelId: model,
            wireModelId: model,
            runtime: "embedded",
            task: "chat",
          });
      using select = vi.spyOn(builtInProfiles, "resolveBuiltInModelProfile").mockReturnValue(final);
      const selection = { provider, model, agentRuntime: "openclaw" };
      const admitted = await state.resolvePreparedThinkingDefault(selection, early);
      expect(admitted.level).toBe(runtimeLevel ?? "medium");
      expect(admitted.preparedModelProfile?.catalogCanonicalModelId).toBe("runtime-B");
      expect(admitted.preparedModelProfile?.modelProfile).toBe(final);
      expect(admitted.preparedModelProfile?.modelProfile.resolved.context).toMatchObject({
        providerId: provider,
        canonicalModelId: model,
        wireModelId: hydrated.id,
      });
      expect(admitted.preparedThinkingCatalog?.[0]?.params).toEqual(hydrated.params);
      expect(select).toHaveBeenCalledWith(
        expect.objectContaining({ catalogCanonicalModelId: "runtime-B" }),
        undefined,
        undefined,
      );
      expect(loadProviderScopedThinkingCatalog).toHaveBeenCalledOnce();
    },
  );
});

describe("session override precedence and persistence", () => {
  it.each([undefined, "rotate"])("handles concurrent repair state (%s)", async (origin) => {
    const rotating = origin === "rotate";
    const cfg = selectionConfig({
      model: { primary: "openai/gpt-4o" },
      models: rotating ? { "openai/gpt-4o": {} } : { "openai/gpt-4o": {}, "openai/gpt-5.5": {} },
    });
    const entry = makeEntry({
      ...(rotating ? { sessionId: "s1" } : {}),
      providerOverride: "openai",
      modelOverride: "gpt-4o-mini",
    });
    const concurrentEntry = userPin("openai", rotating ? "gpt-4o" : "gpt-5.5", {
      ...(rotating ? { sessionId: "s2" } : {}),
      updatedAt: entry.updatedAt + 1,
    });
    persist.mockResolvedValueOnce(
      rotating
        ? {
            status: "lifecycle-invalidated",
            error: `Session "${sessionKey}" changed while starting work. Retry.`,
            entry: concurrentEntry,
          }
        : { status: "current", entry: concurrentEntry },
    );
    const sessionStore = { [sessionKey]: entry };
    const selection = selectSession(cfg, "openai", "gpt-4o", entry, {
      sessionStore,
      storePath: "sessions.json",
      model: "gpt-4o-mini",
    });
    if (rotating) {
      await expect(selection).rejects.toThrow(/changed while starting work/i);
    } else {
      const state = await selection;
      expect(state.modelPolicy.allows({ provider: "openai", model: "gpt-5.5" })).toBe(true);
      expect(state).toMatchObject({
        provider: "openai",
        model: "gpt-5.5",
        resetModelOverride: false,
      });
    }
    expect(entry).toMatchObject(
      rotating
        ? { sessionId: "s1", providerOverride: "openai", modelOverride: "gpt-4o-mini" }
        : {
            providerOverride: "openai",
            modelOverride: "gpt-5.5",
            modelOverrideSource: "user",
          },
    );
    if (rotating) {
      expect(sessionStore[sessionKey]).toBe(entry);
    } else {
      expect(sessionStore[sessionKey]).toEqual(entry);
    }
  });
});

describe("automatic fallback provenance", () => {
  const provider = "mac-studio";
  const model = "MiniMax-M2.7-MLX";
  const fallback = {
    providerOverride: "openrouter",
    modelOverride: "minimax/minimax-m2.7",
    modelOverrideSource: "auto" as const,
  };
  const fallbackOptions = {
    provider: "openrouter",
    model: fallback.modelOverride,
  };
  it.each([
    [
      "recovers source-less channel-primary provenance",
      {
        modelOverrideSource: undefined,
        modelOverrideFallbackOriginProvider: "openai",
        modelOverrideFallbackOriginModel: "gpt-4o",
      },
      { primaryProvider: "openai", primaryModel: "gpt-4o" },
    ],
    [
      "recovers automatic fallback origin from notice",
      {
        fallbackNotice: {
          kind: "active" as const,
          selectedModel: `${provider}/${model}`,
          activeModel: "openrouter/minimax/minimax-m2.7",
        },
      },
      {},
    ],
  ] as const)("%s", async (_name, overrides, options) => {
    const entry = makeEntry({ ...fallback, ...overrides });
    const before = { ...entry };
    const state = await selectSession({}, provider, model, entry, {
      ...fallbackOptions,
      ...options,
    });
    expect(state).toMatchObject({
      provider: fallback.providerOverride,
      model: fallback.modelOverride,
      resetModelOverride: false,
    });
    expect(entry).toEqual(before);
  });

  it("clears a stale OpenAI pin and its ineligible auth", async () => {
    const entry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-5.5",
      modelOverrideSource: "auto",
      modelProvider: "openai",
      model: "gpt-5.5",
      contextTokens: 350_000,
      authProfileOverride: "openai:default",
      authProfileOverrideSource: "auto",
    });
    const state = await selectSession({}, "openai", "gpt-5.5", entry);
    expect(state).toMatchObject({
      provider: "openai",
      model: "gpt-5.5",
      resetModelOverride: true,
      resetModelOverrideRef: "openai/gpt-5.5",
    });
    expectUnset(entry, "providerOverride", "modelOverride", "modelOverrideSource");
    expectUnset(entry, "modelProvider", "model", "contextTokens");
    expectUnset(entry, "authProfileOverride", "authProfileOverrideSource");
  });
});

it("keeps a missing explicit auth pin through credential restoration", async () => {
  authMocks.store.profiles["openai:account-a"] = {
    type: "api_key",
    provider: "openai",
    key: "test-key-a",
  };
  const entry = userPin("openai", "gpt-4o", {
    authProfileOverride: "openai:account-b",
    authProfileOverrideSource: "user",
  });
  const before = { ...entry };
  const sessionStore = { [sessionKey]: entry };
  for (const restored of [false, true]) {
    if (restored) {
      authMocks.store.profiles["openai:account-b"] = {
        type: "api_key",
        provider: "openai",
        key: "test-key-b",
      };
    }
    const state = await selectSession({}, "openai", "gpt-4o", entry, { sessionStore });
    expect(state).toMatchObject({ provider: "openai", model: "gpt-4o" });
    expect(entry).toEqual(before);
    expect(sessionStore[sessionKey]).toBe(entry);
  }
});

it.each(["pin", "source", "provider", "session"] as const)(
  "rejects a changed %s after awaiting missing-pin provider facts",
  async (change) => {
    const cfg = selectionConfig({ model: "openai/gpt-4o" });
    const entry = makeEntry({
      updatedAt: 1,
      authProfileOverride: "anthropic:missing",
      authProfileOverrideSource: "user",
    });
    const sessionStore = { [sessionKey]: entry };
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "operator",
      scopes: ["operator.write"],
      modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { sourceAgent: "main" } }),
    });
    authMocks.prepareAuthProfileProvider.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (change === "pin") {
        entry.authProfileOverride = "openai:replacement";
      }
      if (change === "source") {
        entry.authProfileOverrideSource = "auto";
      }
      if (change === "provider") {
        entry.providerOverride = "anthropic";
      }
      if (change === "session") {
        sessionStore[sessionKey] = { ...entry, sessionId: "replacement" };
      }
      return { provider: "anthropic" };
    });
    await expect(
      selectSession(cfg, "openai", "gpt-4o", entry, { sessionStore, operatorAuthority }),
    ).rejects.toThrow("Session account selection changed");
    expect(entry.authProfileOverride).toBe(
      change === "pin" ? "openai:replacement" : "anthropic:missing",
    );
    expect(entry.updatedAt).toBe(1);
  },
);

it("refuses the turn once when the role leaves the agent no model", async () => {
  const cfg = selectionConfig({ model: "openai/gpt-4o", models: { "openai/gpt-4o": {} } });
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "operator",
    scopes: ["operator.write"],
    modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: ["openai/unlisted"] } }),
  });
  await expect(
    selectSession(cfg, "openai", "gpt-4o", makeEntry({ updatedAt: 1 }), { operatorAuthority }),
  ).rejects.toThrow(new OperatorRefusalError("role-denies"));
});

it("keeps a locked pin active without a degraded-catalog fallback notice", async () => {
  catalogMocks.loadModelCatalogSnapshot.mockResolvedValueOnce({
    entries: [],
    routeVariants: [],
    authoritative: false,
  });
  const cfg = selectionConfig({ models: { "openai/gpt-4o-mini": {}, "anthropic/*": {} } });
  const entry = userPin("openai", "gpt-4o", { modelSelectionLocked: true });
  const state = await selectSession(cfg, "openai", "gpt-4o-mini", entry);
  expect(state.resetModelOverride).toBe(false);
  expectUnset(state, "resetModelOverrideReason", "resetModelOverrideRef");
  expect(state.model).toBe("gpt-4o");
  expect(entry.modelOverride).toBe("gpt-4o");
});

describe("refused pins use the primary instead of catalog order", () => {
  const cfg = selectionConfig(
    {
      model: "provider-b/model-b1",
      modelPolicy: { allow: ["provider-a/model-a1", "provider-b/model-b1"] },
    },
    {
      "provider-a": configuredProvider("a"),
      "provider-b": configuredProvider("b"),
    },
  );

  it("preserves the delegated connection when repairing a disallowed model", async () => {
    const entry = userPin("provider-c", "model-c1", {
      authProfileOverride: "provider-c:delegated",
      authProfileOverrideSource: "user",
      authProfileOverrideRequired: true,
    });
    const state = await selectSession(cfg, "provider-b", "model-b1", entry, {
      agentCfg: cfg.agents?.defaults,
      sessionStore: { [sessionKey]: entry },
    });
    expect(state.resetModelOverride).toBe(true);
    expect(entry).toMatchObject({
      authProfileOverride: "provider-c:delegated",
      authProfileOverrideRequired: true,
    });
  });

  it.each(["direct", "parent", "degraded", "concurrent"] as const)(
    "uses the primary for a refused %s pin",
    async (source) => {
      const pin = userPin("provider-c", "model-c1");
      const entry = source === "parent" ? makeEntry() : { ...pin };
      const parentSessionKey = "agent:main:parent";
      const sessionStore = { [sessionKey]: entry, [parentSessionKey]: pin };
      if (source === "concurrent") {
        persist.mockResolvedValueOnce({
          status: "current",
          entry: { ...pin, updatedAt: pin.updatedAt + 1 },
        });
      }
      const state = await selectSession(
        source === "degraded"
          ? selectionConfig(
              {
                ...cfg.agents?.defaults,
                modelPolicy: { allow: ["provider-a/*", "provider-b/model-b1"] },
              },
              cfg.models?.providers,
            )
          : cfg,
        "provider-b",
        "model-b1",
        entry,
        {
          agentCfg: cfg.agents?.defaults,
          sessionStore,
          parentSessionKey: source === "parent" ? parentSessionKey : undefined,
          provider: "provider-c",
          model: "model-c1",
          storePath: source === "concurrent" ? "sessions.json" : undefined,
          preparedModelCatalog:
            source === "degraded"
              ? {
                  authoritative: false,
                  entries: [
                    { provider: "provider-a", id: "model-a1", name: "First" },
                    { provider: "provider-b", id: "model-b1", name: "Primary" },
                  ],
                  routeVariants: [],
                }
              : undefined,
        },
      );
      expect(state).toMatchObject({
        provider: "provider-b",
        model: "model-b1",
        resetModelOverride: source === "direct",
      });
      expect(state.resetModelOverrideReason).toBe(
        source === "concurrent"
          ? undefined
          : source === "degraded"
            ? "temporarily-unavailable"
            : "disallowed",
      );
      if (source !== "concurrent") {
        expect(state.resetModelOverrideRef).toBe("provider-c/model-c1");
      }
      if (source === "direct" || source === "parent") {
        expectUnset(entry, "modelOverride", "providerOverride");
      } else {
        expect(entry.modelOverride).toBe("model-c1");
        expect(entry.modelOverrideSource).toBe("user");
      }
      if (source === "parent") {
        expect(sessionStore[parentSessionKey]).toMatchObject({
          providerOverride: "provider-c",
          modelOverride: "model-c1",
          modelOverrideSource: "user",
        });
      }
    },
  );
});
