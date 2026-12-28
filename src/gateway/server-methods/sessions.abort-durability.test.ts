import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi, type MockInstance } from "vitest";
import { createMockSubsystemLogger } from "../../../test/helpers/mock-subsystem-logger.js";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
  createEmbeddedRunHandle,
} from "../../agents/embedded-agent-runner/runs.test-support.js";
import { createTestCheckpoint, waitForGate } from "../../agents/entered-gate.test-support.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  loadSessionEntry,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import * as sqliteEntry from "../../config/sessions/session-accessor.sqlite-entry.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { gatewayOwnerPayload } from "../../infra/gateway-owner-payload.test-support.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { heartbeatNotifications } from "../../infra/heartbeat-events.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { attachSessionControllerInputOperation } from "../../sessions/session-controller.mailbox-claim.js";
import {
  beginSessionControllerSourceInjection,
  bindSessionControllerSource,
} from "../../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as abortLifecycle from "../chat-abort-lifecycle-internal.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { registerChatAbortController } from "../chat-abort.js";
import { errorShapeFromError } from "../error-shape.js";
import { serializeGatewayFrame } from "../serialized-json.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { startGatewayEventSubscriptions } from "../server-runtime-subscriptions.js";
import { createSubscriptionTestFixture } from "../server-runtime-subscriptions.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "../server/ws-connection/authenticated-request-dispatch.test-support.js";
import * as lifecycleState from "../session-lifecycle-state.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import * as sessionPlan from "./chat-abort-session-plan.js";
import { cancelUnclaimedChatInput } from "./chat-send-work-admission.js";
import { stopSession } from "./sessions.abort-lifecycle.test-support.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

const log = createMockSubsystemLogger("sessions-abort-durability-test");

const identity = {
  sessionKey: "agent:main:abort-durability",
  sessionId: "abort-durability-session",
  agentId: "main",
};
const { sessionId } = identity;

function registerRun(
  controllerTarget: ReturnType<typeof captureSessionTarget>,
  runId: string,
  ownerConnId?: string,
  kind: "agent" | "chat-send" = "agent",
) {
  return registerChatAbortController({
    ...identity,
    target: controllerTarget,
    runId,
    kind,
    timeoutMs: 60_000,
    ownerConnId,
  });
}

function withAbortSession(
  run: (fixture: {
    root: string;
    target: { sessionKey: string; storePath: string; agentId: string };
    context: GatewayRequestContext;
    controllerTarget: ReturnType<typeof captureSessionTarget>;
  }) => Promise<void>,
) {
  return withOpenClawTestState({ label: "abort-durability" }, async (state) => {
    const stateOwner = acquireGatewayStateOwner({
      databasePath: resolveOpenClawStateSqlitePath(state.env),
      payload: gatewayOwnerPayload(state, readGatewayLockProcessNamespace),
    });
    await using _ = {
      [Symbol.asyncDispose]: () => state.restoreEnv().finally(stateOwner.release),
    };
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg, cfg);
    const target = {
      agentId: identity.agentId,
      storePath: path.join(state.sessionsDir(), "sessions.json"),
      sessionKey: identity.sessionKey,
    };
    await replaceSessionEntry(target, { sessionId, updatedAt: 1_000 });
    const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
    const controllerTarget = captureSessionTarget({
      storeScope: target.storePath,
      agentId: identity.agentId,
      sessionKey: identity.sessionKey,
      incarnation: sessionId,
    });
    await run({ root: state.root, target, context, controllerTarget });
  });
}

function subscribe(context: GatewayRequestContext) {
  return startGatewayEventSubscriptions({
    ...createSubscriptionTestFixture().createParams(),
    log,
    broadcast: context.broadcast,
    broadcastToConnIds: context.broadcastToConnIds,
    nodeSendToSession: context.nodeSendToSession,
    agentRunSeq: context.agentRunSeq,
    chatRunState: context.chatRunState,
    toolEventRecipients: context.chatRunState.toolEventRecipients,
    resolveGatewayContext: context.resolveGatewayContext,
  });
}

