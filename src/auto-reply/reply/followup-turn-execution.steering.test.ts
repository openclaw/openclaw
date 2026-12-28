import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import * as sandboxRuntime from "../../agents/sandbox/runtime-status.js";
import {
  bindIngressLifecycleToReplyOptions,
  type ChannelIngressDispatchLifecycle,
} from "../../channels/message/ingress-drain-lifecycle.js";
import { createChannelIngressDrain } from "../../channels/message/ingress-drain.js";
import {
  createTestIngressQueue,
  observeChannelIngressQueueWrite,
  withTempState,
} from "../../channels/message/ingress-drain.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { loadSessionTranscriptEvents } from "../../config/sessions/session-transcript-events.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { createChatSendMessageInjectionStarter } from "../../gateway/server-methods/chat-send-message-injection.js";
import { createRpcSourceForTest } from "../../gateway/test-helpers.rpc-source.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { fanInChannelIngressLifecycles } from "../../plugin-sdk/channel-ingress-runtime.js";
import type { ReplyToolAuthorityOverlay } from "../../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../../sessions/session-controller.identity.js";
import {
  beginReplyMessageInjectionTarget,
  createReplyOperation,
} from "../../sessions/session-controller.js";
import { captureCurrentReplyMessageInjectionTarget } from "../../sessions/session-controller.message-injection.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import type { ReplyPayload } from "../types.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";
import {
  createFollowupTurnTestTurn as createTurn,
  executeFollowupTurnForTest as executeFollowupTurn,
  executeQueuedFollowupTurnForTest,
  getFollowupTurnTestState,
  resetFollowupTurnTestState,
} from "./followup-turn-execution.test-support.js";
import { createQueueCase } from "./queue.case.test-support.js";
import { enqueueFollowupRun, scheduleFollowupDrain, type FollowupRun } from "./queue.js";
import { createQueueTestRun, rejectQueuePreparation } from "./queue.test-helpers.js";
import { collectRuntimeMetadata } from "./queue/delivery-context.js";
import { completeFollowupRunLifecycle } from "./queue/lifecycle.js";
import { clearFollowupQueue } from "./queue/state.js";
import { isFollowupRunAborted } from "./queue/types.js";
import { createReplyActorFixture } from "./reply-actor.test-support.js";
import * as inputAdmission from "./reply-input-admission.js";
import type { AdmittedFollowupTurn } from "./reply-turn-admission.types.js";
import { readChannelSourceTurnId } from "./source-turn-id.js";
import { createMockTypingController } from "./test-helpers.js";

const state = getFollowupTurnTestState();
const tempDirs = useSessionStoreTempDirs(afterEach, "openclaw-followup-steering-");
beforeEach(resetFollowupTurnTestState);

function executeTurn(turn: AdmittedFollowupTurn, defaultModel = "claude") {
  return executeFollowupTurn({
    turn,
    defaults: { typing: createMockTypingController(), typingMode: "never", defaultModel },
    onToolResult: vi.fn(async () => {}),
    onCompactionNoticePayload: vi.fn(async () => {}),
  });
}

function sessionState(key: string, storePath: string, initial: SessionEntry) {
  let entry = initial;
  return {
    kind: "session" as const,
    key,
    storePath,
    current: () => entry,
    publish: (next: SessionEntry | undefined) => {
      if (next) {
        entry = next;
      }
    },
  };
}

