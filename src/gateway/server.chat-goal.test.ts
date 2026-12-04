import { randomUUID } from "node:crypto";
import path from "node:path";
import { StatementSync } from "node:sqlite";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../agents/harness/registry.js";
import * as runtimePlugins from "../agents/runtime-plugins.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { clearConfigCache, getRuntimeConfig } from "../config/config.js";
import * as goalOperationReads from "../config/sessions/goals-operations-read.js";
import {
  loadSessionEntry,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { waitForGatewayActiveWork } from "../infra/gateway-active-work.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import * as sessionLifecycle from "../sessions/session-controller.lifecycle.js";
import { listRpcSourceEntries } from "../sessions/session-controller.rpc-sources.js";
import {
  resetSessionControllerStateForTest,
  rpcSourceTesting,
} from "../sessions/session-lifecycle-admission.test-support.js";
import { listSessionStateEventsSince } from "../sessions/session-state-events.js";
import { sessionGoalStateKey } from "../shared/session-goal-display.js";
import * as skillLibrarySelection from "../skills/library/selection.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import { handleChatSend } from "./server-methods/chat-send-handler.js";
import * as sessionChangeEvents from "./server-methods/session-change-event.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
  RespondFn,
} from "./server-methods/types.js";
import { pendingChatSendDedupeKey } from "./server-shared.js";
import { registerGoalAutomaticContinuationCases } from "./server.chat-goal-continuation.test-support.js";
import { registerGoalReplacementCases } from "./server.chat-goal-replacement.test-support.js";
import { registerWorkerGoalChatCases } from "./server.chat-goal-workers.test-support.js";
import {
  goalAgentResult,
  expectGuardedCodexResumeRefusals,
  createGoalChatStartRequest,
  expectGoalChatRetryResponses,
  installReplyDispatchHook,
  readGoalChatUserMessages,
  registerGoalChatRestartSettlementCase,
  registerGoalChatOperationCollisionCases,
  registerGoalChatSpawnCases,
} from "./server.chat-goal.test-support.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";
import { createSessionGoalFixture } from "./session-goal.test-support.js";
import { seedDeletedSessionTranscript } from "./session-history-fixture.test-support.js";
import {
  bindSessionRowProjection,
  getSessionRowProjection,
} from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import {
  createGatewaySuiteHarness,
  dispatchInboundMessageMock,
  gatewayReplyMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "./test-helpers.js";
import { getTestPluginRegistry } from "./test-helpers.plugin-registry.js";
import { releaseGatewaySessionStoreFixture } from "./test/server-sessions-resources.test-helpers.js";
import { loseSessionSignalAcknowledgement } from "./test/session-signal-failure.test-support.js";
import { createWorkerSessionPlacementStore } from "./worker-environments/placement-store.js";

const { captureSessionControllerSettlement } = sessionLifecycle;
const runEmbeddedAgent = vi.spyOn(embeddedAgent, "runEmbeddedAgent");

installGatewayTestHooks({ scope: "suite" });
const temporaryDirs = createTempDirTracker();
let sessionKey = "agent:main:main";
const sessionId = "goal-chat-session";
const client: GatewayClient = {
  connId: "goal-chat-ui",
  connect: gatewayConnect(["operator.read", "operator.write", "operator.admin"]),
};
let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;
let context: GatewayRequestContext;
let storePath: string;
let modelStarted = createDeferred();
let modelRelease: Promise<void> = Promise.resolve();

beforeAll(async () => {
  harness = await createGatewaySuiteHarness();
});

afterAll(async () => {
  await harness.close();
});

beforeEach(async () => {
  sessionKey = "agent:main:main";
  storePath = path.join(temporaryDirs.make("openclaw-goal-chat-"), "sessions.json");
  testState.sessionStorePath = storePath;
  await writeSessionStore({
    entries: { main: { sessionId, updatedAt: Date.now(), status: "done" } },
  });
  await prepareGatewayReplyRuntimeForTest({ force: true });
  context = createDirectChatContext({ getRuntimeConfig });
  context.resolveGatewayContext = () => context;
  const projection = await createSessionRowProjection({
    cfg: getRuntimeConfig(),
    getConfig: getRuntimeConfig,
    context,
  });
  bindSessionRowProjection(context, () => projection);
  // Keep reply admission and its cleanup real; only the embedded model execution is mocked.
  gatewayReplyMock.mockImplementation(getReplyFromConfig);
  dispatchInboundMessageMock.mockReset();
  runEmbeddedAgent.mockReset();
  modelStarted = createDeferred();
  modelRelease = Promise.resolve();
  runEmbeddedAgent.mockImplementation(async (params) => {
    modelStarted.resolve(undefined);
    await modelRelease;
    return goalAgentResult(params.sessionId, "Goal work continued.");
  });
});

afterEach(async () => {
  const released = await waitForGatewayActiveWork(30_000);
  expect(released.drained, JSON.stringify(released.snapshot.blockers)).toBe(true);
  resetSessionControllerStateForTest();
  getSessionRowProjection(context)?.dispose();
  for (const dir of temporaryDirs.dirs) {
    await releaseGatewaySessionStoreFixture(dir);
  }
  temporaryDirs.cleanup();
  gatewayReplyMock.mockReset();
  runEmbeddedAgent.mockReset();
  clearConfigCache();
}, 31_000);

function scope() {
  return { agentId: "main", sessionKey, sessionId, storePath };
}

const userMessages = () => readGoalChatUserMessages(scope());

function goalStart(message: string, idempotencyKey: string = randomUUID()) {
  return createGoalChatStartRequest(scope(), message, idempotencyKey);
}

function freshGoalStart(message: string, idempotencyKey?: string) {
  const { sessionId: _sessionId, ...request } = goalStart(message, idempotencyKey);
  return request;
}

async function useFreshSessionStore() {
  await releaseGatewaySessionStoreFixture(path.dirname(storePath));
  storePath = path.join(temporaryDirs.make("openclaw-fresh-goal-chat-"), "sessions.json");
  testState.sessionStorePath = storePath;
  await writeSessionStore({ entries: {} });
  await prepareGatewayReplyRuntimeForTest({ force: true });
  expect(loadSessionEntry(scope())).toBeUndefined();
}

async function rpc(
  method:
    | "chat.send"
    | "chat.history"
    | "chat.abort"
    | "sessions.abort"
    | "sessions.goal.update"
    | "users.setRole",
  params: Record<string, unknown>,
  onResponse?: RespondFn,
  requestClient: GatewayClient = client,
) {
  const respond = vi.fn<RespondFn>((...response) => onResponse?.(...response));
  await handleGatewayRequest({
    req: { type: "req", id: "goal-chat-rpc", method, params },
    context,
    client: requestClient,
    respond,
    isWebchatConnect: () => true,
  });
  return respond;
}

async function waitForDispatchEnd() {
  await captureSessionControllerSettlement({
    scope: storePath,
    identities: [sessionKey, sessionId],
  });
  expectNoChatSources();
}

function expectNoChatSources() {
  expect(
    listRpcSourceEntries().some(([, source]) => source.input.target?.storeScope === storePath),
  ).toBe(false);
}

async function withHeldModel(run: () => Promise<void>) {
  const release = createDeferred();
  modelRelease = release.promise;
  try {
    await run();
  } finally {
    release.resolve();
    await waitForDispatchEnd();
  }
}

function profileClient(profileId: string): GatewayClient {
  return {
    ...client,
    authenticatedUserProfile: gatewayProfile(profileId),
  };
}

async function expectNoDispatch() {
  expect(userMessages()).toEqual([]);
  expect(runEmbeddedAgent).not.toHaveBeenCalled();
  expectNoChatSources();
}

async function waitForModelRun(count = 1) {
  await Promise.race([
    modelStarted.promise,
    captureSessionControllerSettlement({ scope: storePath, identities: [sessionKey, sessionId] }),
  ]);
  expect(context.logGateway.error).not.toHaveBeenCalled();
  let failureDiagnostic: string | undefined;
  if (runEmbeddedAgent.mock.calls.length !== count) {
    const entry = loadSessionEntry(scope());
    failureDiagnostic = JSON.stringify({
      warningCount: vi.mocked(context.logGateway.warn).mock.calls.length,
      rpcSources: rpcSourceTesting.size,
      admissionScopes: [...sessionLifecycle.collectSessionControllerTargets()]
        .filter(([, identities]) => identities.has(sessionKey))
        .slice(0, 5)
        .map(([activeScope, identities]) => ({
          file: path.basename(activeScope),
          matchesExpected: activeScope === storePath,
          identityCount: identities.size,
          includesExpectedSessionId: identities.has(sessionId),
        })),
      dedupe: [...context.dedupe]
        .filter(([key]) => key.startsWith("chat:"))
        .slice(0, 5)
        .map(([key, cached]) => ({
          key,
          ok: cached.ok,
          status: isRecord(cached.payload) ? cached.payload.status : undefined,
          error: cached.error && { code: cached.error.code, message: cached.error.message },
        })),
      entry: entry && {
        sessionId: entry.sessionId,
        lifecycleRevision: entry.lifecycleRevision,
        status: entry.status,
        lastRunId: entry.lastRunId,
        abortedLastRun: entry.abortedLastRun,
      },
    });
  }
  expect(runEmbeddedAgent.mock.calls, failureDiagnostic).toHaveLength(count);
}

function sendOptions(
  params: Record<string, unknown>,
  respond: RespondFn,
  overrides: Partial<GatewayRequestHandlerOptions> = {},
): GatewayRequestHandlerOptions {
  return {
    req: { type: "req", id: "goal-chat-direct", method: "chat.send", params },
    params,
    client,
    context,
    respond,
    isWebchatConnect: () => true,
    ...overrides,
  };
}

function holdGoalReceipt() {
  const lookup = goalOperationReads.lookupSessionGoalOperation;
  const entered = createDeferred<Awaited<ReturnType<typeof lookup>>>();
  const release = createDeferred();
  const spy = vi
    .spyOn(goalOperationReads, "lookupSessionGoalOperation")
    .mockImplementationOnce(async (options) => {
      const receipt = await lookup(options);
      entered.resolve(receipt);
      await release.promise;
      return receipt;
    });
  return { entered, release, spy };
}

describe("Goal chat admission and continuation", () => {
  registerGoalChatSpawnCases({
    scope,
    runEmbeddedAgent,
    rpc,
    setSessionKey: (key) => {
      sessionKey = key;
    },
  });

  registerGoalAutomaticContinuationCases(scope, runEmbeddedAgent, rpc, goalStart, userMessages);
  registerGoalReplacementCases(scope, runEmbeddedAgent, rpc, goalStart, () => context, client);

  registerGoalChatRestartSettlementCase({
    scope,
    createStorePath() {
      storePath = path.join(
        temporaryDirs.make("openclaw-fresh-goal-chat-"),
        "openclaw-agent.sqlite",
      );
      testState.sessionStorePath = storePath;
      return storePath;
    },
    send: (request) => rpc("chat.send", request),
    assertOneModelRun: () => expect(runEmbeddedAgent).toHaveBeenCalledTimes(1),
  });
  it("starts the first message as a Goal with an ACP-scoped hook and replays without a second session or run", async () => {
    await useFreshSessionStore();
    const acpDispatch = installReplyDispatchHook(["acp"]);
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const profile = ensureProfileForEmail("goal-first-message@example.test");
    const requestClient = profileClient(profile.id);
    const request = freshGoalStart("/stop", sessionId);
    const placements = createWorkerSessionPlacementStore();
    context.workerSessionPlacementService = placements;
    // The provisional run ID is not the new Goal incarnation. Its worker placement
    // must not make the fresh local session ineligible for durable admission.
    const provisionalPlacement = await placements.startDispatch({
      agentId: "main",
      sessionKey,
      sessionId: request.idempotencyKey,
    });
    expect(provisionalPlacement.state).toBe("requested");
    let entryAtAck: SessionEntry | undefined;
    let messagesAtAck: ReturnType<typeof userMessages> = [];
    const creationEvents = async () =>
      (await listSessionStateEventsSince(sessionKey, "main", 0)).events.filter(
        (event) =>
          event.sessionId === entryAtAck?.sessionId &&
          (event.kind === "created" || event.kind === "goal_changed"),
      );
    let eventsAtAck: ReturnType<typeof creationEvents> = Promise.resolve([]);
    try {
      await withHeldModel(async () => {
        const signal = loseSessionSignalAcknowledgement();
        const started = await rpc(
          "chat.send",
          request,
          (ok) => {
            if (ok) {
              entryAtAck = loadSessionEntry(scope());
              messagesAtAck = userMessages();
              eventsAtAck = creationEvents();
            }
          },
          requestClient,
        ).finally(signal.restore);
        const acknowledgedEvents = await eventsAtAck;
        expect(entryAtAck, "fresh Goal commits its own local incarnation").toMatchObject({
          sessionId: expect.any(String),
          goal: { objective: request.message, status: "active" },
        });
        expect(entryAtAck?.status).toBeUndefined();
        expect(signal.attempts()).toBe(2);
        expect(started.mock.calls).toEqual([
          [
            true,
            expect.objectContaining({ status: "started", runId: sessionId }),
            undefined,
            expect.anything(),
          ],
        ]);
        expect(entryAtAck?.sessionId).not.toBe(request.idempotencyKey);
        expect(messagesAtAck).toEqual([
          expect.objectContaining({ role: "user", content: request.message }),
        ]);
        expect(messagesAtAck[0]).not.toHaveProperty("display", false);
        expect(acknowledgedEvents.map((event) => event.kind)).toEqual(["created", "goal_changed"]);
        await waitForModelRun();
        expect(runEmbeddedAgent.mock.calls[0]?.[0].prompt).toContain(request.message);
        context.dedupe.clear();
        const reads = observeSqliteReadSql(StatementSync.prototype);
        try {
          const replay = await rpc("chat.send", request, undefined, requestClient);
          expect(replay.mock.calls[0]?.[1]).toMatchObject({ replayed: true, runId: sessionId });
          expect(reads.queries.filter((sql) => sql.includes("session_goal_operations"))).toEqual(
            [],
          );
        } finally {
          reads.restore();
        }
        expect(userMessages()).toHaveLength(1);
        expect(runEmbeddedAgent).toHaveBeenCalledOnce();
        expect(await creationEvents()).toEqual(acknowledgedEvents);
        expect(acpDispatch).not.toHaveBeenCalled();
        expect(loadSessionEntry(scope())?.sessionId).toBe(entryAtAck?.sessionId);
        const placementFacts = await placements.readProjection([request.idempotencyKey], {
          current: true,
        });
        expect(placementFacts.placements.get(request.idempotencyKey)).toMatchObject({
          agentId: "main",
          sessionKey,
          sessionId: request.idempotencyKey,
          state: "requested",
          generation: provisionalPlacement.generation,
        });
      });
    } finally {
      await placements.retireSessionPlacementAsync({
        sessionId: request.idempotencyKey,
        expectedState: "requested",
        expectedGeneration: provisionalPlacement.generation,
      });
    }
  });

  it("keeps an unscoped reply-dispatch hook from admitting a fresh Goal", async () => {
    await useFreshSessionStore();
    const dispatch = installReplyDispatchHook();
    const response = await rpc("chat.send", freshGoalStart("Wait for a replay-safe dispatch"));
    expect(response.mock.calls[0]?.[0]).toBe(false);
    expect(response.mock.calls[0]?.[2]).toMatchObject({
      code: "INVALID_REQUEST",
      message: expect.stringContaining("recoverable history"),
      details: { reason: "goal-invalid" },
    });
    expect(loadSessionEntry(scope())).toBeUndefined();
    await expectNoDispatch();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("does not revive another deleted session's retained window through a Goal retry ID", async () => {
    await useFreshSessionStore();
    const retainedScope = {
      ...scope(),
      sessionKey: "agent:main:retained-goal-history",
      sessionId: randomUUID(),
    };
    await seedDeletedSessionTranscript(
      { ...retainedScope, storePath },
      "Keep this deleted conversation's history unchanged.",
    );
    expect(loadSessionEntry(retainedScope)).toBeUndefined();
    const retainedEvents = loadTranscriptEventsSync(retainedScope);
    expect(retainedEvents.length).toBeGreaterThan(0);
    const request = freshGoalStart("Start a separate Goal", retainedScope.sessionId);
    await withHeldModel(async () => {
      const response = await rpc("chat.send", request);
      expect(response.mock.calls[0]?.[0]).toBe(true);
      const created = loadSessionEntry(scope());
      expect(created?.sessionId).toEqual(expect.any(String));
      expect(created?.sessionId).not.toBe(retainedScope.sessionId);
      expect(created?.goal?.objective).toBe(request.message);
      expect(userMessages()).toEqual([expect.objectContaining({ content: request.message })]);
      expect(loadSessionEntry(retainedScope)).toBeUndefined();
      expect(loadTranscriptEventsSync(retainedScope)).toEqual(retainedEvents);
      await waitForModelRun();
    });
  });

  it("rejects a supplied stale session ID instead of creating a fresh Goal", async () => {
    await useFreshSessionStore();
    const response = await rpc("chat.send", goalStart("Do not recreate the old session"));
    expect(response.mock.calls[0]?.[0]).toBe(false);
    expect(response.mock.calls[0]?.[2]).toMatchObject({ code: "INVALID_REQUEST" });
    expect(loadSessionEntry(scope())).toBeUndefined();
    await expectNoDispatch();
  });

  it.each(["creation revoked", "sandbox now required"] as const)(
    "leaves no fresh Goal when %s after admission",
    async (change) => {
      await useFreshSessionStore();
      const profile = ensureProfileForEmail(`goal-${change.replaceAll(" ", "-")}@example.test`);
      const requestClient = profileClient(profile.id);
      const initialConfig = context.getRuntimeConfig();
      const nextConfig: OpenClawConfig = {
        ...initialConfig,
        gateway: {
          ...initialConfig.gateway,
          roles: {
            default: "goal-operator",
            definitions: {
              "goal-operator": {
                agents: change === "creation revoked" ? [] : ["main"],
                sessions: { others: "write" },
                scopes: ["operator.read", "operator.write"],
                ...(change === "sandbox now required" ? { sandbox: "required" as const } : {}),
              },
            },
          },
        },
      };
      const params = freshGoalStart("Only start under the current creator policy");
      const respond = vi.fn<RespondFn>();
      await handleChatSend(sendOptions(params, respond, { client: requestClient }), async () => {
        context.getRuntimeConfig = () => nextConfig;
        return true;
      });
      expect(respond.mock.calls[0]?.[0]).toBe(false);
      expect(respond.mock.calls[0]?.[2]?.message).toMatch(
        change === "creation revoked"
          ? /Your role on this Gateway does not include this agent/
          : /creation policy changed/,
      );
      expect(loadSessionEntry(scope())).toBeUndefined();
      await expectNoDispatch();
    },
  );

  registerWorkerGoalChatCases(scope, runEmbeddedAgent, rpc, () => context, client);

  registerGoalChatOperationCollisionCases({
    scope,
    goalStart,
    rpc,
    withHeldModel,
    userMessages,
    waitForModelRun,
  });

  it("releases rejected admission and accepts an unchanged retry", async () => {
    const params = goalStart("Finish the release checklist");
    const respond = vi.fn<RespondFn>();
    await handleChatSend(sendOptions(params, respond), async () => false);
    expect(loadSessionEntry(scope())?.goal).toBeUndefined();
    await expectNoDispatch();
    const retried = await rpc("chat.send", params);
    expect(retried.mock.calls[0]?.[0]).toBe(true);
    await waitForModelRun();
    await waitForDispatchEnd();
  });

  it("leaves no admission when a delayed receipt lookup fails", async () => {
    const entered = createDeferred();
    const release = createDeferred();
    const lookupSpy = vi
      .spyOn(goalOperationReads, "lookupSessionGoalOperation")
      .mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        throw new Error("Goal receipt reader failed.");
      });
    const params = goalStart("Wait for the receipt before reserving this Goal");
    const respond = vi.fn<RespondFn>();
    const pending = handleChatSend(sendOptions(params, respond));
    try {
      await awaitGateBeforeSettlement(entered.promise, pending, "Goal receipt lookup was skipped.");
      expect(context.dedupe.size).toBe(0);
      expect(respond).not.toHaveBeenCalled();
      release.resolve();
      await expect(pending).rejects.toThrow("Goal receipt reader failed.");
      expect(loadSessionEntry(scope())?.goal).toBeUndefined();
      expect(context.dedupe.size).toBe(0);
      expect(respond).not.toHaveBeenCalled();
      await expectNoDispatch();
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
      lookupSpy.mockRestore();
    }
  });

  it.each(["expired", "replaced"] as const)(
    "does not register a fresh Goal after its reservation is %s during skill selection",
    async (change) => {
      await useFreshSessionStore();
      const profile = ensureProfileForEmail(`goal-selection-${change}@example.test`);
      const entered = createDeferred();
      const release = createDeferred();
      const seed = skillLibrarySelection.seedSkillLibrarySelection;
      const seedSpy = vi
        .spyOn(skillLibrarySelection, "seedSkillLibrarySelection")
        .mockImplementationOnce(async (...args) => {
          const selected = await seed(...args);
          entered.resolve();
          await release.promise;
          return selected;
        });
      const request = freshGoalStart("Keep this fresh Goal bound to its pending reservation");
      const pending = rpc("chat.send", request, undefined, profileClient(profile.id));
      const key = pendingChatSendDedupeKey(request.idempotencyKey);
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "Fresh Goal skipped skill selection.",
        );
        const reservation = context.dedupe.get(key);
        if (!reservation || !isRecord(reservation.payload)) {
          throw new Error("Expected the fresh Goal's pending reservation.");
        }
        context.dedupe.set(key, {
          ...reservation,
          payload: {
            ...reservation.payload,
            ...(change === "expired" ? { expiresAtMs: 1 } : { attemptId: "successor-attempt" }),
          },
        });
        release.resolve();
        const response = await pending;
        expect(response.mock.calls[0]?.[1]).toMatchObject(
          change === "expired"
            ? { status: "timeout", summary: "aborted" }
            : { status: "in_flight" },
        );
        expect(loadSessionEntry(scope())).toBeUndefined();
        await expectNoDispatch();
        expect(sessionLifecycle.isSessionControllerWorkActive(storePath, [sessionKey])).toBe(false);
        if (change === "replaced") {
          expect(context.dedupe.get(key)?.payload).toMatchObject({
            attemptId: "successor-attempt",
          });
        }
      } finally {
        release.resolve();
        await pending;
        seedSpy.mockRestore();
      }
    },
  );

  it("rejects a prepared retry receipt after its session is rebound", async () => {
    const request = goalStart("Keep this receipt bound to its original session");
    const started = await rpc("chat.send", request);
    expect(started.mock.calls[0]?.[0]).toBe(true);
    await waitForModelRun();
    await waitForDispatchEnd();
    context.dedupe.clear();

    const { entered, release, spy } = holdGoalReceipt();
    const pending = rpc("chat.send", request);
    try {
      const receipt = await awaitGateBeforeSettlement(
        entered.promise,
        pending,
        "Goal retry skipped its receipt lookup.",
      );
      expect(receipt).toMatchObject({ runId: request.idempotencyKey });
      const reboundSessionId = randomUUID();
      await patchSessionEntryCore(scope(), () => ({ sessionId: reboundSessionId }));
      release.resolve();
      const response = await pending;
      expect(response).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          details: expect.objectContaining({ code: "SESSION_MUTATION_AUTHORIZATION_CHANGED" }),
        }),
      );
      expect(loadSessionEntry(scope())?.sessionId).toBe(reboundSessionId);
      expectNoChatSources();
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
      spy.mockRestore();
    }
  });

  it("keeps simultaneous identical Goal retries to one durable turn and dispatch", async () => {
    const request = goalStart("Finish the release checklist", "goal-identical-retry");
    await withHeldModel(async () => {
      const responses = await Promise.all([rpc("chat.send", request), rpc("chat.send", request)]);
      const goal = loadSessionEntry(scope())?.goal;
      expect(goal?.objective).toBe(request.message);
      expectGoalChatRetryResponses(responses, request.idempotencyKey, goal?.id);
      await waitForModelRun();
      const replay = await rpc("chat.send", request);
      expect(replay.mock.calls[0]?.[1]).toMatchObject({ replayed: true, goalId: goal?.id });
      expect(userMessages()).toEqual([expect.objectContaining({ content: request.message })]);
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    });
  });

  it("replays an identical Goal request committed during its first receipt lookup", async () => {
    const request = goalStart("Replay the Goal committed while this lookup was pending");
    const { entered, release, spy } = holdGoalReceipt();
    const pending = rpc("chat.send", request);
    try {
      expect(
        await awaitGateBeforeSettlement(
          entered.promise,
          pending,
          "Goal request skipped its receipt lookup.",
        ),
      ).toBeUndefined();
      const started = await rpc("chat.send", request);
      expect(started.mock.calls[0]?.[0]).toBe(true);
      await waitForModelRun();
      await waitForDispatchEnd();
      expect(context.dedupe.get(`chat:${request.idempotencyKey}`)?.payload).toMatchObject({
        status: "ok",
      });
      release.resolve();
      const stale = await pending;
      expect(stale.mock.calls[0]?.[0]).toBe(true);
      expect(stale.mock.calls[0]?.[1]).toMatchObject({
        replayed: true,
        runId: request.idempotencyKey,
        goalId: loadSessionEntry(scope())?.goal?.id,
      });
      const replay = await rpc("chat.send", request);
      expect(replay.mock.calls[0]?.[1]).toMatchObject({
        replayed: true,
        runId: request.idempotencyKey,
        goalId: loadSessionEntry(scope())?.goal?.id,
      });
      expect(userMessages()).toEqual([expect.objectContaining({ content: request.message })]);
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await pending.catch(() => undefined);
      spy.mockRestore();
    }
  });

  it("keeps a Goal aborted before persistence definitively rejected on retry", async () => {
    const params = goalStart("Cancel this Goal before its durable receipt exists");
    const respond = vi.fn<RespondFn>();
    await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
      handleChatSend(sendOptions(params, respond), async () => {
        const aborted = await rpc("chat.abort", { sessionKey, runId: params.idempotencyKey });
        expect(aborted.mock.calls[0]?.[1]).toMatchObject({ aborted: true });
        return true;
      }),
    );
    expect(respond.mock.calls[0]?.[1]).toMatchObject({ status: "timeout", summary: "aborted" });
    const retry = await rpc("chat.send", params);
    expect(retry.mock.calls[0]?.[2]).toMatchObject({
      code: "INVALID_REQUEST",
      details: { reason: "goal-operation-conflict" },
    });
    expect(loadSessionEntry(scope())?.goal).toBeUndefined();
    await expectNoDispatch();
  });

  it("does not let ordinary chat displace a Goal reservation with the same run ID", async ({
    signal,
  }) => {
    const releaseWriter = createDeferred();
    const entered = createDeferred();
    const beginAdmission = sessionLifecycle.beginSessionEffect;
    using _ = vi.spyOn(sessionLifecycle, "beginSessionEffect").mockImplementationOnce((params) => {
      const revalidate = params.revalidateAllowed;
      if (!revalidate) {
        throw new Error("Expected writer-ordered chat admission validation");
      }
      return beginAdmission({
        ...params,
        revalidateAllowed: () => {
          entered.resolve();
          return releaseWriter.promise.then(revalidate);
        },
      });
    });
    const request = goalStart("Finish the release checklist", "goal-chat-collision");
    const goal = rpc("chat.send", request);
    try {
      const waiting = awaitGateBeforeSettlement(entered.promise, goal, "Goal skipped admission");
      await withinTest(waiting, signal);
      expect(sessionLifecycle.isSessionControllerWorkActive(storePath, [sessionId])).toBe(true);
      await withinTest(
        rpc("chat.send", {
          sessionKey,
          sessionId,
          message: "An ordinary chat message",
          idempotencyKey: request.idempotencyKey,
        }),
        signal,
      );
      releaseWriter.resolve(undefined);
      const result = await goal;
      expect(result.mock.calls[0]?.[0]).toBe(true);
      await waitForModelRun();
      expect(loadSessionEntry(scope())?.goal?.objective).toBe(request.message);
      expect(userMessages()).toEqual([expect.objectContaining({ content: request.message })]);
    } finally {
      releaseWriter.resolve(undefined);
      await goal.catch(() => undefined);
      await waitForDispatchEnd();
    }
  });

  it("rejects stale Goal resume after another client edits the paused objective", async () => {
    const goal = createSessionGoalFixture(randomUUID(), "Original checklist", { status: "paused" });
    await patchSessionEntryCore(scope(), () => ({ goal }));
    const target = { sessionKey, sessionId, goalId: goal.id, issuedAtMs: Date.now() };
    const delayed = {
      ...target,
      operationId: randomUUID(),
      action: "resume",
      expectedGoalStateHash: sha256Hex(sessionGoalStateKey(goal)),
    };
    const edited = await rpc(
      "sessions.goal.update",
      { ...target, operationId: randomUUID(), action: "edit", objective: "Edited checklist" },
      undefined,
      { ...client, connId: "goal-chat-other-ui" },
    );
    expect(edited.mock.calls[0]?.[0]).toBe(true);
    // Two revisions can share one millisecond.
    await patchSessionEntryCore(scope(), (entry) => ({
      goal: { ...entry.goal!, updatedAt: goal.updatedAt },
    }));
    const rejected = await rpc("sessions.goal.update", delayed);
    expect(rejected.mock.calls[0]?.[0]).toBe(false);
    expect(rejected.mock.calls[0]?.[2]).toMatchObject({
      details: { code: "GOAL_OPERATION_REJECTED", reason: "goal-rebound" },
    });
    expect(loadSessionEntry(scope())?.goal).toMatchObject({
      id: goal.id,
      objective: "Edited checklist",
      status: "paused",
    });
    await expectNoDispatch();
  });

  it.each(["openclaw", "codex", "codex-unrecorded"] as const)(
    "resumes the same completed Goal once with %s",
    async (harnessId) => {
      const objective = "Finish the release checklist";
      const profile = ensureProfileForEmail("goal-participant@example.test");
      const requestClient = profileClient(profile.id);
      requestClient.internal = {
        authenticatedOperator: true,
        controlUiAdmin: true,
        operatorAccessAuthority: null,
      };
      requestClient.authPolicy = captureGatewayAuthPolicy(context.getRuntimeConfig(), {
        role: "operator",
        authMethod: "token",
      });
      const startRequest = goalStart(objective);
      const started = await rpc("chat.send", startRequest, undefined, requestClient);
      expect(started.mock.calls[0]?.[0]).toBe(true);
      await waitForModelRun();
      await waitForDispatchEnd();
      const startReplay = await rpc("chat.send", startRequest, undefined, requestClient);
      expect(startReplay.mock.calls[0]?.[1]).toMatchObject({ replayed: true });
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
      const goal = loadSessionEntry(scope())?.goal;
      expect(goal).toBeDefined();
      const runtimeSpies: Array<{ mockRestore(): void }> = [];
      const infer = vi.fn(() => modelStarted.resolve(undefined));
      if (harnessId !== "openclaw") {
        registerAgentHarness({
          id: "codex",
          label: "Local Codex fixture",
          supports: () => ({ supported: true, priority: 100 }),
          runAttempt: async () => {
            throw new Error("provider transport is simulated");
          },
        });
        getTestPluginRegistry().agentHarnesses.push({
          pluginId: "codex",
          source: "fixture",
          harness: getRegisteredAgentHarness("codex")!.harness,
        });
        runtimeSpies.push(
          vi
            .spyOn(runtimePlugins, "loadAgentRuntimePluginRegistryHandle")
            .mockReturnValue(getTestPluginRegistry()),
          vi
            .spyOn(runtimePlugins, "loadAgentRuntimePluginRegistryHandleAsync")
            .mockResolvedValue(getTestPluginRegistry()),
        );
        const config: OpenClawConfig = structuredClone(getRuntimeConfig());
        config.plugins ??= {};
        config.plugins.entries = { ...config.plugins.entries, codex: { enabled: true } };
        config.agents ??= {};
        config.agents.entries = {
          ...config.agents.entries,
          main: { ...config.agents.entries?.main, nativeRuntimeConsent: ["codex"] },
        };
        await prepareGatewayReplyRuntimeForTest({ force: true, config });
        runEmbeddedAgent.mockImplementation(async (params) => {
          await params.userTurnTranscriptRecorder?.persistApproved();
          expect(loadSessionEntry(scope())?.goal).toMatchObject({
            id: goal?.id,
            objective,
            status: "active",
          });
          infer();
          return goalAgentResult(params.sessionId, "Goal work continued.");
        });
      }
      try {
        await patchSessionEntryCore(scope(), (entry) => ({
          status: "done",
          agentHarnessId: harnessId === "codex-unrecorded" ? undefined : harnessId,
          agentRuntimeOverride: harnessId === "codex-unrecorded" ? "codex" : undefined,
          modelSelectionLocked: harnessId === "codex",
          goal: entry.goal
            ? { ...entry.goal, status: "complete", completedAt: Date.now() }
            : undefined,
        }));
        const saved = loadSessionEntry(scope())!;
        expect(saved.agentHarnessId).toBe(harnessId === "codex-unrecorded" ? undefined : harnessId);
        const before = saved.goal!;
        const request = {
          sessionKey,
          sessionId,
          goalId: goal?.id,
          action: "resume",
          ...(harnessId === "codex-unrecorded"
            ? {}
            : { expectedGoalStateHash: sha256Hex(sessionGoalStateKey(before)) }),
          note: "Prioritize the changelog; keep /stop as quoted text.",
          operationId: randomUUID(),
          issuedAtMs: Date.now(),
        };
        const expectedRuns = harnessId === "codex" ? 3 : 2;
        if (harnessId === "codex") {
          await expectGuardedCodexResumeRefusals({
            scope: scope(),
            goal: before,
            request,
            update: (params) => rpc("sessions.goal.update", params, undefined, requestClient),
            waitForDispatchEnd,
            runEmbeddedAgent,
            infer,
          });
        }
        modelStarted = createDeferred();
        const emit = sessionChangeEvents.emitSessionsChanged;
        const notification = vi
          .spyOn(sessionChangeEvents, "emitSessionsChanged")
          .mockImplementation((ctx, payload, options) => {
            emit(ctx, payload, options);
            if (payload.reason === "goal") {
              throw new Error("Synthetic Goal notification failure after commit");
            }
          });
        let resumed: Awaited<ReturnType<typeof rpc>>;
        let resumeEntryAtAck: InternalSessionEntry | undefined;
        try {
          resumed = await rpc(
            "sessions.goal.update",
            request,
            (ok) => {
              if (ok) {
                resumeEntryAtAck = loadSessionEntry(scope());
              }
            },
            requestClient,
          );
        } finally {
          notification.mockRestore();
        }
        expect(resumed).toHaveBeenCalledWith(
          true,
          expect.objectContaining({
            status: "started",
            runId: request.operationId,
            goalId: goal?.id,
          }),
          undefined,
          expect.anything(),
        );
        expect(resumeEntryAtAck?.goal).toMatchObject({
          id: goal?.id,
          status: "active",
        });
        await waitForModelRun(expectedRuns);
        await waitForDispatchEnd();
        expect(loadSessionEntry(scope())?.goal).toMatchObject({
          id: goal?.id,
          status: "active",
          createdAt: goal?.createdAt,
        });
        expect(loadSessionEntry(scope())?.goal?.completedAt).toBeUndefined();
        expect(userMessages()).toEqual([
          expect.objectContaining({ content: objective }),
          expect.objectContaining({
            display: false,
            provenance: expect.objectContaining({ kind: "internal_system" }),
          }),
        ]);
        if (harnessId === "openclaw") {
          expect(runEmbeddedAgent.mock.calls[1]?.[0].currentInboundContext?.text).toContain(
            objective,
          );
        }
        expect(runEmbeddedAgent.mock.lastCall?.[0].prompt).toContain(request.note);
        expect(runEmbeddedAgent.mock.lastCall?.[0].prompt).toContain("call get_goal");
        const history = await rpc("chat.history", { sessionKey });
        expect(history.mock.calls[0]?.[0]).toBe(true);
        const result = history.mock.calls[0]?.[1] as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        expect(result.messages?.filter((message) => message.role === "user")).toEqual([
          expect.objectContaining({ content: objective }),
        ]);
        const replay = await rpc("sessions.goal.update", request, undefined, requestClient);
        expect(replay.mock.calls[0]?.[1]).toMatchObject({
          replayed: true,
          runId: request.operationId,
        });
        expect(runEmbeddedAgent).toHaveBeenCalledTimes(expectedRuns);
        expect(userMessages()).toHaveLength(2);
      } finally {
        for (const spy of runtimeSpies) {
          spy.mockRestore();
        }
      }
    },
  );
});