it.each([
  { mode: "controller", outcome: "persisted" },
  { mode: "controller-embedded-session", outcome: "persisted" },
  { mode: "embedded-run", outcome: "persisted" },
  { mode: "embedded-session", outcome: "persisted" },
  { mode: "controller", outcome: "write-failed" },
  { mode: "embedded-run", outcome: "replacement" },
  { mode: "embedded-session", outcome: "replacement" },
])(
  "sessions.abort keeps $mode acknowledgement behind its $outcome writer outcome",
  async ({ mode, outcome }) => {
    await withAbortSession(async ({ root, target, context, controllerTarget }) => {
      const runId = "abort-durability-run";
      const aborted = createDeferred();
      const embeddedState = {
        runId,
        isAbortable: true,
        abort: () => {
          embeddedState.isAbortable = false;
          aborted.resolve();
        },
      };
      const embedded = createEmbeddedRunHandle(embeddedState);
      const registration = mode.startsWith("controller")
        ? registerRun(controllerTarget, runId)
        : undefined;
      const releaseController = registration?.entry
        ? await claimRpcSourceForTest(registration.entry)
        : undefined;
      registration?.entry?.input.claim?.operation?.attachBackend({
        kind: "embedded",
        cancel: vi.fn(),
        isAbortable: () => embeddedState.isAbortable,
      });
      registration?.controller.signal.addEventListener(
        "abort",
        () => {
          embeddedState.abort();
          releaseController?.();
        },
        { once: true },
      );
      const nativeOperation = mode.startsWith("controller")
        ? registration?.entry?.input.claim?.operation
        : createReplyOperation({
            target: controllerTarget,
            ...identity,
            resetTriggered: false,
          });
      if (mode !== "controller") {
        setActiveEmbeddedRun(
          sessionId,
          embedded,
          target.sessionKey,
          undefined,
          target.agentId,
          nativeOperation,
        );
        void aborted.promise.then(() => {
          clearActiveEmbeddedRun(sessionId, embedded, target.sessionKey);
          nativeOperation?.complete();
        });
      }
      const subscriptions = subscribe(context);
      const writerEntered = createDeferred();
      const releaseWriter = createDeferred();
      let heldWriter: Promise<unknown> | undefined;
      let request: Promise<void> | undefined;
      let replacement: Promise<void> | undefined;
      const writeFailure = new Error("terminal session write failed");
      let persistenceSpy:
        | MockInstance<typeof lifecycleState.prepareGatewaySessionLifecycleEvent>
        | undefined;
      const responseRows: Array<ReturnType<typeof loadSessionEntry>> = [];
      const respond = vi.fn<RespondFn>(() => {
        responseRows.push(loadSessionEntry(target));
      });
      const expectActiveRow = (lifecycleRunId = runId) => {
        expect(loadSessionEntry(target)).toMatchObject({ lifecycleRunId, abortedLastRun: false });
        expect(loadSessionEntry(target)?.status).toBeUndefined();
      };
      try {
        const startEvent = {
          runId,
          sessionId,
          lifecycleGeneration: getAgentEventLifecycleGeneration(),
          ts: 1_000,
          data: { phase: "start", startedAt: 1_000 },
        };
        await lifecycleState.persistGatewaySessionLifecycleEvent({
          sessionKey: target.sessionKey,
          agentId: target.agentId,
          event: startEvent,
        });
        expectActiveRow();
        heldWriter = patchSessionEntryCore(target, async () => {
          writerEntered.resolve();
          await releaseWriter.promise;
          return null;
        });
        await writerEntered.promise;
        if (outcome === "replacement") {
          replacement = lifecycleState.persistGatewaySessionLifecycleEvent({
            sessionKey: target.sessionKey,
            agentId: target.agentId,
            event: { ...startEvent, runId: "replacement-run" },
          });
        }
        if (outcome === "write-failed") {
          persistenceSpy = vi
            .spyOn(lifecycleState, "prepareGatewaySessionLifecycleEvent")
            .mockReturnValueOnce(async () => {
              throw writeFailure;
            });
        }
        request = Promise.resolve(
          stopSession(
            target.sessionKey,
            respond,
            context,
            mode.endsWith("session") ? {} : { runId },
            null,
          ),
        );
        void request.catch(() => {});
        await aborted.promise;
        if (mode === "embedded-run") {
          clearActiveEmbeddedRun(sessionId, embedded, target.sessionKey);
        }
        await setImmediate();
        expect.soft(respond).not.toHaveBeenCalled();
        expect(loadSessionEntry(target)?.status).toBeUndefined();
        releaseWriter.resolve();
        await heldWriter;
        await replacement;
        if (outcome === "write-failed") {
          await expect(request).rejects.toThrow(writeFailure);
          expect(respond).not.toHaveBeenCalled();
          expectActiveRow();
          return;
        }
        await request;
        expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([
          true,
          expect.objectContaining({ ok: true, status: "aborted" }),
        ]);
        if (outcome === "replacement") {
          expectActiveRow("replacement-run");
          return;
        }
        expect(responseRows[0]).toMatchObject({ status: "killed", abortedLastRun: true });
        await closeOpenClawAgentDatabasesAsync(root);
        closeOpenClawAgentDatabasesForTest(root);
        expect(loadSessionEntry({ ...target, readConsistency: "latest" })).toMatchObject({
          status: "killed",
          abortedLastRun: true,
          lastRunId: runId,
        });
        expect(loadSessionEntry(target)?.lifecycleRunId).toBeUndefined();
      } finally {
        releaseWriter.resolve();
        await heldWriter;
        await replacement;
        await request?.catch(() => {});
        clearActiveEmbeddedRun(sessionId, embedded, target.sessionKey);
        nativeOperation?.complete();
        releaseController?.();
        registration?.cleanup();
        await subscriptions.agentUnsub();
        heartbeatNotifications.onEvent = () => {};
        subscriptions.transcriptUnsub();
        subscriptions.lifecycleUnsub();
        persistenceSpy?.mockRestore();
      }
    });
  },
);

