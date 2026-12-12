const compactionSessionInput = () => ({
  agentId: "main",
  sessionId: "compact-session",
  sessionKey: "agent:main:compact-session",
  sessionFile: "agent:main:compact-session",
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteTranscriptMutationConflictError } from "../../config/sessions/session-mutation-conflict-error.js";
import {
  prepareModelRunCapabilities,
  resolvePreparedModelThinkingCompat,
} from "../model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../model-catalog.types.js";
import { resolveModelCandidateChain } from "../model-fallback-candidates.js";
import { resolveInitialEmbeddedRunModel } from "./run/runtime-resolution.js";

const STATIC_MODEL_ID = "claude-haiku-4-5";
const PROVIDER = "anthropic";
const resolveHookModelSelectionMock = vi.hoisted(() =>
  vi.fn(async ({ provider, modelId }: { provider: string; modelId: string }) => ({
    provider,
    modelId,
  })),
);
const loadManifestMetadataSnapshotMock = vi.hoisted(() => vi.fn());
const normalizeProviderModelIdWithRuntimeMock = vi.hoisted(() => vi.fn(() => undefined));
const resolveEmbeddedCompactionThinkingLevelMock = vi.hoisted(() => vi.fn(() => "off"));
const logWarnMock = vi.hoisted(() => vi.fn());

const emptyModelRegistry = {
  find: vi.fn((_provider: string, _modelId: string) => null),
};
const authStorage = {
  setRuntimeApiKey: vi.fn(),
};
const staticCatalogModel = {
  provider: PROVIDER,
  id: STATIC_MODEL_ID,
  name: "Claude Haiku 4.5",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text", "image"],
  contextWindow: 200_000,
  maxTokens: 64_000,
  compat: { supportsLongCacheRetention: false },
  compactionThinkingDefault: "off",
};

const resolveModelAsyncMock = vi.fn(
  async (
    provider: string,
    modelId: string,
    _agentDir?: string,
    _config?: unknown,
    options?: {
      allowBundledStaticCatalogFallback?: boolean;
      authStorage?: unknown;
      modelRegistry?: unknown;
    },
  ) => {
    const stores = {
      authStorage: options?.authStorage ?? authStorage,
      modelRegistry: options?.modelRegistry ?? emptyModelRegistry,
    };
    if (modelId === "missing-compaction-model") {
      return { ...stores, error: "Provider-specific model resolution failed" };
    }
    if (options?.allowBundledStaticCatalogFallback) {
      return {
        ...stores,
        model: { ...staticCatalogModel, provider, id: modelId, name: modelId },
        logicalRef: { provider, model: modelId },
      };
    }
    return {
      ...stores,
      error: `Unknown model: ${provider}/${modelId}`,
    };
  },
);

vi.mock("./model.js", () => ({
  createEmptyAgentDiscoveryStores: () => ({ authStorage, modelRegistry: emptyModelRegistry }),
  resolveModelAsync: resolveModelAsyncMock,
}));

vi.mock("../provider-model-normalization.runtime.js", () => ({
  normalizeProviderModelIdWithRuntime: normalizeProviderModelIdWithRuntimeMock,
}));

vi.mock("../../plugins/manifest-contract-eligibility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/manifest-contract-eligibility.js")>()),
  loadManifestMetadataSnapshot: loadManifestMetadataSnapshotMock,
}));

vi.mock("../harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: vi.fn(async () => undefined),
}));

// mock-isolation: Synthetic OpenClaw harness keeps model-resolution checks independent of plugin harnesses.
vi.mock("../harness/selection.js", () => {
  const harness = {
    id: "openclaw",
    label: "OpenClaw",
    supports: () => ({ supported: true }),
    runAttempt: vi.fn(),
  };
  return { selectAgentHarnessDecision: vi.fn(() => ({ candidates: [], harness })) };
});

vi.mock("../prepared-model-runtime.js", () => ({
  prepareModelRuntimeSnapshot: vi.fn(),
}));

vi.mock("./run/setup.js", () => ({
  buildBeforeModelResolveAttachments: vi.fn(() => []),
  createNativeModelOwnedRuntimeModel: vi.fn(),
  resolveHookModelSelection: resolveHookModelSelectionMock,
}));

