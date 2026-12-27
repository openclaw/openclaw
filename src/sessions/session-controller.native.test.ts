import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_EMBEDDED_RUNS_BY_RUN_ID,
  getActiveNativeAttempt,
  type EmbeddedAgentQueueHandle,
} from "../agents/embedded-agent-runner/run-state.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
  abortEmbeddedAgentRun,
  resolveActiveEmbeddedRunOwnerByRunId,
} from "../agents/embedded-agent-runner/runs.js";
import { testing as nativeTesting } from "../agents/embedded-agent-runner/runs.test-support.js";
import { SessionControllerAdmissionRequiredError } from "../agents/harness/errors.js";
import { createDispatchReplyOperationCoordinator } from "../auto-reply/reply/dispatch-from-config.lifecycle.js";
import { createReplyDispatcher } from "../auto-reply/reply/reply-dispatcher.js";
import { bindReplySourceInput } from "../auto-reply/reply/reply-source-binding.js";
import { buildTestCtx } from "../auto-reply/reply/test-ctx.js";
import type { AgentHarnessAttemptParams } from "../plugin-sdk/agent-harness-runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withSessionTurn } from "./session-controller.admission.js";
import {
  canMoveSessionOperationToBackground,
  moveSessionOperationToBackground,
} from "./session-controller.background.js";
import { registerReplyOperationSuccessorBarrier } from "./session-controller.barriers.js";
import type { ReplyBackendHandle, ReplyOperation } from "./session-controller.contracts.js";
import { abortActiveReplyRuns } from "./session-controller.js";
import { captureSessionTarget } from "./session-controller.lifecycle.js";
import {
  abortSessionControllerInput,
  claimSessionControllerTask,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
  retireSessionControllerInput,
} from "./session-controller.mailbox.js";
import {
  beginReplyMessageInjectionTarget,
  captureReplyMessageInjectionTarget,
} from "./session-controller.message-injection.js";
import { waitForSessionRunEnd } from "./session-controller.native-runtime.js";
import { createReplyOperation } from "./session-controller.operation.js";
import { getActiveSessionRunCount, isSessionRunActive } from "./session-controller.queries.js";
import {
  finishReplyOperationBackend,
  getAttachedBackend,
  getSessionControllerEntryForOperation,
  getSessionControllerOperation,
  waitForReplyOperationBackend,
} from "./session-controller.state.js";
import {
  captureSessionControllerInterruptBefore,
  supersedeReplyRunByRunId,
} from "./session-controller.stop-runtime.js";
import { testing as controllerTesting } from "./session-controller.test-support.js";
import { SESSION_WATCHDOG_CLEANUP_MS } from "./session-controller.watchdog-state.js";

function handle(runId: string): EmbeddedAgentQueueHandle & ReplyBackendHandle {
  return {
    kind: "embedded",
    runId,
    queueMessage: vi.fn(async () => {}),
    isStreaming: () => true,
    isCompacting: () => false,
    abort: vi.fn(),
    cancel: vi.fn(),
  };
}

const sessionKey = "agent:main:controller-native";
const sessionId = "controller-native-session";
afterEach(() => {
  nativeTesting.resetActiveEmbeddedRuns();
  controllerTesting.resetSessionControllerForTest();
});

