import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClaudeCliBackends,
  testing as cliBackendsTesting,
} from "../../agents/cli-backends.test-support.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { recordingDestinationRevision, recordingMatchesAttempt } from "../../agents/model-input.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import { enqueueFollowupRun } from "../../auto-reply/reply/queue/enqueue.js";
import { clearFollowupQueue } from "../../auto-reply/reply/queue/state.js";
import { resolveReplySessionRolloverState } from "../../auto-reply/reply/session-rollover-state.js";
import { setRuntimeConfigSnapshot } from "../../config/io.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveResetPreservedSelection } from "../../config/sessions/reset-preserved-selection.js";
import type { AgentEntryConfig } from "../../config/types.agents.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { readUnsentRecording } from "../../sessions/user-turn-transcript-admission.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createTestUserTurnTranscriptTarget } from "../../sessions/user-turn-transcript.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import * as userModelAccounts from "../../state/user-model-accounts.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import type { GatewayClient, GatewayRequestContext, RespondFn } from "./types.js";

const pluginMetadata = vi.hoisted(() => ({
  snapshot: undefined as PluginMetadataSnapshot | undefined,
}));

vi.mock("../../plugins/current-plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/current-plugin-metadata-snapshot.js")>()),
  getCurrentPluginMetadataSnapshot: () => pluginMetadata.snapshot,
}));

vi.mock("../../plugins/plugin-metadata-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/plugin-metadata-snapshot.js")>()),
  loadPluginMetadataSnapshot: () => pluginMetadata.snapshot,
  resolvePluginMetadataSnapshot: () => pluginMetadata.snapshot,
}));

vi.mock("../../plugins/provider-thinking.js", () => ({
  resolveEffectiveThinkingProfile: () => undefined,
}));

const runtimeChoice = vi.hoisted(() => ({
  prepare:
    vi.fn<
      typeof import("../../agents/model-runtime-choice.js").preparePublishedModelRuntimeChoice
    >(),
}));
vi.mock("../../agents/model-runtime-choice.js", () => ({
  preparePublishedModelRuntimeChoice: runtimeChoice.prepare,
}));

const effects = vi.hoisted(() => ({
  mutateConfigFileWithRetry: vi.fn(),
}));

vi.mock("../../config/config.js", async () => {
  const actual =
    await vi.importActual<typeof import("../../config/config.js")>("../../config/config.js");
  return { ...actual, mutateConfigFileWithRetry: effects.mutateConfigFileWithRetry };
});

import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { registerGatewayModelCatalogPrivateAccess } from "../server-model-catalog-auth.js";
import { createGatewaySession } from "../session-create-service.js";
import { TerminalSessionManager } from "../terminal/session-manager.js";
import { flushPendingSessionsChangedEvents } from "./session-change-event.js";
import {
  createSessionMutationCatalog,
  registerSessionNativeRuntimeConsentTests,
  sessionMutationFixture,
  startSessionMutationRequest,
} from "./sessions-mutations.native-consent.test-support.js";
import { registerSessionOperatorPreparationTests } from "./sessions-mutations.operator-preparation.test-support.js";
import { createSessionMutationTestClient } from "./sessions-mutations.owner.test-support.js";

const defaultAgents: Record<string, AgentEntryConfig> = {
  main: {},
  work: { model: "anthropic/claude-sonnet-4-6" },
};

const defaultConfig = {
  agents: {
    defaults: { model: "anthropic/claude-opus-4-6" },
    entries: defaultAgents,
  },
} satisfies OpenClawConfig;

let cfg: OpenClawConfig;
let persistedConfig: OpenClawConfig | undefined;
let openClawTestState: OpenClawTestState;
let accountOwnerId: string;
let otherPersonId: string;
let personalAuthProfileId: string;
let profileCatalog: Awaited<ReturnType<typeof prepareUserProfileCatalog>> | undefined;

