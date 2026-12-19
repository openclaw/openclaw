import { randomUUID } from "node:crypto";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { AgentHarnessPreflightError } from "../agents/harness/errors.js";
import { registerAgentHarness, getRegisteredAgentHarness } from "../agents/harness/registry.js";
import { resetStickySessionFallbacksForTest } from "../agents/model-fallback-sticky.test-support.js";
import * as runtimePlugins from "../agents/runtime-plugins.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import { getRuntimeConfig } from "../config/config.js";
import { createSessionGoal } from "../config/sessions/goals.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { readSessionEntryInWorker } from "../config/sessions/session-entry-read-runtime.js";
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
import * as skillLibrarySelection from "../skills/library/selection.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import { progressCardStore } from "./progress-card-store.js";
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
import {
  goalAgentResult,
  createGoalChatStartRequest,
  expectGoalChatRetryResponses,
  installReplyDispatchHook,
  readGoalChatUserMessages,
  registerGoalChatRestartSettlementCase,
  registerGoalChatOperationCollisionCases,
  registerGoalChatSpawnCases,
} from "./server.chat-goal.test-support.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";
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

declare module "vitest" {
  export interface TaskMeta {
    goalSessionStore?: "empty";
  }
}

const emptySessionFixture = { meta: { goalSessionStore: "empty" } } as const;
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