vi.mock("./compaction-runtime-preparation.js", () => ({
  resolveCompactionRuntimeSelection: ({
    provider,
    modelId,
  }: {
    provider: string;
    modelId: string;
  }) => ({
    runtimePolicySessionKey: "agent:main:test",
    runtimePolicyAgentId: "main",
    boundHarnessRuntime: undefined,
    selectedHarnessRuntimeOverride: undefined,
    runtimeModelAuth: { plan: undefined, authProfileId: undefined, modelAuth: undefined },
    provider,
    runtimeProvider: provider,
    contextConfigProvider: provider,
    modelId,
  }),
  prepareCompactionHarnessAuth: vi.fn(async () => ({
    ok: true,
    runtimeAuthProfileStore: {},
    runtimeAuthPreparation: {
      plan: { selectedAuthMode: "api-key" },
      attempts: [{ kind: "direct", plan: { selectedAuthMode: "api-key" } }],
    },
    selectedPreparedHarness: { id: "openclaw" },
    providerUsesProfileScopedModelMetadata: false,
  })),
}));

vi.mock("../runtime-plan/resolve-auth.js", () => ({
  resolvePreparedRuntimeAuthAttempts: vi.fn(async ({ model, attempts }) => ({
    model,
    auth: { apiKey: "test-api-key", mode: "api_key", source: "test" },
    plan: attempts[0].plan,
  })),
  resolvePreparedRuntimeModelAuth: vi.fn(),
}));

vi.mock("../../plugins/provider-runtime.js", () => ({
  prepareProviderRuntimeAuth: vi.fn(async () => undefined),
}));

vi.mock("../provider-runtime-auth-protection.js", () => ({
  protectPreparedProviderRuntimeAuth: (value: unknown) => value,
}));

vi.mock("../provider-secret-egress.js", () => ({
  unwrapSecretSentinelsForProviderEgress: (value: unknown) => value,
  unwrapModelHeaderSentinelsForProviderEgress: (model: unknown) => model,
}));

vi.mock("../provider-request-config.js", () => ({
  applyPreparedRuntimeAuthToModel: (model: unknown) => model,
}));

vi.mock("../sandbox/context.js", async () => ({
  ...(await vi.importActual<typeof import("../sandbox/context.js")>("../sandbox/context.js")),
  resolveSandboxContext: vi.fn(async () => undefined),
}));

vi.mock("./compaction-runtime-context.js", () => ({
  resolveEmbeddedCompactionThinkingLevel: resolveEmbeddedCompactionThinkingLevelMock,
}));

vi.mock("./logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./logger.js")>();
  return {
    ...actual,
    log: { ...actual.log, warn: logWarnMock },
  };
});

const { resolveEmbeddedRunModelSetup } = await import("./run/model-setup.js");
const { prepareDirectCompactionAttempt } = await import("./direct-compaction-preparation.js");
const { prepareCompactionHarnessAuth } = await import("./compaction-runtime-preparation.js");

function createPreparedModelRuntime(config: Record<string, unknown>) {
  return {
    agentDir: "/tmp/agents/main/agent",
    config,
    workspaceDir: "/tmp/openclaw-model-resolution",
    pluginRegistry: {},
    configuredRuntimeModels: [],
    findConfiguredRuntimeModel: () => undefined,
    inlineProviderModels: [],
    createStores: () => ({ authStorage, modelRegistry: emptyModelRegistry }),
  };
}