const modelCatalog: ModelCatalogEntry[] = [
  { provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus" },
  { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet" },
  { provider: "openai", id: "gpt-5.6-sol", name: "GPT" },
];
type TestClient = GatewayClient & { connId: string; invalidated: boolean };
const readSession = (key: string) => sessionMutationFixture(key).read();
const seedSession = (key: string, entry: Partial<SessionEntry> = {}, agentId = "main") =>
  sessionMutationFixture(key, agentId).seed(entry);
const selectedModel = { providerOverride: "openai", modelOverride: "gpt-5.6-sol" };
const runtimeSelection = { model: "openai/gpt-5.6-sol", agentRuntime: "codex" };
const personalPin = () => ({
  ...selectedModel,
  authProfileOverride: personalAuthProfileId,
  authProfileOverrideSource: "user" as const,
});

function catalogSnapshot(entries = modelCatalog) {
  return createSessionMutationCatalog(cfg, openClawTestState, entries);
}

function context(clients = new Set<TestClient>()) {
  return {
    ...createDirectChatContext({ getRuntimeConfig: () => cfg }),
    loadGatewayModelCatalogSnapshot: vi.fn<
      GatewayRequestContext["loadGatewayModelCatalogSnapshot"]
    >(async () => catalogSnapshot()),
    broadcastToConnIds: vi.fn<GatewayRequestContext["broadcastToConnIds"]>(),
    getClientConnIds: (filter?: (client: GatewayClient) => boolean) =>
      new Set(
        [...clients]
          .filter((candidate) => !candidate.invalidated && (!filter || filter(candidate)))
          .map((candidate) => candidate.connId),
      ),
  } satisfies GatewayRequestContext;
}

function client(scopes: string[]): TestClient {
  const base = createSessionMutationTestClient();
  base.connect.scopes = scopes;
  return { ...base, connId: "sticky-model-connection", invalidated: false };
}

function personClient(profileId: string, scopes = ["operator.write"]): TestClient {
  return {
    ...client(scopes),
    authenticatedUserProfile: {
      profileId,
      displayName: "Test Person",
      hasAvatar: false,
      updatedAt: 1,
    },
  };
}

async function patchSession(
  params: Record<string, unknown>,
  scopes = ["operator.admin"],
  requestContext: GatewayRequestContext = context(),
  requestClient: GatewayClient = client(scopes),
) {
  const { responses, running } = startSessionMutationRequest("sessions.patch", params, {
    client: requestClient,
    context: requestContext,
  });
  await running;
  expect(responses).toHaveLength(1);
  return responses[0]!;
}

async function personalSession(
  key: string,
  entry: Partial<SessionEntry> = {},
  caller = personClient(accountOwnerId),
) {
  const { seed, read } = sessionMutationFixture(key);
  await seed(entry);
  const before = read();
  const connections = new Set([caller]);
  const requestContext = context(connections);
  const patch = (params: Record<string, unknown> = {}) =>
    patchSession(
      { key, model: `openai/gpt-5.6-sol@${personalAuthProfileId}`, ...params },
      caller.connect.scopes,
      requestContext,
      caller,
    );
  const expectUnchanged = (response: Parameters<RespondFn>) => {
    expect([response[0], response[2]]).toMatchObject([false, { code: "FORBIDDEN" }]);
    expect(read()).toEqual(before);
  };
  return { before, caller, connections, requestContext, patch, expectUnchanged };
}

function createSession(
  options: Omit<
    Parameters<typeof createGatewaySession>[0],
    "cfg" | "commandSource" | "operatorRoleActor"
  >,
) {
  return createGatewaySession({
    cfg,
    commandSource: "test",
    operatorRoleActor: { kind: "system" },
    ...options,
  });
}

function runtimeOptions(key: string) {
  return {
    key,
    ...runtimeSelection,
    loadGatewayModelCatalogSnapshot: async () => catalogSnapshot(),
  };
}

function queueRuntimeSelection(
  sessionKey: string,
  recording?: Pick<
    Parameters<typeof enqueueFollowupRun>[1],
    "media" | "userTurnTranscriptRecorder"
  >,
) {
  const queued = {
    agentId: "main",
    agentDir: "/tmp/agent",
    sessionId: sessionKey,
    sessionKey,
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp/workspace",
    config: cfg,
    provider: "anthropic",
    model: "claude-opus-4-6",
    timeoutMs: 30_000,
    blockReplyBreak: "message_end" as const,
  };
  enqueueFollowupRun(
    sessionKey,
    { prompt: "Queued work", enqueuedAt: 1, run: queued, ...recording },
    { mode: "followup" },
    "none",
    undefined,
    false,
  );
  return queued;
}

beforeAll(async () => {
  openClawTestState = await createOpenClawTestState({ scenario: "minimal" });
  accountOwnerId = ensureProfileForEmail("personal-owner@example.test").id;
  otherPersonId = ensureProfileForEmail("other-person@example.test").id;
  personalAuthProfileId = userModelAccounts.connectUserModelAccount({
    ownerProfileId: accountOwnerId,
    credential: {
      type: "oauth",
      provider: "openai",
      access: "synthetic-personal-access",
      refresh: "synthetic-personal-refresh",
      expires: Date.now() + 60_000,
    },
    assertCurrent: () => {},
  }).authProfileId;
  profileCatalog = await prepareUserProfileCatalog();
});

afterEach(() => {
  cliBackendsTesting.resetDepsForTest();
  vi.restoreAllMocks();
});

beforeEach(() => {
  cfg = structuredClone(defaultConfig);
  setRuntimeConfigSnapshot(cfg);
  pluginMetadata.snapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      { id: "codex", activation: { onAgentHarnesses: ["codex"] } },
      { id: "native-fixture", activation: { onAgentHarnesses: ["claude-cli"] } },
    ],
  });
  runtimeChoice.prepare.mockReset().mockImplementation(async (input) => ({
    kind: "ready",
    runtimeId: input.runtimeId ?? "openclaw",
    validate: () => undefined,
  }));
  persistedConfig = undefined;
  effects.mutateConfigFileWithRetry
    .mockReset()
    .mockImplementation(
      async (params: { mutate: (draft: OpenClawConfig, context: unknown) => unknown }) => {
        const draft = structuredClone(cfg);
        const result = await params.mutate(draft, {});
        persistedConfig = draft;
        return { nextConfig: draft, result };
      },
    );
});