it("reports one session-wide Stop outcome for a shared operation across the cleanup deadline", async ({
  signal,
}) => {
  await withAbortSession(async ({ controllerTarget, context, target }) => {
    const client = createOperatorWsClient();
    const resolveGatewayContext = () => context;
    context.resolveGatewayContext = resolveGatewayContext;
    const { dispatcher, send } = createDispatchTestHarness({
      buildRequestContext: resolveGatewayContext,
    });
    const latest = () => loadSessionEntry({ ...target, readConsistency: "latest" });
    let rowAtSend: ReturnType<typeof latest>;
    const frames: unknown[] = [];
    send.mockImplementation((frame) => {
      rowAtSend = latest();
      frames.push(JSON.parse(serializeGatewayFrame(frame).toString()));
      return { kind: "sent" };
    });
    const subscriptions = subscribe(context);
    await using subscriptionsScope = {
      async [Symbol.asyncDispose]() {
        await subscriptions.agentUnsub();
        heartbeatNotifications.onEvent = () => {};
        subscriptions.transcriptUnsub();
        subscriptions.lifecycleUnsub();
      },
    };
    void subscriptionsScope;
    const expectedFrames: unknown[] = [];
    for (const outcome of ["pending", "saved", "failed"] as const) {
      const id = `stop-${outcome}`;
      const runId = `run-${outcome}`;
      const register = (protocolId: string) =>
        withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
          registerRun(controllerTarget, protocolId, client.connId),
        );
      const releaseWriter = createDeferred();
      const owned: Promise<unknown>[] = [];
      const retire: (() => void)[] = [];
      await using cleanupScope = {
        async [Symbol.asyncDispose]() {
          releaseWriter.resolve();
          for (const cleanup of retire.toReversed()) {
            cleanup();
          }
          try {
            if (vi.isFakeTimers()) {
              await vi.runOnlyPendingTimersAsync();
            }
          } finally {
            vi.useRealTimers();
            await withinTest(Promise.allSettled(owned), signal);
          }
        },
      };
      void cleanupScope;
      const first = register(`first-${outcome}`);
      retire.push(first.cleanup);
      const registration = register(runId);
      retire.push(registration.cleanup);
      const entry = registration.entry;
      if (!first.entry || !entry) {
        throw new Error("Expected two registered inputs");
      }
      owned.push(first.entry.input.settlement.promise, entry.input.settlement.promise);
      const release = await claimRpcSourceForTest(first.entry);
      retire.push(release);
      const claim = first.entry.input.claim;
      if (!claim?.operation) {
        throw new Error("Expected a claimed operation");
      }
      owned.push(claim.settlement.promise);
      const source = createQueueTestRun({ prompt: "joined input" }, identity);
      bindSessionControllerSource(entry.input, source);
      attachSessionControllerInputOperation(source, claim.operation);
      expect(entry.input.claim).toBe(claim);
      registration.controller.signal.addEventListener("abort", release, { once: true });
      await lifecycleState.persistGatewaySessionLifecycleEvent({
        sessionKey: identity.sessionKey,
        agentId: identity.agentId,
        event: {
          runId,
          sessionId,
          lifecycleGeneration: getAgentEventLifecycleGeneration(),
          ts: Date.now(),
          data: { phase: "start", startedAt: Date.now() },
        },
      });
      expect(latest()?.lifecycleRunId).toBe(runId);
      const entered = createDeferred();
      const heldWriter = patchSessionEntryCore(target, async () => {
        entered.resolve();
        await releaseWriter.promise;
        return null;
      });
      owned.push(heldWriter);
      await withinTest(entered.promise, signal);
      using failure =
        outcome === "failed"
          ? vi
              .spyOn(sqliteEntry, "applySessionEntryTargetOperation")
              .mockImplementationOnce(async () => {
                await releaseWriter.promise;
                throw new Error("terminal session write failed");
              })
          : undefined;
      void failure;
      const armed = createTestCheckpoint();
      const acknowledge = abortLifecycle.waitForChatAbortAcknowledgment;
      using _ = vi
        .spyOn(abortLifecycle, "waitForChatAbortAcknowledgment")
        .mockImplementationOnce((settlement) => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const acknowledgment = acknowledge(settlement);
          armed.resolve();
          return acknowledgment;
        });
      const request = dispatcher.dispatch(
        requestFrame(id, "sessions.abort", { key: identity.sessionKey, userInitiated: true }),
        client,
      );
      owned.push(request);
      await armed.waitBefore(request, "Stop skipped terminal cleanup", signal);
      expect(registration.controller.signal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(frames).toStrictEqual(expectedFrames);
      if (outcome !== "pending") {
        releaseWriter.resolve();
      } else {
        await vi.advanceTimersByTimeAsync(1);
        expect(frames).toHaveLength(expectedFrames.length + 1);
      }
      await withinTest(request, signal);
      const envelope = { type: "res", id, ok: outcome === "saved" };
      if (outcome === "saved") {
        expectedFrames.push({
          ...envelope,
          payload: { ok: true, abortedRunId: runId, status: "aborted" },
        });
      } else {
        const message =
          outcome === "pending"
            ? "Error: Cancellation was requested, but cleanup is still pending. Check the turn status before retrying Stop."
            : "Error: terminal session write failed";
        expectedFrames.push({ ...envelope, error: { code: "UNAVAILABLE", message } });
      }
      expect(frames).toStrictEqual(expectedFrames);
      expect(rowAtSend).toMatchObject(
        outcome === "saved"
          ? { status: "killed", lastRunId: runId }
          : { lifecycleRunId: runId, abortedLastRun: false },
      );
      releaseWriter.resolve();
      await withinTest(Promise.allSettled(owned), signal);
      if (outcome === "failed") {
        expect(latest()).toMatchObject({ lifecycleRunId: runId, abortedLastRun: false });
      } else {
        expect(latest()).toMatchObject({
          lastRunId: runId,
          status: "killed",
          abortedLastRun: true,
        });
      }
      expect(frames).toStrictEqual(expectedFrames);
    }
  });
});

