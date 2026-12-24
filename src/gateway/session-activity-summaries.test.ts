import { mkdir } from "node:fs/promises";
import { backup } from "node:sqlite";
import { emitModelTransportError } from "@openclaw/ai/diagnostics";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn, withinTest } from "../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { resolveSessionAuthSelection } from "../agents/auth-profiles/session-override.js";
import { FailoverError } from "../agents/failover-error.js";
import { notifyPreparedModelRuntimePublication } from "../agents/prepared-model-runtime.publication-events.js";
import { mockPublishedUtilityModel } from "../agents/test-helpers/published-utility-model.js";
import * as utilityCompletion from "../agents/utility-completion.js";
import { tryFastAbortFromMessage } from "../auto-reply/reply/abort.js";
import { withAgentTurnCompletion } from "../auto-reply/reply/agent-runner-completion.js";
import { createInitialState } from "../auto-reply/reply/model-selection.inputs.test-support.js";
import { buildTestCtx } from "../auto-reply/reply/test-ctx.js";
import { normalizePersistedSessionEntryShape } from "../commands/doctor/shared/session-entry-shape.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { ACTIVITY_SUMMARY_FORMAT_REVISION } from "../config/sessions/activity-summary.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  loadSessionEntryReadOnly,
  deleteSessionEntryLifecycle,
  replaceSessionEntry,
  readSessionTranscriptWatermark,
  patchSessionEntryCore,
  persistSessionTranscriptTurn,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { loadReplySessionInitializationSnapshot } from "../config/sessions/session-accessor.reset.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { runExclusiveSqliteSessionWrite } from "../config/sessions/session-accessor.sqlite-scope.js";
import { getSessionColdStorageStatus } from "../config/sessions/session-cold-storage-status.js";
import { runSessionColdStorageMaintenance } from "../config/sessions/session-cold-storage.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { assignSessionOwnerInWorker } from "../config/sessions/session-metadata-write.async.js";
import { addSessionMemberInWorker } from "../config/sessions/session-sharing-store.async.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerAgentRunContext, clearAgentRunContext } from "../infra/agent-run-registry.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import * as workerAdmission from "../infra/sqlite-worker-operation-admission.js";
import * as pluginMetadata from "../plugins/current-plugin-metadata-snapshot.js";
import { createOwnedTestInstance } from "../plugins/plugin-instance.test-support.js";
import { PluginInvocationScope } from "../plugins/plugin-invocation-scope.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createReplyOperation } from "../sessions/session-controller.js";
import { runSessionMutation } from "../sessions/session-controller.lifecycle.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { SQLITE_SESSION_WRITER_QUEUES } from "../state/openclaw-agent-write-admission-state.js";
import { prepareCurrentUserProfileIdentity } from "../state/user-profile-reads.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  mergeCanonicalUserProfiles,
} from "../state/user-profile-writes.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { expectCollected } from "../test-utils/retention.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { dispatchGatewayRequestInProcess } from "./server-in-process-dispatch.js";
import { handleChatAbortRequest } from "./server-methods/chat-abort-handler.js";
import {
  callSessionSharingHandler,
  sessionSharingTestContext,
} from "./server-methods/sessions-sharing.test-support.js";
import { handleUsersSetRole } from "./server-methods/users-role.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";
import {
  createSessionActivitySummaries,
  type SessionActivitySummaryService,
} from "./session-activity-summaries.js";
import {
  activityRecapResult as result,
  createActivityRecapSessionFixture,
  messages,
  preparedActivityRecapModel as prepared,
  recapRpc as rpc,
  seedRecapConversation as seedConversation,
  scope,
  target,
  terminal,
} from "./session-activity-summaries.test-support.js";
import * as recapSource from "./session-activity-summary-source.js";
import { projectSessionActivitySummary } from "./session-activity-summary-state.js";
import { listSessionFixture } from "./session-list.test-support.js";
import type { defaultCompleteModel, defaultPrepareModel } from "./session-observer-model.js";
import * as observerModel from "./session-observer-model.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";