afterAll(async () => {
  profileCatalog?.release();
  closeOpenClawAgentDatabasesForTest();
  await openClawTestState.cleanup();
});

registerSessionNativeRuntimeConsentTests({
  getConfig: () => cfg,
  catalogSnapshot,
  client,
  context,
  patchSession,
  prepareRuntime: runtimeChoice.prepare,
  configMutationRequested: () => effects.mutateConfigFileWithRetry.mock.calls.length > 0,
  queueRuntimeSelection,
});

registerSessionOperatorPreparationTests({ context, profileId: () => accountOwnerId, personClient });

it("changes the session model without authorizing an agent to redirect a queued recording", async () => {
  const key = "agent:main:queued-recording";
  await seedSession(key, { sessionId: key });
  const model = makeProviderModelFixture<"openai-responses">({
    provider: "anthropic",
    id: "claude-opus-4-6",
    api: "openai-responses",
    baseUrl: "https://voice.example.test/v1",
  });
  const recordingRevision = recordingDestinationRevision({
    agentId: "main",
    runtime: "openclaw",
    provider: model.provider,
    model: model.id,
    api: model.api,
    baseUrl: model.baseUrl,
  });
  const media = [{ url: "media://inbound/clip.wav", nativeAudio: true as const }];
  const recorder = createUserTurnTranscriptRecorder({
    target: createTestUserTurnTranscriptTarget(),
    message: {
      role: "user",
      content: "listen",
      timestamp: 1,
      __openclaw: { media, chatSendRuntime: { recordingRevision } },
    },
  });
  const queued = queueRuntimeSelection(key, { media, userTurnTranscriptRecorder: recorder });
  const scopes = ["operator.admin"];
  const caller = client(scopes);
  caller.internal = { ...caller.internal, syntheticClient: true };
  try {
    const response = await patchSession(
      { key, model: "anthropic/claude-sonnet-4-6" },
      scopes,
      context(),
      caller,
    );
    expect(response[0]).toBe(true);
    expect(queued.model).toBe("claude-sonnet-4-6");
    const recording = readUnsentRecording(recorder);
    if (!recording) {
      throw new Error("Expected the pending recording");
    }
    expect(
      await recordingMatchesAttempt(
        recording,
        { provider: model.provider, modelId: model.id, model },
        "main",
      ),
    ).toBe(true);
  } finally {
    clearFollowupQueue(key, "reset");
  }
});