describe("controller/native admission boundary", () => {
  it.each([false, true])(
    "keeps the released turn kind while preserving direct injection policy (commit support=%s)",
    async (supportsTranscriptCommitWait) => {
      let released: NonNullable<AgentHarnessAttemptParams["replyOperation"]> | undefined;
      const native = { ...handle("direct-observation"), supportsTranscriptCommitWait };
      await withSessionTurn({ sessionKey, sessionId }, async (operation) => {
        if (!operation) {
          throw new Error("Expected an admitted native operation");
        }
        released = operation;
        const attachment = attachActiveEmbeddedRun(
          sessionId,
          native,
          sessionKey,
          undefined,
          "main",
          operation,
        );
        try {
          expect(released.turnKind).toBe("visible");
          expect(released.phase).toBe("running");
          const target = captureReplyMessageInjectionTarget(operation);
          if (!target) {
            throw new Error("Expected ordinary injection to remain available");
          }
          expect(native.queueMessage).not.toHaveBeenCalled();
          const ordinary = await beginReplyMessageInjectionTarget(target, "ordinary input");
          await expect(ordinary.outcome).resolves.toEqual({ status: "accepted" });
          expect(native.queueMessage).toHaveBeenCalledOnce();

          const committed = await beginReplyMessageInjectionTarget(target, "committed input", {
            waitForTranscriptCommit: true,
          });
          await expect(committed.outcome).resolves.toEqual(
            supportsTranscriptCommitWait
              ? { status: "accepted" }
              : { status: "rejected", reason: "transcript_commit_wait_unsupported" },
          );
          expect(native.queueMessage).toHaveBeenCalledTimes(supportsTranscriptCommitWait ? 2 : 1);
        } finally {
          detachActiveEmbeddedRun(sessionId, native, undefined, undefined, undefined, attachment);
        }
      });
      expect(released?.turnKind).toBe("visible");
      expect(released?.phase).toBe("completed");
      expect(released?.result).toEqual({ kind: "completed" });
    },
  );

  it.each([true, false])(
    "releases backend waiters while retaining finalization ownership (waiting=%s)",
    async (alreadyWaiting) => {
      const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
      operation.setPhase("running");
      const native = handle("finished-backend");
      operation.attachBackend(native);
      operation.detachBackend(native);
      const pending = alreadyWaiting ? waitForReplyOperationBackend(operation) : undefined;
      try {
        finishReplyOperationBackend(operation);
        await expect(pending ?? waitForReplyOperationBackend(operation)).resolves.toBe(false);
        expect(getSessionControllerOperation(sessionKey)).toBe(operation);
        expect(operation.result).toBeNull();
        expect(operation.abortSignal.aborted).toBe(false);
        operation.abortForRestart();
        expect(operation.abortSignal.aborted).toBe(true);
      } finally {
        operation.complete();
      }
    },
  );

  it("waits for a replacement backend between attempts", async () => {
    const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    operation.setPhase("running");
    const first = handle("first-attempt");
    operation.attachBackend(first);
    operation.detachBackend(first);
    const pending = waitForReplyOperationBackend(operation);
    try {
      operation.attachBackend(handle("replacement-attempt"));
      await expect(pending).resolves.toBe(true);
    } finally {
      operation.complete();
    }
  });

  it("borrows an input only in its admitted async context, not from a concurrent invocation", async () => {
    const input = reserveSessionControllerSource(sessionKey, { policy: { mode: "followup" } });
    const started = createDeferredCore();
    const finish = createDeferredCore();
    const admission = { sessionKey, sessionId, controllerInput: input };
    const duplicate = vi.fn(async () => {});
    const first = withSessionTurn(admission, async (operation) => {
      await withSessionTurn(admission, async (nested) => expect(nested).toBe(operation));
      started.resolve();
      await finish.promise;
    });
    try {
      await started.promise;
      await expect(withSessionTurn(admission, duplicate)).rejects.toThrow(/already.*admission/);
      expect(duplicate).not.toHaveBeenCalled();
      expect(getActiveSessionRunCount()).toBe(1);
    } finally {
      finish.resolve();
      await first;
      await input.settlement.promise;
    }
  });

  it("reserves direct work before backend registration and serializes another producer on that same turn", async () => {
    const release = createDeferredCore();
    const started = createDeferredCore();
    const secondStarted = vi.fn();
    const native = handle("first-native");
    let firstOperation: ReplyOperation | undefined;
    const first = withSessionTurn({ sessionKey, sessionId }, async (operation) => {
      firstOperation = operation;
      expect(getSessionControllerOperation(sessionKey)).toBe(operation);
      expect(isSessionRunActive(sessionId)).toBe(true);
      expect(operation?.phase).toBe("queued");
      expect(getActiveNativeAttempt(sessionId)).toBeUndefined();
      attachActiveEmbeddedRun(sessionId, native, sessionKey, undefined, "main", operation);
      expect(operation?.phase).toBe("running");
      started.resolve();
      await release.promise;
      detachActiveEmbeddedRun(sessionId, native);
    });
    await started.promise;
    const second = withSessionTurn({ sessionKey, sessionId }, async (operation) => {
      secondStarted();
      expect(operation).not.toBe(firstOperation);
      expect(getSessionControllerOperation(sessionKey)).toBe(operation);
    });
    await Promise.resolve();
    expect(secondStarted).not.toHaveBeenCalled();
    expect(getActiveSessionRunCount()).toBe(1);
    release.resolve();
    await Promise.all([first, second]);
    expect(secondStarted).toHaveBeenCalledOnce();
    expect(isSessionRunActive(sessionId)).toBe(false);
  });

  it("admits a second chat turn while the original runs in the background", async () => {
    const source = () =>
      reserveSessionControllerSource(sessionKey, { policy: { mode: "followup" } });
    const input = source();
    const started = createDeferredCore<ReplyOperation>();
    const finish = createDeferredCore();
    const native = {
      ...handle("original"),
      canMoveToBackground: () => true,
      moveToBackground: () => true,
    };
    const admission = { sessionKey, sessionId, controllerInput: input };
    const first = withSessionTurn(admission, async (operation) => {
      attachActiveEmbeddedRun(sessionId, native, sessionKey, undefined, "main", operation);
      started.resolve(operation!);
      await finish.promise;
      detachActiveEmbeddedRun(sessionId, native);
    });
    try {
      const operation = await started.promise;
      expect(canMoveSessionOperationToBackground(operation)).toBe(true);
      expect(moveSessionOperationToBackground(operation, "original", "Count boxes")).toBe(true);
      const next = source();
      expect(captureSessionControllerInterruptBefore(next)).toBeUndefined();
      expect(supersedeReplyRunByRunId("original", vi.fn())).toBe(false);
      await withSessionTurn({ sessionKey, sessionId, controllerInput: next }, async (current) => {
        expect(input.claim?.operation).toBe(operation);
        expect(getActiveSessionRunCount()).toBe(2);
        finish.resolve();
        await first;
        expect(getSessionControllerOperation(sessionKey)).toBe(current);
        expect(operation.result?.kind).toBe("completed");
      });
    } finally {
      finish.resolve();
      await first;
    }
  });

  it("resumes dispatch after a foreground handoff while a background turn runs", async () => {
    const reserve = () =>
      reserveSessionControllerSource(sessionKey, { policy: { mode: "followup" } });
    const mailboxClaim = await claimSessionControllerTask(reserve(), () => {});
    const turn = { sessionKey, sessionId, resetTriggered: false };
    const original = createReplyOperation({ ...turn, mailboxClaim });
    const native = { ...handle("original"), moveToBackground: () => true };
    attachActiveEmbeddedRun(sessionId, native, sessionKey, undefined, "main", original);
    const handoff = createDeferredCore();
    const dispatcher = createReplyDispatcher({ deliver: async () => undefined });
    try {
      expect(moveSessionOperationToBackground(original, "original", "Count boxes")).toBe(true);
      const foreground = createReplyOperation(turn);
      registerReplyOperationSuccessorBarrier({
        operation: foreground,
        sessionId,
        sessionKeys: [sessionKey],
        start: () => handoff.promise,
        deferUntilClear: true,
      });
      foreground.complete();
      await foreground.ownerSettlement;
      const next = reserve();
      const coordinator = createDispatchReplyOperationCoordinator({
        agentId: "main",
        cfg: {},
        ctx: buildTestCtx({ SessionKey: sessionKey, Provider: "webchat", Body: "Next question" }),
        dispatcher,
        dispatchOperationSessionKey: sessionKey,
        operationSessionStoreEntry: { entry: { sessionId, updatedAt: 1 } },
        resolveOperationExpectedSessionId: () => sessionId,
        replyOptions: bindReplySourceInput({}, next),
        allowActiveQueueResolution: true,
      });
      const dispatch = coordinator.ensureDispatchReplyOperation("dispatch");
      try {
        await nextTurn();
        expect(next.claim).toBeUndefined();
        handoff.resolve();
        await nextTurn();
        expect(next.claim).toBeDefined();
        await expect(dispatch).resolves.toEqual({ status: "ready" });
      } finally {
        if (!next.claim) {
          abortSessionControllerInput(next, "test cleanup");
        }
        await dispatch;
        coordinator.completeDispatchReplyOperation();
      }
    } finally {
      handoff.resolve();
      detachActiveEmbeddedRun(sessionId, native);
      original.complete();
      releaseSessionControllerClaim(mailboxClaim);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    }
  });

  it("recognizes a background turn's lane wait and retires it after a fenced stop", async () => {
    const operation = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    const native = { ...handle("original"), moveToBackground: () => true };
    attachActiveEmbeddedRun(sessionId, native, sessionKey, undefined, "main", operation);
    operation.registerTerminalProducerFence(async () => true);
    try {
      expect(moveSessionOperationToBackground(operation, "original", "Count boxes")).toBe(true);
      operation.markWaitingForGlobalLane();
      const deadline = operation.watchdog.snapshot().semanticDeadlineAtMs;
      expect(operation.watchdog.decide(deadline).reason).toBe("global_capacity");
      operation.markGlobalLaneWaitEnded();
      operation.abortByUser();
      await operation.watchdog.tick(Date.now() + SESSION_WATCHDOG_CLEANUP_MS + 1);
      expect(getActiveSessionRunCount()).toBe(0);
    } finally {
      detachActiveEmbeddedRun(sessionId, native);
      operation.complete();
    }
  });

  it("refuses unadmitted or stale registration even when native run IDs match", () => {
    const first = handle("reused-native-id");
    expect(() => attachActiveEmbeddedRun(sessionId, first, sessionKey)).toThrow(
      SessionControllerAdmissionRequiredError,
    );
    const old = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    attachActiveEmbeddedRun(sessionId, first, sessionKey, undefined, "main", old);
    detachActiveEmbeddedRun(sessionId, first);
    old.complete();
    const current = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    const replacement = handle("reused-native-id");
    attachActiveEmbeddedRun(sessionId, replacement, sessionKey, undefined, "main", current);
    expect(() =>
      attachActiveEmbeddedRun(sessionId, first, sessionKey, undefined, "main", old),
    ).toThrow(/admission/);
    detachActiveEmbeddedRun(sessionId, first);
    expect(getActiveNativeAttempt(sessionId)).toBe(replacement);
    expect(getSessionControllerOperation(sessionKey)).toBe(current);
    expect(replacement.cancel).not.toHaveBeenCalled();
    current.complete();
  });

  it("borrows one operation for retries and cannot let an old native detach retire its replacement", async () => {
    await withSessionTurn({ sessionKey, sessionId }, async (operation) => {
      const first = handle("reused-attempt");
      const second = handle("reused-attempt");
      const firstAttachment = attachActiveEmbeddedRun(
        sessionId,
        first,
        sessionKey,
        undefined,
        "main",
        operation,
      );
      if (!firstAttachment) {
        throw new Error("Missing first attachment");
      }
      expect(getSessionControllerEntryForOperation(operation!).attachment).toBe(firstAttachment);
      expect(ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get("reused-attempt")).toBe(firstAttachment);
      expect(getAttachedBackend(operation!)).toBe(first);
      expect(isSessionRunActive(sessionId)).toBe(true);
      expect(Boolean(getActiveNativeAttempt(sessionId)?.isStreaming())).toBe(true);
      expect(operation?.phase).toBe("running");
      expect(resolveActiveEmbeddedRunOwnerByRunId("reused-attempt")?.runId).toBe("reused-attempt");
      let firstSettled = false;
      void firstAttachment.settlement.promise.then(() => {
        firstSettled = true;
      });
      let secondAttachment: ReturnType<typeof attachActiveEmbeddedRun>;
      await withSessionTurn(
        { sessionKey, sessionId, replyOperation: operation },
        async (borrowed) => {
          expect(borrowed).toBe(operation);
          secondAttachment = attachActiveEmbeddedRun(
            sessionId,
            second,
            sessionKey,
            undefined,
            "main",
            borrowed,
          );
        },
      );
      if (!secondAttachment) {
        throw new Error("Missing replacement attachment");
      }
      expect(getSessionControllerEntryForOperation(operation!).attachment).toBe(secondAttachment);
      expect(ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get("reused-attempt")).toBe(secondAttachment);
      expect(getAttachedBackend(operation!)).toBe(second);
      detachActiveEmbeddedRun(sessionId, first);
      await Promise.resolve();
      expect(firstSettled).toBe(true);
      expect(getActiveNativeAttempt(sessionId)).toBe(second);
      expect(getSessionControllerOperation(sessionKey)).toBe(operation);
      expect(getActiveSessionRunCount()).toBe(1);
      expect(Boolean(getActiveNativeAttempt(sessionId)?.isStreaming())).toBe(true);
      expect(operation?.phase).toBe("running");
      detachActiveEmbeddedRun(sessionId, second, undefined, undefined, undefined, secondAttachment);
    });
    expect(getActiveSessionRunCount()).toBe(0);
    expect(isSessionRunActive(sessionId)).toBe(false);
    expect(getActiveNativeAttempt(sessionId)).toBeUndefined();
    expect(Boolean(getActiveNativeAttempt(sessionId)?.isStreaming())).toBe(false);
    expect(resolveActiveEmbeddedRunOwnerByRunId("reused-attempt")).toBeUndefined();
  });

  it("replaces the exact operation attachment when the session id is ambiguous", () => {
    const targetA = captureSessionTarget({
      storeScope: "/tmp/controller-native-a.sqlite",
      sessionKey,
      incarnation: sessionId,
    });
    const targetB = captureSessionTarget({
      storeScope: "/tmp/controller-native-b.sqlite",
      sessionKey,
      incarnation: sessionId,
    });
    const operationA = createReplyOperation({
      sessionKey,
      sessionId,
      target: targetA,
      resetTriggered: false,
    });
    const operationB = createReplyOperation({
      sessionKey,
      sessionId,
      target: targetB,
      resetTriggered: false,
    });
    const first = handle("ambiguous-a");
    const other = handle("ambiguous-b");
    const replacement = handle("ambiguous-a");
    const firstAttachment = attachActiveEmbeddedRun(
      sessionId,
      first,
      sessionKey,
      undefined,
      "main",
      operationA,
    );
    attachActiveEmbeddedRun(sessionId, other, sessionKey, undefined, "main", operationB);

    const replacementAttachment = attachActiveEmbeddedRun(
      sessionId,
      replacement,
      sessionKey,
      undefined,
      "main",
      operationA,
    );

    expect(replacementAttachment).not.toBe(firstAttachment);
    expect(getSessionControllerEntryForOperation(operationA).attachment).toBe(
      replacementAttachment,
    );
    expect(getSessionControllerEntryForOperation(operationB).attachment).toMatchObject({
      handle: other,
    });
    detachActiveEmbeddedRun(sessionId, first);
    expect(getSessionControllerEntryForOperation(operationA).attachment).toBe(
      replacementAttachment,
    );
    expect(ACTIVE_EMBEDDED_RUNS_BY_RUN_ID.get("ambiguous-a")).toBe(replacementAttachment);

    detachActiveEmbeddedRun(sessionId, replacement);
    detachActiveEmbeddedRun(sessionId, other);
    operationA.complete();
    operationB.complete();
  });

  it("does not include a synchronously admitted replacement in an already captured restart sweep", () => {
    const first = createReplyOperation({ sessionKey, sessionId, resetTriggered: false });
    let successor: ReplyOperation | undefined;
    const replacement = handle("replacement-native");
    first.attachBackend({
      kind: "embedded",
      cancel: () => {
        first.complete();
        successor = createReplyOperation({
          sessionKey,
          sessionId: "replacement-session",
          resetTriggered: false,
        });
        attachActiveEmbeddedRun(
          "replacement-session",
          replacement,
          sessionKey,
          undefined,
          "main",
          successor,
        );
      },
    });
    first.setPhase("running");
    expect(abortActiveReplyRuns({ mode: "all" })).toBe(true);
    expect(getSessionControllerOperation(sessionKey)).toBe(successor);
    expect(successor?.result).toBeNull();
    expect(replacement.cancel).not.toHaveBeenCalled();
    successor?.complete();
  });

  it("cancels detached work by exact native identity and waits for its actual return", async () => {
    const native = handle("detached-abort");
    await withSessionTurn({ sessionId, detached: true }, async () => {
      attachActiveEmbeddedRun(sessionId, native);
      let settled = false;
      const ended = waitForSessionRunEnd(sessionId, null).then((value) => {
        settled = true;
        return value;
      });
      expect(abortEmbeddedAgentRun(sessionId)).toBe(true);
      expect(native.abort).toHaveBeenCalledOnce();
      await Promise.resolve();
      expect(settled).toBe(false);
      detachActiveEmbeddedRun(sessionId, native);
      expect(await ended).toBe(true);
      expect(isSessionRunActive(sessionId)).toBe(false);
    });
  });

  it("retains native authority for detached work without projecting a session", async () => {
    const native = { ...handle("detached-run"), isAbortable: () => false };
    await withSessionTurn({ sessionId, detached: true }, async (operation) => {
      expect(operation).toBeUndefined();
      attachActiveEmbeddedRun(sessionId, native);
      expect(abortEmbeddedAgentRun(sessionId)).toBe(false);
      expect(native.abort).not.toHaveBeenCalled();
      expect(getActiveNativeAttempt(sessionId)).toBe(native);
      expect(isSessionRunActive(sessionId)).toBe(false);
      expect(getActiveSessionRunCount()).toBe(0);
      detachActiveEmbeddedRun(sessionId, native);
    });
  });

  it("hides detached attempts once a controller entry owns their session identity", async () => {
    const native = handle("detached-shadowed");
    await withSessionTurn({ sessionId, detached: true }, async () => {
      const attachment = attachActiveEmbeddedRun(sessionId, native);
      const input = reserveSessionControllerSource(sessionKey, {
        target: captureSessionTarget({
          storeScope: "/stores/detached-shadow.sqlite",
          sessionKey,
          incarnation: sessionId,
        }),
        policy: { mode: "followup" },
      });
      expect(getActiveNativeAttempt(sessionId)).toBeUndefined();
      detachActiveEmbeddedRun(sessionId, native, undefined, undefined, undefined, attachment);
      retireSessionControllerInput(input);
    });
  });
});
