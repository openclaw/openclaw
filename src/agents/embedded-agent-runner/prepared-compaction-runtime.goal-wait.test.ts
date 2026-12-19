import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { cancelGoalWaitTimer, disposeGoalWaitTimers } from "../../auto-reply/reply/goal-wait.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  loadSessionEntry,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";

const STATIC_MODEL_ID = "claude-haiku-4-5";
const PROVIDER = "anthropic";
const resolveEmbeddedCompactionThinkingLevelMock = vi.hoisted(() => vi.fn(() => "off"));
const emptyModelRegistry = { find: vi.fn(() => null) };
const authStorage = { setRuntimeApiKey: vi.fn() };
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
const resolveModelAsyncMock = vi.fn(async (provider: string, modelId: string) => ({
  authStorage,
  modelRegistry: emptyModelRegistry,
  model: { ...staticCatalogModel, provider, id: modelId, name: modelId },
  logicalRef: { provider, model: modelId },
}));

vi.mock("./model.js", () => ({
  createEmptyAgentDiscoveryStores: () => ({ authStorage, modelRegistry: emptyModelRegistry }),
  resolveModelAsync: resolveModelAsyncMock,
}));
vi.mock("../provider-model-normalization.runtime.js", () => ({
  normalizeProviderModelIdWithRuntime: vi.fn(() => undefined),
}));
vi.mock("../harness/runtime-plugin.js", () => ({
  ensureSelectedAgentHarnessPlugin: vi.fn(async () => undefined),
}));
vi.mock("../harness/selection.js", () => ({
  selectAgentHarness: vi.fn(() => ({
    id: "openclaw",
    label: "OpenClaw",
    supports: () => ({ supported: true }),
    runAttempt: vi.fn(),
  })),
}));
vi.mock("../prepared-model-runtime.js", () => ({ prepareModelRuntimeSnapshot: vi.fn() }));
vi.mock("./run/setup.js", () => ({
  buildBeforeModelResolveAttachments: vi.fn(() => []),
  createNativeModelOwnedRuntimeModel: vi.fn(),
  resolveHookModelSelection: vi.fn(
    async ({ provider, modelId }: { provider: string; modelId: string }) => ({
      provider,
      modelId,
    }),
  ),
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
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  prepareProviderRuntimeAuth: vi.fn(async () => undefined),
}));
vi.mock("../provider-runtime-auth-protection.js", () => ({
  protectPreparedProviderRuntimeAuth: (value: unknown) => value,
}));
vi.mock("../provider-secret-egress.js", () => ({
  unwrapSecretSentinelsForProviderEgress: (value: unknown) => value,
  unwrapModelHeaderSentinelsForProviderEgress: (model: unknown) => model,
}));
vi.mock("../provider-request-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../provider-request-config.js")>()),
  applyPreparedRuntimeAuthToModel: (model: unknown) => model,
}));
vi.mock("../sandbox/context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sandbox/context.js")>()),
  resolveSandboxContext: vi.fn(async () => undefined),
}));
vi.mock("./compaction-runtime-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./compaction-runtime-context.js")>()),
  resolveEmbeddedCompactionThinkingLevel: resolveEmbeddedCompactionThinkingLevelMock,
}));

const { prepareDirectCompactionAttempt } = await import("./direct-compaction-preparation.js");
const { buildPreparedCompactionRuntime } = await import("./prepared-compaction-runtime.js");

const tempDirs = useSessionStoreTempDirs(
  (cleanup) => afterAll(cleanup),
  "openclaw-compaction-goal-wait-",
);
afterAll(() => disposeGoalWaitTimers());
afterEach(() => disposeGoalWaitTimers());

function makeGoal() {
  return {
    schemaVersion: 1 as const,
    id: "goal-1",
    objective: "ship",
    status: "active" as const,
    createdAt: 1,
    updatedAt: 1,
    tokenStart: 0,
    tokenStartFresh: true,
    tokensUsed: 0,
    continuationTurns: 0,
  };
}

it("binds goal_wait to the host session during prepared compaction", async () => {
  const workspace = tempDirs.make();
  const template = path.join(tempDirs.make(), "{agentId}", "sessions.json");
  const sessionKey = "agent:main:goal-compaction";
  const storePath = resolveSessionStorePathCore(template, { agentId: "main" });
  await upsertSessionEntryCore({ storePath, sessionKey }, {
    sessionId: "sess-goal",
    createdAt: 1,
    updatedAt: 1,
    totalTokens: 10,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    goal: makeGoal(),
  } as SessionEntry);
  const config: OpenClawConfig = {
    agents: { defaults: { workspace, skipBootstrap: true, experimental: { goalWait: true } } },
    session: { store: template },
    plugins: { enabled: false, slots: { memory: "none" } },
    skills: { allowBundled: [], load: { watch: false } },
  };
  const agentDir = path.join(workspace, "agent");
  await fs.mkdir(agentDir, { recursive: true });
  const preparedModelRuntime = {
    agentDir,
    config,
    workspaceDir: workspace,
    pluginRegistry: {},
    configuredRuntimeModels: [],
    findConfiguredRuntimeModel: () => undefined,
    inlineProviderModels: [],
    metadataSnapshot: createPluginMetadataSnapshotFixture({ plugins: [] }),
    createStores: () => ({ authStorage, modelRegistry: emptyModelRegistry }),
  };
  const preparation = await prepareDirectCompactionAttempt({
    config,
    provider: PROVIDER,
    model: STATIC_MODEL_ID,
    agentId: "main",
    sessionId: "sess-goal",
    sessionKey,
    sessionFile: sessionKey,
    workspaceDir: workspace,
    preparedModelRuntime: preparedModelRuntime as never,
  });
  if (!preparation.ok) {
    throw new Error(preparation.result.reason);
  }
  let cleanup:
    | { restoreSkillEnvironment: () => void; disposeToolRuntimes: () => Promise<void> }
    | undefined;
  try {
    const compaction = await buildPreparedCompactionRuntime(
      preparation.value,
      (preparedCleanup) => {
        cleanup = preparedCleanup;
      },
    );
    const goalWait = compaction.effectiveTools.find((tool) => tool.name === "goal_wait");
    expect(goalWait).toBeDefined();
    const result = await goalWait!.execute("call-goal-wait", {
      seconds: 60,
      reason: "waiting for CI",
    });
    expect(result.details).toMatchObject({ status: "waiting", reason: "waiting for CI" });
    expect(loadSessionEntry({ storePath, sessionKey })?.goal?.wait?.reason).toBe("waiting for CI");
    expect(cancelGoalWaitTimer(sessionKey)).toBe(true);
  } finally {
    cleanup?.restoreSkillEnvironment();
    await cleanup?.disposeToolRuntimes();
    preparation.value.releaseSandbox();
  }
});