describe("sessions.patch sticky model persistence", () => {
  it("uses prepared provider facts for a colliding profile and retains it on a literal switch", async () => {
    const ctx = context();
    const key = "agent:main:prepared-pin";
    const id = selectedModel.modelOverride;
    const loadDeferred = vi.fn(async () => ({
      ...catalogSnapshot([
        ...modelCatalog,
        ...["work", "test"].map((suffix) => ({
          provider: "openai",
          id: `${id}@${suffix}`,
          name: suffix,
        })),
      ]),
      observationConfig: cfg,
      isCurrent: () => true,
      authModes: {},
      authMaterializations: [],
      metadataSnapshot: pluginMetadata.snapshot!,
      authStore: {
        version: 1,
        profiles: { work: { type: "api_key" as const, provider: "openai", key: "fixture" } },
      },
    }));
    registerGatewayModelCatalogPrivateAccess(ctx.loadGatewayModelCatalogSnapshot, {
      loadDeferred,
      readPrepared: async () => undefined,
    });
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    const load = loadDeferred.getMockImplementation()!;
    loadDeferred.mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      return load();
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const pending = patchSession({ key, model: `openai/${id}@test` }, ["operator.admin"], ctx);
      await Promise.race([entered.promise, pending]);
      await vi.advanceTimersByTimeAsync(20_000);
      resume.resolve();
      expect((await pending)[2]).toMatchObject({ code: "UNAVAILABLE", retryable: true });
      expect(readSession(key)).toBeUndefined();
    } finally {
      resume.resolve();
      vi.useRealTimers();
    }
    for (const suffix of ["work", "test"]) {
      const response = await patchSession(
        { key, model: `openai/${id}@${suffix}` },
        ["operator.admin"],
        ctx,
      );
      expect(response[0], response[2]?.message).toBe(true);
      expect(readSession(key)).toMatchObject({
        ...selectedModel,
        modelOverride: suffix === "work" ? id : `${id}@test`,
        authProfileOverride: "work",
      });
    }
    expect(loadDeferred).toHaveBeenCalledTimes(3);
  });

  it.each(["agent", "global", "session"] as const)(
    "refuses a literal blocked by %s policy before writing or draining",
    async (scope) => {
      cfg.agents!.defaults!.modelSelectionScope = scope;
      const key = `agent:main:dm:literal-${scope}`;
      const sessionId = `literal-${scope}`;
      cfg.agents!.entries = { main: {} };
      await seedSession(key, {
        sessionId,
        ...(scope !== "session"
          ? {
              ...selectedModel,
              agentRuntimeOverride: "codex",
              nativeRuntimeConsent: "codex" as const,
              permissionMode: "full" as const,
              sandboxMode: "off" as const,
            }
          : {}),
        createdActor: { type: "human", id: accountOwnerId, source: "profile" },
      });
      const before = readSession(key);
      const restricted = scope === "session";
      if (!restricted) {
        expect(before?.nativeRuntimeConsent).toBe("codex");
      }
      const caller = restricted ? personClient(accountOwnerId) : client(["operator.admin"]);
      if (restricted) {
        cfg.gateway = {
          roles: {
            default: "writer",
            definitions: {
              writer: {
                agents: "*",
                scopes: ["operator.write"],
                sessions: { others: "none" },
                modelPolicy: { allow: ["openai/gpt-5.6-sol"] },
              },
            },
          },
        };
      }
      const ctx = context(new Set([caller]));
      const id = "gpt-5.6-sol@test";
      ctx.loadGatewayModelCatalogSnapshot.mockImplementation(async () =>
        catalogSnapshot([...modelCatalog, { provider: "openai", id, name: "Test" }]),
      );
      const terminalSessions = new TerminalSessionManager({ emit: vi.fn() });
      const drain = vi.spyOn(terminalSessions, "beginAgentSessionDrain");
      ctx.terminalSessions = terminalSessions;
      ctx.dedupe = new Map();
      const response = await patchSession(
        {
          key,
          model: `openai/${id}`,
          agentRuntime: "openclaw",
          ...(scope !== "global" ? { archived: true, expectedSessionId: sessionId } : {}),
        },
        caller.connect.scopes,
        ctx,
        caller,
      );
      expect(response[2]?.message).toContain(
        restricted ? "operator role cannot use this model" : "modelSelectionScope",
      );
      expect(drain).not.toHaveBeenCalled();
      expect(readSession(key)).toEqual(before);
      expect(effects.mutateConfigFileWithRetry).not.toHaveBeenCalled();
    },
  );

  it.each(["agent", "global"] as const)(
    "keeps sandbox recovery local with %s defaults",
    async (scope) => {
      cfg.agents!.defaults!.modelSelectionScope = scope;
      const sessionKey = `agent:main:dm:native-policy-recovery-${scope}`;
      const sessionId = `native-policy-recovery-${scope}`;
      await seedSession(sessionKey, { sessionId });
      expect(
        (
          await patchSession({
            key: sessionKey,
            model: "openai/gpt-5.6-sol",
            sandboxMode: "off",
            permissionMode: "full",
            expectedSessionId: sessionId,
            expectedSandboxMode: null,
          })
        )[0],
      ).toBe(true);
      expect(readSession(sessionKey)).toMatchObject({
        modelOverride: "gpt-5.6-sol",
        sandboxMode: "off",
        permissionMode: "full",
      });
      expect(effects.mutateConfigFileWithRetry).not.toHaveBeenCalled();
      expect(persistedConfig).toBeUndefined();
    },
  );
  it.each([
    { scope: "agent", agentId: "main", model: "anthropic/claude-opus-4-6" },
    { scope: "global", agentId: "work", model: "anthropic/claude-sonnet-4-6" },
  ] as const)(
    "honors configured $scope scope when selecting the current effective model",
    async ({ scope, agentId, model }) => {
      cfg.agents!.defaults!.modelSelectionScope = scope;
      const sessionKey = `agent:${agentId}:dm:scope-current-${scope}`;
      await seedSession(sessionKey, { sessionId: `session-scope-current-${scope}` }, agentId);

      expect((await patchSession({ key: sessionKey, model }))[0]).toBe(true);
      const entry = sessionMutationFixture(sessionKey, agentId).read();
      expect(entry?.modelOverrideSource).toBe("default");
      expect(entry?.providerOverride).toBeUndefined();
      expect(entry?.modelOverride).toBeUndefined();
      expect(entry?.modelOverrideRouteResolution).toBeUndefined();
      await vi.waitFor(() => expect(persistedConfig).toBeDefined());
      expect(persistedConfig?.agents?.defaults?.model).toBe(
        scope === "global" ? model : defaultConfig.agents.defaults.model,
      );
      const expectedAgents = structuredClone(defaultConfig.agents.entries);
      if (scope === "agent") {
        expectedAgents[agentId]!.model = model;
      }
      expect(persistedConfig?.agents?.entries).toEqual(expectedAgents);
    },
  );

  it.each(["model", "agentRuntime"] as const)(
    "clears the %s pin and invalidates the catalog without changing other pins",
    async (field) => {
      const sessionKey =
        field === "model" ? "agent:main:dm:no-sticky-cleared" : "agent:main:runtime-clear";
      await seedSession(sessionKey, {
        ...selectedModel,
        ...(field === "model"
          ? {
              sessionId: "session-cleared",
              modelOverrideSource: "user",
              modelOverrideRouteResolution: "resolved",
            }
          : {
              agentRuntimeOverride: "openclaw",
              authProfileOverrideSource: "user-link",
              contextTokens: 1000,
              authProfileOverride: personalAuthProfileId,
            }),
      });
      const requestContext = {
        ...context(),
        getSessionEventSubscriberConnIds: () => new Set(["reader"]),
      };
      const response = await patchSession(
        { key: sessionKey, [field]: null },
        ["operator.admin"],
        requestContext,
      );
      await flushPendingSessionsChangedEvents(requestContext);
      expect(response[0]).toBe(true);
      if (field === "model") {
        expect(effects.mutateConfigFileWithRetry).not.toHaveBeenCalled();
      } else {
        const stored = readSession(sessionKey);
        expect(stored).toMatchObject({
          modelOverride: "gpt-5.6-sol",
          authProfileOverride: personalAuthProfileId,
          liveModelSwitchPending: true,
        });
        expect(stored).not.toHaveProperty("agentRuntimeOverride");
        expect(stored).not.toHaveProperty("contextTokens");
        expect(runtimeChoice.prepare).not.toHaveBeenCalled();
      }
      expect(requestContext.broadcastToConnIds.mock.calls.at(-1)?.[1]).toMatchObject({
        sessionKey,
        reason: "patch",
        catalogChanged: true,
      });
    },
  );
});