it.each(["late", "competing", "timed-out", "unclassified"] as const)(
  "joins a queued cancellation during session Stop with a %s source",
  async (mode) => {
    await withAbortSession(async ({ context, controllerTarget }) => {
      await using resources = new AsyncDisposableStack();
      const register = (runId: string) => {
        const registration = registerRun(controllerTarget, runId, undefined, "chat-send");
        resources.defer(registration.cleanup);
        if (!registration.entry) {
          throw new Error("Expected a registered Stop source");
        }
        return registration.entry;
      };
      const prepare = () =>
        sessionPlan.prepareChatSessionAbort(
          {
            ...identity,
            context,
            ops: createChatAbortOps(context),
            controllerTargets: [controllerTarget],
            requester: { isAdmin: true },
            diagnosticReason: "user-stop",
            stopReason: "rpc",
            stopSource: "client-session",
            hookContext: { ...identity, commandSource: "gateway:sessions.abort" },
          },
          undefined,
        );
      const early = mode === "late" ? prepare() : undefined;
      if (mode === "unclassified") {
        const first = register("first");
        first.input.abortSignal.addEventListener("abort", () => {
          cancelUnclaimedChatInput(first, () => Promise.reject(new Error("ownership changed")));
        });
      } else if (mode !== "late") {
        const active = register("active");
        const release = await claimRpcSourceForTest(active);
        resources.defer(release);
        active.input.abortSignal.addEventListener("abort", release, { once: true });
        const projection = createDeferred();
        active.adapter.projectSessionTerminalPersistence = projection.promise;
        resources.defer(projection.resolve);
        if (mode === "competing") {
          active.input.abortSignal.addEventListener("abort", () => {
            projection.reject(
              Object.assign(new Error("session read failed"), { code: "SQLITE_IOERR" }),
            );
          });
        }
      }
      const queued = register("queued");
      const cancellation = createDeferred();
      queued.input.abortSignal.addEventListener("abort", () => {
        cancelUnclaimedChatInput(queued, () => cancellation.promise);
      });
      const plan = early ?? prepare();
      expect(plan.abort().runIds).toContain("queued");
      expect(queued.adapter.pendingInputCancellation).toBe(cancellation.promise);
      if (mode === "timed-out") {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        resources.defer(() => {
          vi.useRealTimers();
        });
      }
      let settled = false;
      const result = plan
        .finish()
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });
      await setImmediate();
      const earlyReply = settled;
      const queuedEvents = () =>
        vi
          .mocked(context.broadcast)
          .mock.calls.filter(
            ([event, payload]) =>
              event === "chat" &&
              typeof payload === "object" &&
              payload !== null &&
              "runId" in payload &&
              payload.runId === "queued",
          );
      const beforeSave = queuedEvents().length;
      if (mode === "late") {
        cancellation.resolve();
        await expect(result).resolves.toBeUndefined();
      } else {
        cancellation.reject(Object.assign(new Error("write failed"), { code: "SQLITE_FULL" }));
        if (mode === "timed-out") {
          await vi.advanceTimersByTimeAsync(14_999);
          expect(settled).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
          expect(settled).toBe(true);
        }
        const response = errorShapeFromError("UNAVAILABLE", await result);
        expect(response.message).toMatch(/disk is full.*may still run/i);
        expect(response.retryable).toBe(false);
      }
      expect(earlyReply).toBe(false);
      expect(beforeSave).toBe(0);
      expect(queuedEvents().map(([, payload]) => payload)).toMatchObject([
        { state: mode === "late" ? "aborted" : "error" },
      ]);
    });
  },
);