beforeEach(async ({ task }) => {
  const empty = task.meta.goalSessionStore === "empty";
  sessionKey = "agent:main:main";
  storePath = path.join(
    temporaryDirs.make(empty ? "openclaw-fresh-goal-chat-" : "openclaw-goal-chat-"),
    "sessions.json",
  );
  testState.sessionStorePath = storePath;
  await writeSessionStore({
    entries: empty ? {} : { main: { sessionId, updatedAt: Date.now(), status: "done" } },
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

async function rpc(
  method:
    | "chat.send"
    | "chat.history"
    | "progressCard.refresh"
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

describe("Goal chat admission and continuation", () => {
  it("starts a Goal after an interrupted chat without replacing its history or replaying work", async () => {
    const previousMessage = "Inspect the rendering performance before making changes.";
    await appendTranscriptMessage(scope(), {
      message: { role: "user", content: previousMessage },
    });
    await patchSessionEntryCore(scope(), () => ({ abortedLastRun: true }));
    expect(loadSessionEntry(scope())).toMatchObject({ sessionId, abortedLastRun: true });
    expect(loadSessionEntry(scope())?.goal).toBeUndefined();

    runEmbeddedAgent.mockImplementationOnce(async (params) => {
      await patchSessionEntryCore(scope(), (entry) => ({
        goal: entry.goal && { ...entry.goal, status: "complete", completedAt: Date.now() },
      }));
      return goalAgentResult(params.sessionId, "Rendering verified.");
    });
    const request = goalStart("Fix the rendering and verify the result.");
    const started = await rpc("chat.send", request);
    expect(started.mock.calls[0]).toMatchObject({
      0: true,
      1: { status: "started", runId: request.idempotencyKey },
    });
    await waitForDispatchEnd();
    expect(loadSessionEntry(scope())).toMatchObject({
      sessionId,
      abortedLastRun: false,
      goal: { objective: request.message, status: "complete" },
    });
    expect(userMessages()).toEqual([
      expect.objectContaining({ content: previousMessage }),
      expect.objectContaining({ content: request.message }),
    ]);
    const goalId = loadSessionEntry(scope())?.goal?.id;
    const retried = await rpc("chat.send", request);
    expect(retried.mock.calls[0]?.[0]).toBe(true);
    expect(retried.mock.calls[0]?.[1]).toMatchObject({ runId: request.idempotencyKey });
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    expect(userMessages()).toHaveLength(2);
    expect(loadSessionEntry(scope())?.goal?.id).toBe(goalId);
  });

  registerGoalChatSpawnCases({
    scope,
    runEmbeddedAgent,
    rpc,
    setSessionKey: (key) => {
      sessionKey = key;
    },
  });

  it.each([
    { queued: false, refused: false },
    { queued: true, refused: false },
    { queued: false, refused: true },
    { queued: true, refused: true },
    { queued: false, refused: false, source: "auto" },
    { queued: true, refused: false, source: "user" },
    { queued: false, refused: false, source: "legacy" },
  ] as const)(
    "keeps progress refresh on its route (queued=$queued, refused=$refused, source=$source)",
    async (scenario) => {
      const { queued, refused } = scenario;
      const source = "source" in scenario ? scenario.source : undefined;
      const native = "acp-opencode";
      const primary = native + "/selected";
      const backup = "openai/gpt-4o";
      const previous = testState.agentConfig;
      onTestFinished(() => {
        testState.agentConfig = previous;
      });
      registerAgentHarness({
        id: native,
        label: "OpenCode",
        executionEnvironment: "host-only",
        conversationToolPolicyNativeTools: ["browser"],
        supports: ({ provider }) =>
          provider === native
            ? { supported: true }
            : { supported: false, reason: "Other provider" },
        runAttempt: async () => {
          throw new Error("Unexpected native provider call");
        },
      });
      testState.agentConfig = {
        model: { primary, fallbacks: [backup] },
        models: { [primary]: { agentRuntime: { id: native } }, [backup]: {} },
      };
      const registry = getTestPluginRegistry();
      registry.agentHarnesses.push({
        pluginId: "acpx",
        source: "fixture",
        harness: getRegisteredAgentHarness(native)!.harness,
      });
      const sync = vi
        .spyOn(runtimePlugins, "loadAgentRuntimePluginRegistryHandle")
        .mockReturnValue(registry);
      const asyncLoader = vi
        .spyOn(runtimePlugins, "loadAgentRuntimePluginRegistryHandleAsync")
        .mockResolvedValue(registry);
      onTestFinished(() => {
        sync.mockRestore();
        asyncLoader.mockRestore();
      });
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const selection: Partial<InternalSessionEntry> = {
        providerOverride: source ? "openai" : native,
        modelOverride: source ? "gpt-4o" : "selected",
        modelOverrideSource: source === "legacy" ? "auto" : (source ?? "user"),
        ...(source === "auto"
          ? {
              modelOverrideFallbackOriginProvider: native,
              modelOverrideFallbackOriginModel: "selected",
            }
          : {
              agentRuntimeOverride: source ? "openclaw" : native,
              agentRuntimeOverrideSource: "user",
            }),
      };
      if (refused || source) {
        await patchSessionEntryCore(scope(), () => selection);
      }
      await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
      const routes: string[] = [];
      let preflight: unknown;
      const refresh = { sessionKey, idempotencyKey: randomUUID() };
      runEmbeddedAgent.mockImplementation(async (params) => {
        const { provider, model } = params;
        if (!provider || !model) {
          throw new Error("Missing model route");
        }
        if (queued && runEmbeddedAgent.mock.calls.length === 1) {
          modelStarted.resolve(undefined);
          await modelRelease;
        } else {
          routes.push(provider + "/" + model);
          if ((refused || source) && provider === native) {
            if (preflight) {
              throw preflight;
            }
            const runner = await import("../agents/embedded-agent-runner/run.js");
            try {
              return await runner.runEmbeddedAgent(params);
            } catch (error) {
              preflight = error;
              throw error;
            }
          }
        }
        await params.userTurnTranscriptRecorder?.persistApproved();
        if (!refused && params.inputProvenance?.sourceTool === "progress_card_refresh") {
          await progressCardStore.put(sessionKey, { markdown: "Checked" }, "main");
        }
        const reply = goalAgentResult(sessionId, "Done");
        return {
          ...reply,
          meta: { ...reply.meta, agentMeta: { ...reply.meta.agentMeta, provider, model } },
        };
      });
      const request = async () => {
        const response = await rpc("progressCard.refresh", refresh);
        expect(response.mock.calls[0]?.[1]).toMatchObject({ status: "accepted", revision: 1 });
      };
      if (queued) {
        await withHeldModel(async () => {
          await rpc("chat.send", { sessionKey, message: "Work", idempotencyKey: randomUUID() });
          await waitForModelRun();
          await request();
          expect(routes).toEqual([]);
        });
      } else {
        await request();
      }
      expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
      const retry = await rpc("progressCard.refresh", refresh);
      await waitForDispatchEnd();
      expect.soft(routes).toEqual([source ? backup : primary]);
      const attempt = runEmbeddedAgent.mock.calls[queued ? 1 : 0]?.[0];
      expect.soft(attempt?.modelSelectionLocked).toBe(true);
      if (refused) {
        expect.soft(attempt?.agentHarnessRuntimeOverride).toBe(native);
        expect.soft(preflight).toBeInstanceOf(AgentHarnessPreflightError);
        expect
          .soft(preflight)
          .toMatchObject({ message: expect.stringContaining("cannot block `browser`") });
      }
      if (source) {
        expect.soft(await readSessionEntryInWorker(scope())).toMatchObject(selection);
        expect.soft(attempt?.modelRoutingProvenance).toMatchObject({
          requestedProvider: "openai",
          requestedModel: "gpt-4o",
          stage: "initial",
        });
      }
      const card = await progressCardStore.get(sessionKey, "main");
      if (!refused) {
        expect(retry.mock.calls[0]?.[0]).toBe(true);
        expect(card).toMatchObject({ revision: 2, markdown: "Checked" });
        return;
      }
      expect(card).toMatchObject({ revision: 1, markdown: "Waiting" });
      expect.soft(retry.mock.calls[0]?.[2]).toMatchObject({
        details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
        message: expect.stringContaining("Retry the refresh"),
      });
      const history = await rpc("chat.history", { sessionKey });
      expect(history.mock.calls[0]?.[0]).toBe(true);
      const entry = await readSessionEntryInWorker(scope());
      expect.soft(entry).toMatchObject(selection);
      expect.soft(entry?.fallbackNotice).toBeUndefined();
      routes.length = 0;
      await rpc("chat.send", {
        sessionKey,
        message: "Continue",
        idempotencyKey: `progress-card-refresh:${randomUUID()}`,
      });
      await waitForDispatchEnd();
      expect(routes).toEqual([primary, backup]);
      expect(runEmbeddedAgent.mock.calls.at(-2)?.[0].agentHarnessRuntimeOverride).toBe(
        selection.agentRuntimeOverride,
      );
    },
  );

  it.each([false, true])("keeps a sticky backup through refresh (refused=%s)", async (refused) => {
    const primary = "anthropic/claude-sonnet-4-6";
    const backup = "openai/gpt-4o";
    const previous = testState.agentConfig;
    onTestFinished(() => {
      testState.agentConfig = previous;
      resetStickySessionFallbacksForTest();
    });
    testState.agentConfig = { model: { primary, fallbacks: [backup] } };
    await prepareGatewayReplyRuntimeForTest({ force: true });
    const routes: string[] = [];
    runEmbeddedAgent.mockImplementation(async (params) => {
      const { provider, model } = params;
      if (!provider || !model) {
        throw new Error("Missing model route");
      }
      routes.push(provider + "/" + model);
      if (routes.length === 1) {
        throw Object.assign(new Error("Rate limit exceeded"), { status: 429 });
      }
      const refresh = params.inputProvenance?.sourceTool === "progress_card_refresh";
      if (refresh && refused) {
        throw new AgentHarnessPreflightError("Restricted refresh");
      }
      await params.userTurnTranscriptRecorder?.persistApproved();
      if (refresh) {
        await progressCardStore.put(sessionKey, { markdown: "Checked" }, "main");
      }
      const result = goalAgentResult(sessionId, "Done");
      Object.assign(result.meta.agentMeta, { provider, model });
      return result;
    });
    const chat = async () => {
      await rpc("chat.send", { sessionKey, message: "Continue", idempotencyKey: randomUUID() });
      await waitForDispatchEnd();
    };
    await chat();
    expect(routes).toEqual([primary, backup]);
    const before = await readSessionEntryInWorker(scope());
    expect(before?.providerOverride).toBeUndefined();
    expect(before?.modelOverride).toBeUndefined();
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
    const request = { sessionKey, idempotencyKey: randomUUID() };
    const response = await rpc("progressCard.refresh", request);
    expect(response.mock.calls[0]?.[1]).toMatchObject({ status: "accepted", revision: 1 });
    await waitForDispatchEnd();
    expect.soft(routes.slice(2)).toEqual([backup]);
    expect
      .soft(runEmbeddedAgent.mock.calls[2]?.[0].modelRoutingProvenance)
      .toMatchObject({ requestedProvider: "openai", requestedModel: "gpt-4o", stage: "initial" });
    if (refused) {
      const retry = await rpc("progressCard.refresh", request);
      expect(retry.mock.calls[0]?.[2]).toMatchObject({
        details: { code: "PROGRESS_CARD_REFRESH_TERMINAL" },
      });
    }
    expect(await progressCardStore.get(sessionKey, "main")).toMatchObject(
      refused ? { revision: 1, markdown: "Waiting" } : { revision: 2, markdown: "Checked" },
    );
    const after = await readSessionEntryInWorker(scope());
    expect(after?.providerOverride).toBeUndefined();
    expect(after?.modelOverride).toBeUndefined();
    await chat();
    expect(routes.slice(3)).toEqual([backup]);
    expect(runEmbeddedAgent.mock.calls[3]?.[0].modelRoutingProvenance).toMatchObject({
      stage: "fallback",
      fallbackReason: "rate_limit",
    });
  });

  it("does not advance an idle goal when a progress refresh leaves the card unchanged", async () => {
    await createSessionGoal({ ...scope(), objective: "Finish the checklist" });
    await progressCardStore.put(sessionKey, { markdown: "Waiting" }, "main");
    runEmbeddedAgent.mockImplementationOnce(async (params) => {
      const reply = goalAgentResult(params.sessionId, "Status checked.");
      return { ...reply, meta: { ...reply.meta, stopReason: "end_turn" } };
    });
    const response = await rpc("progressCard.refresh", {
      sessionKey,
      idempotencyKey: randomUUID(),
    });
    expect(response.mock.calls[0]?.[0]).toBe(true);
    expect((await waitForGatewayActiveWork(30_000)).drained).toBe(true);
    expect(runEmbeddedAgent.mock.calls[0]?.[0].inputProvenance?.sourceTool).toBe(
      "progress_card_refresh",
    );
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    expect(loadSessionEntry(scope())?.goal).toMatchObject({
      status: "active",
      continuationTurns: 0,
    });
  });

  registerGoalAutomaticContinuationCases(scope, runEmbeddedAgent, rpc, goalStart, userMessages);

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
  it(
    "starts the first message as a Goal with an ACP-scoped hook and replays without a second session or run",
    emptySessionFixture,
    async () => {
      expect(loadSessionEntry(scope())).toBeUndefined();
      const acpDispatch = installReplyDispatchHook(["acp"]);
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const profile = ensureProfileForEmail("goal-first-message@example.test");
      const requestClient = profileClient(profile.id);
      const request = freshGoalStart("/stop", sessionId);
      const placements = createWorkerSessionPlacementStore();
      context.workerSessionPlacementService = placements;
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
          expect(acknowledgedEvents.map((event) => event.kind)).toEqual([
            "created",
            "goal_changed",
          ]);
          await waitForModelRun();
          expect(runEmbeddedAgent.mock.calls[0]?.[0].prompt).toContain(request.message);
          context.dedupe.clear();
          const retried = await rpc("chat.send", request, undefined, requestClient);
          expect(retried.mock.calls[0]?.[0]).toBe(true);
          expect(retried.mock.calls[0]?.[1]).toMatchObject({ runId: sessionId });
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
    },
  );

  it(
    "does not revive another deleted session's retained window through a Goal retry ID",
    emptySessionFixture,
    async () => {
      expect(loadSessionEntry(scope())).toBeUndefined();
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
    },
  );

  it(
    "rejects a supplied stale session ID instead of creating a fresh Goal",
    emptySessionFixture,
    async () => {
      expect(loadSessionEntry(scope())).toBeUndefined();
      const response = await rpc("chat.send", goalStart("Do not recreate the old session"));
      expect(response.mock.calls[0]?.[0]).toBe(false);
      expect(response.mock.calls[0]?.[2]).toMatchObject({ code: "INVALID_REQUEST" });
      expect(loadSessionEntry(scope())).toBeUndefined();
      await expectNoDispatch();
    },
  );

  it("refuses a Goal start on a session that reset would replace", async () => {
    const expiredAt = Date.now() - 120_000;
    const previousSessionConfig = testState.sessionConfig;
    testState.sessionConfig = { reset: { mode: "idle", idleMinutes: 1 } };
    try {
      await writeSessionStore({
        entries: {
          main: {
            sessionId,
            updatedAt: expiredAt,
            sessionStartedAt: expiredAt,
            lastInteractionAt: expiredAt,
            status: "done",
          },
        },
      });
      await prepareGatewayReplyRuntimeForTest({ force: true });
      const response = await rpc("chat.send", goalStart("Keep this Goal across the reset"));
      expect(response.mock.calls[0]?.[0]).toBe(false);
      expect(response.mock.calls[0]?.[2]).toMatchObject({ code: "INVALID_REQUEST" });
      expect(loadSessionEntry(scope())?.goal).toBeUndefined();
      await expectNoDispatch();
    } finally {
      testState.sessionConfig = previousSessionConfig;
    }
  });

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

  it.each(["expired", "replaced"] as const)(
    "does not register a fresh Goal after its reservation is %s during skill selection",
    emptySessionFixture,
    async (change) => {
      expect(loadSessionEntry(scope())).toBeUndefined();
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

  it("keeps simultaneous identical Goal retries to one durable turn and dispatch", async () => {
    const request = goalStart("Finish the release checklist", "goal-identical-retry");
    await withHeldModel(async () => {
      const responses = await Promise.all([rpc("chat.send", request), rpc("chat.send", request)]);
      const goal = loadSessionEntry(scope())?.goal;
      expect(goal?.objective).toBe(request.message);
      expectGoalChatRetryResponses(responses, request.idempotencyKey, goal?.id);
      await waitForModelRun();
      const retried = await rpc("chat.send", request);
      expect(retried.mock.calls[0]?.[0]).toBe(true);
      expect(loadSessionEntry(scope())?.goal?.id).toBe(goal?.id);
      expect(userMessages()).toEqual([expect.objectContaining({ content: request.message })]);
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    });
  });

  it("leaves no Goal or run when a Goal send is aborted before persistence and retried", async () => {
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
    expect(retry.mock.calls[0]?.[1]).toMatchObject({ status: "timeout", summary: "aborted" });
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
      const startRetry = await rpc("chat.send", startRequest, undefined, requestClient);
      expect(startRetry.mock.calls[0]?.[0]).toBe(true);
      expect(runEmbeddedAgent).toHaveBeenCalledOnce();
      const goal = loadSessionEntry(scope())?.goal;
      expect(goal).toBeDefined();
      const runtimeSpies: Array<{ mockRestore(): void }> = [];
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
      }
      runEmbeddedAgent.mockImplementation(async (params) => {
        await params.userTurnTranscriptRecorder?.persistApproved();
        expect(loadSessionEntry(scope())?.goal).toMatchObject({
          id: goal?.id,
          objective,
          status: "active",
        });
        modelStarted.resolve(undefined);
        return goalAgentResult(params.sessionId, "Goal work continued.");
      });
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
        expect(loadSessionEntry(scope())?.agentHarnessId).toBe(
          harnessId === "codex-unrecorded" ? undefined : harnessId,
        );
        const request = {
          sessionKey,
          sessionId,
          goalId: goal?.id,
          action: "resume",
          note: "Prioritize the changelog; keep /stop as quoted text.",
          operationId: randomUUID(),
          issuedAtMs: Date.now(),
        };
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
        await waitForModelRun(2);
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
        expect(runEmbeddedAgent.mock.calls[1]?.[0].prompt).toContain(request.note);
        expect(runEmbeddedAgent.mock.calls[1]?.[0].prompt).toContain("call get_goal");
        const history = await rpc("chat.history", { sessionKey });
        expect(history.mock.calls[0]?.[0]).toBe(true);
        const result = history.mock.calls[0]?.[1] as {
          messages?: Array<{ role?: string; content?: unknown }>;
        };
        expect(result.messages?.filter((message) => message.role === "user")).toEqual([
          expect.objectContaining({ content: objective }),
        ]);
        const retried = await rpc("sessions.goal.update", request, undefined, requestClient);
        expect(retried.mock.calls[0]?.[1]).toMatchObject({
          status: "started",
          runId: request.operationId,
          goal: { id: goal?.id, status: "active" },
        });
        expect(runEmbeddedAgent).toHaveBeenCalledTimes(2);
        expect(userMessages()).toHaveLength(2);
      } finally {
        for (const spy of runtimeSpies) {
          spy.mockRestore();
        }
      }
    },
  );
});