describe("sessions.patch personal model-account ownership", () => {
  it("lets the connected human select a saved personal account for this session", async () => {
    const sessionKey = "agent:main:dm:personal-selection-owner";
    const { patch } = await personalSession(sessionKey, { sessionId: "personal-selection-owner" });
    expect((await patch())[0]).toBe(true);
    expect(readSession(sessionKey)).toMatchObject(personalPin());
    expect(effects.mutateConfigFileWithRetry).not.toHaveBeenCalled();
  });

  it.each(["foreign admin", "unidentified admin", "agent"] as const)(
    "denies a new personal selection from a %s before catalog or credential access",
    async (kind) => {
      const sessionKey = `agent:main:dm:personal-selection-denied-${kind.replaceAll(" ", "-")}`;
      const caller =
        kind === "foreign admin"
          ? personClient(otherPersonId, ["operator.admin"])
          : kind === "unidentified admin"
            ? client(["operator.admin"])
            : personClient(accountOwnerId, ["operator.admin"]);
      const { expectUnchanged, requestContext, patch } = await personalSession(
        sessionKey,
        { label: "Original" },
        caller,
      );
      if (kind === "agent") {
        caller.internal = {
          syntheticClient: true,
          agentToolCaller: { agentId: "main", sessionKey },
        };
      }
      const readCredential = vi.spyOn(userModelAccounts, "readUserModelAuthProfile");
      expectUnchanged(await patch({ label: "Must not commit" }));
      expect(requestContext.loadGatewayModelCatalogSnapshot).not.toHaveBeenCalled();
      expect(readCredential).not.toHaveBeenCalled();
      expect(effects.mutateConfigFileWithRetry).not.toHaveBeenCalled();
    },
  );

  it.each(["invalidated", "disconnected", "role revoked"] as const)(
    "rejects a personal selection %s while the model catalog is loading",
    async (loss) => {
      const sessionKey = `agent:main:dm:personal-selection-lost-${loss.replaceAll(" ", "-")}`;
      const { expectUnchanged, caller, connections, requestContext, patch } = await personalSession(
        sessionKey,
        { label: "Before catalog" },
      );
      const writer: GatewayOperatorRoleDefinition = {
        agents: "*",
        scopes: ["operator.write"],
        sessions: { others: "none" },
      };
      cfg.gateway = { roles: { default: "writer", definitions: { writer } } };
      const catalog = createDeferredCore<ReturnType<typeof catalogSnapshot>>();
      const catalogEntered = createTestCheckpoint();
      requestContext.loadGatewayModelCatalogSnapshot.mockImplementationOnce(() => {
        catalogEntered.resolve();
        return catalog.promise;
      });
      const readCredential = vi.spyOn(userModelAccounts, "readUserModelAuthProfile");
      const pending = patch({ label: "Must not commit" });
      try {
        await catalogEntered.waitBefore(
          pending,
          `Personal ${loss} patch settled before loading the catalog`,
        );
        expect(requestContext.loadGatewayModelCatalogSnapshot).toHaveBeenCalledOnce();
        if (loss === "invalidated") {
          caller.invalidated = true;
        } else if (loss === "disconnected") {
          connections.delete(caller);
        } else {
          writer.scopes = ["operator.read"];
        }
      } finally {
        catalog.resolve(catalogSnapshot());
      }
      expectUnchanged(await pending);
      expect(readCredential).not.toHaveBeenCalled();
      expect(effects.mutateConfigFileWithRetry).not.toHaveBeenCalled();
    },
  );

  it("reports lost personal authority during archive drain as forbidden", async () => {
    const sessionKey = "agent:main:dm:personal-selection-archive-drain";
    const { before, expectUnchanged, caller, connections, requestContext, patch } =
      await personalSession(sessionKey, { sessionId: "personal-selection-archive-drain" });
    const release = vi.fn();
    const terminalSessions = new TerminalSessionManager({ emit: vi.fn() });
    vi.spyOn(terminalSessions, "beginAgentSessionDrain").mockImplementation(() => {
      connections.delete(caller);
      return { drained: Promise.resolve(), hasWork: () => false, release };
    });
    requestContext.terminalSessions = terminalSessions;
    requestContext.dedupe = new Map();
    expectUnchanged(
      await patch({
        archived: true,
        expectedSessionId: before!.sessionId,
      }),
    );
    expect(release).toHaveBeenCalledOnce();
  });

  it("retains an existing personal pin when an agent patches unrelated session metadata", async () => {
    const sessionKey = "agent:main:dm:personal-selection-inherited";
    await seedSession(sessionKey, {
      sessionId: "personal-selection-inherited",
      ...personalPin(),
      createdActor: { type: "human", id: accountOwnerId, source: "profile" },
    });
    const caller = client(["operator.write"]);
    caller.internal = { syntheticClient: true, agentToolCaller: { agentId: "main", sessionKey } };

    const response = await patchSession(
      { key: sessionKey, label: "Renamed by the session agent" },
      caller.connect.scopes,
      context(),
      caller,
    );

    expect(response[0]).toBe(true);
    expect(readSession(sessionKey)).toMatchObject({
      label: "Renamed by the session agent",
      ...personalPin(),
    });
    expect(effects.mutateConfigFileWithRetry).not.toHaveBeenCalled();
  });
});

