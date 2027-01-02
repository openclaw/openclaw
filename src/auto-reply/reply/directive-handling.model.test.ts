import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import * as fc from "fast-check";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createOAuthRefreshCredential } from "../../agents/auth-profiles/credential-fixtures.test-support.js";
import { resolveAuthStorePathForDisplay } from "../../agents/auth-profiles/paths.js";
import { testing as cliBackendsTesting } from "../../agents/cli-backends.test-support.js";
import { createRunEntryCandidatePlanner } from "../../agents/embedded-agent-runner/run-entry-runtime.js";
import { createLifecycleHarness } from "../../agents/harness/lifecycle.test-support.js";
import { prepareModelCatalogAuthLabels } from "../../agents/model-catalog-auth-labels.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import * as runtimeAliases from "../../agents/model-runtime-aliases.js";
import { preparePublishedModelRuntimeChoice } from "../../agents/model-runtime-choice.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { bindPreparedModelRuntimeAuth } from "../../agents/prepared-model-runtime-auth.js";
import { createAgentPatchedSessionModelRunGuard } from "../../agents/session-model-auto-revert.js";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderThinkingProfile,
} from "../../plugins/provider-thinking.types.js";
import { MODEL_SELECTION_LOCKED_MESSAGE } from "../../sessions/model-overrides.js";
import {
  createModelsTestOwner,
  createModelsTestRegistry,
  setFastModelsCliBackendDeps,
} from "./commands-models.test-support.js";

const authProfilesStoreMock = vi.hoisted(() => ({
  profiles: {} as Record<
    string,
    | { type: "api_key"; provider: string; key: string }
    | { type: "oauth"; provider: string; access: string; refresh: string; expires: number }
    | { type: "token"; provider: string; token: string }
  >,
}));
const stickyModelMock = vi.hoisted(() => ({
  persistBestEffort: vi.fn(),
}));
const pluginPolicyMock = vi.hoisted(() => ({
  channels: new Map<string, Pick<ChannelPlugin, "id" | "commands">>(),
  thinkingProfiles: new Map<
    string,
    (context: ProviderDefaultThinkingPolicyContext) => ProviderThinkingProfile | null | undefined
  >(),
}));

function readAuthProfileStoreForTest() {
  return { version: 1, profiles: authProfilesStoreMock.profiles };
}

vi.mock("../../agents/model-runtime-choice.js", () => ({
  preparePublishedModelRuntimeChoice: vi.fn<
    typeof import("../../agents/model-runtime-choice.js").preparePublishedModelRuntimeChoice
  >(async ({ runtimeId, preferredRuntimeId }) => ({
    kind: "ready",
    runtimeId: runtimeId ?? preferredRuntimeId ?? "openclaw",
    validate: () => undefined,
  })),
}));

vi.mock("../../agents/sticky-model-selection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/sticky-model-selection.js")>()),
  persistStickyModelSelectionBestEffort: (params: {
    agentId: string;
    model: string;
    target: "agent" | "defaults";
  }) => stickyModelMock.persistBestEffort(params),
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
    getRuntimeAuthProfileStoreSnapshot: readAuthProfileStoreForTest,
  };
});
vi.mock("../../agents/auth-profiles/source-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/source-check.js")>()),
  hasAnyAuthProfileStoreSourceAsync: async () =>
    Object.keys(authProfilesStoreMock.profiles).length > 0,
}));
// mock-isolation: Directive tests own the in-memory credential map and stub writes; real persistence stays isolated.
vi.mock("../../agents/auth-profiles/store-runtime.js", () => {
  return {
    ensureAuthProfileStore: readAuthProfileStoreForTest,
    ensureAuthProfileStoreAsync: async () => readAuthProfileStoreForTest(),
    prepareAuthProfileProvider: async ({ profileId }: { profileId: string }) => ({
      provider: authProfilesStoreMock.profiles[profileId]?.provider,
    }),
    findPersistedAuthProfileCredentialAsync: async ({ profileId }: { profileId: string }) =>
      authProfilesStoreMock.profiles[profileId],
    ensureAuthProfileStoreWithoutExternalProfiles: readAuthProfileStoreForTest,
    ensureAuthProfileStoreWithoutExternalProfilesAsync: async () => readAuthProfileStoreForTest(),
    ensureAuthProfileStoreForLocalUpdate: readAuthProfileStoreForTest,
    loadAuthProfileStore: readAuthProfileStoreForTest,
    loadAuthProfileStoreForRuntime: readAuthProfileStoreForTest,
    loadAuthProfileStoreForSecretsRuntime: readAuthProfileStoreForTest,
    loadAuthProfileStoreWithoutExternalProfiles: readAuthProfileStoreForTest,
    saveAuthProfileStore: vi.fn(),
    updateAuthProfileStoreWithLock: vi.fn(async ({ update }) =>
      update(readAuthProfileStoreForTest()),
    ),
  };
});

vi.mock("../../channels/plugins/index.js", () => ({
  getChannelPlugin: (id: string) => pluginPolicyMock.channels.get(id),
}));

vi.mock("../../plugins/provider-thinking.js", () => ({
  resolveEffectiveThinkingProfile: ({
    provider,
    context,
  }: {
    provider: string;
    context: ProviderDefaultThinkingPolicyContext;
  }) => pluginPolicyMock.thinkingProfiles.get(provider)?.(context),
}));