const archiveMaterializationHook = vi.hoisted(() => ({
  beforeMaterialize: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("../config/sessions/session-accessor.sqlite-archive.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../config/sessions/session-accessor.sqlite-archive.js")>();
  return {
    ...actual,
    materializeSessionStateDeletePlans: async (
      ...args: Parameters<typeof actual.materializeSessionStateDeletePlans>
    ) => {
      await archiveMaterializationHook.beforeMaterialize?.();
      return await actual.materializeSessionStateDeletePlans(...args);
    },
  };
});

describe("Activity recap lifecycle with the canonical session store", () => {
  let testState: OpenClawTestState;
  let testSignal: AbortSignal;
  let cfg: OpenClawConfig;
  let service: SessionActivitySummaryService;
  let residentProjection: Awaited<ReturnType<typeof createSessionRowProjection>> | undefined;
  let describeProjection: typeof residentProjection;
  const completedText = "Completed the requested work.";
  const complete = vi.fn<typeof defaultCompleteModel>();
  const prepare = vi.fn<typeof defaultPrepareModel>();
  const changed = vi.fn();
  const releasePending: (() => void)[] = [];
  const restoreObservers: (() => void)[] = [];
  const settlePending: Promise<unknown>[] = [];
  const read = (session = scope) => loadSessionEntryReadOnly(session);
  const view = (session = scope) =>
    projectSessionActivitySummary({
      key: session.sessionKey,
      agentId: session.agentId,
      cfg,
      entry: read(session),
      watermark: readSessionTranscriptWatermark(session),
    });
  const createService = () =>
    createSessionActivitySummaries({
      scheduler: createTestGatewayScheduler(),
      getConfig: () => cfg,
      resolveGatewayContext: () => ({
        ...sessionSharingTestContext(vi.fn(), cfg),
        getCommittedRuntimeConfig: () => cfg,
      }),
      getSessionRowProjection: () => residentProjection,
      onChanged: changed,
    });

  const holdCompletion = () => {
    const completion = createDeferred<ReturnType<typeof result>>();
    const started = createDeferred();
    releasePending.push(() => completion.resolve(result("Released during cleanup.")));
    complete.mockImplementationOnce(() => {
      started.resolve();
      return withinTest(completion.promise, testSignal);
    });
    return {
      completion,
      started,
      start: async (requested = target) => {
        await ensureRecap(requested);
        await withinTest(started.promise, testSignal);
      },
    };
  };

  const transcript = (
    turns: Parameters<typeof persistSessionTranscriptTurn>[1]["messages"],
    session = scope,
  ) => persistSessionTranscriptTurn(session, { messages: turns, touchSessionEntry: false });
  const currentStore = () =>
    resolveSessionStorePathCore(cfg.session?.store, { agentId: scope.agentId });
  const summary = (coveredMessages: number, text = completedText) => ({ text, coveredMessages });
  const observeReads = () => {
    const observation = observeSqliteReadSql(requireNodeSqlite().StatementSync.prototype);
    restoreObservers.push(observation.restore);
    return observation;
  };
  const observeParsing = () => {
    const parse = vi.spyOn(JSON, "parse");
    restoreObservers.push(() => parse.mockRestore());
    return parse;
  };
  const makeConversation = (key: string, sessionId: string, entry: Partial<SessionEntry> = {}) => ({
    target: { key, agentId: "main" },
    scope: { sessionKey: key, agentId: "main", sessionId },
    entry,
  });
  const list = (store: Record<string, SessionEntry>, extra = {}) =>
    listSessionFixture({
      cfg,
      storePath: currentStore(),
      store,
      opts: { includeActivitySummary: true },
      ...extra,
    });

  const publication = (ready = () => view()?.state === "current") => {
    const published = createDeferred();
    changed.mockImplementation(() => {
      if (ready()) {
        published.resolve();
      }
    });
    return withinTest(published.promise, testSignal);
  };
  const awaitPublication = async (start: () => unknown, ready?: () => boolean) => {
    const published = publication(ready);
    await start();
    return published;
  };

  const ensureRecap = async (requested: Parameters<SessionActivitySummaryService["ensure"]>[0]) =>
    service.ensure(
      requested,
      await readSessionEntryReadOnlyInWorker({
        agentId: requested.agentId,
        sessionKey: requested.key,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: requested.agentId }),
      }),
    );
  const initialRecap = async (count = 2) => {
    await messages(count);
    await awaitPublication(() => ensureRecap(target));
  };
  const expectProgress = (state: string, calls: number) =>
    expect({ state: view()?.state, calls: complete.mock.calls.length }).toEqual({ state, calls });

  const operatorRecaps = async (allow: string[]) => {
    const profile = await ensureCanonicalUserProfileForEmail("recap-owner@example.test");
    cfg = {
      ...cfg,
      gateway: gatewayWithRole("member", {
        agents: "*",
        sessions: { others: "none" },
        scopes: ["operator.read", "operator.write"],
        modelPolicy: { allow },
      }),
    };
    setRuntimeConfigSnapshot(cfg);
    prepare.mockResolvedValue({ ...prepared, useUtilityModel: true });
    const provider = vi
      .fn<NonNullable<Parameters<typeof utilityCompletion.runUtilityCompletion>[1]>>()
      .mockImplementation(async () => result(completedText));
    complete.mockImplementation((request) =>
      utilityCompletion.runUtilityCompletion(request, provider),
    );
    return { profile, provider };
  };

  beforeEach(async ({ signal }) => {
    releasePending.length = settlePending.length = 0;
    testSignal = signal;
    cfg = { agents: { defaults: { utilityModel: "test/utility" } } };
    testState = await createActivityRecapSessionFixture(cfg);
    complete.mockReset().mockImplementation(async () => result(completedText));
    prepare.mockReset().mockImplementation(async () => prepared);
    vi.spyOn(utilityCompletion, "hasAvailableUtilityCompletionAuth").mockResolvedValue(true);
    vi.spyOn(observerModel, "defaultPrepareModel").mockImplementation(prepare);
    vi.spyOn(observerModel, "defaultCompleteModel").mockImplementation(complete);
    changed.mockReset();
    service = createService();
  });
  afterEach(async () => {
    for (const restore of restoreObservers.splice(0)) {
      restore();
    }
    for (const release of releasePending) {
      release();
    }
    await Promise.allSettled(settlePending);
    archiveMaterializationHook.beforeMaterialize = undefined;
    clearAgentRunContext("recap-context-run");
    await service.dispose();
    residentProjection?.dispose();
    residentProjection = undefined;
    describeProjection?.dispose();
    describeProjection = undefined;
    await testState.cleanup();
    clearRuntimeConfigSnapshot();
    vi.restoreAllMocks();
  });

  it("recaps a local profile's session without granting turn scopes when roles are off", async () => {
    const profile = await ensureCanonicalUserProfileForEmail("local-owner@example.test");
    const creator = await ensureCanonicalGatewayOwnerProfile("Creator");
    await seedConversation(scope, "Checked irrigation.", {
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: creator.id },
    });
    await assignSessionOwnerInWorker(scope, {
      expectedSessionId: scope.sessionId,
      owner: { type: "human", id: profile.id },
      assignedBy: { type: "human", id: creator.id },
    });
    await awaitPublication(
      () => terminal(service),
      () => view()?.state === "current" || view()?.state === "unavailable",
    );
    expect(complete.mock.calls[0]?.[0].operatorAuthority).toMatchObject({
      profileId: profile.id,
      scopes: [],
    });
    expect(read()?.activitySummary).toMatchObject(summary(1));
  });

  it.each([
    [undefined, "local", "small", "local:session"],
    ["local/small", "local", "small", "local:session"],
    ["chosen/small@chosen:operator", "chosen", "small", "chosen:operator"],
  ] as const)(
    "routes a pinned session's recap with utility setting %s",
    async (utilityModel, provider, model, authProfileId) => {
      declareSmall("local");
      cfg = { agents: { defaults: { model: "primary/chat", utilityModel } } };
      setRuntimeConfigSnapshot(cfg);
      prepare.mockImplementation(utilityCompletion.prepareUtilityCompletionForAgent);
      await seedConversation(scope, "Synthetic recap content.", {
        providerOverride: "local",
        modelOverride: "chat",
        authProfileOverride: "local:session",
      });
      const work = new AsyncWorkScope();
      await work.track(() => ensureRecap(target));
      await work.drain();
      expect(complete).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider,
          model,
          authProfileId,
          prompt: expect.stringContaining("Synthetic recap content."),
        }),
      );
    },
  );

  function declareSmall(...providers: string[]) {
    vi.spyOn(pluginMetadata, "getCurrentPluginMetadataSnapshot").mockReturnValue(
      createPluginMetadataSnapshotFixture({
        plugins: providers.map((id) => ({
          id,
          modelCatalog: { providers: { [id]: { defaultUtilityModel: "small", models: [] } } },
        })),
      }),
    );
  }

  it("uses a listed gateway chat model only for its title, not recap or notification", async () => {
    const { generateConversationLabel } =
      await import("../auto-reply/reply/conversation-label-generator.js");
    const { createNotificationSummarizer } = await import("./notification-summary.js");
    const provider = "vercel-ai-gateway";
    const model = "anthropic/claude-sonnet-4";
    mockPublishedUtilityModel(provider, model, "gateway:work");
    cfg = { agents: { defaults: { model: "primary/chat" } } };
    setRuntimeConfigSnapshot(cfg);
    await seedConversation(scope, "Check the invoice", {
      providerOverride: provider,
      modelOverride: model,
      authProfileOverride: "gateway:work",
    });
    const run = vi
      .spyOn(utilityCompletion, "runUtilityCompletion")
      .mockResolvedValue(result("Invoice"));
    const work = new AsyncWorkScope();
    await work.track(() => ensureRecap(target));
    await work.drain();
    expect.soft(complete).not.toHaveBeenCalled();
    await createNotificationSummarizer({ getRuntimeConfig: () => cfg })({
      kind: "agent-finished",
      ...scope,
      reply: "Done",
    });
    expect.soft(run).not.toHaveBeenCalled();
    await generateConversationLabel({
      cfg,
      ...scope,
      sessionEntry: read(),
      userMessage: "Check the invoice",
      prompt: "Title",
    });
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider,
        model,
        authProfileId: "gateway:work",
        useUtilityModel: false,
      }),
    );
  });

  it.each([
    [false, false, "primary/*", "primary"],
    [true, false, "parent/*", "parent"],
    [false, true, "primary/*", "direct"],
    [false, false, "direct/*", "direct"],
  ] as const)(
    "routes direct pin notifications (parent %s, locked %s, allow %s)",
    async (parent, modelSelectionLocked, allow, provider) => {
      const { createNotificationSummarizer } = await import("./notification-summary.js");
      declareSmall("primary", "direct", "parent");
      cfg = { agents: { defaults: { model: "primary/chat", modelPolicy: { allow: [allow] } } } };
      setRuntimeConfigSnapshot(cfg);
      const parentSessionKey = parent ? "agent:main:parent" : undefined;
      if (parentSessionKey) {
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: parentSessionKey },
          { sessionId: "parent", updatedAt: 1, providerOverride: "parent", modelOverride: "chat" },
        );
      }
      await seedConversation(scope, "Invoice", {
        providerOverride: "direct",
        modelOverride: "chat",
        authProfileOverride: "direct:work",
        modelSelectionLocked,
        parentSessionKey,
      });
      const run = vi
        .spyOn(utilityCompletion, "runUtilityCompletion")
        .mockResolvedValue(result("Invoice"));
      await createNotificationSummarizer({ getRuntimeConfig: () => cfg })({
        kind: "agent-finished",
        ...scope,
        reply: "Done",
      });
      expect(run).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          provider,
          model: "small",
          authProfileId: provider === "direct" ? "direct:work" : undefined,
        }),
      );
    },
  );

  const parents = [
    ["main", undefined, false, "main"],
    ["main", "local:topic", false, "main"],
    ["work", undefined, false, "main"],
    ["main", undefined, true, "main"],
    ["main", undefined, false, "work"],
  ] as const;
  it.each(parents)("parent pin from %s, %s, %s to %s", async (owner, account, refused, agentId) => {
    const { generateConversationLabel } =
      await import("../auto-reply/reply/conversation-label-generator.js");
    const { createNotificationSummarizer } = await import("./notification-summary.js");
    const dashboard = agentId === "work";
    const parentSessionKey = dashboard ? "agent:main:main" : `agent:${owner}:telegram:direct:123`;
    const key = dashboard
      ? "agent:work:dashboard:chat"
      : "agent:main:telegram:direct:123:thread:456";
    const topic = { agentId, sessionKey: key, sessionId: "topic" };
    declareSmall("local");
    const modelPolicy = refused ? { allow: ["primary/*"] } : undefined;
    const defaults = { model: "primary/chat", modelPolicy };
    cfg = { agents: { entries: { main: {}, work: {} }, defaults } };
    setRuntimeConfigSnapshot(cfg);
    await upsertSessionEntryCore(
      { agentId: owner, sessionKey: parentSessionKey },
      {
        sessionId: "parent",
        updatedAt: 1,
        providerOverride: "local",
        modelOverride: "chat",
        authProfileOverride: "local:owner",
      },
    );
    await seedConversation(topic, "Check the invoice", {
      parentSessionKey: owner !== agentId ? parentSessionKey : undefined,
      authProfileOverride: account,
    });
    const run = vi
      .spyOn(utilityCompletion, "runUtilityCompletion")
      .mockResolvedValue(result("Invoice"));
    const snapshot = await loadReplySessionInitializationSnapshot({
      ...topic,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
      relatedSessionKeys: [parentSessionKey],
    });
    const child = snapshot.currentEntry!;
    const parent = snapshot.readEntry(parentSessionKey);
    const session = {
      agentId,
      sessionKey: key,
      sessionEntry: child,
      sessionStore: { [key]: child, ...(parent && { [parentSessionKey]: parent }) },
    };
    const { provider, model } = await createInitialState(cfg, "primary", "chat", {
      ...session,
      parentSessionKey,
      preparedModelCatalog: { entries: [], routeVariants: [] },
    });
    expect(provider).toBe(refused || owner !== agentId ? "primary" : "local");
    const auth = await resolveSessionAuthSelection({
      ...session,
      cfg,
      provider,
      modelId: model!,
      agentDir: testState.agentDir(agentId),
      isNewSession: false,
      nativeAuthProfileIds: ["local:topic"],
    });
    const route = {
      provider,
      model: provider === "primary" ? model : "small",
      authProfileId: auth?.profileId,
    };
    await generateConversationLabel({
      cfg,
      agentId,
      sessionKey: session.sessionKey,
      sessionEntry: child,
      userMessage: "Check the invoice",
      prompt: "Title",
    });
    expect
      .soft(run)
      .toHaveBeenCalledWith(expect.objectContaining({ ...route, purpose: "conversation-label" }));
    prepare.mockImplementation(utilityCompletion.prepareUtilityCompletionForAgent);
    const work = new AsyncWorkScope();
    await work.track(() => ensureRecap({ key, agentId }));
    await work.drain();
    await createNotificationSummarizer({ getRuntimeConfig: () => cfg })({
      kind: "agent-finished",
      agentId,
      sessionKey: key,
      reply: "Done",
    });
    if (provider === "primary") {
      expect(complete).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);
      return;
    }
    expect.soft(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        ...route,
        prompt: expect.stringContaining("Check the invoice"),
      }),
    );
    expect
      .soft(run)
      .toHaveBeenCalledWith(expect.objectContaining({ ...route, purpose: "notification-summary" }));
  });

  it("finishes an admitted operator recap across access and routing changes and refuses the next recap", async () => {
    const { profile, provider } = await operatorRecaps(["test/utility"]);
    cfg.gateway!.roles!.definitions.member!.sessions = { others: "invited" };
    setRuntimeConfigSnapshot(cfg);
    await addSessionMemberInWorker(scope, {
      identityId: profile.id,
      addedBy: (await ensureCanonicalGatewayOwnerProfile("Synthetic owner")).id,
    });
    const alias = await ensureCanonicalUserProfileForEmail("recap-alias@example.test");
    await assignSessionOwnerInWorker(scope, {
      expectedSessionId: scope.sessionId,
      owner: { type: "human", id: alias.id },
      assignedBy: { type: "system", id: "gateway" },
    });
    await mergeCanonicalUserProfiles(alias.id, profile.id);
    expect(read()?.owner?.actor.id).toBe(alias.id);
    await messages(2);
    const allowed = new AsyncWorkScope();
    await allowed.track(() => ensureRecap(target));
    await allowed.drain();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(read()?.activitySummary).toMatchObject(summary(2));
    const cached = read()?.activitySummary;

    await messages(2, 2);
    const preparation = createDeferred<typeof prepared>();
    const started = createDeferred();
    releasePending.push(() => preparation.resolve(prepared));
    prepare.mockImplementationOnce(async () => {
      started.resolve();
      await withinTest(preparation.promise, testSignal);
      return { ...prepared, useUtilityModel: true };
    });
    const revoked = new AsyncWorkScope();
    await revoked.track(() => ensureRecap(target));
    await withinTest(started.promise, testSignal);
    cfg.gateway!.roles!.definitions.member!.modelPolicy = { allow: [] };
    cfg.agents!.defaults!.utilityModel = "test/replacement";
    setRuntimeConfigSnapshot(cfg);
    preparation.resolve(prepared);
    await revoked.drain();
    expect(provider).toHaveBeenCalledTimes(2);
    expect(read()?.activitySummary).toMatchObject(summary(4));
    expect(read()?.activitySummary).not.toEqual(cached);
    expect(view()).toMatchObject({ state: "current", text: completedText });
    await messages(1, 4);
    const next = new AsyncWorkScope();
    await next.track(() => ensureRecap(target));
    await next.drain();
    expect(provider).toHaveBeenCalledTimes(2);
    expect(read()?.activitySummary).toMatchObject(summary(4));
  });

  it.each(["model policy", "fallback removal"] as const)(
    "honors a %s committed during the transcript read when admitting a recap",
    async (change) => {
      const { profile, provider } = await operatorRecaps(["test/utility", "backup/small"]);
      if (change === "fallback removal") {
        cfg.agents!.defaults!.utilityModel = {
          primary: "test/utility",
          fallbacks: ["backup/small"],
        };
        provider.mockRejectedValueOnce(
          new FailoverError("Primary unavailable", { reason: "auth" }),
        );
      }
      cfg.gateway!.roles!.definitions.member!.sessions = { others: "invited" };
      setRuntimeConfigSnapshot(cfg);
      await addSessionMemberInWorker(scope, {
        identityId: profile.id,
        addedBy: (await ensureCanonicalGatewayOwnerProfile("Synthetic owner")).id,
      });
      await assignSessionOwnerInWorker(scope, {
        expectedSessionId: scope.sessionId,
        owner: { type: "human", id: profile.id },
        assignedBy: { type: "system", id: "gateway" },
      });
      await messages(2);
      const readSource = recapSource.readActivitySummarySource;
      vi.spyOn(recapSource, "readActivitySummarySource").mockImplementationOnce(async (request) => {
        const source = await readSource(request);
        cfg = structuredClone(cfg);
        if (change === "fallback removal") {
          cfg.agents!.defaults!.utilityModel = "test/utility";
        } else {
          cfg.gateway!.roles!.definitions.member!.modelPolicy = { allow: [] };
        }
        setRuntimeConfigSnapshot(cfg);
        return source;
      });
      const work = new AsyncWorkScope();
      await work.track(() => ensureRecap(target));
      await work.drain();
      expect(provider.mock.calls.map(([request]) => request.provider)).toEqual(
        change === "fallback removal" ? ["test"] : [],
      );
      expect(read()?.activitySummary).toBeUndefined();
      expect(view()?.state).toBe("unavailable");
    },
  );

  it.each(["direct write", "terminal completion", "taken terminal completion"] as const)(
    "rejects a held recap after users.setRole removes its owner's access: %s",
    async (path) => {
      const { profile } = await operatorRecaps(["test/utility"]);
      cfg.gateway!.roles!.definitions.member!.sessions = { others: "invited" };
      await addSessionMemberInWorker(scope, {
        identityId: profile.id,
        addedBy: (await ensureCanonicalGatewayOwnerProfile("Synthetic owner")).id,
      });
      cfg.gateway!.roles!.definitions.revoked = {
        agents: [],
        sessions: { others: "none" },
        scopes: [],
      };
      setRuntimeConfigSnapshot(cfg);
      await assignSessionOwnerInWorker(scope, {
        expectedSessionId: scope.sessionId,
        owner: { type: "human", id: profile.id },
        assignedBy: { type: "system", id: "gateway" },
      });
      await messages(2);
      const { completion, start } = holdCompletion();
      const work = new AsyncWorkScope();
      await work.track(start);
      expect(complete.mock.calls[0]?.[0].operatorAuthority?.profileId).toBe(profile.id);
      const borrowed =
        path !== "direct write"
          ? service.beginCompletion({ ...target, storePath: currentStore() }, read())
          : undefined;
      if (path !== "direct write") {
        expect(borrowed).toBeDefined();
        await work.track(() => terminal(service));
      }
      const context = createContext(
        [["users.setRole", "operator.admin", "users", handleUsersSetRole]],
        () => cfg,
      );
      context.sessionActivitySummaries = service;
      const owner = await ensureCanonicalGatewayOwnerProfile("Synthetic owner");
      const terminalUpdatedAt = Date.now() + 60_000;
      let terminalSummary: SessionEntry["activitySummary"];
      const writeEntered = createDeferred();
      const releaseWrite = createDeferred();
      let terminalWrite: Promise<void> | undefined;
      const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
      const heldWrite = vi
        .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
        .mockImplementation((admit, attachment, prepareRequest) =>
          createAdmission(admit, attachment, async (request) => {
            await prepareRequest?.(request);
            const receipt = asOptionalRecord(asOptionalRecord(request.facts)?.publication);
            if (
              request.stage === "commit" &&
              receipt?.kind ===
                (borrowed ? "session-actor-admission" : "session-entry-patch-committed")
            ) {
              writeEntered.resolve();
              await withinTest(releaseWrite.promise, testSignal);
            }
          }),
        );
      const finishTerminal = async () => {
        const operation = createReplyOperation({ ...scope, resetTriggered: false });
        operation.setPhase("running");
        try {
          await withAgentTurnCompletion(
            {
              ...scope,
              storePath: currentStore(),
              entry: read(),
              operation,
              activitySummaryCompletion: borrowed,
              publish: () => {},
            },
            async (turn) => {
              turn?.patch({ kind: "activity", updatedAt: terminalUpdatedAt });
            },
          );
          terminalSummary = read()?.activitySummary;
          expect(read()?.updatedAt).toBe(terminalUpdatedAt);
        } finally {
          operation.complete();
        }
      };
      try {
        if (path !== "terminal completion") {
          completion.resolve(result("Revoked owner's result must not be stored."));
          if (borrowed) {
            await nextEventLoopTurn();
            terminalWrite = finishTerminal();
          }
          await withinTest(writeEntered.promise, testSignal);
        }
        const revoked = await dispatchGatewayRequestInProcess(
          "users.setRole",
          { profileId: profile.id, role: "revoked" },
          {
            context,
            client: createOperatorClient({ profileId: owner.id, scopes: ["operator.admin"] }),
          },
        );
        expect(revoked).toMatchObject({ profile: { id: profile.id, role: "revoked" } });
        expect(view()?.state).toBe("unavailable");
        expect((await prepareCurrentUserProfileIdentity(profile.id)).profile?.role).toBe("revoked");
        if (borrowed && !terminalWrite) {
          completion.resolve(result("Revoked owner's result must not be stored."));
          await nextEventLoopTurn();
          expect(read()?.activitySummary).toBeUndefined();
          terminalWrite = finishTerminal();
        }
        releaseWrite.resolve();
        await terminalWrite;
        borrowed?.release();
        await work.drain();
        expect(view()?.state).toBe("unavailable");
        expect({ terminalSummary, persisted: read()?.activitySummary }).toEqual({
          terminalSummary: undefined,
          persisted: undefined,
        });
      } finally {
        releaseWrite.resolve();
        borrowed?.release();
        completion.resolve(result("Released during cleanup."));
        await terminalWrite;
        await work.drain();
        heldWrite.mockRestore();
      }
    },
  );

  it("keeps a background recap running through channel /stop", async () => {
    const { profile } = await operatorRecaps(["test/utility"]);
    await seedConversation(scope, "The irrigation checklist is complete.", {
      createdActor: { type: "human", source: "profile", id: profile.id },
    });
    const { completion, start } = holdCompletion();
    const work = new AsyncWorkScope();
    await work.track(start);
    const stop = await tryFastAbortFromMessage({
      cfg,
      ctx: buildTestCtx({
        Body: "/stop",
        CommandBody: "/stop",
        RawBody: "/stop",
        CommandAuthorized: true,
        SessionKey: target.key,
      }),
    });
    completion.resolve(result(completedText));
    await work.drain();
    expect(stop.handled).toBe(true);
    expect({ aborted: stop.aborted, saved: read()?.activitySummary?.text }).toEqual({
      aborted: false,
      saved: completedText,
    });
  });

  it("stops an invited owner's recap and refuses fresh work after membership removal", async () => {
    const { profile } = await operatorRecaps(["test/utility"]);
    cfg.gateway!.roles!.definitions.member!.sessions = { others: "invited" };
    setRuntimeConfigSnapshot(cfg);
    const creator = await ensureCanonicalGatewayOwnerProfile("Synthetic creator");
    await seedConversation(scope, "The irrigation checklist is complete.", {
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: creator.id },
    });
    await assignSessionOwnerInWorker(scope, {
      expectedSessionId: scope.sessionId,
      owner: { type: "human", id: profile.id },
      assignedBy: { type: "human", id: creator.id },
    });
    await addSessionMemberInWorker(scope, {
      identityId: profile.id,
      addedBy: creator.id,
    });
    const { completion, start } = holdCompletion();
    const work = new AsyncWorkScope();
    await work.track(start);
    const context = sessionSharingTestContext(vi.fn(), cfg);
    context.sessionActivitySummaries = service;
    const admin = createOperatorClient({ profileId: creator.id, scopes: ["operator.admin"] });
    const respond = vi.fn();
    await handleChatAbortRequest({
      req: { type: "req", id: "stop", method: "chat.abort" },
      params: { sessionKey: target.key },
      context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
      client: admin,
      respond,
      isWebchatConnect: () => false,
    });
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ aborted: false, runIds: [] });
    expect(complete.mock.calls[0]?.[0].abortSignal?.aborted).toBe(false);
    const removed = await callSessionSharingHandler(
      "session.members.remove",
      { sessionKey: target.key, identityId: profile.id },
      context,
      admin,
    );
    expect(removed[0]?.slice(0, 2)).toEqual([
      true,
      { ok: true, sessionKey: target.key, identityId: profile.id, workStop: "stopped" },
    ]);
    completion.resolve(result("Removed owner's result must not be stored."));
    await work.drain();
    expect(view()?.state).toBe("unavailable");
    const afterRemoval = read()?.activitySummary;
    await messages(1, 2);
    await awaitPublication(
      () => ensureRecap(target),
      () => ["unavailable", "current"].includes(view()?.state ?? ""),
    );
    expect({
      afterRemoval,
      fresh: read()?.activitySummary,
      calls: complete.mock.calls.length,
    }).toEqual({
      afterRemoval: undefined,
      fresh: undefined,
      calls: 1,
    });
  });

  it("denies profile-created recaps after a nonhuman assignment while service recaps complete", async () => {
    const { profile, provider } = await operatorRecaps([]);
    const createdActor = { type: "human" as const, source: "profile" as const, id: profile.id };
    const operatorSession = makeConversation("agent:main:operator-recap", "operator-recap-session");
    await seedConversation(operatorSession.scope, "Completed the requested review.", {
      createdActor,
    });
    expect(read(operatorSession.scope)?.createdActor).toEqual(createdActor);
    await assignSessionOwnerInWorker(operatorSession.scope, {
      expectedSessionId: operatorSession.scope.sessionId,
      owner: { type: "agent", id: "main" },
      assignedBy: { type: "human", id: profile.id },
    });
    expect(read(operatorSession.scope)?.owner?.actor.type).toBe("agent");
    const serviceSession = makeConversation("agent:main:service-recap", "service-recap-session");
    await seedConversation(serviceSession.scope, "Completed scheduled maintenance.", {
      createdActor: { type: "system" },
    });
    await assignSessionOwnerInWorker(serviceSession.scope, {
      expectedSessionId: serviceSession.scope.sessionId,
      owner: { type: "system", id: "gateway" },
      assignedBy: { type: "system", id: "gateway" },
    });
    const work = new AsyncWorkScope();
    await work.track(() =>
      Promise.all([ensureRecap(operatorSession.target), ensureRecap(serviceSession.target)]),
    );
    await work.drain();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider.mock.calls[0]?.[0].sessionKey).toBe(serviceSession.target.key);
    expect(read(operatorSession.scope)?.activitySummary).toBeUndefined();
    expect(view(operatorSession.scope)?.state).toBe("unavailable");
    expect(read(serviceSession.scope)?.activitySummary).toMatchObject(summary(1));
  });

  it("does not enqueue recaps for excluded sessions or disabled utility routing", async () => {
    const cases: { key: string; entry?: Partial<SessionEntry>; utilityModel?: string }[] = [
      {
        key: "agent:main:cron:job-1:run:run-1",
        entry: {
          sessionId: "cron-run",
          activitySummary: {
            version: 1,
            formatRevision: ACTIVITY_SUMMARY_FORMAT_REVISION,
            text: "A cached Cron recap must not be exposed.",
            updatedAt: 1,
            sessionId: "cron-run",
            lifecycleRevision: "lifecycle-1",
            generation: null,
            maxSeq: 0,
            leafEntryId: null,
            coveredMessages: 0,
            totalMessages: 0,
            omittedContent: false,
          },
        },
      },
      { key: "agent:main:pending-recap", entry: { initializationPending: true } },
      { key: "agent:main:disabled-recap", utilityModel: "" },
      { key: "agent:main:subagent:child", entry: { category: "Work" } },
      { key: "agent:main:legacy-child", entry: { spawnedBy: "agent:main:main" } },
      { key: "agent:main:dashboard:incognito-private" },
    ];
    for (const { key, entry, utilityModel = "test/utility" } of cases) {
      cfg = { agents: { defaults: { utilityModel } } };
      const excluded = {
        agentId: "main",
        sessionKey: key,
        sessionId: entry?.sessionId ?? key.replaceAll(":", "-"),
      };
      await seedConversation(excluded, "Private work", {
        lifecycleRevision: "lifecycle-1",
        ...entry,
      });
      expect(await ensureRecap({ key, agentId: "main" })).toEqual({ state: "unavailable" });
      expect(prepare).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
    }
  });

  it("backfills chronological chunks cumulatively and shares the durable result across viewers and restart", async () => {
    await messages(70);
    await transcript(
      Array.from({ length: 129 }, (_, offset) => ({
        eventId: `message-${70 + offset}`,
        parentId: `message-${69 + offset}`,
        message:
          offset === 128
            ? {
                role: "assistant",
                content: [
                  ["Old progress", "commentary"],
                  ["Shipped the fix. Waiting for review.", "final_answer"],
                ].map(([text, phase]) => ({
                  type: "text",
                  text,
                  textSignature: JSON.stringify({ v: 1, phase }),
                })),
              }
            : {
                role: offset % 2 ? "toolResult" : "assistant",
                content:
                  offset % 2
                    ? "Internal tool log dump"
                    : [{ type: "toolCall", name: "internal_tool", arguments: {} }],
              },
      })),
    );
    const originalActivity = read()?.updatedAt;
    complete.mockImplementation(async () =>
      result(`Recap through batch ${complete.mock.calls.length}.`),
    );
    const unrelatedLabel = "Unrelated retained recap inventory marker";
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: "agent:main:unrelated-recap" },
      {
        sessionId: "unrelated-recap-session",
        updatedAt: Date.now(),
        label: unrelatedLabel,
        skillsSnapshot: { prompt: "Unrelated saved prompt. ".repeat(1024), skills: [] },
      },
    );
    read();
    const parse = observeParsing();
    await awaitPublication(async () => {
      await Promise.all(Array.from({ length: 12 }, () => ensureRecap(target)));
    });
    expect(parse.mock.calls.some(([json]) => json.includes(unrelatedLabel))).toBe(false);
    parse.mockRestore();
    expect(complete).toHaveBeenCalledTimes(3);
    const [first, second] = complete.mock.calls.map(([request]) => request);
    expect(first).toMatchObject({
      model: "utility",
      provider: "test",
      purpose: "session-activity-summary",
      answerTokenBudget: 240,
      streamParams: { temperature: 0.2 },
      streamParamsMode: "preferred",
    });
    const [firstPrompt, secondPrompt] = [first, second].map((request) =>
      JSON.parse(request!.prompt),
    );
    expect(firstPrompt.messages[0]).toContain("Outcome 0");
    expect(firstPrompt.messages.at(-1)).toContain("Outcome 63");
    expect(secondPrompt).toMatchObject({ previousRecap: "Recap through batch 1." });
    expect(secondPrompt.messages.at(-1)).toContain("Outcome 69");
    expect(JSON.parse(complete.mock.calls[2]![0].prompt).messages).toEqual([
      "assistant: Shipped the fix. Waiting for review.",
    ]);
    expect(complete.mock.calls.map(([request]) => request.prompt).join("\n")).not.toMatch(
      /Internal tool log dump|internal_tool|Old progress/,
    );
    expect(read()).toMatchObject({
      activitySummary: { coveredMessages: 199, totalMessages: 199, version: 1 },
      updatedAt: originalActivity,
    });
    await service.dispose();
    service = createService();
    expect(await ensureRecap(target)).toMatchObject({ state: "current" });
    expectProgress("current", 3);
  });

  it("keeps describe non-current while the newer first-turn recap is queued or held", async () => {
    complete.mockResolvedValueOnce(result("Only the request is recorded."));
    await initialRecap(1);
    const previousWatermark = readSessionTranscriptWatermark(scope);
    describeProjection = await createSessionRowProjection({ cfg, getConfig: () => cfg });
    const context = bindSessionRowProjection(
      createDirectChatContext({ getRuntimeConfig: () => cfg }),
      () => describeProjection!,
    );
    const { respond, invoke } = rpc("sessions.describe", context);
    const describeSession = async (state: string, text: string) => {
      respond.mockClear();
      await invoke(target);
      expect(respond).toHaveBeenCalledTimes(1);
      expect(respond.mock.calls[0]?.[0]).toBe(true);
      expect(respond.mock.calls[0]?.[1]).toMatchObject({
        session: { key: target.key, sessionId: scope.sessionId, activitySummary: { state, text } },
      });
    };
    const { completion, started } = holdCompletion();
    const previousSummary = { ...previousWatermark, coveredMessages: 1, totalMessages: 1 };
    await describeSession("current", "Only the request is recorded.");
    expect(read()?.activitySummary).toMatchObject(previousSummary);
    await messages(1, 1);
    const latestWatermark = readSessionTranscriptWatermark(scope);
    expect(latestWatermark.maxSeq).not.toBe(previousWatermark.maxSeq);
    await describeSession("stale", "Only the request is recorded.");

    terminal(service);
    await withinTest(started.promise, testSignal);
    await describeSession("updating", "Only the request is recorded.");
    expect(read()?.activitySummary).toMatchObject(previousSummary);

    const published = createDeferred<ReturnType<typeof view>>();
    changed.mockImplementationOnce(() => published.resolve(view()));
    completion.resolve(result("Completed the first turn."));
    expect(await published.promise).toMatchObject({
      state: "current",
      text: "Completed the first turn.",
    });
    await describeSession("current", "Completed the first turn.");
    expect(read()?.activitySummary).toMatchObject({
      ...latestWatermark,
      sessionId: scope.sessionId,
      lifecycleRevision: "lifecycle-1",
      coveredMessages: 2,
      totalMessages: 2,
    });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("releases unrelated entry snapshots while recap preparation remains pending", async () => {
    class SavedSkillSnapshot {
      readonly prompt = "Synthetic saved skill instructions. ".repeat(4096);
      readonly skills = [];
    }
    await messages(2);
    const preparation = createDeferred<typeof prepared>();
    const preparationStarted = createDeferred();
    releasePending.push(() => preparation.resolve(prepared));
    prepare.mockImplementationOnce(() => {
      preparationStarted.resolve();
      return withinTest(preparation.promise, testSignal);
    });
    const snapshot = await (async () => {
      const skillsSnapshot = new SavedSkillSnapshot();
      await service.ensure(target, { ...read()!, skillsSnapshot });
      return new WeakRef(skillsSnapshot);
    })();
    await withinTest(preparationStarted.promise, testSignal);
    await expectCollected(snapshot);
    await awaitPublication(() => preparation.resolve(prepared));
    expect(read()?.activitySummary).toMatchObject(summary(2));
  });

  it.each(["config", "catalog", "session override"] as const)(
    "finishes an in-flight recap after a %s change and uses the current route next",
    async (change) => {
      cfg.agents!.defaults!.model = "test/chat";
      cfg.agents!.defaults!.utilityModel = { fallbacks: ["test/small"] };
      setRuntimeConfigSnapshot(cfg);
      await messages(1);
      const { completion, start } = holdCompletion();
      const work = new AsyncWorkScope();
      await work.track(start);

      let expected = "test/small";
      if (change === "config") {
        cfg.agents!.defaults!.utilityModel = { fallbacks: ["test/replacement"] };
        setRuntimeConfigSnapshot(cfg);
        expected = "test/replacement";
      } else if (change === "catalog") {
        notifyPreparedModelRuntimePublication({ phase: "catalog-published" });
      } else {
        await patchSessionEntryCore(scope, () => ({ authProfileOverride: "test:alternate" }));
        expected = "test/small@test:alternate";
      }
      expect(complete.mock.calls[0]![0].config?.agents?.defaults?.utilityModel).toEqual({
        fallbacks: ["test/small"],
      });
      expect(() => complete.mock.calls[0]![0].assertCurrent?.()).not.toThrow();
      completion.resolve(result("Admitted route result."));
      await work.drain();
      expect(read()?.activitySummary?.text).toBe("Admitted route result.");

      await messages(1, 1);
      await awaitPublication(() => terminal(service));
      expect(prepare.mock.lastCall?.[0].modelRef).toBe(expected);
      expect(read()?.activitySummary).toMatchObject(summary(2));
    },
  );

  it("finishes a recap with an explicit utility model across an inventory publication", async () => {
    await messages(1);
    const { completion, start } = holdCompletion();
    const work = new AsyncWorkScope();
    await work.track(start);
    notifyPreparedModelRuntimePublication({ phase: "catalog-published" });
    completion.resolve(result(completedText));
    await work.drain();
    expect(read()?.activitySummary).toMatchObject(summary(1));
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("uses committed resident facts for recap authority checks", async () => {
    await messages(2);
    const prompt = "Saved recap prompt marker. ".repeat(40_000);
    await patchSessionEntryCore(scope, () => ({ skillsSnapshot: { prompt, skills: [] } }));
    const before = read()!;
    const { completion, start } = holdCompletion();
    residentProjection = await createSessionRowProjection({ cfg, getConfig: () => cfg });
    await residentProjection.ensureMaterialized();
    await start();
    const queries = observeReads();
    const parse = observeParsing();
    for (let index = 0; index < 50; index += 1) {
      complete.mock.calls[0]![0].assertCurrent?.();
    }
    expect(queries.queries).toHaveLength(0);
    expect(parse.mock.calls.some(([json]) => json.includes("Saved recap prompt marker."))).toBe(
      false,
    );
    queries.restore();
    await patchSessionEntryCore(scope, () => ({ initializationPending: true }), {
      preserveActivity: true,
    });
    expect(() => complete.mock.calls[0]![0].assertCurrent?.()).toThrow(
      "Activity recap lifecycle changed",
    );
    await patchSessionEntryCore(scope, () => ({ initializationPending: undefined }), {
      preserveActivity: true,
    });
    parse.mockRestore();
    completion.resolve(result(completedText));
    const committed = createDeferred();
    changed.mockImplementation(() => committed.resolve());
    const settlementReads = observeReads();
    await withinTest(committed.promise, testSignal);
    const transcriptSql =
      /transcript_events|transcript_rewrite_watermarks|session_transcript_cold_archives/i;
    expect(settlementReads.queries.some((sql) => transcriptSql.test(sql))).toBe(false);
    settlementReads.restore();
    expect(view()?.state).toBe("current");
    const currentRefresh = new AsyncWorkScope();
    await currentRefresh.track(() => terminal(service));
    await currentRefresh.drain();
    expect(read()).toMatchObject({
      sessionId: before.sessionId,
      lifecycleRevision: before.lifecycleRevision,
      updatedAt: before.updatedAt,
      skillsSnapshot: before.skillsSnapshot,
      activitySummary: summary(2),
    });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("refreshes new work, catches up after archiving, and makes no calls for idle metadata changes", async () => {
    const { profile } = await operatorRecaps(["test/utility"]);
    cfg.gateway!.roles!.definitions.member!.sessions = { others: "invited" };
    setRuntimeConfigSnapshot(cfg);
    await assignSessionOwnerInWorker(scope, {
      expectedSessionId: scope.sessionId,
      owner: { type: "human", id: profile.id },
      assignedBy: { type: "system", id: "gateway" },
    });
    await addSessionMemberInWorker(scope, {
      identityId: profile.id,
      addedBy: (await ensureCanonicalGatewayOwnerProfile("Synthetic owner")).id,
    });
    await messages(2);
    const initialWork = new AsyncWorkScope();
    await initialWork.track(() => ensureRecap(target));
    await initialWork.drain();
    await patchSessionEntryCore(scope, () => ({ archivedAt: Date.now(), label: "Archived work" }));
    changed.mockReset();
    const archiveWork = new AsyncWorkScope();
    await archiveWork.track(() =>
      service.handleLifecycle({
        sessionKey: target.key,
        agentId: target.agentId,
        reason: "archive",
      }),
    );
    await archiveWork.drain();
    expect(changed).not.toHaveBeenCalled();
    expectProgress("current", 1);
    await messages(2, 2);
    expectProgress("stale", 1);
    await awaitPublication(() => terminal(service));
    expect(read()?.activitySummary?.coveredMessages).toBe(4);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(read()?.archivedAt).toBeDefined();
  });

  it.each(["reset", "delete"] as const)(
    "rejects a delayed completion after session %s",
    async (kind) => {
      await messages(2);
      const { completion, start } = holdCompletion();
      await start();
      expect(complete).toHaveBeenCalledTimes(1);
      if (kind === "delete") {
        await deleteSessionEntryLifecycle({
          agentId: "main",
          archiveTranscript: false,
          storePath: openOpenClawAgentDatabase({ agentId: "main" }).path,
          target: { canonicalKey: target.key, storeKeys: [target.key] },
        });
      } else {
        await patchSessionEntryCore(scope, () => ({
          lifecycleRevision: "lifecycle-2",
          activitySummary: undefined,
        }));
      }
      completion.resolve(result("Stale outcome must never be published."));
      await vi.waitFor(() => expect(view()?.state).not.toBe("updating"));
      expect(read()?.activitySummary).toBeUndefined();
    },
  );

  it.each(["initialization", "lifecycle", "visibility"] as const)(
    "rejects a recap when %s changes while its write is queued",
    async (change) => {
      await messages(2);
      if (change === "visibility") {
        await patchSessionEntryCore(scope, () => ({
          spawnedBy: "agent:main:main",
          category: "Work",
        }));
      }
      const { completion, start } = holdCompletion();
      await start();

      const database = openOpenClawAgentDatabase({ agentId: scope.agentId });
      const before = read()!;
      const releaseWriter = createDeferred();
      const writerScope = { agentId: scope.agentId, path: database.path };
      releasePending.push(releaseWriter.resolve);
      const blocker = runExclusiveSqliteSessionWrite(
        writerScope,
        async () => {
          await releaseWriter.promise;
          runOpenClawAgentWriteTransaction((current) => {
            writeSessionEntry(current, target.key, {
              ...before,
              ...(change === "initialization"
                ? { initializationPending: true }
                : change === "visibility"
                  ? { category: undefined }
                  : { lifecycleRevision: "lifecycle-2" }),
            });
          }, writerScope);
        },
        "session-entry.patch",
      );
      settlePending.push(blocker);
      completion.resolve(result("Outdated recap must not be stored."));
      await vi.waitFor(() =>
        expect(SQLITE_SESSION_WRITER_QUEUES.get(database.path)?.pending.length).toBeGreaterThan(0),
      );
      const beforeSettlement = changed.mock.calls.length;
      await awaitPublication(releaseWriter.resolve, () => true);
      await blocker;
      expect(changed.mock.calls.length).toBeGreaterThan(beforeSettlement);
      expect(read()?.activitySummary).toBeUndefined();
      expect(view()?.state).not.toBe("current");
      expect(complete).toHaveBeenCalledTimes(1);
      if (change === "initialization") {
        await patchSessionEntryCore(scope, () => ({ initializationPending: undefined }));
        await awaitPublication(() => ensureRecap(target));
        expect(complete).toHaveBeenCalledTimes(2);
      }
    },
  );

  it("keeps a delayed recap from invalidating deletion while its archive is prepared", async () => {
    await initialRecap();
    await messages(2, 2);
    const { completion, start } = holdCompletion();
    await start();
    expect(complete).toHaveBeenCalledTimes(2);

    const materializationStarted = createDeferred();
    const materializationReleased = createDeferred();
    releasePending.push(materializationReleased.resolve);
    archiveMaterializationHook.beforeMaterialize = async () => {
      materializationStarted.resolve();
      await materializationReleased.promise;
    };
    const storePath = currentStore();
    const capturedEntry = read();
    const deletion = runSessionMutation({
      kind: "delete",
      scope: storePath,
      identities: [target.key, scope.sessionId],
      run: () =>
        deleteSessionEntryLifecycle({
          agentId: target.agentId,
          archiveTranscript: true,
          expectedEntry: capturedEntry,
          storePath,
          target: { canonicalKey: target.key, storeKeys: [target.key] },
        }),
    });
    settlePending.push(deletion);
    await materializationStarted.promise;
    await awaitPublication(
      () => completion.resolve(result("This later recap must not interrupt deletion.")),
      () => view()?.state !== "updating",
    );
    const entryDuringDeletion = read();
    materializationReleased.resolve();
    expect(entryDuringDeletion).toEqual(capturedEntry);
    await expect(deletion).resolves.toMatchObject({ deleted: true });
    await service.dispose();
    expect(read()).toBeUndefined();
  });

  it("does not let timeout release a preparation slot or dispatch a late model request", async () => {
    await messages(1);
    const secondTarget = { key: "agent:main:second-recap", agentId: "main" };
    const thirdTarget = { key: "agent:other:third-recap", agentId: "other" };
    cfg.agents!.entries = { main: {}, other: { utilityModel: "test/other" } };
    for (const other of [secondTarget, thirdTarget]) {
      const otherScope = { agentId: other.agentId, sessionKey: other.key, sessionId: other.key };
      await seedConversation(otherScope, "Summarize");
    }
    const firstPreparations = createDeferred<typeof prepared>();
    const nextPreparation = createDeferred<typeof prepared>();
    const slotsOccupied = createDeferred();
    const slotReused = createDeferred();
    prepare
      .mockImplementationOnce(() => firstPreparations.promise)
      .mockImplementationOnce(() => {
        slotsOccupied.resolve();
        return firstPreparations.promise;
      })
      .mockImplementation(() => {
        slotReused.resolve();
        return nextPreparation.promise;
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await ensureRecap(target);
      await ensureRecap(secondTarget);
      await ensureRecap(thirdTarget);
      await withinTest(slotsOccupied.promise, testSignal);
      expect(prepare).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(view()?.state).toBe("updating");
      expect(prepare).toHaveBeenCalledTimes(2);
      firstPreparations.resolve(prepared);
      await withinTest(slotReused.promise, testSignal);
      expect(prepare).toHaveBeenCalledTimes(3);
      expect(complete).not.toHaveBeenCalled();
    } finally {
      const disposal = service.dispose();
      firstPreparations.resolve(prepared);
      nextPreparation.resolve(prepared);
      try {
        await disposal;
      } finally {
        vi.useRealTimers();
      }
    }
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps a replacement owner's pending status when the old service disposes", async () => {
    await messages(1);
    const preparation = createDeferred<typeof prepared>();
    releasePending.push(() => preparation.resolve(prepared));
    prepare.mockImplementation(() => preparation.promise);
    await ensureRecap(target);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
    const oldService = service;
    service = createService();
    const entry = await readSessionEntryReadOnlyInWorker(scope);
    const published = publication();
    await service.ensure(target, entry);
    const oldDisposal = oldService.dispose();
    expect(view()?.state).toBe("updating");
    preparation.resolve(prepared);
    await oldDisposal;
    await published;
    expect(view()?.state).toBe("current");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("enqueues visible conversations through the registered RPC handler and rejects an invalid batch before model work", async () => {
    const conversations = [
      makeConversation(target.key, scope.sessionId),
      makeConversation("agent:main:dashboard:spawned", "spawned-dashboard", {
        spawnedBy: "agent:main:main",
      }),
      makeConversation("agent:main:grouped-child", "spawned-grouped", {
        spawnedBy: "agent:main:main",
        category: "Work",
      }),
    ];
    for (const conversation of conversations) {
      await seedConversation(conversation.scope, "Check the build.", conversation.entry, "request");
    }
    cfg.gateway = { controlUi: { sessionObserver: false } };
    const context = createDirectChatContext({
      getRuntimeConfig: () => cfg,
      sessionActivitySummaries: service,
    });
    const { respond, invoke } = rpc("sessions.activitySummary.ensure", context);
    await invoke({
      sessions: [conversations[1]!.target, { key: "agent:main:missing", agentId: "main" }],
    });
    expect(respond).toHaveBeenLastCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(prepare).not.toHaveBeenCalled();
    const published = publication(() =>
      conversations.every(({ scope: session }) => view(session)?.state === "current"),
    );
    await invoke({ sessions: conversations.map((conversation) => conversation.target) });
    expect(respond).toHaveBeenLastCalledWith(true, {
      sessions: conversations.map((conversation) => ({
        ...conversation.target,
        activitySummary: { state: "updating", canEnsure: true },
      })),
    });
    await published;
    for (const conversation of conversations) {
      expect(read(conversation.scope)).toMatchObject({
        ...conversation.entry,
        activitySummary: summary(1),
      });
    }
    expect(complete).toHaveBeenCalledTimes(conversations.length);
  });

  it("backfills a cold archived transcript through its restoration owner", async () => {
    await messages(2);
    await replaceSessionEntry(scope, { ...read()!, updatedAt: 1, archivedAt: 1 });
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    runOpenClawAgentWriteTransaction(
      ({ db }) => {
        executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<DB>(db)
            .updateTable("session_windows")
            .set({ updated_at: 1, transcript_updated_at: 1 })
            .where("session_id", "=", scope.sessionId),
        );
      },
      { agentId: "main" },
    );
    const maintenance: OpenClawConfig = {
      agents: { entries: { main: {} } },
      session: {
        store: database.path,
        maintenance: { coldStorage: { enabled: true, afterDays: 30 } },
      },
    };
    expect(await runSessionColdStorageMaintenance({ config: maintenance })).toMatchObject({
      archivedTranscripts: 1,
    });
    expect((await getSessionColdStorageStatus(maintenance))[0]?.coldTranscripts).toBe(1);
    const before = read()?.updatedAt;
    await awaitPublication(() => ensureRecap(target));
    expect(read()).toMatchObject({
      activitySummary: { coveredMessages: 2 },
      updatedAt: before,
      archivedAt: 1,
    });
    expect((await getSessionColdStorageStatus(maintenance))[0]?.coldTranscripts).toBe(0);
  });

  it("normalizes alias ownership in list projection and catches context-only terminal outcomes after their plugin scope closes", async () => {
    const { target: aliasTarget, scope: aliasScope } = makeConversation(
      "agent:main:main",
      "alias-session",
    );
    await seedConversation(aliasScope, "Prepare deployment", {}, "alias-request");
    const { completion, start } = holdCompletion();
    const aliasEvent = { sessionKey: "main", agentId: "main", sessionId: aliasScope.sessionId };
    await start(aliasTarget);
    const row = await list({ main: read(aliasScope)! }, { fixtureAgentId: "main" });
    expect(row.sessions[0]?.activitySummary?.state).toBe("updating");
    await awaitPublication(
      () => completion.resolve(result("Prepared the deployment.")),
      () => view(aliasScope)?.state === "current",
    );
    await transcript(
      [
        {
          eventId: "alias-outcome",
          parentId: "alias-request",
          message: {
            role: "assistant",
            content: `Checked build. ${"Detailed output. ".repeat(200)}Waiting for Alex to approve deployment.`,
          },
        },
      ],
      aliasScope,
    );
    registerAgentRunContext("recap-context-run", aliasEvent);
    const plugin = createOwnedTestInstance("finished-run");
    const run = new PluginInvocationScope(plugin.owner!.registry!, [plugin]);
    prepare.mockImplementationOnce(async () => plugin.wrap(() => prepared)());
    run.run(() =>
      service.handleEvent({
        runId: "recap-context-run",
        seq: 1,
        ts: Date.now(),
        stream: "lifecycle",
        data: { phase: "end" },
      }),
    );
    run.release();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
    expect(complete.mock.calls[1]![0].prompt).toContain("Waiting for Alex to approve deployment.");
    expect(complete.mock.calls[1]![0].prompt.length).toBeLessThan(2_000);
  });

  it("projects an identityless pending initialization without failing the Activity list", async () => {
    const key = "agent:main:pending";
    const entry = normalizePersistedSessionEntryShape(
      { sessionId: key, updatedAt: 1 },
      { sessionKey: key },
    );
    expect(entry).toMatchObject({ initializationPending: true });
    expect(entry).not.toHaveProperty("sessionId");
    const listed = await list({ [key]: entry! });
    expect(listed.sessions[0]?.activitySummary).toEqual({ state: "unavailable" });
  });

  it("readmits a relocated store and fences a delayed result from its previous owner", async () => {
    await initialRecap();
    await messages(1, 2);
    const { completion: oldCompletion, start } = holdCompletion();
    complete.mockImplementationOnce(async () => result("Recap from the relocated store."));
    await start();
    expect(complete).toHaveBeenCalledTimes(2);
    await mkdir(testState.path("relocated"));
    const relocatedPath = testState.path("relocated", "openclaw-agent.sqlite");
    const originalDatabase = openOpenClawAgentDatabase({ agentId: "main" });
    const originalScope = { ...scope, storePath: originalDatabase.path };
    await backup(requireNativeSqliteDatabase(originalDatabase.db), relocatedPath);
    cfg = { ...cfg, session: { store: relocatedPath } };
    const relocatedScope = { ...scope, storePath: relocatedPath };
    expect(read(relocatedScope)).toMatchObject({
      sessionId: scope.sessionId,
      lifecycleRevision: read(originalScope)?.lifecycleRevision,
    });
    expect.soft(view(relocatedScope)?.state).toBe("stale");
    await awaitPublication(
      () => ensureRecap(target),
      () => read(relocatedScope)?.activitySummary?.coveredMessages === 3,
    );
    expect(read(relocatedScope)?.activitySummary).toMatchObject({
      coveredMessages: 3,
      text: "Recap from the relocated store.",
    });
    const abortSignal = complete.mock.calls[1]![0].abortSignal;
    expect(abortSignal?.aborted).toBe(true);
    const transportLog = { info: vi.fn(), debug: vi.fn(), warn: vi.fn() };
    emitModelTransportError(transportLog, "model-fetch", "activity recap", abortSignal);
    expect(transportLog.warn).not.toHaveBeenCalled();
    expect(transportLog.debug.mock.calls.concat(transportLog.info.mock.calls)).toEqual([
      ["[model-fetch] aborted activity recap"],
    ]);
    oldCompletion.resolve(result("Outdated store result."));
    await service.dispose();
    expect(read(relocatedScope)?.activitySummary?.text).toBe("Recap from the relocated store.");
    expect(read(originalScope)?.activitySummary).toMatchObject(summary(2));
  });
});