describe("explicit session model runtimes", () => {
  it.each([false, true])(
    "keeps the configured default model runtime across reset only when explicitly chosen (%s)",
    async (explicit) => {
      cliBackendsTesting.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
      const key = `agent:main:default-runtime-${explicit}`;
      const model = "anthropic/claude-sonnet-4-6";
      cfg.agents!.defaults!.model = model;
      cfg.agents!.defaults!.models = { [model]: { agentRuntime: { id: "claude-cli" } } };
      await seedSession(key, {});
      runtimeChoice.prepare.mockImplementation(async ({ runtimeId, preferredRuntimeId }) => ({
        kind: "ready",
        runtimeId: runtimeId ?? preferredRuntimeId ?? "claude-cli",
        validate: () => undefined,
      }));
      const response = await patchSession({
        key,
        model,
        ...(explicit ? { agentRuntime: "claude-cli" } : {}),
      });
      expect(response[0], response[2]?.message).toBe(true);
      const stored = readSession(key)!;
      expect(stored.modelOverrideSource).toBe("default");
      expect(stored.agentRuntimeOverride).toBe("claude-cli");
      expect(stored.agentRuntimeOverrideSource).toBe(explicit ? "user" : undefined);
      const reset = resolveResetPreservedSelection({ entry: stored });
      const rollover = resolveReplySessionRolloverState(stored, key);
      for (const next of [reset, rollover]) {
        expect(next.agentRuntimeOverride).toBe(explicit ? "claude-cli" : undefined);
        expect(next.agentRuntimeOverrideSource).toBe(explicit ? "user" : undefined);
      }
      if (explicit) {
        const clear = await patchSession({ key, agentRuntime: null });
        expect(clear[0], clear[2]?.message).toBe(true);
        expect(readSession(key)?.agentRuntimeOverrideSource).toBeUndefined();
      }
    },
  );
  it.each([
    { agentRuntime: undefined, expectedRuntime: "claude-cli" },
    { agentRuntime: "openclaw", expectedRuntime: "openclaw" },
  ])(
    "routes a provider switch to $expectedRuntime when runtime is $agentRuntime",
    async ({ agentRuntime, expectedRuntime }) => {
      cliBackendsTesting.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
      const key = `agent:main:provider-switch-${expectedRuntime}`;
      cfg.agents!.defaults!.models = {
        "openai/gpt-5.6-sol": {},
        "anthropic/*": { agentRuntime: { id: "claude-cli" } },
      };
      await seedSession(key, { ...selectedModel, agentRuntimeOverride: "openclaw" });
      runtimeChoice.prepare.mockImplementation(async ({ runtimeId, preferredRuntimeId }) => ({
        kind: "ready",
        runtimeId: runtimeId ?? preferredRuntimeId ?? "openclaw",
        validate: () => undefined,
      }));

      const response = await patchSession({
        key,
        model: "anthropic/claude-sonnet-4-6",
        ...(agentRuntime ? { agentRuntime } : {}),
      });

      expect(response[0], response[2]?.message).toBe(true);
      expect(response[1]).toMatchObject({ resolved: { agentRuntime: { id: expectedRuntime } } });
      expect(readSession(key)).toMatchObject({
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
        agentRuntimeOverride: expectedRuntime,
      });
    },
  );

  it.each([
    { source: undefined, expectCleared: true },
    { source: "user" as const, expectCleared: false },
  ])(
    "clears inferred same-provider runtime on model-only patch while keeping explicit user pins (source=$source)",
    async ({ source, expectCleared }) => {
      const key = `agent:main:same-provider-switch-${source ?? "inferred"}`;
      cfg.agents!.defaults!.models = {
        "openai/gpt-5.6-sol": {},
        "openai/gpt-4o": { agentRuntime: { id: "openclaw" } },
      };
      await seedSession(key, {
        ...selectedModel,
        agentRuntimeOverride: "codex",
        ...(source ? { agentRuntimeOverrideSource: source } : {}),
      });
      runtimeChoice.prepare.mockImplementation(async ({ runtimeId }) =>
        runtimeId === "codex"
          ? {
              kind: "unavailable",
              message: 'Runtime "codex" is not available for openai/gpt-4o.',
            }
          : { kind: "ready", runtimeId: runtimeId ?? "openclaw", validate: () => undefined },
      );

      const response = await patchSession({ key, model: "openai/gpt-4o" });
      if (expectCleared) {
        expect(response[0], response[2]?.message).toBe(true);
        expect(response[1]).toMatchObject({ resolved: { agentRuntime: { id: "openclaw" } } });
        expect(readSession(key)).toMatchObject({
          providerOverride: "openai",
          modelOverride: "gpt-4o",
        });
        expect(readSession(key)?.agentRuntimeOverride).toBeUndefined();
      } else {
        expect(response[0]).toBe(false);
        expect(response[2]?.message).toContain(
          'Runtime "codex" is not available for openai/gpt-4o',
        );
        expect(readSession(key)).toMatchObject({
          providerOverride: "openai",
          modelOverride: "gpt-5.6-sol",
          agentRuntimeOverride: "codex",
          agentRuntimeOverrideSource: "user",
        });
      }
    },
  );

  it("preserves nativeRuntimeConsent for operator.write same-provider model switch staying on the same inferred runtime", async () => {
    const key = "agent:main:same-runtime-consent";
    cfg.agents!.defaults!.models = {
      "openai/gpt-5.6-sol": {},
      "openai/gpt-5.4": {},
    };
    await seedSession(key, {
      ...selectedModel,
      agentRuntimeOverride: "codex",
      nativeRuntimeConsent: "codex",
    });
    runtimeChoice.prepare.mockResolvedValue({
      kind: "ready",
      runtimeId: "codex",
      validate: () => undefined,
    });

    const response = await patchSession({ key, model: "openai/gpt-5.4" }, ["operator.write"]);
    expect(response[0], response[2]?.message).toBe(true);
    expect(readSession(key)).toMatchObject({
      providerOverride: "openai",
      modelOverride: "gpt-5.4",
      agentRuntimeOverride: "codex",
      nativeRuntimeConsent: "codex",
    });
  });

  it("clears inferred runtime when switching from a channel-default model to the agent default", async () => {
    const key = "agent:main:telegram:group:-100123";
    cfg.agents!.defaults!.model = { primary: "openai/gpt-4o" };
    cfg.agents!.defaults!.models = {
      "openai/gpt-5.6-sol": {},
      "openai/gpt-4o": { agentRuntime: { id: "openclaw" } },
    };
    cfg.channels = {
      modelByChannel: {
        telegram: { "-100123": "openai/gpt-5.6-sol" },
      },
    };
    await seedSession(key, {
      groupId: "-100123",
      agentRuntimeOverride: "codex",
    });
    runtimeChoice.prepare.mockImplementation(async ({ runtimeId }) =>
      runtimeId === "codex"
        ? {
            kind: "unavailable",
            message: 'Runtime "codex" is not available for openai/gpt-4o.',
          }
        : { kind: "ready", runtimeId: runtimeId ?? "openclaw", validate: () => undefined },
    );

    const response = await patchSession({ key, model: "openai/gpt-4o" });
    expect(response[0], response[2]?.message).toBe(true);
    expect(response[1]).toMatchObject({ resolved: { agentRuntime: { id: "openclaw" } } });
    expect(readSession(key)?.agentRuntimeOverride).toBeUndefined();
  });

  it.each([
    { model: undefined, agentRuntime: "codex" },
    { model: "gpt-5.6-sol", agentRuntime: "codex" },
    { model: "openai/gpt-5.6-sol", agentRuntime: "default" },
  ])("rejects ambiguous runtime selections without mutating the row (%j)", async (patch) => {
    const sessionKey = "agent:main:runtime-invalid";
    await seedSession(sessionKey, { label: "Original" });
    const response = await patchSession({ key: sessionKey, label: "Wrong", ...patch });
    expect(response[0]).toBe(false);
    expect(readSession(sessionKey)?.label).toBe("Original");
  });

  it("revalidates runtime availability immediately before committing", async () => {
    const sessionKey = "agent:main:runtime-stale";
    await seedSession(sessionKey, { label: "Original" });
    runtimeChoice.prepare.mockResolvedValue({
      kind: "ready",
      runtimeId: "codex",
      validate: vi
        .fn<() => string | undefined>()
        .mockReturnValueOnce(undefined)
        .mockReturnValue("The selected runtime is no longer available."),
    });
    const response = await patchSession({
      key: sessionKey,
      label: "Wrong",
      ...runtimeSelection,
    });
    expect(response[0]).toBe(false);
    expect(response[2]?.message).toContain("no longer available");
    const stored = readSession(sessionKey);
    expect(stored).toMatchObject({ label: "Original" });
    expect(stored).not.toHaveProperty("agentRuntimeOverride");
  });

  it("does not overwrite a replaced session while runtime preparation awaits", async () => {
    const sessionKey = "agent:main:runtime-replaced";
    const entered = createDeferredCore();
    const release = createDeferredCore();
    await seedSession(sessionKey, { sessionId: "original" });
    runtimeChoice.prepare.mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      return { kind: "ready", runtimeId: "codex", validate: () => undefined };
    });
    const pending = patchSession({
      key: sessionKey,
      expectedSessionId: "original",
      ...runtimeSelection,
    });
    await Promise.race([entered.promise, pending]);
    try {
      expect(runtimeChoice.prepare).toHaveBeenCalledOnce();
      await seedSession(sessionKey, { sessionId: "replacement", updatedAt: 2 });
    } finally {
      release.resolve();
    }
    expect((await pending)[0]).toBe(false);
    const stored = readSession(sessionKey);
    expect(stored).toMatchObject({ sessionId: "replacement" });
    expect(stored).not.toHaveProperty("agentRuntimeOverride");
  });

  it("creates an unlocked session with an explicit runtime and rejects unprivileged adoption changes", async () => {
    const sessionKey = "agent:main:created-runtime";
    const options = runtimeOptions(sessionKey);
    const result = await createSession(options);
    expect(result).toMatchObject({
      ok: true,
      entry: { agentRuntimeOverride: "codex", modelOverride: "gpt-5.6-sol" },
    });
    expect(result).not.toHaveProperty("entry.modelSelectionLocked");
    expect(result).not.toHaveProperty("entry.liveModelSwitchPending");
    const adopt = (allowExistingModelSelection: boolean) =>
      createSession({ ...options, agentRuntime: "openclaw", allowExistingModelSelection });
    expect(await adopt(false)).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN", message: "missing scope: operator.admin" },
    });
    expect(readSession(sessionKey)?.agentRuntimeOverride).toBe("codex");
    const queued = queueRuntimeSelection(sessionKey);
    try {
      expect(await adopt(true)).toMatchObject({
        ok: true,
        entry: { agentRuntimeOverride: "openclaw" },
      });
      expect(queued).toMatchObject({
        provider: "openai",
        model: "gpt-5.6-sol",
        requestedRouteResolution: "resolved",
      });
    } finally {
      clearFollowupQueue(sessionKey, "reset");
    }
  });

  it("leaves no new session when the published runtime is unavailable", async () => {
    const sessionKey = "agent:main:create-runtime-unavailable";
    runtimeChoice.prepare.mockResolvedValue({
      kind: "unavailable",
      message: "Refresh the model catalog.",
    });
    expect(await createSession(runtimeOptions(sessionKey))).toMatchObject({
      ok: false,
      error: { message: "Refresh the model catalog." },
    });
    expect(readSession(sessionKey)).toBeUndefined();
  });
});