describe("embedded model resolution consistency", () => {
  beforeEach(() => {
    logWarnMock.mockClear();
    resolveHookModelSelectionMock.mockReset().mockImplementation(async ({ provider, modelId }) => ({
      provider,
      modelId,
    }));
    loadManifestMetadataSnapshotMock.mockReset();
    normalizeProviderModelIdWithRuntimeMock.mockReset().mockReturnValue(undefined);
  });

  it("resolves an explicit alias configured only on the selected agent", () => {
    const config = {
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.6-luna" },
          models: { "openai/gpt-5.6-luna": { alias: "global-luna" } },
        },
        entries: {
          worker: {
            models: { "anthropic/claude-haiku-4-5": { alias: "worker-haiku" } },
          },
        },
      },
    };

    expect(
      resolveInitialEmbeddedRunModel({
        config,
        agentId: "worker",
        model: "worker-haiku",
      }),
    ).toEqual({ provider: "anthropic", modelId: "claude-haiku-4-5" });
    expect(loadManifestMetadataSnapshotMock).not.toHaveBeenCalled();
    expect(normalizeProviderModelIdWithRuntimeMock).not.toHaveBeenCalled();
  });

  it("defers custom-provider normalization until prepared manifest policy is available", () => {
    const config = {
      agents: {
        entries: {
          worker: {
            model: { primary: "worker-custom" },
            models: {
              "custom-provider/legacy-model": { alias: "worker-custom" },
            },
          },
        },
      },
    };
    const initial = resolveInitialEmbeddedRunModel({
      config,
      agentId: "worker",
    });

    expect(initial).toEqual({
      provider: "custom-provider",
      modelId: "legacy-model",
    });
    expect(loadManifestMetadataSnapshotMock).not.toHaveBeenCalled();
    expect(normalizeProviderModelIdWithRuntimeMock).not.toHaveBeenCalled();

    const manifestPlugins = [
      {
        modelIdNormalization: {
          providers: {
            "custom-provider": {
              aliases: { "legacy-model": "modern-model", "modern-model": "unexpected-second-pass" },
            },
          },
        },
      },
    ];
    expect(
      resolveModelCandidateChain({
        cfg: config,
        agentId: "worker",
        provider: initial.provider,
        model: initial.modelId,
        requestedRouteResolution: "raw",
        fallbacksOverride: [],
        manifestPlugins,
      }),
    ).toEqual([
      {
        provider: "custom-provider",
        model: "modern-model",
        routeOrigin: "requested",
        routeResolution: "resolved",
      },
    ]);
    expect(normalizeProviderModelIdWithRuntimeMock).toHaveBeenCalledWith({
      provider: "custom-provider",
      context: {
        provider: "custom-provider",
        modelId: "modern-model",
      },
    });
  });

  it("resolves the same undated configured model for chat and manual compaction", async () => {
    const config = {
      agents: {
        defaults: {
          model: { primary: `${PROVIDER}/${STATIC_MODEL_ID}` },
        },
      },
    };
    const target = resolveInitialEmbeddedRunModel({ config });
    const preparedModelRuntime = createPreparedModelRuntime(config);

    const chat = await resolveEmbeddedRunModelSetup({
      assertCurrent: () => {},
      runParams: {
        config,
        prompt: "hello",
        sessionId: "chat-session",
        agentId: "main",
      } as never,
      ...target,
      agentDir: preparedModelRuntime.agentDir,
      workspaceDir: preparedModelRuntime.workspaceDir,
      globalLane: "test",
      hookRunner: undefined,
      hookContext: {} as never,
      onHooksResolved: vi.fn(),
      preparedModelRuntime: preparedModelRuntime as never,
    });
    expect(chat.model).toMatchObject({
      provider: PROVIDER,
      id: STATIC_MODEL_ID,
      compactionThinkingDefault: "off",
    });

    const compaction = await prepareDirectCompactionAttempt({
      config,
      provider: target.provider,
      model: target.modelId,
      ...compactionSessionInput(),
      workspaceDir: preparedModelRuntime.workspaceDir,
      preparedModelRuntime: preparedModelRuntime as never,
    });

    expect(emptyModelRegistry.find(PROVIDER, STATIC_MODEL_ID)).toBeNull();
    if (!compaction.ok) {
      throw new Error(`manual compaction failed: ${compaction.result.reason}`);
    }
    expect(compaction.value.runtimeModel).toMatchObject({
      provider: PROVIDER,
      id: STATIC_MODEL_ID,
    });
    expect(resolveEmbeddedCompactionThinkingLevelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: PROVIDER,
        modelId: STATIC_MODEL_ID,
        compactionThinkingDefault: "off",
      }),
    );
  });

  it("labels an unresolved compaction model independently of provider error text", async () => {
    const config = {};
    const preparedModelRuntime = createPreparedModelRuntime(config);
    const compaction = await prepareDirectCompactionAttempt({
      config,
      provider: "test-provider",
      model: "missing-compaction-model",
      ...compactionSessionInput(),
      workspaceDir: preparedModelRuntime.workspaceDir,
      preparedModelRuntime: preparedModelRuntime as never,
    });

    expect(compaction).toMatchObject({
      ok: false,
      result: {
        ok: false,
        compacted: false,
        reason: "Provider-specific model resolution failed",
      },
    });
    expect(logWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("outcome=failed reason=compaction_model_unresolved "),
    );
    expect(logWarnMock).not.toHaveBeenCalledWith(expect.stringContaining(" detail="));
  });

  it("logs a typed transcript conflict with a specific diagnostic reason", async () => {
    const config = {};
    const preparedModelRuntime = createPreparedModelRuntime(config);
    const preparation = await prepareDirectCompactionAttempt({
      config,
      provider: PROVIDER,
      model: STATIC_MODEL_ID,
      ...compactionSessionInput(),
      workspaceDir: preparedModelRuntime.workspaceDir,
      preparedModelRuntime: preparedModelRuntime as never,
    });
    if (!preparation.ok) {
      throw new Error("Expected prepared compaction");
    }
    const error = new Error("Worker failed", {
      cause: new SqliteTranscriptMutationConflictError("private-session-id"),
    });
    const result = preparation.value.fail(error.message, error);
    expect(result.reason).toContain("New messages arrived while compacting");
    expect(result.reason).not.toContain("SQLite");
    expect(logWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("outcome=failed reason=transcript_mutation_conflict "),
    );
    expect(JSON.stringify(logWarnMock.mock.calls)).not.toContain("private-session-id");
    preparation.value.releaseSandbox();
  });

  it("returns compaction auth failure details without logging provider prose", async () => {
    const config = {};
    const preparedModelRuntime = createPreparedModelRuntime(config);
    const error = new Error("private_compaction_auth_payload");
    vi.mocked(prepareCompactionHarnessAuth).mockResolvedValueOnce({ ok: false, error });

    const compaction = await prepareDirectCompactionAttempt({
      config,
      provider: PROVIDER,
      model: STATIC_MODEL_ID,
      ...compactionSessionInput(),
      workspaceDir: preparedModelRuntime.workspaceDir,
      preparedModelRuntime: preparedModelRuntime as never,
    });

    expect(compaction).toMatchObject({
      ok: false,
      result: { ok: false, compacted: false, reason: error.message },
    });
    expect(logWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("outcome=failed reason=unknown "),
    );
    expect(JSON.stringify(logWarnMock.mock.calls)).not.toContain(error.message);
  });

  it("resolves route-bound thinking compatibility for the final model", () => {
    const capability = {
      provider: PROVIDER,
      modelId: STATIC_MODEL_ID,
      agentRuntime: "openclaw",
      route: { api: staticCatalogModel.api, baseUrl: staticCatalogModel.baseUrl },
      compat: {
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      },
    } as const;

    expect(
      resolvePreparedModelThinkingCompat({
        capability,
        model: staticCatalogModel,
        agentRuntime: "openclaw",
      }),
    ).toEqual(capability.compat);
  });

  it("keeps configured provider routes off harness-scoped thinking capability", () => {
    const compat = { supportedReasoningEfforts: ["max", "ultra"] };
    const preparedCatalog: ModelCatalogEntry[] = [
      {
        provider: PROVIDER,
        id: STATIC_MODEL_ID,
        name: STATIC_MODEL_ID,
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.example/codex",
        compat,
      },
    ];
    const configuredCatalog: ModelCatalogEntry[] = [
      {
        provider: PROVIDER,
        id: STATIC_MODEL_ID,
        name: STATIC_MODEL_ID,
        api: "anthropic-messages",
        baseUrl: staticCatalogModel.baseUrl,
      },
    ];

    expect(
      prepareModelRunCapabilities(
        [preparedCatalog, configuredCatalog],
        [PROVIDER, STATIC_MODEL_ID, "codex"],
      ).modelThinkingCapability,
    ).toEqual({
      provider: PROVIDER,
      modelId: STATIC_MODEL_ID,
      agentRuntime: "codex",
      compat,
    });
  });

  it("resolves harness-scoped thinking compatibility across prepared auth routes", () => {
    const compat = { supportedReasoningEfforts: ["max", "ultra"] } as const;

    expect(
      resolvePreparedModelThinkingCompat({
        capability: {
          provider: PROVIDER,
          modelId: STATIC_MODEL_ID,
          agentRuntime: "codex",
          compat,
        },
        model: {
          ...staticCatalogModel,
          api: "openai-responses",
          baseUrl: "https://api.example/v1",
        },
        agentRuntime: "codex",
      }),
    ).toEqual(compat);
  });

  it.each([
    {
      name: "model",
      model: { ...staticCatalogModel, id: "hook-rerouted-model" },
      agentRuntime: "openclaw",
    },
    {
      name: "physical route",
      model: { ...staticCatalogModel, baseUrl: "https://other.example/v1" },
      agentRuntime: "openclaw",
    },
    {
      name: "agent harness",
      model: staticCatalogModel,
      agentRuntime: "codex",
    },
  ])(
    "does not apply prepared thinking compatibility to a different $name",
    ({ model, agentRuntime }) => {
      const result = resolvePreparedModelThinkingCompat({
        capability: {
          provider: PROVIDER,
          modelId: STATIC_MODEL_ID,
          agentRuntime: "openclaw",
          route: { api: staticCatalogModel.api, baseUrl: staticCatalogModel.baseUrl },
          compat: { supportedReasoningEfforts: ["max"] },
        },
        model,
        agentRuntime,
      });

      expect(result).toBeUndefined();
    },
  );
});