import { resolveAgentDir, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { modelDefinition, providerConfig } from "../../agents/model-auth.fixtures.test-support.js";
import type { ModelAliasIndex } from "../../agents/model-selection.js";
import type { OpenClawConfig } from "../../config/config.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions.js";
import {
  loadSessionEntry,
  persistSessionTranscriptTurn,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  clearInternalHooks,
  registerInternalHook,
  type InternalHookEvent,
} from "../../hooks/internal-hooks.js";
import { enqueueSystemEvent } from "../../infra/system-events.js";
import { withEnvAsync } from "../../test-utils/env.js";
import {
  cleanupSessionStateForTest,
  useSessionStoreTempDirs,
} from "../../test-utils/session-state-cleanup.js";
import type { ElevatedLevel } from "../thinking.js";
import { buildRunEntryThinking } from "./agent-runner-utils.js";
import { createTestFollowupRun } from "./agent-runner.test-fixtures.js";
import { registerModelRuntimeDirectiveTests } from "./directive-handling.model-runtime.test-support.js";
import { registerModelStatusDirectiveTests } from "./directive-handling.model-status.test-support.js";
import { applySessionDirectiveFields } from "./directive-handling.shared.js";
import { createModelSelectionStateFixture } from "./model-selection.test-support.js";
import { resolveReplySessionRolloverState } from "./session-rollover-state.js";

let handleDirectiveOnly: typeof import("./directive-handling.impl.js").handleDirectiveOnly;
let maybeHandleModelDirectiveInfo: typeof import("./directive-handling.model.js").maybeHandleModelDirectiveInfo;
let createModelVisibilityPolicy: typeof import("../../agents/model-visibility-policy.js").createModelVisibilityPolicy;
let buildModelAliasIndex: typeof import("../../agents/model-selection.js").buildModelAliasIndex;
let resolveModelSelectionFromDirective: typeof import("./directive-handling.model-selection.js").resolveModelSelectionFromDirective;
let parseInlineSessionDirectives: typeof import("./directive-handling.parse.js").parseInlineSessionDirectives;
let createInlineDirectiveParams: typeof import("./directive-handling.mixed-inline.test-helpers.js").createInlineDirectiveParams;
let applyInlineDirectiveOverrides: typeof import("./get-reply-directives-apply.js").applyInlineDirectiveOverrides;

beforeAll(async () => {
  ({ createInlineDirectiveParams } =
    await import("./directive-handling.mixed-inline.test-helpers.js"));
  ({ handleDirectiveOnly } = await import("./directive-handling.impl.js"));
  ({ maybeHandleModelDirectiveInfo } = await import("./directive-handling.model.js"));
  ({ createModelVisibilityPolicy } = await import("../../agents/model-visibility-policy.js"));
  ({ buildModelAliasIndex } = await import("../../agents/model-selection.js"));
  ({ resolveModelSelectionFromDirective } =
    await import("./directive-handling.model-selection.js"));
  ({ parseInlineSessionDirectives } = await import("./directive-handling.parse.js"));
  ({ applyInlineDirectiveOverrides } = await import("./get-reply-directives-apply.js"));
});
const queueMocks = vi.hoisted(() => ({
  refreshQueuedFollowupSession: vi.fn(),
}));

vi.mock("../../agents/agent-scope.js", () => ({
  listAgentEntries: () => [],
  resolveAgentConfig: vi.fn(() => ({})),
  resolveAgentDir: vi.fn(() => "/tmp/agent"),
  resolveNativeModelPrimary: vi.fn(() => undefined),
  resolveAgentModelFallbacksOverride: vi.fn(() => undefined),
  resolveAgentWorkspaceDir: vi.fn(() => "/tmp/workspace"),
  resolveSessionAgentIds: () => ({ sessionAgentId: "main" }),
  resolveSessionAgentId: vi.fn(() => "main"),
}));

vi.mock("../../agents/prepared-model-catalog.js", () => {
  const entries = [
    { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus" },
    { provider: "localai", id: "ultra-chat", name: "Ultra Chat" },
  ];
  const loadOwner = (params: {
    config: OpenClawConfig;
    agentId?: string;
    agentDir?: string;
    workspaceDir?: string;
  }) => {
    const owner = createModelsTestOwner(params.config, entries, params);
    const store = readAuthProfileStoreForTest();
    bindPreparedModelRuntimeAuth(owner, {
      store,
      labels: prepareModelCatalogAuthLabels({
        config: params.config,
        agentDir: owner.agentDir,
        authStorePath: resolveAuthStorePathForDisplay(owner.agentDir),
        workspaceDir: owner.workspaceDir,
        env: {},
        store,
        providers: [
          "openai",
          "anthropic",
          "openrouter",
          "localai",
          ...Object.keys(params.config.models?.providers ?? {}),
        ],
      }),
    });
    return owner;
  };
  return {
    readPreparedModelCatalog: async () => entries,
    loadProviderScopedThinkingCatalog: async () => entries,
    getPublishedPreparedModelCatalogOwnerSnapshot: loadOwner,
    loadPreparedModelCatalogOwnerSnapshot: () => {
      throw new Error("Status must use the published catalog owner");
    },
    loadPublishedPreparedModelCatalogOwnerSnapshot: async (
      params: Parameters<typeof loadOwner>[0],
    ) => loadOwner(params),
    materializePreparedModelCatalogOwner: (owner: object) => owner,
  };
});

// mock-isolation: Exercise model directives without sandbox backend or session storage setup.
vi.mock("../../agents/sandbox/runtime-status.js", () => ({
  resolveSandboxRuntimeStatusAsync: vi.fn(async () => ({ sandboxed: false })),
}));

vi.mock("../../config/sessions.js", () => ({
  updateSessionStore: vi.fn(async () => {}),
}));

vi.mock("../../infra/system-events.js", () => ({
  enqueueSystemEvent: vi.fn(),
}));

vi.mock("./queue.js", () => ({
  refreshQueuedFollowupSession: (...args: unknown[]) =>
    queueMocks.refreshQueuedFollowupSession(...args),
}));

const TEST_AGENT_DIR = "/tmp/agent";
const OPENAI_DATE_PROFILE_ID = "20251001";

type AuthProfileForTest = (typeof authProfilesStoreMock.profiles)[string];
type ApiKeyProfile = Extract<AuthProfileForTest, { type: "api_key" }>;

function baseAliasIndex(): ModelAliasIndex {
  return { byAlias: new Map(), byKey: new Map() };
}

function baseConfig(): OpenClawConfig {
  return {
    commands: { text: true },
    agents: { defaults: {} },
  } as unknown as OpenClawConfig;
}

function createSessionEntry(overrides?: Partial<InternalSessionEntry>): InternalSessionEntry {
  return {
    sessionId: "s1",
    updatedAt: Date.now(),
    delivery: { kind: "none" },
    ...overrides,
  };
}

const sessionTempDirs = useSessionStoreTempDirs(afterEach, "openclaw-directive-");
async function persistedSession(
  initial: Partial<InternalSessionEntry>,
  concurrent: Partial<SessionEntry>,
  sessionKey = "agent:main:dm:1",
) {
  const storePath = path.join(sessionTempDirs.make(), "sessions.json");
  const sessionEntry = createSessionEntry(initial);
  const persistedEntry = { ...sessionEntry, updatedAt: sessionEntry.updatedAt + 1, ...concurrent };
  await replaceSessionEntry({ sessionKey, storePath }, persistedEntry);
  return {
    sessionKey,
    storePath,
    sessionEntry,
    sessionStore: { [sessionKey]: sessionEntry },
    persistedEntry,
  };
}

function setOpenAiRuntimeScopedUltraProvider(): void {
  pluginPolicyMock.thinkingProfiles.set("openai", ({ agentRuntime }) => ({
    levels: [
      ...(["off", "low", "medium", "high", "max"] as const).map((id) => ({ id })),
      ...(agentRuntime === "openclaw" ? ([{ id: "ultra" }] as const) : []),
    ],
  }));
}

beforeEach(() => {
  vi.useRealTimers();
  setFastModelsCliBackendDeps();
  pluginPolicyMock.thinkingProfiles.clear();
  pluginPolicyMock.channels.clear();
  authProfilesStoreMock.profiles = {};
  vi.mocked(resolveAgentDir).mockReset().mockReturnValue(TEST_AGENT_DIR);
  vi.mocked(resolveSessionAgentId).mockReset().mockReturnValue("main");
  vi.mocked(enqueueSystemEvent).mockClear();
  queueMocks.refreshQueuedFollowupSession.mockReset();
  stickyModelMock.persistBestEffort.mockReset().mockReturnValue("requested");
  clearInternalHooks();
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  cliBackendsTesting.resetDepsForTest();
  pluginPolicyMock.thinkingProfiles.clear();
  pluginPolicyMock.channels.clear();
  clearInternalHooks();
});

function setAuthProfiles(profiles: Record<string, AuthProfileForTest>) {
  authProfilesStoreMock.profiles = profiles;
}

function createDateAuthProfiles(provider: string, id = OPENAI_DATE_PROFILE_ID) {
  return {
    [id]: {
      type: "api_key",
      provider,
      key: "sk-test",
    },
  } satisfies Record<string, ApiKeyProfile>;
}

function createGptAliasIndex(): ModelAliasIndex {
  return {
    byAlias: new Map([["gpt", { alias: "gpt", ref: { provider: "openai", model: "gpt-4o" } }]]),
    byKey: new Map([["openai/gpt-4o", ["gpt"]]]),
  };
}

function resolveModelSelectionForCommand(params: {
  command: string;
  allowedModelKeys: Set<string>;
  cfg?: OpenClawConfig;
  agentId?: string;
}) {
  return resolveModelSelectionFromDirective({
    directives: parseInlineSessionDirectives(params.command),
    cfg: params.cfg ?? {
      commands: { text: true },
      agents: { defaults: { modelPolicy: { allow: [...params.allowedModelKeys] } } },
    },
    agentId: params.agentId,
    agentDir: TEST_AGENT_DIR,
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-6",
    aliasIndex: baseAliasIndex(),
    allowedModelKeys: params.allowedModelKeys,
  });
}

async function persistModelDirectiveForTest(params: {
  command: string;
  directiveOnly?: boolean;
  profiles?: Record<string, ApiKeyProfile>;
  cfg?: OpenClawConfig;
  aliasIndex?: ModelAliasIndex;
  allowedModelKeys?: string[];
  allowedModelCatalog?: ModelCatalogEntry[];
  sessionEntry?: SessionEntry;
  provider?: string;
  model?: string;
  initialModelLabel?: string;
  canPersistStickyModelSelection?: boolean;
  isAuthorizedSender?: boolean;
}) {
  if (params.profiles) {
    setAuthProfiles(params.profiles);
  }
  const originalDirectives = parseInlineSessionDirectives(params.command);
  const commandBody =
    params.directiveOnly || originalDirectives.cleaned.trim()
      ? params.command
      : `${params.command} continue with the request`;
  const cfg = params.cfg ?? baseConfig();
  const sessionEntry = params.sessionEntry ?? createSessionEntry();
  const provider = params.provider ?? "anthropic";
  const model = params.model ?? "claude-opus-4-6";
  const sessionKey = "agent:main:dm:1";
  const modelState = createModelSelectionStateFixture({
    agentCfg: cfg.agents?.defaults,
    provider,
    model,
  });
  modelState.allowedModelKeys = new Set(
    params.allowedModelKeys ?? ["anthropic/claude-opus-4-6", "openai/gpt-4o"],
  );
  modelState.allowedModelCatalog = params.allowedModelCatalog ?? [];
  // The default test fixture carries only agent defaults. Include the provider
  // catalog here so literal IDs are admitted by the same policy as in a real turn.
  modelState.modelPolicy = createModelVisibilityPolicy({
    cfg,
    catalog: modelState.allowedModelCatalog,
    defaultProvider: provider,
    defaultModel: model,
  });
  modelState.resolveThinkingCatalog = async () => params.allowedModelCatalog;
  const input: Parameters<typeof applyInlineDirectiveOverrides>[0] = createInlineDirectiveParams({
    body: commandBody,
    cfg,
    sessionEntry,
    provider,
    model,
    sessionKey,
    aliasIndex: params.aliasIndex,
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-6",
    senderIsOwner: params.canPersistStickyModelSelection ?? true,
  });
  input.modelState = modelState;
  input.elevatedEnabled = input.elevatedAllowed = false;
  input.command.isAuthorizedSender = params.isAuthorizedSender ?? true;
  input.initialModelLabel = params.initialModelLabel ?? input.initialModelLabel;
  input.formatModelSwitchEvent = (label) => label;
  const result = await applyInlineDirectiveOverrides(input);
  return { sessionEntry, result };
}

type HandleDirectiveParams = Parameters<typeof handleDirectiveOnly>[0];
const EXEC_DEFAULTS_DIRECTIVE = "/exec host=node security=allowlist ask=always node=worker-1";
const VERBOSE_DEFAULT_DIRECTIVE = "/verbose full";

function createDirectiveHandlingParams(
  overrides: Partial<HandleDirectiveParams>,
): HandleDirectiveParams {
  const sessionKey = overrides.sessionKey ?? "agent:main:main";
  const sessionEntry = overrides.sessionEntry ?? createSessionEntry();
  return {
    cfg: baseConfig(),
    agentId: "main",
    directives: parseInlineSessionDirectives(""),
    sessionEntry,
    sessionStore: { [sessionKey]: sessionEntry },
    sessionKey,
    runtimePolicySessionKey: sessionKey,
    elevatedEnabled: true,
    elevatedAllowed: true,
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-6",
    aliasIndex: baseAliasIndex(),
    allowedModelKeys: new Set(["anthropic/claude-opus-4-6", "openai/gpt-4o"]),
    allowedModelCatalog: [],
    resetModelOverride: false,
    provider: "anthropic",
    model: "claude-opus-4-6",
    initialModelLabel: "anthropic/claude-opus-4-6",
    formatModelSwitchEvent: (label) => `Switched to ${label}`,
    ...overrides,
  };
}

async function persistInternalOperatorWriteDirective(
  command: string,
  overrides: Partial<HandleDirectiveParams> = {},
) {
  const sessionEntry = overrides.sessionEntry ?? createSessionEntry();
  await handleDirectiveOnly(
    createDirectiveHandlingParams({
      directives: parseInlineSessionDirectives(command),
      sessionEntry,
      surface: "webchat",
      gatewayClientScopes: ["operator.write"],
      ...overrides,
    }),
  );
  return sessionEntry;
}

function externalChannelPolicy(overrides: Partial<HandleDirectiveParams> = {}) {
  return { messageProvider: "telegram", surface: "telegram", ...overrides };
}

function expectExecDefaults(sessionEntry: SessionEntry, persisted: boolean) {
  expect(sessionEntry.execHost).toBe(persisted ? "node" : undefined);
  expect(sessionEntry.execNode).toBe(persisted ? "worker-1" : undefined);
}

async function resolveModelInfoReply(
  overrides: Partial<Parameters<typeof maybeHandleModelDirectiveInfo>[0]> = {},
) {
  return maybeHandleModelDirectiveInfo({
    directives: parseInlineSessionDirectives("/model"),
    cfg: baseConfig(),
    agentDir: TEST_AGENT_DIR,
    activeAgentId: "main",
    provider: "anthropic",
    model: "claude-opus-4-6",
    defaultProvider: "anthropic",
    defaultModel: "claude-opus-4-6",
    aliasIndex: baseAliasIndex(),
    allowedModelCatalog: [],
    currentThinkLevel: "medium",
    runtimePolicySessionKey: "agent:main:main",
    resetModelOverride: false,
    ...overrides,
  });
}

describe("/model chat UX", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);

  it.each([
    ["/model list@work", "Auth profile override requires a model selection."],
    ["/model status --runtime codex", "Runtime override requires a model selection."],
    ["/model list -s", "Session-only scope requires a model selection."],
    ["/model status --agent", "Agent scope requires a model selection."],
    ["/model list --global", "Global scope requires a model selection."],
  ])("rejects action options on informational model commands: %s", async (command, text) => {
    const reply = await resolveModelInfoReply({
      directives: parseInlineSessionDirectives(command),
    });

    expect(reply).toEqual({ text, isError: true });
  });

  it("includes the thinking level in channel-specific model summaries", async () => {
    pluginPolicyMock.channels.set("telegram", {
      id: "telegram",
      commands: {
        buildModelBrowseChannelData: () => ({ telegram: { inlineKeyboard: [] } }),
      },
    });

    const reply = await resolveModelInfoReply({ surface: "telegram" });

    expect(reply?.channelData).toBeDefined();
    expect(reply?.text).toContain("Think: medium (change with /think <level>)");
    expect(reply?.text).toContain("Tap below to select a model");
    expect(reply?.text).toContain("/model <provider/model> -s for this session only");
    expect(reply?.text).toContain("/model @<profile-id>");
    expect(reply?.text).toContain("/model <provider/model> -a to update this agent's default");
    expect(reply?.text).toContain("/model <provider/model> -g to update the global default");
    expect(reply?.text).toContain(
      "/model <provider/model> --runtime <runtime> -s to switch harnesses",
    );
  });

  it.each(["/model"])(
    "%s reads terminal fallback from the transcript scope, not the runtime-policy key",
    async (command) => {
      const tempRoot = tempDirs.make("openclaw-model-terminal-display-");
      const stateDir = path.join(tempRoot, "state");
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
        const cfg = baseConfig();
        setRuntimeConfigSnapshot(cfg);
        const sessionKey = "agent:main:main";
        const storePath = path.join(tempRoot, "custom-store", "openclaw-agent.sqlite");
        const scope = { agentId: "main", sessionKey, sessionId: "terminal-display", storePath };
        try {
          await replaceSessionEntry(
            scope,
            createSessionEntry({
              sessionId: scope.sessionId,
              status: "done",
              lastRunId: "settled-run",
              fallbackNotice: {
                kind: "active",
                selectedModel: "anthropic/claude-opus-4-6",
                activeModel: "anthropic/claude-haiku-4-5",
                reason: "rate limit",
              },
            }),
          );
          await persistSessionTranscriptTurn(scope, {
            runId: "settled-run",
            messages: [
              {
                eventId: "terminal-answer",
                parentId: null,
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "The fallback answered." }],
                  provider: "anthropic",
                  model: "claude-haiku-4-5",
                  stopReason: "stop",
                },
              },
            ],
            touchSessionEntry: false,
            updateMode: "none",
          });
          const sessionEntry = expectDefined(loadSessionEntry(scope), "persisted model session");
          const before = structuredClone(sessionEntry);
          const reply = await handleDirectiveOnly(
            createDirectiveHandlingParams({
              cfg,
              directives: parseInlineSessionDirectives(command),
              sessionEntry,
              sessionKey,
              storePath,
              runtimePolicySessionKey: "agent:main:telegram:default:direct:fixture-user",
            }),
          );
          expect(reply?.text).toContain("Current: anthropic/claude-opus-4-6");
          expect(reply?.text).toContain("Active: anthropic/claude-haiku-4-5 (runtime)");
          expect(sessionEntry).toEqual(before);
          expect(loadSessionEntry(scope)).toEqual(before);
        } finally {
          await cleanupSessionStateForTest({ stateDir, rootPath: tempRoot });
        }
      });
    },
  );

  it.each([false, true])("keeps sibling aliases distinct, reversed=%s", async (reverse) => {
    const rows = [
      { id: "vision", alias: "plain" },
      { id: "lab/vision", alias: "nested" },
    ];
    if (reverse) {
      rows.reverse();
    }
    const models = Object.fromEntries(rows.map(({ id, alias }) => [`lab/${id}`, { alias }]));
    const cfg: OpenClawConfig = {
      agents: { defaults: { models } },
      ...providerConfig("lab", {
        baseUrl: "https://lab.example/v1",
        api: "openai-responses",
        auth: "none",
        models: rows.map(({ id }) => modelDefinition(id)),
      }),
    };
    const aliasIndex = buildModelAliasIndex({ cfg, defaultProvider: "anthropic" });
    const allowedModelCatalog = rows.map(({ id }) => ({ provider: "lab", id, name: id }));
    const shared = { cfg, aliasIndex, allowedModelCatalog };
    const reply = await resolveModelInfoReply({
      ...shared,
      directives: parseInlineSessionDirectives("/model status"),
    });
    for (const { id, alias } of rows) {
      expect.soft(reply?.text).toContain(`• lab/${id} (${alias})`);
      const { sessionEntry } = await persistModelDirectiveForTest({
        ...shared,
        command: `/model ${alias} -s`,
        directiveOnly: true,
        allowedModelKeys: Object.keys(models),
      });
      expect(sessionEntry).toMatchObject({
        providerOverride: "lab",
        modelOverride: id,
        modelOverrideRouteResolution: "resolved",
      });
    }
  });

  registerModelStatusDirectiveTests({
    resolveModelInfoReply,
    parseInlineSessionDirectives: (...args) => parseInlineSessionDirectives(...args),
    createModelVisibilityPolicy: (...args) => createModelVisibilityPolicy(...args),
    buildModelAliasIndex: (...args) => buildModelAliasIndex(...args),
  });

  it("includes additive allowlist repair when a runtime switch targets a blocked model", async () => {
    const resolved = await resolveModelSelectionForCommand({
      command: "/model openai/gpt-5.5 --runtime codex",
      allowedModelKeys: new Set(["anthropic/claude-opus-4-6"]),
    });

    expect(resolved.modelSelection).toBeUndefined();
    expect(resolved.errorText).toContain('Model "openai/gpt-5.5" is not allowed.');
    expect(resolved.errorText).toContain(
      'Add "openai/gpt-5.5" or its provider wildcard to agents.defaults.modelPolicy.allow.',
    );
    expect(resolved.errorText).toContain("Then retry: /model openai/gpt-5.5 --runtime codex");
    expect(resolved.errorText).toContain(
      "If the Codex runtime is missing, install it (openclaw plugins install @openclaw/codex), or enable an existing install (openclaw plugins enable codex).",
    );
  });

  it.each([
    ["@google:work", "google:work"],
    ['@"google:one+work@example.test" -s', "google:one+work@example.test"],
  ])(
    "switches only this chat's saved account for %s, even with global scope configured",
    async (selector, profileId) => {
      const provider = "google";
      const model = "gemini-4-neon";
      setAuthProfiles({ [profileId]: createOAuthRefreshCredential({ provider }) });
      const { result, sessionEntry } = await persistModelDirectiveForTest({
        command: `/model ${selector}`,
        directiveOnly: true,
        cfg: { agents: { defaults: { modelSelectionScope: "global" } } },
        provider,
        model,
        allowedModelKeys: [`${provider}/${model}`],
        sessionEntry: createSessionEntry({
          providerOverride: provider,
          modelOverride: model,
          modelOverrideSource: "user",
          authProfileOverride: "google:other",
          authProfileOverrideSource: "auto",
        }),
      });
      expect(result).toMatchObject({
        kind: "reply",
        reply: { text: expect.stringContaining("Auth profile set") },
      });
      expect(sessionEntry).toMatchObject({
        providerOverride: provider,
        modelOverride: model,
        authProfileOverride: profileId,
        authProfileOverrideSource: "user",
      });
      expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
      expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
    },
  );

  it("rejects a compact account pick before persisting a harness that cannot enforce operator policy", async () => {
    const cfg = baseConfig();
    setAuthProfiles({ "openai:work": { type: "api_key", provider: "openai", key: "test-key" } });
    const sessionEntry = createSessionEntry();
    const before = { ...sessionEntry };
    const input = createInlineDirectiveParams({
      body: "/model openai/gpt-4o@openai:work",
      channel: "webchat",
      cfg,
      operatorAuthority: createTestOperatorAuthority({
        profileId: "limited",
        scopes: ["operator.write"],
        modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: ["openai/gpt-4o"] } }),
      }),
      allowedModels: [{ provider: "openai", id: "gpt-4o", name: "GPT" }],
      sessionEntry,
    });
    vi.mocked(preparePublishedModelRuntimeChoice).mockResolvedValueOnce({
      kind: "ready",
      runtimeId: "agents-api",
      harness: createLifecycleHarness({ id: "agents-api" }),
      validate: () => undefined,
    });
    const result = await applyInlineDirectiveOverrides(input);
    expect(result).toMatchObject({
      kind: "reply",
      reply: { isError: true, text: expect.stringContaining("cannot enforce") },
    });
    expect(sessionEntry).toEqual(before);
    expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
    expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
  });

  it.each([
    ["webchat", "openai:work", "", undefined],
    ["webchat", "openai:ops!", "", undefined],
    ["webchat", OPENAI_DATE_PROFILE_ID, "", undefined],
    ["webchat", "openai:work", " -a", "agent"],
    ["webchat", "openai:work", " -g", "defaults"],
    ["telegram", "openai:work", "", "defaults"],
    ["telegram", OPENAI_DATE_PROFILE_ID, "", "defaults"],
  ] as const)(
    "keeps the existing account selection scope for %s with %s%j",
    async (channel, profileId, flag, target) => {
      setAuthProfiles({ [profileId]: { type: "api_key", provider: "openai", key: "test-key" } });
      const sessionEntry = createSessionEntry();
      const input = createInlineDirectiveParams({
        body: `/model openai/gpt-4o@${profileId}${flag}`,
        channel,
        senderIsOwner: channel === "telegram",
        gatewayClientScopes: channel === "webchat" ? ["operator.admin"] : undefined,
        cfg: { agents: { defaults: { modelSelectionScope: "global" } } },
        allowedModels: [{ provider: "openai", id: "gpt-4o", name: "GPT" }],
        sessionEntry,
      });
      await applyInlineDirectiveOverrides(input);
      expect(sessionEntry.authProfileOverride).toBe(profileId);
      if (target) {
        expect(stickyModelMock.persistBestEffort).toHaveBeenCalledWith(
          expect.objectContaining({ target, model: "openai/gpt-4o" }),
        );
      } else {
        expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["openrouter:work", OPENAI_DATE_PROFILE_ID])(
    "matches a saved profile against the selected model endpoint: %s",
    async (profileId) => {
      const model = "trinity-large-thinking";
      const direct = "https://api.arcee.ai/api/v1";
      const router = "https://openrouter.ai/api/v1";
      setAuthProfiles({
        [profileId]: { type: "api_key", provider: "openrouter", key: "test-key" },
      });
      const select = (baseUrl: string, modelUrl: string) =>
        resolveModelSelectionForCommand({
          command: `/model arcee/${model}@${profileId} -s`,
          allowedModelKeys: new Set([`arcee/${model}`]),
          cfg: {
            plugins: { allow: ["arcee"] },
            ...providerConfig("arcee", {
              baseUrl,
              api: "openai-completions",
              models: [modelDefinition(model, { baseUrl: modelUrl })],
            }),
          },
        });
      expect.soft((await select(direct, router)).profileOverride).toBe(profileId);
      expect.soft((await select(router, direct)).profileOverride).toBeUndefined();
    },
  );

  it("accepts a saved regional account through the model provider's configured auth alias", async () => {
    const { result, sessionEntry } = await persistModelDirectiveForTest({
      command: "/model @minimax-cn:work",
      directiveOnly: true,
      profiles: { "minimax-cn:work": { type: "api_key", provider: "minimax-cn", key: "test-key" } },
      cfg: { plugins: { allow: ["minimax"] } },
      provider: "minimax",
      model: "MiniMax-M2.5",
      allowedModelKeys: ["minimax/MiniMax-M2.5"],
    });
    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining("Auth profile set") },
    });
    expect(sessionEntry.authProfileOverride).toBe("minimax-cn:work");
  });

  it("validates the inherited CLI credential when clearing an explicit runtime", async () => {
    const execution = vi.spyOn(runtimeAliases, "resolveCliRuntimeExecutionProvider");
    execution.mockImplementation(({ authProfileId }) =>
      authProfileId === "anthropic:cli" ? "claude-cli" : undefined,
    );
    try {
      const { sessionEntry } = await persistModelDirectiveForTest({
        command: "/model anthropic/claude-opus-4-6@anthropic:cli --runtime default -s",
        directiveOnly: true,
        cfg: { agents: { defaults: { model: { primary: "anthropic/claude-opus-4-6" } } } },
        profiles: { "anthropic:cli": { type: "api_key", provider: "anthropic", key: "test" } },
        sessionEntry: createSessionEntry({
          agentRuntimeOverride: "openclaw",
          agentRuntimeOverrideSource: "user",
        }),
      });
      expect(preparePublishedModelRuntimeChoice).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeId: "claude-cli",
          requiredAuthProfileId: "anthropic:cli",
        }),
      );
      expect(sessionEntry.agentRuntimeOverride).toBeUndefined();
      expect(sessionEntry.authProfileOverride).toBe("anthropic:cli");
    } finally {
      execution.mockRestore();
    }
  });

  it.each([true, false])(
    "switches from a saved key to native Claude CLI (directive only: %s)",
    async (directiveOnly) => {
      const { sessionEntry } = await persistModelDirectiveForTest({
        command: "/model anthropic/claude-opus-4-6@anthropic:claude-cli -s",
        directiveOnly,
        cfg: {
          agents: {
            defaults: {
              model: { primary: "anthropic/claude-opus-4-6" },
              models: { "anthropic/*": { agentRuntime: { id: "claude-cli" } } },
            },
          },
        },
        profiles: { "anthropic:manual": { type: "api_key", provider: "anthropic", key: "test" } },
        sessionEntry: createSessionEntry({
          authProfileOverride: "anthropic:manual",
          authProfileOverrideSource: "user",
        }),
      });
      expect(preparePublishedModelRuntimeChoice).toHaveBeenLastCalledWith(
        expect.objectContaining({ requiredAuthProfileId: "anthropic:claude-cli" }),
      );
      expect(sessionEntry.authProfileOverride).toBe("anthropic:claude-cli");
      expect(sessionEntry.authProfileOverrideSource).toBe("user");
    },
  );

  it.each(["anthropic", "claude-cli"])(
    "accepts the native account for %s with only a setup binding",
    async (provider) => {
      const setup = createModelsTestRegistry().cliBackends;
      cliBackendsTesting.setDepsForTest({
        resolveRuntimeCliBackends: () => [],
        resolvePluginSetupCliBackend: ({ backend }) =>
          setup.find((row) => row.backend.id === backend),
      });
      const model = "claude-opus-4-6";
      const ref = `${provider}/${model}`;
      const { sessionEntry } = await persistModelDirectiveForTest({
        command: `/model ${ref}@anthropic:claude-cli -s`,
        directiveOnly: true,
        cfg: {
          agents: {
            defaults: {
              model: { primary: ref },
              models: { [ref]: { agentRuntime: { id: "claude-cli" } } },
            },
          },
        },
        provider,
        model,
        allowedModelCatalog: [{ provider, id: model, name: "Claude" }],
      });
      expect(sessionEntry.authProfileOverride).toBe("anthropic:claude-cli");
    },
  );

  it.each(["openai/gpt-4o@anthropic:claude-cli", "anthropic/claude-opus-4-6@anthropic:missing"])(
    "leaves the saved account in place when rejecting %s",
    async (selection) => {
      const { sessionEntry, result } = await persistModelDirectiveForTest({
        command: `/model ${selection} -s`,
        directiveOnly: true,
        sessionEntry: createSessionEntry({
          authProfileOverride: "anthropic:manual",
          authProfileOverrideSource: "user",
        }),
      });
      expect(result).toMatchObject({ kind: "reply", reply: { isError: true } });
      expect(sessionEntry.authProfileOverride).toBe("anthropic:manual");
    },
  );

  it("rejects account-only switches that would leave the current CLI runtime", async () => {
    const execution = vi.spyOn(runtimeAliases, "resolveCliRuntimeExecutionProvider");
    execution.mockImplementation(({ authProfileId }) =>
      authProfileId === "anthropic:cli" ? "claude-cli" : undefined,
    );
    try {
      const sessionEntry = createSessionEntry({
        authProfileOverride: "anthropic:cli",
        authProfileOverrideSource: "user",
      });
      const initial = { ...sessionEntry };
      const { result } = await persistModelDirectiveForTest({
        command: "/model @anthropic:api",
        directiveOnly: true,
        profiles: { "anthropic:api": { type: "api_key", provider: "anthropic", key: "test" } },
        sessionEntry,
      });
      expect(result).toMatchObject({
        kind: "reply",
        reply: { isError: true, text: expect.stringContaining("would change the runtime") },
      });
      expect(sessionEntry).toEqual(initial);
    } finally {
      execution.mockRestore();
    }
  });

  it("rejects account switches if the current model is no longer allowed", async () => {
    setAuthProfiles({ "openai:work": { type: "api_key", provider: "openai", key: "test-key" } });
    const params = createDirectiveHandlingParams({
      directives: parseInlineSessionDirectives("/model @openai:work"),
      cfg: { agents: { defaults: { modelPolicy: { allow: ["anthropic/claude-opus-4-6"] } } } },
      provider: "openai",
      model: "gpt-4o",
    });
    const reply = await handleDirectiveOnly(params);
    expect(reply).toMatchObject({ isError: true, text: expect.stringContaining("not allowed") });
    expect(params.sessionEntry?.authProfileOverride).toBeUndefined();
  });

  it("keeps the provider prefix of a resolved model when switching accounts", async () => {
    const provider = "lab";
    const model = "lab/vision";
    const { result, sessionEntry } = await persistModelDirectiveForTest({
      command: "/model @lab:work",
      directiveOnly: true,
      provider,
      model,
      profiles: { "lab:work": { type: "api_key", provider, key: "test-key" } },
      allowedModelKeys: ["lab/vision", "lab/lab/vision"],
      allowedModelCatalog: ["vision", model].map((id) => ({ provider, id, name: id })),
      sessionEntry: createSessionEntry({
        providerOverride: provider,
        modelOverride: model,
        modelOverrideSource: "user",
        modelOverrideRouteResolution: "resolved",
      }),
    });
    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining("Auth profile set") },
    });
    expect(preparePublishedModelRuntimeChoice).toHaveBeenCalledWith(
      expect.objectContaining({ provider, model, requiredAuthProfileId: "lab:work" }),
    );
    expect(sessionEntry).toMatchObject({ modelOverride: model, authProfileOverride: "lab:work" });
  });

  it("requires a model while a pinned selection has an active fallback notice", async () => {
    const sessionEntry = createSessionEntry({
      providerOverride: "openai",
      modelOverride: "gpt-4o",
      modelOverrideSource: "user",
      fallbackNotice: {
        kind: "active",
        selectedModel: "openai/gpt-4o",
        activeModel: "anthropic/claude-opus-4-6",
      },
    });
    const initial = structuredClone(sessionEntry);
    const { result } = await persistModelDirectiveForTest({
      command: "/model @openai:work summarize this",
      provider: "openai",
      model: "gpt-4o",
      profiles: { "openai:work": { type: "api_key", provider: "openai", key: "test-key" } },
      sessionEntry,
    });
    expect(result).toMatchObject({
      kind: "reply",
      reply: { isError: true, text: expect.stringContaining("temporary fallback") },
    });
    expect(sessionEntry).toEqual(initial);
    expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
  });

  it.each([
    ["openai", "gpt-5.4", "auto"],
    ["anthropic", "claude-opus-4-6", undefined],
  ] as const)(
    "requires an explicit model during automatic fallback from %s",
    async (originProvider, originModel, source) => {
      const sessionEntry = createSessionEntry({
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        modelOverrideSource: source,
        modelOverrideFallbackOriginProvider: originProvider,
        modelOverrideFallbackOriginModel: originModel,
        authProfileOverride: "openai:primary",
        authProfileOverrideSource: "auto",
      });
      const initial = { ...sessionEntry };
      const { result } = await persistModelDirectiveForTest({
        command: "/model @openai:work summarize this",
        provider: "openai",
        model: "gpt-4o",
        profiles: { "openai:work": { type: "api_key", provider: "openai", key: "test-key" } },
        sessionEntry,
      });
      expect(result).toMatchObject({
        kind: "reply",
        reply: {
          isError: true,
          text: expect.stringContaining("/model <provider/model>@<profile-id> -s"),
        },
      });
      expect(sessionEntry).toEqual(initial);
      expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["/model @other", "is for openai"],
    ["/model @missing", "not found"],
    ["/model @work -g", "session"],
    ["/model @work --runtime openclaw", "session"],
  ])("rejects %s without changing the chat", async (command, reason) => {
    const sessionEntry = createSessionEntry({ authProfileOverride: "anthropic:current" });
    const initial = { ...sessionEntry };
    const { result } = await persistModelDirectiveForTest({
      command,
      directiveOnly: true,
      profiles: {
        other: { type: "api_key", provider: "openai", key: "test-key" },
        work: { type: "api_key", provider: "anthropic", key: "test-key" },
      },
      sessionEntry,
    });
    expect(result).toMatchObject({
      kind: "reply",
      reply: { isError: true, text: expect.stringContaining(reason) },
    });
    expect(sessionEntry).toEqual(initial);
    expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
  });

  it("keeps @YYYYMMDD as part of the model when the stored numeric profile is for another provider", async () => {
    setAuthProfiles(createDateAuthProfiles("anthropic"));

    const model = `vertex-ai_claude-haiku-4-5@${OPENAI_DATE_PROFILE_ID}`;
    const resolved = await resolveModelSelectionForCommand({
      command: `/model custom/${model} Explain /model options`,
      allowedModelKeys: new Set([`custom/${model}`]),
    });

    expect(resolved.errorText).toBeUndefined();
    expect(resolved.modelSelection).toEqual({
      provider: "custom",
      model,
      isDefault: false,
    });
    expect(resolved.profileOverride).toBeUndefined();
  }, 240_000);

  it("clears runtime overrides when the model directive asks for default runtime", async () => {
    const { sessionEntry } = await persistModelDirectiveForTest({
      command: "/model openai/gpt-4o --runtime default hello",
      allowedModelKeys: ["openai/gpt-4o"],
      sessionEntry: createSessionEntry({ agentRuntimeOverride: "codex" }),
      provider: "openai",
      model: "gpt-4o",
      initialModelLabel: "openai/gpt-4o",
    });

    expect(sessionEntry.agentRuntimeOverride).toBeUndefined();
  });

  const pinnedSession = () =>
    createSessionEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-4-6",
      agentRuntimeOverride: "claude-cli",
      nativeRuntimeConsent: "claude-cli",
    });
  const selectGpt = (runtime: "openclaw" | "codex", sessionEntry: SessionEntry) => {
    const models = { "openai/gpt-4o": { agentRuntime: { id: runtime } } };
    const model = { provider: "openai", id: "gpt-4o", name: "GPT-4o" };
    return persistModelDirectiveForTest({
      command: "/model gpt -s",
      directiveOnly: true,
      aliasIndex: createGptAliasIndex(),
      allowedModelKeys: ["openai/gpt-4o"],
      allowedModelCatalog: [
        { ...model, ...(runtime === "codex" ? { nativeRuntime: runtime } : { reasoning: false }) },
      ],
      cfg: { agents: { defaults: { models } } },
      sessionEntry,
    });
  };
  it("rejects an explicit incompatible runtime without changing the session", async () => {
    const sessionEntry = createSessionEntry({
      providerOverride: "openai",
      modelOverride: "gpt-4o",
      modelOverrideSource: "user",
      agentRuntimeOverride: "codex",
      nativeRuntimeConsent: "codex",
    });
    const initial = { ...sessionEntry };
    const { result } = await persistModelDirectiveForTest({
      command: "/model anthropic/claude-opus-4-6 --runtime codex hello",
      allowedModelKeys: ["anthropic/claude-opus-4-6", "openai/gpt-4o"],
      sessionEntry,
      provider: "openai",
      model: "gpt-4o",
    });
    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining('Runtime "codex" is not supported') },
    });
    expect(sessionEntry).toEqual(initial);
  });

  it("switches a directive-only alias to configured routing and clears incompatible consent", async () => {
    const { result, sessionEntry } = await selectGpt("openclaw", pinnedSession());
    expect(result).toMatchObject({
      kind: "reply",
      reply: { text: expect.stringContaining("Model set to gpt (openai/gpt-4o)") },
    });
    expect(sessionEntry).toMatchObject({ providerOverride: "openai", modelOverride: "gpt-4o" });
    expect(sessionEntry.agentRuntimeOverride).toBeUndefined();
    expect(sessionEntry.nativeRuntimeConsent).toBeUndefined();
    expect(queueMocks.refreshQueuedFollowupSession).toHaveBeenCalledWith(
      expect.objectContaining({
        nextProvider: "openai",
        nextModel: "gpt-4o",
        nextThinking: expect.objectContaining({ agentRuntime: "openclaw" }),
      }),
    );
    expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
  });

  it.each([
    { source: undefined, expectCleared: true },
    { source: "user" as const, expectCleared: false },
  ])(
    "clears inferred same-provider runtime on alias switch while keeping explicit user pins (source=$source)",
    async ({ source, expectCleared }) => {
      const sessionEntry = createSessionEntry({
        providerOverride: "openai",
        modelOverride: "gpt-5.4",
        agentRuntimeOverride: "codex",
        ...(source ? { agentRuntimeOverrideSource: source } : {}),
      });
      await vi.mocked(preparePublishedModelRuntimeChoice).withImplementation(
        async ({ runtimeId }) =>
          runtimeId === "codex"
            ? {
                kind: "unavailable",
                message: 'Runtime "codex" is not available for openai/gpt-4o.',
              }
            : { kind: "ready", runtimeId: runtimeId ?? "openclaw", validate: () => undefined },
        async () => {
          const { result } = await selectGpt("openclaw", sessionEntry);
          if (expectCleared) {
            expect(result).toMatchObject({
              kind: "reply",
              reply: { text: expect.stringContaining("Model set to gpt (openai/gpt-4o)") },
            });
            expect(sessionEntry).toMatchObject({
              providerOverride: "openai",
              modelOverride: "gpt-4o",
            });
            expect(sessionEntry.agentRuntimeOverride).toBeUndefined();
          } else {
            expect(result).toMatchObject({
              kind: "reply",
              reply: {
                text: 'Runtime "codex" is not available for openai/gpt-4o.',
                isError: true,
              },
            });
            expect(sessionEntry).toMatchObject({
              providerOverride: "openai",
              modelOverride: "gpt-5.4",
              agentRuntimeOverride: "codex",
              agentRuntimeOverrideSource: "user",
            });
          }
        },
      );
    },
  );

  it("validates configured native runtime availability after implicitly clearing a pin", async () => {
    const sessionEntry = pinnedSession();
    const initial = { ...sessionEntry };
    await vi.mocked(preparePublishedModelRuntimeChoice).withImplementation(
      async () => ({ kind: "unavailable", message: "Configured native runtime is unavailable." }),
      async () => {
        const { result } = await selectGpt("codex", sessionEntry);
        expect(result).toMatchObject({
          kind: "reply",
          reply: { text: "Configured native runtime is unavailable.", isError: true },
        });
      },
    );
    expect(sessionEntry).toEqual(initial);
    expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
    expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
  });
  it("commits openclaw selection while keeping supported mixed thinking on its turn", async () => {
    setOpenAiRuntimeScopedUltraProvider();
    const sessionEntry = createSessionEntry({ thinkingLevel: "high" });
    const { result } = await persistModelDirectiveForTest({
      command: "/model openai/gpt-5.6-luna --runtime openclaw /think ultra please solve",
      allowedModelKeys: ["openai/gpt-5.6-luna"],
      sessionEntry,
    });

    expect(result).toMatchObject({
      kind: "continue",
      provider: "openai",
      model: "gpt-5.6-luna",
      directives: { thinkLevel: "ultra" },
      directiveAck: { text: expect.stringContaining("Thinking level set to ultra.") },
    });
    expect(sessionEntry).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-5.6-luna",
      modelOverrideSource: "user",
      agentRuntimeOverride: "openclaw",
      thinkingLevel: "high",
    });
  });

  it.each([
    String.raw`"google/\N"`,
    String.raw`"google/\N"@"google:work"`,
    `gpt-4o@${OPENAI_DATE_PROFILE_ID} /model -s`,
    `-s /model gpt-4o@${OPENAI_DATE_PROFILE_ID}`,
  ])("rejects malformed or competing model selections before the task: %s", async (selector) => {
    const sessionEntry = createSessionEntry();
    const initial = { ...sessionEntry };
    const { result } = await persistModelDirectiveForTest({
      command: `/model ${selector} summarize this`,
      profiles: createDateAuthProfiles("openai"),
      allowedModelKeys: ["openai/gpt-4o"],
      sessionEntry,
    });
    expect(result).toMatchObject({ kind: "reply", reply: { isError: true } });
    expect(sessionEntry).toEqual(initial);
    expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
  });

  it("persists providerless numeric auth-profile overrides for mixed-content messages", async () => {
    const { sessionEntry } = await persistModelDirectiveForTest({
      command: `/model gpt-4o@${OPENAI_DATE_PROFILE_ID} hello`,
      profiles: createDateAuthProfiles("openai"),
      allowedModelKeys: ["openai/gpt-4o"],
    });

    expect(sessionEntry.providerOverride).toBe("openai");
    expect(sessionEntry.modelOverride).toBe("gpt-4o");
    expect(sessionEntry.authProfileOverride).toBe(OPENAI_DATE_PROFILE_ID);
  });

  it("ignores invalid mixed-content model directives during persistence", async () => {
    const { sessionEntry } = await persistModelDirectiveForTest({
      command: "/model 99 hello",
      profiles: createDateAuthProfiles("openai"),
      allowedModelKeys: ["openai/gpt-4o"],
      sessionEntry: createSessionEntry({
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        authProfileOverride: OPENAI_DATE_PROFILE_ID,
        authProfileOverrideSource: "user",
      }),
      provider: "openai",
      model: "gpt-4o",
      initialModelLabel: "openai/gpt-4o",
    });

    expect(sessionEntry.providerOverride).toBe("openai");
    expect(sessionEntry.modelOverride).toBe("gpt-4o");
    expect(sessionEntry.authProfileOverride).toBe(OPENAI_DATE_PROFILE_ID);
    expect(sessionEntry.authProfileOverrideSource).toBe("user");
  });
});