it("validates and persists context windows from the selected runtime", async () => {
  const model = "openai/gpt-5.6-sol";
  const selected = { model, agentRuntime: "codex", contextWindow: "64k" };
  const base: ModelCatalogEntry = {
    provider: "openai",
    id: "gpt-5.6-sol",
    name: "Sol",
    reasoning: true,
    contextWindows: [{ id: "32k", label: "32K", contextWindow: 32_000 }],
    contextWindowDefault: "32k",
  };
  const native: ModelCatalogEntry = {
    ...base,
    nativeRuntime: "codex",
    contextWindows: [{ id: "64k", label: "64K", contextWindow: 64_000 }],
    contextWindowDefault: "64k",
  };
  const snapshot = createSessionMutationCatalog(cfg, openClawTestState, [base], [base, native]);
  const sessionKey = "agent:main:runtime-window-patch";
  const { seed, read } = sessionMutationFixture(sessionKey);
  const patch = (params: Record<string, unknown>) =>
    patchSession({ key: sessionKey, ...params }, ["operator.admin"], {
      ...context(),
      loadGatewayModelCatalogSnapshot: async () => snapshot,
    });
  await seed(selectedModel);
  const window = { contextWindow: "64k", contextWindows: native.contextWindows };
  const changed = await patch(selected);
  expect(changed[0]).toBe(true);
  expect(changed[1]).toMatchObject({ resolved: window });
  expect(read()).toMatchObject({ contextWindow: "64k", agentRuntimeOverride: "codex" });
  const contextOnly = await patch({ contextWindow: "64k" });
  expect(contextOnly[0]).toBe(true);
  expect(contextOnly[1]).toMatchObject({ resolved: window });
  const invalid = await patch({ contextWindow: "32k" });
  expect(invalid[0]).toBe(false);
  expect(invalid[2]?.message).toContain("use 64k");
  expect(read()?.contextWindow).toBe("64k");
  snapshot.routeVariants = [
    base,
    { ...native, contextWindows: undefined, contextWindowDefault: undefined },
  ];
  const missing = await patch({ contextWindow: "32k" });
  expect(missing[0]).toBe(false);
  expect(missing[2]?.message).not.toContain("use 32k");
  expect((await patch({ model, agentRuntime: "openclaw" }))[0]).toBe(true);
  expect(read()).not.toHaveProperty("contextWindow");
});