describe("queued turn steering", () => {
  it.each(["gateway", "collected"] as const)(
    "accepts successive Gateway steers into a %s followup after an older source completed",
    async (source) => {
      const root = tempDirs.make();
      const target = {
        agentId: "main",
        sessionKey: "agent:main:queued-steering",
        sessionId: "session",
        storePath: path.join(root, "sessions.json"),
      };
      const { storePath, sessionKey } = target;
      const entry: SessionEntry = {
        sessionId: target.sessionId,
        updatedAt: 1,
      };
      await replaceSessionEntry(target, entry);
      const operation = createReplyOperation({
        ...target,
        turnKind: "queued_followup",
        resetTriggered: false,
      });
      await using actor = createReplyActorFixture({
        ...target,
        operation,
        getSessionId: () => operation.sessionId,
      });
      await actor.bind();
      const turn = createTurn({
        operation,
        session: sessionState(sessionKey, storePath, entry),
      });
      turn.queued.messageId = "queued-human-input";
      turn.queued.originatingChannel = "webchat";
      turn.queued.originatingTo = "dashboard";
      turn.queued.originatingThreadId = undefined;
      turn.queued.originatingAccountId = undefined;
      turn.queued.originatingChatType = "direct";
      turn.queued.media = undefined;
      turn.queued.run = {
        ...turn.queued.run,
        agentId: "main",
        agentDir: root,
        sessionKey,
        sessionFile: sessionKey,
        workspaceDir: root,
        messageProvider: "webchat",
        chatType: "direct",
        senderIsOwner: false,
      };
      const sourceTurnId = source === "gateway" ? "queued-human-input" : "original-queued-input";
      turn.queued.userTurnTranscriptRecorder = createUserTurnTranscriptRecorder({
        input: { text: turn.queued.prompt, idempotencyKey: sourceTurnId },
        target: { ...target, sessionEntry: entry },
      });
      if (source !== "gateway") {
        turn.queued.sourceTurnId = sourceTurnId;
      }
      if (source === "collected") {
        turn.queued = {
          ...turn.queued,
          ...collectRuntimeMetadata([
            { ...turn.queued, sourceTurnId: "earlier-collected-input" },
            turn.queued,
          ]),
        };
      }
      const steeringMessages = [
        "Use the revised request",
        "Keep the new scope",
        "Finish this first",
      ];
      const runId = "followup-execution";
      const queueMessage = vi.fn(async (_text: string) => {});
      state.execute.mockImplementation(async (params: AgentTurnParams) => {
        expect(readChannelSourceTurnId(params.sessionCtx)).toBe(sourceTurnId);
        operation.bindToolAuthorityRoute({ provider: "anthropic", model: "claude" });
        operation.attachBackend({
          kind: "embedded",
          supportsTranscriptCommitWait: true,
          runId,
          cancel: vi.fn(),
          messageInjectionV2: {
            version: 2,
            isAvailable: () => true,
            queueMessage: (text, _options, assertCurrent) => {
              assertCurrent();
              return queueMessage(text);
            },
          },
        });
        for (const [index, message] of steeringMessages.entries()) {
          const clientRunId = `new-human-input-${index}`;
          const attempt = await createChatSendMessageInjectionStarter({
            sourceRef: createRpcSourceForTest(
              {},
              {
                runId: clientRunId,
                storeScope: storePath,
                sessionKey,
                sessionId: entry.sessionId,
                agentId: "main",
              },
            ),
            target: captureCurrentReplyMessageInjectionTarget(sessionKey),
            abortSignal: new AbortController().signal,
            request: {
              p: { sessionKey, message, idempotencyKey: clientRunId },
              rawMessage: message,
              supportsTaskSuggestions: false,
            },
            session: {
              ...target,
              cfg: {},
              entry: turn.session.current(),
              clientRunId,
            },
            turn: {
              ctx: {
                Provider: "webchat",
                Surface: "webchat",
                OriginatingChannel: "webchat",
                OriginatingTo: "dashboard",
                To: "dashboard",
                SessionKey: sessionKey,
                ChatType: "direct",
                SenderId: "user-1",
                Body: message,
              },
              isInternalTextSlashCommandTurn: false,
              replyOptionImages: [],
              replyOptionMedia: [],
            },
            imageOrder: [],
            userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
              target: () => undefined,
            }),
            logGateway: createSubsystemLogger("gateway"),
          })();
          await expect(attempt!.outcome).resolves.toMatchObject({ status: "accepted" });
        }
        return { runId, outcome: { kind: "rejected", payload: { text: "done" } } };
      });
      try {
        await executeTurn(turn);
        expect(queueMessage.mock.calls.map(([text]) => text)).toEqual(steeringMessages);
        expect(getSessionControllerEntryForOperation(operation).sourceTurnId).toBe(sourceTurnId);
      } finally {
        if (turn.queued.controllerInput) {
          completeFollowupRunLifecycle(turn.queued);
          await Promise.allSettled([turn.queued.controllerInput.settlement.promise]);
        }
      }
    },
  );

  it("accepts same-authority steering while a queued turn runs and rejects changed authority", async () => {
    const operation = createReplyOperation({
      sessionKey: "main",
      sessionId: "session",
      turnKind: "queued_followup",
      resetTriggered: false,
    });
    const turn = createTurn({ operation });
    const operatorAuthority = createTestOperatorAuthority({
      profileId: "guest",
      scopes: ["operator.read", "operator.write"],
      gatewayAccessGrant: null,
      source: {},
      signal: new AbortController().signal,
    });
    turn.queued.operatorAuthority = operatorAuthority;
    const queueMessage = vi.fn(async () => {});
    state.execute.mockImplementation(async () => {
      operation.bindToolAuthorityRoute({ provider: "anthropic", model: "claude" });
      operation.attachBackend({
        kind: "embedded",
        supportsTranscriptCommitWait: true,
        cancel: vi.fn(),
        queueMessage,
      });
      expect(operation.phase).toBe("running");
      const target = captureCurrentReplyMessageInjectionTarget("main");
      expect(target).toBeDefined();
      const overlay = {
        operatorAuthority: createTestOperatorAuthority({
          ...operatorAuthority,
          scopes: ["operator.write", "operator.read"],
          source: {},
          signal: new AbortController().signal,
        }),
        originatingChannel: turn.queued.originatingChannel,
        messageProvider: turn.queued.run.messageProvider,
        senderId: "user-2",
        senderIsOwner: false,
        disableTools: false,
        traceAuthorized: false,
      };
      const inject = async (
        text: string,
        toolAuthorityOverlay: ReplyToolAuthorityOverlay = overlay,
      ) =>
        (
          await beginReplyMessageInjectionTarget(target!, text, {
            isInboundUserMessage: true,
            toolAuthorityOverlay,
          })
        ).outcome;
      await expect(inject("Use the revised request")).resolves.toMatchObject({
        status: "accepted",
      });
      await expect(
        inject("Same permissions from another profile", {
          ...overlay,
          operatorAuthority: createTestOperatorAuthority({
            ...overlay.operatorAuthority,
            profileId: "maintainer",
          }),
        }),
      ).resolves.toMatchObject({ status: "rejected", reason: "tool_authority_mismatch" });
      await expect(
        inject("Change tool permissions", { ...overlay, disableTools: true }),
      ).resolves.toMatchObject({ status: "rejected", reason: "tool_authority_mismatch" });
      for (const incomingOperator of [
        undefined,
        createTestOperatorAuthority({ ...operatorAuthority, scopes: ["operator.admin"] }),
      ]) {
        await expect(
          inject("Different original operator authority", {
            ...overlay,
            operatorAuthority: incomingOperator,
          }),
        ).resolves.toMatchObject({ status: "rejected", reason: "tool_authority_mismatch" });
      }
      expect(queueMessage).toHaveBeenCalledOnce();
      return { runId: "run-1", outcome: { kind: "rejected", payload: { text: "done" } } };
    });
    try {
      await executeTurn(turn);
    } finally {
      if (turn.queued.controllerInput) {
        completeFollowupRunLifecycle(turn.queued);
        await Promise.allSettled([turn.queued.controllerInput.settlement.promise]);
      }
      operation.complete();
    }
  });
});