it("clearQueued Stop waits for the claimed writer after the injecting input settles", async ({
  signal,
}) => {
  await withAbortSession(async ({ context, target, controllerTarget }) => {
    const client = createOperatorWsClient();
    context.resolveGatewayContext = () => context;
    const { dispatcher, send } = createDispatchTestHarness({
      buildRequestContext: context.resolveGatewayContext,
    });
    const frames: unknown[] = [];
    send.mockImplementation((frame) => {
      frames.push(JSON.parse(serializeGatewayFrame(frame).toString()));
      return { kind: "sent" };
    });
    const subscriptions = subscribe(context);
    await using resources = new AsyncDisposableStack();
    resources.defer(async () => {
      try {
        await subscriptions.agentUnsub();
      } finally {
        heartbeatNotifications.onEvent = () => {};
        subscriptions.transcriptUnsub();
        subscriptions.lifecycleUnsub();
      }
    });
    const owned: Promise<unknown>[] = [];
    resources.defer(async () => {
      try {
        if (vi.isFakeTimers()) {
          await vi.runOnlyPendingTimersAsync();
        }
      } finally {
        vi.useRealTimers();
        await withinTest(Promise.allSettled(owned), signal);
      }
    });
    const register = (id: string) => {
      const registration = withPluginRuntimeGatewayContextResolver(
        context.resolveGatewayContext!,
        () => registerRun(controllerTarget, id, client.connId),
      );
      resources.defer(registration.cleanup);
      if (!registration.entry) {
        throw new Error("Expected a registered Stop source");
      }
      owned.push(registration.entry.input.settlement.promise);
      return registration.entry;
    };
    const claimedId = "clear-claimed";
    const injectingId = "clear-injecting";
    const claimed = register(claimedId);
    const releaseClaim = await claimRpcSourceForTest(claimed);
    resources.defer(releaseClaim);
    owned.push(claimed.input.claim!.settlement.promise);
    claimed.input.abortSignal.addEventListener("abort", releaseClaim, { once: true });
    const injecting = register(injectingId);
    const injection = beginSessionControllerSourceInjection(injecting.input);
    resources.defer(() => injection.finish(false));
    expect(await injection.admit()).toBe(true);
    const queuedIds = Array.from({ length: 150 }, (_, i) => `queued-${i}`);
    const queued = queuedIds.map(register);
    const startedAt = Date.now();
    await lifecycleState.persistGatewaySessionLifecycleEvent({
      sessionKey: identity.sessionKey,
      agentId: identity.agentId,
      event: {
        runId: claimedId,
        sessionId,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
        ts: startedAt,
        data: { phase: "start", startedAt },
      },
    });
    const latest = () => loadSessionEntry({ ...target, readConsistency: "latest" });
    const writerEntered = createDeferred();
    const releaseWriter = createDeferred();
    resources.defer(releaseWriter.resolve);
    const prepareWriter = lifecycleState.prepareGatewaySessionLifecycleEvent;
    const preparations = resources.use(
      vi
        .spyOn(lifecycleState, "prepareGatewaySessionLifecycleEvent")
        .mockImplementation((params) => {
          const write = prepareWriter(params);
          if (params.event.runId !== claimedId || params.event.data?.phase !== "end") {
            return write;
          }
          return async () => {
            writerEntered.resolve();
            await releaseWriter.promise;
            await write();
          };
        }),
    );
    const armed = createDeferred();
    const acknowledge = abortLifecycle.waitForChatAbortAcknowledgment;
    resources.use(
      vi
        .spyOn(abortLifecycle, "waitForChatAbortAcknowledgment")
        .mockImplementationOnce((settlement) => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          const waiting = acknowledge(settlement);
          armed.resolve();
          return waiting;
        }),
    );
    const plans = resources.use(vi.spyOn(sessionPlan, "prepareChatSessionAbort"));
    const request = dispatcher.dispatch(
      requestFrame("clear-stop", "sessions.abort", {
        key: identity.sessionKey,
        userInitiated: true,
        clearQueued: true,
      }),
      client,
    );
    owned.push(request);
    await waitForGate(
      Promise.all([armed.promise, writerEntered.promise]),
      request,
      "Stop did not reach the claimed writer",
      signal,
    );
    const stoppedIds = [...queuedIds, injectingId, claimedId];
    expect(plans.mock.results.at(-1)?.value.result.runIds).toEqual(stoppedIds);
    expect(
      vi.mocked(context.broadcast).mock.calls.filter(([name]) => name === "chat"),
    ).toMatchObject(
      stoppedIds.map((runId) => ["chat", { runId, state: "aborted" }, expect.anything()]),
    );
    await withinTest(
      Promise.all(queued.map(abortLifecycle.waitForChatAbortTerminalPersistence)),
      signal,
    );
    expect(
      preparations.mock.calls.filter(([{ event }]) => queuedIds.includes(event.runId ?? "")),
    ).toHaveLength(0);
    expect([injecting, claimed].map((source) => source.input.abortSignal.aborted)).toEqual([
      true,
      true,
    ]);
    injection.finish(false);
    await withinTest(abortLifecycle.waitForChatAbortTerminalPersistence(injecting), signal);
    expect(latest()?.lifecycleRunId).toBe(claimedId);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(frames).toStrictEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const response = [
      {
        type: "res",
        id: "clear-stop",
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message:
            "Error: Cancellation was requested, but cleanup is still pending. Check the turn status before retrying Stop.",
        },
      },
    ];
    expect(frames).toStrictEqual(response);
    await withinTest(request, signal);
    releaseWriter.resolve();
    await withinTest(Promise.allSettled(owned), signal);
    expect(latest()).toMatchObject({
      lastRunId: claimedId,
      status: "killed",
      abortedLastRun: true,
    });
    expect(frames).toStrictEqual(response);
  });
});