describe("handleDirectiveOnly model persist behavior (fixes #1435)", () => {
  const allowedModelKeys = new Set(["anthropic/claude-opus-4-6", "openai/gpt-4o"]);
  const allowedModelCatalog = [
    { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.5" },
    { provider: "openai", id: "gpt-4o", name: "GPT-4o" },
  ];
  const sessionKey = "agent:main:dm:1";

  type HandleParams = Parameters<typeof handleDirectiveOnly>[0];

  function createHandleParams(overrides: Partial<HandleParams>): HandleParams {
    return createDirectiveHandlingParams({
      sessionKey: `agent:${overrides.agentId ?? "main"}:dm:1`,
      elevatedEnabled: false,
      elevatedAllowed: false,
      allowedModelKeys,
      allowedModelCatalog,
      ...overrides,
    });
  }

  function runHandleCommand(command: string, overrides: Partial<HandleParams> = {}) {
    return handleDirectiveOnly(
      createHandleParams({ ...overrides, directives: parseInlineSessionDirectives(command) }),
    );
  }

  registerModelRuntimeDirectiveTests({
    createSessionEntry,
    runHandleCommand,
    refreshQueuedFollowupSession: queueMocks.refreshQueuedFollowupSession,
    persistStickyModelSelection: stickyModelMock.persistBestEffort,
  });

  it("preserves a compatible auth profile for a mixed model directive", async () => {
    const sessionEntry = createSessionEntry({
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "team:prod",
      authProfileOverrideSource: "user",
      authProfileOverrideCompactionCount: 2,
    });

    await runHandleCommand("/model openai/gpt-4o", {
      cfg: {
        ...baseConfig(),
        auth: { profiles: { "team:prod": { provider: "openai", mode: "api_key" } } },
      },
      provider: "openai",
      model: "gpt-5",
      sessionEntry,
    });

    expect(sessionEntry.authProfileOverride).toBe("team:prod");
    expect(sessionEntry.authProfileOverrideSource).toBe("user");
    expect(sessionEntry.authProfileOverrideCompactionCount).toBe(2);
  });

  it("rechecks a newly persisted model lock before committing directive changes", async () => {
    const {
      storePath,
      sessionEntry,
      sessionStore,
      persistedEntry: lockedEntry,
    } = await persistedSession(
      {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-4-6",
        modelOverrideSource: "user",
      },
      { modelSelectionLocked: true },
    );
    const result = await runHandleCommand("/model openai/gpt-4o", {
      sessionEntry,
      sessionStore,
      storePath,
    });

    expect(result?.text).toBe(MODEL_SELECTION_LOCKED_MESSAGE);
    expect(result?.isError).toBe(true);
    expect(sessionEntry).toEqual(lockedEntry);
    expect(sessionStore[sessionKey]).toEqual(lockedEntry);
    expect(loadSessionEntry({ sessionKey, storePath })).toEqual(lockedEntry);
    expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
    expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it.each([
    ["-a", true, false, "require owner authority"],
    ["-a -g", true, true, "only one model scope"],
    ["-a", false, false, undefined],
  ] as const)(
    "handles scoped model flags %s (authorized=%s, owner=%s)",
    async (flags, authorized, owner, error) => {
      const { result, sessionEntry } = await persistModelDirectiveForTest({
        command: `/model openai/gpt-4o ${flags} continue with the request`,
        isAuthorizedSender: authorized,
        canPersistStickyModelSelection: owner,
      });
      expect(result).toMatchObject(
        error
          ? { kind: "reply", reply: { text: expect.stringContaining(error) } }
          : { kind: "continue" },
      );
      expect(sessionEntry.providerOverride).toBeUndefined();
      expect(stickyModelMock.persistBestEffort).not.toHaveBeenCalled();
    },
  );

  it("suppresses model side effects when a concurrent switch wins", async () => {
    const { storePath, sessionEntry, sessionStore } = await persistedSession(
      {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-4-6",
        modelOverrideSource: "user",
      },
      { providerOverride: "openai", modelOverride: "gpt-5.5" },
    );
    const persistenceState: NonNullable<HandleDirectiveParams["persistenceState"]> = {
      outcome: { kind: "pending", provider: "anthropic", model: "claude-opus-4-6" },
    };
    const patchEvents: InternalHookEvent[] = [];
    registerInternalHook("session:patch", async (event) => {
      patchEvents.push(event);
    });

    const result = await runHandleCommand("/model openai/gpt-4o", {
      sessionEntry,
      sessionStore,
      storePath,
      persistenceState,
    });

    expect(result?.text).toContain("Model change was not applied");
    expect(result?.isError).toBe(true);
    expect(persistenceState.outcome).toMatchObject({ kind: "rejected" });
    expect(queueMocks.refreshQueuedFollowupSession).not.toHaveBeenCalled();
    expect(patchEvents).toEqual([]);
    expect(enqueueSystemEvent).not.toHaveBeenCalledWith(
      expect.stringContaining("openai/gpt-4o"),
      expect.anything(),
    );
    expect(sessionStore[sessionKey]).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-5.5",
    });
    expect(sessionStore[sessionKey]?.liveModelSwitchPending).toBeUndefined();
    expect(sessionEntry).toEqual(sessionStore[sessionKey]);
    expect(loadSessionEntry({ sessionKey, storePath })).toEqual(sessionStore[sessionKey]);
  });

  it.each([false, true])(
    "rejects an elevated directive after a concurrent change (rotation=%s)",
    async (rotated) => {
      const initialLevel = rotated ? "full" : "off";
      const { storePath, sessionEntry, sessionStore, persistedEntry } = await persistedSession(
        { elevatedLevel: initialLevel },
        rotated ? { sessionId: "s2" } : { elevatedLevel: "full" },
      );
      const result = await runHandleCommand("/elevated off", {
        sessionEntry,
        sessionStore,
        storePath,
        elevatedEnabled: true,
        elevatedAllowed: true,
        currentElevatedLevel: initialLevel,
      });

      expect(result).toMatchObject({
        text: expect.stringContaining("Session settings were not applied"),
        isError: true,
      });
      if (rotated) {
        expect(result?.text).not.toContain("Elevated mode disabled");
        expect(enqueueSystemEvent).not.toHaveBeenCalledWith(
          expect.stringContaining("Elevated"),
          expect.anything(),
        );
        expect(sessionStore[sessionKey]).toEqual(persistedEntry);
      } else {
        expect(sessionEntry).toMatchObject({ sessionId: "s1", elevatedLevel: "full" });
      }
    },
  );

  it("preserves a concurrent thinking preference while applying an unrelated directive", async () => {
    pluginPolicyMock.thinkingProfiles.set("anthropic", () => ({
      levels: [{ id: "off" }, { id: "low" }, { id: "high" }],
    }));
    const { storePath, sessionEntry, sessionStore } = await persistedSession(
      { thinkingLevel: "xhigh" },
      { thinkingLevel: "low" },
    );
    const result = await runHandleCommand("/fast on", {
      sessionEntry,
      sessionStore,
      storePath,
    });

    expect(result?.isError).not.toBe(true);
    expect(sessionEntry).toMatchObject({ thinkingLevel: "low", fastMode: true });
    expect(loadSessionEntry({ sessionKey, storePath })).toMatchObject({
      thinkingLevel: "low",
      fastMode: true,
    });
  });

  it("retains the last explicit thinking choice across unrelated directives and rollovers", async () => {
    const steps = fc.constantFrom(
      { command: "/think extra-high", pin: "xhigh" },
      { command: "/think medium", pin: "medium" },
      { command: "/think off", pin: "off" },
      { command: "/think default", pin: undefined },
      { command: "/fast on" },
      { command: "/fast default" },
      { command: "rollover" },
    );
    await fc.assert(
      fc.property(fc.array(steps, { minLength: 1, maxLength: 32 }), (actions) => {
        let entry = createSessionEntry();
        let expected: string | undefined;
        for (const action of actions) {
          if (action.command === "rollover") {
            entry = createSessionEntry(resolveReplySessionRolloverState(entry, sessionKey));
          } else {
            applySessionDirectiveFields({
              directives: parseInlineSessionDirectives(action.command),
              sessionEntry: entry,
              allowPrivilegedPersistence: false,
              allowElevatedPersistence: false,
            });
            if ("pin" in action) {
              expected = action.pin;
            }
          }
          expect(entry.thinkingLevel).toBe(expected);
        }
      }),
    );
  });

  it("retains an explicit equal-default choice across a model switch and database reopen until cleared", async () => {
    const stateDir = sessionTempDirs.make();
    const storePath = path.join(stateDir, "openclaw-agent.sqlite");
    const scope = { sessionKey, storePath };
    const catalog = [
      {
        provider: "qwen-token-plan",
        id: "qwen3.8-max",
        name: "Qwen",
        reasoning: true,
        compat: {
          thinkingLevels: ["off", "low", "medium", "xhigh"],
          defaultThinkingLevel: "xhigh",
        },
      },
      {
        provider: "zai",
        id: "glm-5.3",
        name: "GLM",
        reasoning: true,
        compat: { thinkingLevels: ["low", "high", "max"], defaultThinkingLevel: "max" },
      },
    ];
    const params = {
      ...scope,
      defaultProvider: "qwen-token-plan",
      defaultModel: "qwen3.8-max",
      provider: "qwen-token-plan",
      model: "qwen3.8-max",
      allowedModelKeys: new Set(catalog.map(({ provider, id }) => `${provider}/${id}`)),
      allowedModelCatalog: catalog,
      currentThinkLevel: "xhigh",
    } as const;
    const planReopened = async (entry: SessionEntry) => {
      const provider = entry.providerOverride ?? params.defaultProvider;
      const model = entry.modelOverride ?? params.defaultModel;
      const { run } = createTestFollowupRun({
        provider,
        model,
        thinkingCatalog: catalog,
        thinkLevel: undefined,
      });
      const plan = createRunEntryCandidatePlanner({
        cfg: run.config,
        requested: { provider, model },
        agentId: "main",
        sessionKey,
        thinking: buildRunEntryThinking(run, entry.thinkingLevel),
      });
      return plan(provider, model, "openclaw");
    };
    const sessionEntry = createSessionEntry();
    await replaceSessionEntry(scope, sessionEntry);
    const pinned = await runHandleCommand("/think extra-high", { ...params, sessionEntry });
    expect(pinned?.text).toContain("Thinking level set to xhigh.");
    expect(loadSessionEntry(scope)?.thinkingLevel).toBe("xhigh");
    const rejected = await runHandleCommand("/think high", { ...params, sessionEntry });
    expect(rejected?.text).toContain("not supported");
    expect(loadSessionEntry(scope)?.thinkingLevel).toBe("xhigh");

    await runHandleCommand("/model zai/glm-5.3 -s", { ...params, sessionEntry });
    await cleanupSessionStateForTest({ stateDir });
    const reopened = expectDefined(loadSessionEntry(scope), "reopened session");
    expect(reopened).toMatchObject({
      providerOverride: "zai",
      modelOverride: "glm-5.3",
      thinkingLevel: "xhigh",
    });
    expect(resolveReplySessionRolloverState(reopened, sessionKey).thinkingLevel).toBe("xhigh");
    const glm = await planReopened(reopened);
    expect(glm).toMatchObject({
      requestedThinkLevel: "xhigh",
      thinkLevel: "high",
      thinkingExplicit: true,
    });
    const back = await runHandleCommand("/model qwen-token-plan/qwen3.8-max -s", {
      ...params,
      provider: "zai",
      model: "glm-5.3",
      currentThinkLevel: glm.thinkLevel,
      sessionEntry: reopened,
    });
    expect(back?.isError).not.toBe(true);
    await cleanupSessionStateForTest({ stateDir });
    const returned = expectDefined(loadSessionEntry(scope), "returned session");
    expect(returned.providerOverride ?? params.defaultProvider).toBe("qwen-token-plan");
    expect(returned.modelOverride ?? params.defaultModel).toBe("qwen3.8-max");
    expect(returned.thinkingLevel).toBe("xhigh");
    expect(await planReopened(returned)).toMatchObject({
      requestedThinkLevel: "xhigh",
      thinkLevel: "xhigh",
      thinkingExplicit: true,
    });
    const cleared = await runHandleCommand("/think default", { ...params, sessionEntry: returned });
    expect(cleared?.text).toContain("Thinking level reset to default.");
    await cleanupSessionStateForTest({ stateDir });
    const automatic = expectDefined(loadSessionEntry(scope), "reset session");
    expect(automatic.thinkingLevel).toBeUndefined();
    expect(resolveReplySessionRolloverState(automatic, sessionKey).thinkingLevel).toBeUndefined();
    expect(await planReopened(automatic)).toMatchObject({
      thinkLevel: "xhigh",
      thinkingExplicit: false,
    });
  });

  it.each([
    { command: "/think off", initial: "low", expected: "off" },
    { command: "/think default", initial: "high", expected: undefined },
  ] as const)(
    "persists $command without confusing off with default",
    async ({ command, initial, expected }) => {
      const sessionEntry = createSessionEntry({ thinkingLevel: initial });
      const sessionStore = { [sessionKey]: sessionEntry };
      const result = await runHandleCommand(command, { sessionEntry, sessionStore });

      expect(result?.text ?? "").not.toContain("failed");
      if (expected === undefined) {
        expect(result?.text).toContain("Thinking level reset to default.");
      }
      expect(sessionEntry.thinkingLevel).toBe(expected);
      expect(sessionStore[sessionKey]?.thinkingLevel).toBe(expected);
    },
  );

  it.each([
    ["/think off", "off"],
    ["/think default", undefined],
    ["/fast off", "low"],
    ["/fast default", "low"],
    ["/verbose off", "low"],
  ] as const)(
    "rolls back the model and its speed while preserving independent edits after %s",
    async (command, thinking) => {
      const { storePath, sessionEntry, sessionStore } = await persistedSession(
        {
          modelOverride: "pending",
          providerOverride: "anthropic",
          thinkingLevel: "high",
          fastMode: true,
          modelFallback: {
            source: "agent-patch",
            ts: 1,
            prevModel: "working",
            prevProvider: "anthropic",
            prevThinkingLevel: "low",
            prevFastMode: "ultrafast",
          },
        },
        {},
      );
      const scope = { sessionKey, storePath };
      const guard = await createAgentPatchedSessionModelRunGuard({
        ...scope,
        cfg: baseConfig(),
        agentId: "main",
      });
      const result = await runHandleCommand(command, { sessionEntry, sessionStore, storePath });
      expect(result?.isError).not.toBe(true);
      expect(loadSessionEntry(scope)?.modelFallback?.ts).toBe(1);
      await guard.fail(new Error("Model unavailable"), "model_not_found");
      const restored = loadSessionEntry(scope);
      expect(restored?.model).toBe("working");
      expect(restored?.modelFallback).toBeUndefined();
      expect(restored?.thinkingLevel).toBe(thinking);
      expect(restored?.fastMode).toBe("ultrafast");
    },
  );

  it.each([
    ["/model openai/gpt-4o", "gpt-4o"],
    ["/model openai/gpt-4o /think off", "gpt-4o"],
    ["/model @anthropic:work", "anthropic:work"],
  ] as const)(
    "cancels rollback only for an explicit model choice after an agent patch: %s",
    async (body, selection) => {
      setAuthProfiles({
        "anthropic:work": { type: "api_key", provider: "anthropic", key: "test-key" },
      });
      const { sessionEntry, storePath } = await persistedSession(
        {
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-6",
          modelFallback: {
            source: "agent-patch",
            ts: 1,
            prevProvider: "openai",
            prevModel: "gpt-5.4",
            prevAuthProfileOverride: "openai:previous",
            prevAuthProfileOverrideSource: "user",
          },
        },
        {},
      );
      const scope = { sessionKey, storePath };
      const guard = await createAgentPatchedSessionModelRunGuard({
        ...scope,
        cfg: baseConfig(),
        agentId: "main",
      });
      const result = await applyInlineDirectiveOverrides(
        createInlineDirectiveParams({
          ...scope,
          body,
          sessionEntry,
          allowedModels: allowedModelCatalog,
        }),
      );
      expect(result).toMatchObject({
        kind: "reply",
        reply: { text: expect.stringContaining(selection) },
      });
      const accountOnly = selection === "anthropic:work";
      if (accountOnly) {
        expect(loadSessionEntry(scope)).toMatchObject({
          providerOverride: "anthropic",
          modelOverride: "claude-opus-4-6",
          authProfileOverride: selection,
          authProfileOverrideSource: "user",
          modelFallback: { source: "agent-patch", prevModel: "gpt-5.4" },
        });
      }
      await guard.fail(new Error("Model unavailable"), "model_not_found");
      const saved = loadSessionEntry(scope);
      expect(saved).toMatchObject(
        accountOnly
          ? {
              modelProvider: "openai",
              model: "gpt-5.4",
              authProfileOverride: "openai:previous",
              authProfileOverrideSource: "user",
            }
          : { providerOverride: "openai", modelOverride: selection },
      );
      expect(saved?.modelFallback).toBeUndefined();
    },
  );

  it("rejects stale preferences after a concurrent model change", async () => {
    const marker = {
      source: "agent-patch" as const,
      ts: 1,
      prevModel: "working",
      prevProvider: "anthropic",
      prevThinkingLevel: "low",
    };
    const { storePath, sessionEntry, sessionStore, persistedEntry } = await persistedSession(
      {
        modelOverride: "pending",
        providerOverride: "anthropic",
        thinkingLevel: "high",
        modelFallback: marker,
      },
      { modelOverride: "newer", modelFallback: { ...marker, ts: 2 } },
    );
    const result = await runHandleCommand("/think off", { sessionEntry, sessionStore, storePath });
    expect(result?.isError).toBe(true);
    expect(loadSessionEntry({ sessionKey, storePath })).toEqual(persistedEntry);
  });

  it.each(["persistent", "persist"])("sets /think %s on fallback", async (level) => {
    const sessionEntry = createSessionEntry({
      fallbackNotice: {
        kind: "active",
        selectedModel: "anthropic/claude-opus-4-6",
        activeModel: "openai/gpt-6.3-astra",
      },
    });
    const params: Partial<HandleDirectiveParams> = {
      sessionEntry,
      resolveThinkingCatalog: async () => [
        {
          provider: "openai",
          id: "gpt-6.3-astra",
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          name: "Astra",
          reasoning: true,
          compat: {
            thinkingLevels: ["medium", "persistent"],
            supportedReasoningEfforts: ["medium", "persistent"],
          },
        },
      ],
    };
    await runHandleCommand(`/think ${level}`, params);
    expect(sessionEntry.thinkingLevel).toBe("persistent");
    const reply = await runHandleCommand("/think", { ...params, currentThinkLevel: "persistent" });
    expect(reply?.text).toContain("Current thinking level: persistent.");
    expect(reply?.text).toMatch(/Options: .*persistent/);
  });

  it("uses the same provider answer for /think and the offered labels", async () => {
    const policy = vi
      .fn<() => ProviderThinkingProfile>()
      .mockReturnValueOnce({ levels: [{ id: "low", label: "Economy" }], defaultLevel: "low" })
      .mockReturnValue({ levels: [{ id: "high", label: "Deep" }], defaultLevel: "high" });
    pluginPolicyMock.thinkingProfiles.set("anthropic", policy);
    const result = await runHandleCommand("/think", {
      currentThinkLevel: "high",
      sessionEntry: createSessionEntry({ thinkingLevel: "high" }),
    });
    expect(result?.text).toContain("Current thinking level: low.");
    expect(result?.text).toContain("Options: default, Economy");
    expect(policy).toHaveBeenCalledOnce();
  });

  it("reports the effective thinking level for the pinned runtime", async () => {
    setOpenAiRuntimeScopedUltraProvider();
    const sessionEntry = createSessionEntry({
      thinkingLevel: "ultra",
      agentRuntimeOverride: "codex",
    });

    const result = await runHandleCommand("/think", {
      provider: "openai",
      model: "gpt-5.6-luna",
      currentThinkLevel: "ultra",
      sessionEntry,
    });

    expect(result?.text).toContain("Current thinking level: ultra.");
    expect(result?.text).toContain("Options: default, off, low, medium, high, max, ultra.");
  });

  it("rejects thinking levels forbidden by the concrete runtime policy", async () => {
    pluginPolicyMock.thinkingProfiles.set("anthropic", () => ({
      levels: [{ id: "minimal" }, { id: "medium" }, { id: "adaptive" }],
      defaultLevel: "adaptive",
      preserveWhenCatalogReasoningFalse: true,
    }));
    pluginPolicyMock.thinkingProfiles.set("claude-cli", () => ({
      levels: [{ id: "off" }],
      defaultLevel: "off",
    }));
    const sessionEntry = createSessionEntry();
    const catalogEntry = {
      provider: "anthropic",
      id: "claude-mythos-5",
      name: "Claude Mythos 5",
      reasoning: false,
      thinkingPolicyProvider: "claude-cli",
    };

    const result = await runHandleCommand("/think medium", {
      provider: "anthropic",
      model: "claude-mythos-5",
      allowedModelKeys: new Set(["anthropic/claude-mythos-5"]),
      allowedModelCatalog: [catalogEntry],
      thinkingCatalog: [catalogEntry],
      sessionEntry,
    });

    expect(result?.text).toContain('Thinking level "medium" is not supported');
    expect(sessionEntry.thinkingLevel).toBeUndefined();
  });

  it("persists verbose on and off directives", async () => {
    const sessionEntry = createSessionEntry();
    for (const [mode, text] of [
      ["on", /^⚙️ Verbose logging enabled\./],
      ["off", /Verbose logging disabled\./],
    ] as const) {
      const reply = await runHandleCommand(`/verbose ${mode}`, { sessionEntry });
      expect(reply?.text).toMatch(text);
      expect(sessionEntry.verboseLevel).toBe(mode);
    }
  });

  it("persists and reports fast-mode directives", async () => {
    const sessionEntry = createSessionEntry();

    for (const [command, text, mode] of [
      ["/fast on", "Fast mode enabled", true],
      ["/fast", "Current fast mode: on", true],
      ["/fast ultrafast", "Ultrafast mode enabled.", "ultrafast"],
      ["/fast off", "Fast mode disabled", false],
      ["/fast default", "Fast mode reset to default", undefined],
    ] as const) {
      const reply = await runHandleCommand(command, {
        sessionEntry,
        currentFastMode: sessionEntry.fastMode,
      });
      expect(reply?.text).toContain(text);
      expect(sessionEntry.fastMode).toBe(mode);
    }
    expect(enqueueSystemEvent).toHaveBeenCalledWith(
      "Ultrafast mode enabled.",
      expect.objectContaining({ contextKey: "fast:ultrafast" }),
    );
  });

  it("persists and reports elevated-mode directives when allowed", async () => {
    const sessionEntry = createSessionEntry();
    for (const [command, text, level] of [
      ["/elevated on", "Elevated mode set to ask", "on"],
      ["/elevated", "Current elevated level: on", "on"],
      ["/elevated off", "Elevated mode disabled", "off"],
    ] as const) {
      const reply = await runHandleCommand(command, {
        elevatedAllowed: true,
        elevatedEnabled: true,
        sessionEntry,
        currentElevatedLevel: sessionEntry.elevatedLevel as ElevatedLevel | undefined,
      });
      expect(reply?.text).toContain(text);
      expect(sessionEntry.elevatedLevel).toBe(level);
    }
  });

  it.each([
    {
      command: EXEC_DEFAULTS_DIRECTIVE,
      acknowledgement: "Exec policy for this run only (security=allowlist, ask=always).",
      fields: ["execHost", "execNode"],
    },
    {
      command: VERBOSE_DEFAULT_DIRECTIVE,
      acknowledgement: "Verbose logging set for the current reply only.",
      fields: ["verboseLevel"],
    },
  ] as const)(
    "blocks internal operator.write persistence for $command",
    async ({ command, acknowledgement, fields }) => {
      const sessionEntry = createSessionEntry();
      const result = await runHandleCommand(command, {
        sessionEntry,
        surface: "webchat",
        gatewayClientScopes: ["operator.write"],
      });

      expect(result?.text).toContain(acknowledgement);
      expect(result?.text).toContain("operator.admin");
      for (const field of fields) {
        expect(sessionEntry[field]).toBeUndefined();
      }
    },
  );

  it("acknowledges run-only exec policy and persists admin-authorized placement", async () => {
    const sessionEntry = createSessionEntry();
    const initialEntry = { ...sessionEntry };
    const result = await runHandleCommand(EXEC_DEFAULTS_DIRECTIVE, {
      sessionEntry,
      surface: "webchat",
      gatewayClientScopes: ["operator.admin"],
    });

    expect(result?.text).toContain(
      "Exec policy for this run only (security=allowlist, ask=always).",
    );
    expect(result?.text).toContain("Exec defaults set (host=node, node=worker-1).");
    expect(sessionEntry).toEqual({
      ...initialEntry,
      execHost: "node",
      execNode: "worker-1",
      updatedAt: expect.any(Number),
    });
  });
});

describe("canonical session directive persistence policy", () => {
  it("checks an explicit same-value model selection against persisted state", async () => {
    const { storePath, sessionEntry, sessionStore, sessionKey } = await persistedSession(
      { providerOverride: "openai", modelOverride: "gpt-4o", modelOverrideSource: "user" },
      { modelOverride: "gpt-5.5" },
      "agent:main:dm:same-model",
    );
    const directives = parseInlineSessionDirectives("hello /model openai/gpt-4o");

    const result = await handleDirectiveOnly(
      createDirectiveHandlingParams({
        directives,
        sessionEntry,
        sessionStore,
        sessionKey,
        storePath,
        allowedModelKeys: new Set(["openai/gpt-4o"]),
        allowedModelCatalog: [{ provider: "openai", id: "gpt-4o", name: "GPT-4o" }],
        provider: "openai",
        model: "gpt-4o",
        initialModelLabel: "openai/gpt-4o",
      }),
    );

    expect(result?.text).toContain("Model change was not applied");
    expect(result?.isError).toBe(true);
    expect(sessionEntry).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-5.5",
    });
  });

  it.each([
    {
      name: "unauthorized with empty scopes",
      policy: { gatewayClientScopes: [] },
      persisted: false,
    },
    {
      name: "authorized with webchat surface metadata",
      policy: {
        surface: "webchat",
        gatewayClientScopes: ["operator.write"],
        commandAuthorized: true,
      },
      persisted: true,
    },
  ])("applies external provider authority for $name", async ({ policy, persisted }) => {
    const sessionEntry = await persistInternalOperatorWriteDirective(
      EXEC_DEFAULTS_DIRECTIVE,
      externalChannelPolicy(policy),
    );

    expectExecDefaults(sessionEntry, persisted);
  });

  it("keeps internal provider authoritative over authorized external surface metadata", async () => {
    const sessionEntry = await persistInternalOperatorWriteDirective(VERBOSE_DEFAULT_DIRECTIVE, {
      messageProvider: "webchat",
      surface: "telegram",
      gatewayClientScopes: ["operator.write"],
      commandAuthorized: true,
    });

    expect(sessionEntry.verboseLevel).toBeUndefined();
  });
});