describe("queued ingress cancellation", () => {
  it("cancels a queued batch without a failure reply when its first completion retry stops", async () => {
    await withTempState(async (stateDir) => {
      const queue = createTestIngressQueue(stateDir);
      const q = createQueueCase({ mode: "followup", debounceMs: 0 });
      const watch = new AbortController();
      const claims: ChannelIngressDispatchLifecycle[] = [];
      const drain = createChannelIngressDrain({
        queue,
        abortSignal: watch.signal,
        dispatchClaimedEvent: (_event, lifecycle) => {
          claims.push(lifecycle);
          return { kind: "deferred" };
        },
        onLog: (message) => {
          if (message.includes("completion retry 1 scheduled")) {
            watch.abort();
          }
        },
      });
      const deliver = vi.fn(async () => {});
      const onQueuedFollowupSettled = vi.fn();
      const source = createTurn().queued;
      source.run.sessionKey = q.key;
      source.run.sessionId = q.key;
      source.queuedFollowupReplyDisposition = { kind: "deliver", deliver };
      using writes = vi
        .spyOn(queue, "complete")
        .mockRejectedValueOnce(new Error("write interrupted"));
      try {
        for (const id of ["first", "second"]) {
          await queue.enqueue(id, { text: id }, { laneKey: id });
        }
        await drain.drainOnce();
        await drain.waitForIdle();
        expect(claims).toHaveLength(2);
        const { lifecycle } = fanInChannelIngressLifecycles(claims);
        assert(lifecycle);
        source.abortSignal = lifecycle.abortSignal;
        source.turnAdoptionLifecycle =
          bindIngressLifecycleToReplyOptions(lifecycle).turnAdoptionLifecycle;
        expect(q.add(source)).toBe(true);
        assert(source.controllerInput);
        const settled = source.controllerInput.settlement.promise;
        q.start(async (queued) => {
          await executeQueuedFollowupTurnForTest(queued, {
            runId: "queued-batch",
            admit: "runner",
            opts: { onQueuedFollowupSettled },
          });
        });
        await expect(settled).rejects.toThrow("ingress drain stopped during claim write");
        expect(writes).toHaveBeenCalledOnce();
        expect(watch.signal.aborted).toBe(true);
        expect(lifecycle.abortSignal.aborted).toBe(false);
        expect(onQueuedFollowupSettled).toHaveBeenCalledExactlyOnceWith("aborted", false);
        expect(deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            payloads: [],
            completion: expect.objectContaining({ kind: "aborted" }),
          }),
        );
        expect(state.execute).not.toHaveBeenCalled();
        expect(await queue.listClaims()).toEqual([]);
        const pending = await queue.listPending({ limit: "all" });
        expect(pending.map(({ id }) => id).toSorted()).toEqual(["first", "second"]);
        expect(pending.every((row) => row.attempts === 0 && !row.lastError)).toBe(true);
      } finally {
        watch.abort();
        clearFollowupQueue(q.key, "reset");
        await Promise.allSettled([source.controllerInput?.settlement.promise]);
        drain.dispose();
      }
    });
  });

  it.each(["watch", "user"])(
    "settles queued input when the %s stops before dispatch",
    async (stop) => {
      await withTempState(async (stateDir) => {
        const queue = createTestIngressQueue(stateDir);
        const q = createQueueCase({ mode: "followup", debounceMs: 0 });
        const watch = new AbortController();
        const source = createTurn().queued;
        source.run.sessionKey = q.key;
        source.run.sessionId = q.key;
        const guid = "queued-guid";
        source.messageId = guid;
        const drain = createChannelIngressDrain({
          queue,
          abortSignal: watch.signal,
          dispatchClaimedEvent: (_event, lifecycle) => {
            source.abortSignal = lifecycle.abortSignal;
            source.turnAdoptionLifecycle =
              bindIngressLifecycleToReplyOptions(lifecycle).turnAdoptionLifecycle;
            expect(q.add(source)).toBe(true);
            return { kind: "deferred" };
          },
        });
        const replayed: string[] = [];
        const next = createChannelIngressDrain({
          queue,
          dispatchClaimedEvent: async (event, lifecycle) => {
            replayed.push(event.id);
            await lifecycle.onAdopted();
          },
        });
        const create = inputAdmission.createReplyInputAdmission;
        const stopAfterAdmission = vi.fn((operation: AdmittedFollowupTurn["operation"]) => {
          if (stop === "watch") {
            watch.abort(new Error("watch stopped"));
          } else {
            expect(operation.abortByUser()).toBe(true);
          }
        });
        using _ = vi
          .spyOn(inputAdmission, "createReplyInputAdmission")
          .mockImplementationOnce((params) => {
            const admission = create(params);
            return {
              ...admission,
              async admitUserTurn(recorder) {
                await admission.admitUserTurn(recorder);
                stopAfterAdmission(params.replyOperation);
              },
            };
          });
        try {
          await queue.enqueue(guid, { text: source.prompt });
          await drain.drainOnce();
          await drain.waitForIdle();
          expect(await queue.listClaims()).toMatchObject([{ id: guid }]);
          assert(source.controllerInput);
          const settlement = source.controllerInput.settlement.promise;
          q.start(async (queued) => {
            await executeQueuedFollowupTurnForTest(queued, { runId: "queued-stop", admit: true });
          });
          if (stop === "watch") {
            await expect(settlement).rejects.toThrow("ingress dispatch stopped");
            const pending = await queue.listPending();
            expect(pending).toMatchObject([{ id: guid, attempts: 0 }]);
            expect(pending[0]?.lastError).toBeUndefined();
          } else {
            await settlement;
            expect(watch.signal.aborted).toBe(false);
            expect((await queue.enqueue(guid, { text: source.prompt })).kind).toBe("completed");
          }
          expect(stopAfterAdmission).toHaveBeenCalledOnce();
          expect(state.execute).not.toHaveBeenCalled();
          expect(await queue.listClaims()).toEqual([]);
          await next.drainOnce();
          await next.waitForIdle();
          expect(await next.drainOnce()).toMatchObject({ started: 0 });
          expect(replayed).toEqual(stop === "watch" ? [guid] : []);
        } finally {
          clearFollowupQueue(q.key, "reset");
          await Promise.allSettled([source.controllerInput?.settlement.promise]);
          drain.dispose();
          next.dispose();
        }
      });
    },
  );
});

describe("queued ingress acceptance", () => {
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it.each([
    ["collect", true],
    ["followup", false],
    ["collect", false],
  ] as const)(
    "bounds %s preparation failures while preserving exclusive ingress (multiple inputs: %s)",
    async (mode, multipleInputs) => {
      await withOpenClawTestState({ label: "queued-ingress-retry" }, async (testState) => {
        const preparation = multipleInputs
          ? vi
              .spyOn(sandboxRuntime, "readSandboxRuntimeStatusesForDelivery")
              .mockRejectedValue(new Error("ENOSPC: sandbox status read failed"))
          : undefined;
        const queue = createTestIngressQueue(testState.stateDir);
        const failed = observeChannelIngressQueueWrite(
          queue,
          "fail",
          multipleInputs ? "second-input" : undefined,
        );
        const key = multipleInputs
          ? "agent:main:ingress-group-retry"
          : `agent:main:ingress-retry-${mode}`;
        const signals: AbortSignal[] = [];
        const selectedGroups: string[][] = [];
        const runFollowup = vi.fn(async (run: FollowupRun) => {
          if (isFollowupRunAborted(run)) {
            return;
          }
          if (multipleInputs) {
            const claim = run.controllerClaim ?? run.controllerInput?.claim;
            selectedGroups.push(claim?.sources.map((source) => source.prompt) ?? []);
          }
          rejectQueuePreparation(run, new Error("ENOSPC: queued preparation failed"));
        });
        const drain = createChannelIngressDrain({
          queue,
          adoptionStallTimeoutMs: 90,
          retryPolicy: { maxAttempts: 1, deadLetterMinAgeMs: 0 },
          dispatchClaimedEvent: (event, lifecycle) => {
            signals.push(lifecycle.abortSignal);
            const run = createQueueTestRun({
              prompt: multipleInputs ? event.payload.text : "Please answer",
              messageId: multipleInputs ? event.id : "failed-input",
              ...(multipleInputs
                ? { originatingChannel: "discord", originatingTo: "channel:synthetic-group" }
                : {}),
            });
            if (multipleInputs) {
              run.run.agentId = "main";
              run.run.sessionKey = key;
              run.run.gatewayUiCommandTarget = { connId: "synthetic-browser", profileId: "viewer" };
            }
            run.turnAdoptionLifecycle =
              bindIngressLifecycleToReplyOptions(lifecycle).turnAdoptionLifecycle;
            run.abortSignal = lifecycle.abortSignal;
            enqueueFollowupRun(
              key,
              run,
              { mode, debounceMs: 10, cap: 2, dropPolicy: "summarize" },
              "message-id",
              runFollowup,
              false,
            );
            if (!multipleInputs) {
              scheduleFollowupDrain(key, runFollowup);
            }
            return { kind: "deferred" };
          },
        });
        try {
          if (multipleInputs) {
            await queue.enqueue("first-input", { text: "First request" }, { laneKey: "first" });
            await queue.enqueue("second-input", { text: "Second request" }, { laneKey: "second" });
          } else {
            await queue.enqueue("failed-input", { text: "Please answer" });
          }
          expect(await drain.drainOnce()).toEqual({ started: multipleInputs ? 2 : 1 });
          await drain.waitForIdle();
          if (multipleInputs) {
            scheduleFollowupDrain(key, runFollowup);
            await vi.advanceTimersByTimeAsync(50);
            expect(preparation).not.toHaveBeenCalled();
            expect(selectedGroups.length).toBeGreaterThan(0);
            for (const sources of selectedGroups) {
              expect(sources).toEqual(["First request"]);
            }
            expect(await queue.listClaims()).toHaveLength(2);
            expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
            await vi.advanceTimersByTimeAsync(60);
            expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
            await vi.advanceTimersByTimeAsync(250);
            expect(selectedGroups).toContainEqual(["Second request"]);
            await vi.advanceTimersByTimeAsync(90);
            expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
          } else {
            await vi.advanceTimersByTimeAsync(110);
            expect(runFollowup).toHaveBeenCalled();
            expect(signals[0]?.aborted).toBe(true);
          }
          await expect(failed).resolves.toBe(true);
          const failures = await queue.listFailed?.();
          if (multipleInputs) {
            for (const id of ["first-input", "second-input"]) {
              expect(failures).toContainEqual(
                expect.objectContaining({ id, reason: "retry-limit-exceeded" }),
              );
            }
          } else {
            expect(failures).toMatchObject([
              { id: "failed-input", reason: "retry-limit-exceeded" },
            ]);
          }
        } finally {
          drain.dispose();
          clearFollowupQueue(key, "reset");
          await vi.advanceTimersByTimeAsync(250);
          preparation?.mockRestore();
        }
      });
    },
  );

  it.each(
    ["followup-collect", "followup-overflow"].flatMap((sourceKind) =>
      ["setup-failure", "adoption-timeout", "user-abort"].map((failure) => ({
        sourceKind,
        failure,
      })),
    ),
  )(
    "persists $sourceKind custody before ingress completion and handles $failure without replay",
    async ({ sourceKind, failure }) => {
      await withOpenClawTestState({ label: "queued-ingress-acceptance" }, async (testState) => {
        setRuntimeConfigSnapshot({});
        const target = {
          agentId: "main",
          sessionKey: "agent:main:queued-ingress",
          sessionId: "queued-session",
          storePath: path.join(testState.agentDir("main"), "openclaw-agent.sqlite"),
        };
        const entry: SessionEntry = { sessionId: target.sessionId, updatedAt: 1 };
        await replaceSessionEntry(target, entry);
        const upstreamAbort = new AbortController();
        const operation = createReplyOperation({
          ...target,
          resetTriggered: false,
          upstreamAbortSignal: upstreamAbort.signal,
        });
        await using actor = createReplyActorFixture({
          ...target,
          operation,
          getSessionId: () => operation.sessionId,
        });
        await actor.bind();
        const sourceId = `${sourceKind}:queued-session:synthetic-input`;
        const recorder = createUserTurnTranscriptRecorder({
          input: { text: "queued user message", idempotencyKey: sourceId },
          target: { ...target, sessionEntry: entry },
        });
        const turn: AdmittedFollowupTurn = createTurn({
          operation,
          session: sessionState(target.sessionKey, target.storePath, entry),
        });
        turn.queued.run = {
          ...turn.queued.run,
          agentId: target.agentId,
          sessionKey: target.sessionKey,
          sessionId: target.sessionId,
          agentDir: testState.agentDir("main"),
          workspaceDir: testState.workspaceDir,
        };
        turn.queued.sourceTurnId = "channel-user:v1:original-inbound";
        turn.queued.userTurnTranscriptRecorder = recorder;
        const execute = getFollowupTurnTestState().execute;
        execute.mockRejectedValue(
          Object.assign(new Error("no space left on device"), { code: "ENOSPC" }),
        );
        const queue = createTestIngressQueue(testState.stateDir);
        const timedOut = failure !== "setup-failure";
        const ingressFailed = timedOut
          ? observeChannelIngressQueueWrite(queue, "fail", "source-message")
          : undefined;
        const replies: ReplyPayload[] = [];
        const adopted = vi.fn(async () => {
          expect(recorder.hasPersisted()).toBe(true);
          expect(await loadSessionTranscriptEvents(target)).toContainEqual(
            expect.objectContaining({
              type: "message",
              message: expect.objectContaining({
                role: "user",
                content: "queued user message",
                idempotencyKey: sourceId,
              }),
            }),
          );
          expect(await queue.listClaims()).toHaveLength(1);
        });
        const drain = createChannelIngressDrain({
          queue,
          adoptionStallTimeoutMs: 90,
          retryPolicy: { maxAttempts: 1, deadLetterMinAgeMs: 0 },
          dispatchClaimedEvent: async (_event, lifecycle) => {
            lifecycle.abortSignal.addEventListener(
              "abort",
              () => upstreamAbort.abort(lifecycle.abortSignal.reason),
              { once: true },
            );
            turn.queued.abortSignal = lifecycle.abortSignal;
            turn.queued.turnAdoptionLifecycle = bindIngressLifecycleToReplyOptions({
              ...lifecycle,
              onAdopted: async () => {
                await adopted();
                if (timedOut) {
                  if (failure === "user-abort") {
                    expect(operation.abortByUser()).toBe(true);
                  }
                  await vi.advanceTimersByTimeAsync(100);
                  expect(operation.abortSignal.aborted).toBe(true);
                }
                await lifecycle.onAdopted();
              },
            }).turnAdoptionLifecycle;
            const result = await executeTurn(turn, "test-model");
            if (result.execution.outcome.kind === "rejected") {
              replies.push(result.execution.outcome.payload);
            }
          },
        });
        try {
          await queue.enqueue("source-message", { text: "queued user message" });
          expect(await drain.drainOnce()).toEqual({ started: 1 });
          await drain.waitForIdle();
          expect(adopted).toHaveBeenCalledOnce();
          expect(execute).toHaveBeenCalledTimes(timedOut ? 0 : 1);
          expect(replies).toEqual(
            failure === "user-abort"
              ? []
              : [expect.objectContaining({ text: "OpenClaw couldn’t finish this reply." })],
          );
          if (ingressFailed) {
            await expect(ingressFailed).resolves.toBe(true);
          }
          expect(
            await queue.enqueue("source-message", { text: "queued user message" }),
          ).toMatchObject({ kind: timedOut ? "failed" : "completed" });
          expect(await drain.drainOnce()).toEqual({ started: 0 });
          await drain.waitForIdle();
          expect(execute).toHaveBeenCalledTimes(timedOut ? 0 : 1);
          expect(replies).toHaveLength(failure === "user-abort" ? 0 : 1);
        } finally {
          drain.dispose();
          if (turn.queued.controllerInput) {
            completeFollowupRunLifecycle(turn.queued);
            await Promise.allSettled([turn.queued.controllerInput.settlement.promise]);
          }
        }
      });
    },
  );
});
