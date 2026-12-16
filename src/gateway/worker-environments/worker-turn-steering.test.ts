import { describe, expect, it, vi } from "vitest";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../../packages/gateway-protocol/src/schema/worker-inference.js";
import type {
  WorkerTurnSteerFrame,
  WorkerTurnSteerReceiptState,
  WorkerTurnSteerWithdrawFrame,
} from "../../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import { createDeferred, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import {
  bindMessageInjectionAdmission,
  MessageInjectionAcceptedUnconfirmedError,
  MessageInjectionClosedError,
  MessageInjectionTargetUnavailableError,
  MessageInjectionWithdrawnError,
} from "../../auto-reply/reply/message-injection-authority.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import type { CommittedAgentMessage } from "./transcript-commit.types.js";
import { createWorkerTurnSteering } from "./worker-turn-steering.js";
import { createSteeringTestRecorder } from "./worker-turn-steering.test-support.js";

const anchor = { entryId: "entry-1" } as TranscriptEntryAnchor;
const unconfirmed = {
  transcriptCommit: "unconfirmed",
  errorMessage:
    "Couldn’t confirm whether this message joined the reply. Check its position before trying again.",
};
const row: CommittedAgentMessage = {
  role: "user",
  content: [{ type: "text", text: "steer text" }],
  timestamp: 7,
  idempotencyKey: "worker-commit-1",
};

function setup(waitForTranscriptCommit = true, receipts = false, deliveryTimeoutMs?: number) {
  const frames: (WorkerTurnSteerFrame | WorkerTurnSteerWithdrawFrame)[] = [];
  const abort = new AbortController();
  const steering = createWorkerTurnSteering({ runId: "run-1", runEpoch: 3, isOpen: () => true });
  const recorder = createSteeringTestRecorder();
  const options = {
    queueIdentity: "input-1",
    waitForTranscriptCommit,
    userTurnTranscriptRecorder: recorder,
    abortSignal: abort.signal,
    ...(deliveryTimeoutMs === undefined ? {} : { deliveryTimeoutMs }),
    onQueueAccepted: vi.fn(),
    onQueueSettled: vi.fn(),
  };
  const send = () =>
    steering.messageInjection.queueMessageAsync("steer text", options, {
      assertCurrent: () => {},
      prepareCurrent: async () => {},
      compatAssertCurrent: () => {},
    });
  const sent = async () => {
    steering.attach((frame) => frames.push(frame) > 0, receipts);
    const result = send();
    result.catch(() => undefined);
    if (receipts) {
      await vi.waitFor(() => expect(frames).toHaveLength(1));
    } else {
      await vi.waitFor(() => expect(options.onQueueAccepted).toHaveBeenCalledWith(true));
    }
    return { result };
  };
  const receive = (state: WorkerTurnSteerReceiptState, steerIdentity = "input-1") =>
    steering.receive({ steerIdentity, state });
  return { frames, steering, recorder, options, abort, send, sent, receive };
}

describe("worker turn steering", () => {
  it("keeps a sent input owned when its admission cleanup fails", async () => {
    const { steering, frames, options, recorder } = setup();
    steering.attach((frame) => frames.push(frame) > 0, false);
    const prepareCurrent = async () => {};
    bindMessageInjectionAdmission(prepareCurrent, async (consume) => {
      consume();
      throw new Error("admission cleanup failed");
    });
    await expect(
      steering.messageInjection.queueMessageAsync("steer text", options, {
        assertCurrent: () => {},
        prepareCurrent,
        compatAssertCurrent: () => {},
      }),
    ).rejects.toBeInstanceOf(MessageInjectionAcceptedUnconfirmedError);
    expect(frames).toHaveLength(1);
    // The worker owns the frame, so its later commit still settles this input once.
    await steering.settleCommitted("input-1", row, async () => anchor);
    expect(recorder.markRuntimePersisted).toHaveBeenCalledWith(row, anchor, { appended: true });
  });

  it("lets input the turn closed on before sending it fall back once", async () => {
    const { steering, frames, options, recorder, send } = setup();
    steering.attach((frame) => frames.push(frame) > 0, true);
    const preparing = createDeferred<undefined>();
    recorder.resolveMessage.mockReturnValueOnce(preparing.promise);
    const first = send();
    first.catch(() => undefined);
    const second = send();
    second.catch(() => undefined);
    await vi.waitFor(() => expect(recorder.resolveMessage).toHaveBeenCalledOnce());
    steering.close();
    preparing.resolve(undefined);
    await expect(first).rejects.toBeInstanceOf(MessageInjectionClosedError);
    await expect(second).rejects.toBeInstanceOf(MessageInjectionClosedError);
    expect(frames).toHaveLength(0);
    expect(options.onQueueAccepted).toHaveBeenCalledOnce();
    expect(options.onQueueAccepted).toHaveBeenCalledWith(false);
    expect(recorder.markBlocked).not.toHaveBeenCalled();
  });

  it("refuses text that fits alone but not once its context is added, and keeps the turn", async () => {
    const { steering, frames, options } = setup();
    steering.attach((frame) => frames.push(frame) > 0, true);
    const oversized = steering.messageInjection.queueMessageAsync(
      "x".repeat(WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES - 16),
      { ...options, currentInboundContext: { text: "inbound context" } },
      { assertCurrent: () => {}, prepareCurrent: async () => {}, compatAssertCurrent: () => {} },
    );
    oversized.catch(() => undefined);
    await nextEventLoopTurn();

    expect(frames).toEqual([]);
    await expect(oversized).rejects.toBeInstanceOf(MessageInjectionClosedError);
    expect(options.onQueueAccepted).not.toHaveBeenCalled();
    expect(steering.messageInjection.isAvailable()).toBe(true);
  });

  it("keeps input queued for an older worker, a failed send, or attachments", async () => {
    const { steering, send, options } = setup();
    expect(steering.messageInjection.isAvailable()).toBe(false);
    await expect(send()).rejects.toBeInstanceOf(MessageInjectionTargetUnavailableError);
    steering.attach(() => false, true);
    await expect(send()).rejects.toBeInstanceOf(MessageInjectionTargetUnavailableError);
    expect(options.onQueueAccepted).toHaveBeenCalledWith(false);
    await expect(
      steering.messageInjection.queueMessage(
        "image",
        { images: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
        () => {},
      ),
    ).rejects.toMatchObject({ runtimeReason: "injection_unsupported" });
    const sendFrame = vi.fn(() => true);
    steering.attach(sendFrame, false);
    await expect(
      steering.messageInjection.queueMessage(
        "correction",
        { steeringTiming: "after-tool" },
        () => {},
      ),
    ).rejects.toMatchObject({ runtimeReason: "injection_unsupported" });
    expect(sendFrame).not.toHaveBeenCalled();
    expect(options.onQueueSettled).not.toHaveBeenCalled();
  });

  it("refuses a steer the worker cannot accept without sending it, then steers the same run", async () => {
    const { steering, frames, options, send } = setup();
    steering.attach((frame) => frames.push(frame) > 0, true);
    const invalid = steering.messageInjection.queueMessageAsync("", options, {
      assertCurrent: () => {},
      prepareCurrent: async () => {},
      compatAssertCurrent: () => {},
    });

    await expect(invalid).rejects.toBeInstanceOf(MessageInjectionClosedError);
    expect(frames).toEqual([]);
    expect(options.onQueueAccepted).not.toHaveBeenCalled();
    expect(steering.messageInjection.isAvailable()).toBe(true);

    const valid = send();
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]!.payload).toMatchObject({ steerIdentity: "input-1", text: "steer text" });
    await steering.settleCommitted("input-1", row, async () => anchor);
    await expect(valid).resolves.toBeUndefined();
    expect(options.onQueueSettled).toHaveBeenCalledOnce();
  });

  it.each(["withdrawn", "not_withdrawn"] as const)(
    "interrupts for Send now only when the worker returned the queued input (%s)",
    async (receipt) => {
      const { steering, frames, options, receive } = setup();
      steering.attach((frame) => frames.push(frame) > 0, true, true);
      const result = steering.messageInjection.queueMessage(
        "correction",
        { ...options, steeringTiming: "after-tool" },
        () => {},
      );
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      expect(frames[0]?.payload).toHaveProperty("steeringTiming", "after-tool");
      receive("queued");
      const control = steering.messageInjection.steerNow;
      expect(control.read("input-1", false)?.status).toBe("available");
      const sending = control.send("input-1");
      expect(frames.map((frame) => frame.event)).toEqual([
        "worker.turn.steer",
        "worker.turn.steer.withdraw",
      ]);
      receive(receipt);
      if (receipt === "withdrawn") {
        await expect(result).rejects.toBeInstanceOf(MessageInjectionWithdrawnError);
        await expect(sending).resolves.toMatchObject({ status: "blocked" });
      } else {
        await steering.settleCommitted("input-1", row, async () => anchor);
        await result;
        await expect(sending).resolves.toMatchObject({ status: "settled" });
      }
      expect(control.read("input-1", false)).toBeUndefined();
    },
  );

  it("delivers a double click once and settles both from one receipt", async () => {
    const { steering, frames, options, send, sent } = setup();
    const { result: first } = await sent();
    const second = send();
    await steering.settleCommitted("input-1", row, async () => anchor);
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    expect(frames).toHaveLength(1);
    expect(frames[0]!.payload).toMatchObject({
      runId: "run-1",
      runEpoch: 3,
      steerIdentity: "input-1",
    });
    expect(options.onQueueSettled).toHaveBeenCalledOnce();
  });

  it("returns an admission receipt to admission-only callers and still settles once", async () => {
    const { steering, frames, recorder, options, send, sent } = setup(false);
    const { result } = await sent();
    await expect(result).resolves.toBeUndefined();
    await expect(send()).resolves.toBeUndefined();
    expect(frames).toHaveLength(1);
    expect(options.onQueueSettled).not.toHaveBeenCalled();
    await steering.settleCommitted("input-1", row, async () => anchor);
    expect(recorder.markRuntimePersisted).toHaveBeenCalledWith(row, anchor, { appended: true });
    expect(options.onQueueSettled).toHaveBeenCalledOnce();
  });

  it("keeps a proven commit when Stop closes the turn during its anchor read", async () => {
    const { steering, recorder, options, sent } = setup();
    const { result } = await sent();
    const read = createDeferred<TranscriptEntryAnchor | undefined>();
    const settling = steering.settleCommitted("input-1", row, () => read.promise);
    steering.close();
    read.resolve(anchor);
    await settling;
    await expect(result).resolves.toBeUndefined();
    expect(recorder.markRuntimePersisted).toHaveBeenCalledWith(row, anchor, { appended: true });
    expect(options.onQueueSettled).toHaveBeenCalledOnce();
  });

  it("falls back once after a clean terminal, never after an unproven Stop", async () => {
    const clean = setup();
    const { result: unused } = await clean.sent();
    // Without previews the terminal is the only lifecycle event the gateway observes.
    clean.steering.observe({ kind: "lifecycle", payload: { phase: "finishing", endedAt: 1 } });
    clean.steering.close();
    await expect(unused).rejects.toBeInstanceOf(MessageInjectionWithdrawnError);

    const stopped = setup();
    const { result: unproven } = await stopped.sent();
    stopped.steering.close();
    await expect(unproven).resolves.toEqual(unconfirmed);
    for (const { recorder, options } of [clean, stopped]) {
      expect(recorder.markBlocked).not.toHaveBeenCalled();
      expect(options.onQueueSettled).toHaveBeenCalledOnce();
    }
  });

  it.each([
    ["the committed row has no active anchor", "anchor"],
    ["an aborted terminal closes an in-flight commit", "aborted"],
  ] as const)("suppresses fallback persistence when %s", async (_label, failure) => {
    const { steering, recorder, sent } = setup();
    const { result } = await sent();
    steering.prepareCommittedMessage("input-1", row);
    if (failure === "anchor") {
      await steering.settleCommitted("input-1", row, async () => undefined);
    } else {
      steering.observe({
        kind: "lifecycle",
        payload: { phase: "finishing", endedAt: 1, aborted: true },
      });
      steering.close();
    }
    await expect(result).resolves.toEqual(unconfirmed);
    expect(recorder.markBlocked).toHaveBeenCalledOnce();
    expect(recorder.markRuntimePersisted).not.toHaveBeenCalled();
  });

  describe("with worker receipts", () => {
    const settled = async (promise: Promise<unknown>) => {
      let done = false;
      void promise.then(
        () => (done = true),
        () => (done = true),
      );
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
      return done;
    };

    it("returns an admission-only caller on the worker's queue receipt, not on delivery", async () => {
      const { result, ...rest } = await (async () => {
        const context = setup(false, true);
        return { ...context, ...(await context.sent()) };
      })();
      expect(await settled(result)).toBe(false);
      expect(rest.options.onQueueAccepted).not.toHaveBeenCalled();
      rest.receive("queued");
      await expect(result).resolves.toBeUndefined();
      expect(rest.options.onQueueAccepted).toHaveBeenCalledWith(true);
      // Like a local admission-only receipt, the returned caller's abort no longer withdraws.
      rest.abort.abort();
      expect(rest.frames).toHaveLength(1);
      await rest.steering.settleCommitted("input-1", row, async () => anchor);
      expect(rest.options.onQueueSettled).toHaveBeenCalledOnce();
    });

    it("rejects a refused input while its caller still waits, so the follow-up runs once", async () => {
      const { result, options, receive, steering } = await (async () => {
        const context = setup(false, true);
        return { ...context, ...(await context.sent()) };
      })();
      receive("refused");
      await expect(result).rejects.toBeInstanceOf(MessageInjectionClosedError);
      expect(options.onQueueAccepted).toHaveBeenCalledWith(false);
      receive("queued");
      steering.close();
      expect(options.onQueueAccepted).toHaveBeenCalledOnce();
      expect(options.onQueueSettled).toHaveBeenCalledOnce();
    });

    it("withdraws only the cancelled input and settles on the worker's answer", async () => {
      const withdrawn = setup(true, true);
      const { result: cancelled } = await withdrawn.sent();
      withdrawn.receive("queued");
      withdrawn.abort.abort();
      expect(withdrawn.frames.map((frame) => frame.event)).toEqual([
        "worker.turn.steer",
        "worker.turn.steer.withdraw",
      ]);
      expect(withdrawn.frames[1]!.payload).toEqual({
        runId: "run-1",
        runEpoch: 3,
        steerIdentity: "input-1",
      });
      expect(withdrawn.steering.messageInjection.isAvailable()).toBe(true);
      withdrawn.receive("withdrawn");
      await expect(cancelled).rejects.toMatchObject({ runtimeReason: "source_cancelled" });
      await expect(cancelled).rejects.toBeInstanceOf(MessageInjectionWithdrawnError);

      // The model already took it: the commit wins over the cancellation.
      const taken = setup(true, true);
      const { result: committed } = await taken.sent();
      taken.receive("queued");
      taken.abort.abort();
      taken.receive("not_withdrawn");
      expect(await settled(committed)).toBe(false);
      await taken.steering.settleCommitted("input-1", row, async () => anchor);
      await expect(committed).resolves.toBeUndefined();
    });

    const sendWithDeadline = (deliveryTimeoutMs: number) => {
      const context = setup(true, true, deliveryTimeoutMs);
      context.steering.attach((frame) => context.frames.push(frame) > 0, true);
      const result = context.send();
      result.catch(() => undefined);
      return { ...context, result };
    };
    const withdrawnAtDeadline = ["worker.turn.steer", "worker.turn.steer.withdraw"];

    it("withdraws an input still queued at its delivery deadline so it falls back once", async () => {
      const { result, frames, receive, options } = sendWithDeadline(5);
      await vi.waitFor(() =>
        expect(frames.map((frame) => frame.event)).toEqual(withdrawnAtDeadline),
      );
      receive("queued");
      receive("withdrawn");
      await expect(result).rejects.toMatchObject({ runtimeReason: "transcript_commit_timeout" });
      await expect(result).rejects.toBeInstanceOf(MessageInjectionWithdrawnError);
      expect(options.onQueueSettled).toHaveBeenCalledOnce();
    });

    it("counts preparation against the delivery deadline", async () => {
      vi.useFakeTimers();
      try {
        const late = setup(true, true, 100);
        late.steering.attach((frame) => late.frames.push(frame) > 0, true);
        const latePreparing = createDeferred<undefined>();
        late.recorder.resolveMessage.mockReturnValueOnce(latePreparing.promise);
        const expired = late.send();
        expired.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(101);
        latePreparing.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(late.frames).toEqual([]);
        await expect(expired).rejects.toMatchObject({
          runtimeReason: "transcript_commit_timeout",
        });
        await expect(expired).rejects.toBeInstanceOf(MessageInjectionWithdrawnError);
        expect(late.options.onQueueAccepted).toHaveBeenCalledWith(false);

        const slow = setup(true, true, 100);
        slow.steering.attach((frame) => slow.frames.push(frame) > 0, true);
        const slowPreparing = createDeferred<undefined>();
        slow.recorder.resolveMessage.mockReturnValueOnce(slowPreparing.promise);
        slow.send().catch(() => undefined);
        await vi.advanceTimersByTimeAsync(60);
        slowPreparing.resolve(undefined);
        await vi.advanceTimersByTimeAsync(0);
        expect(slow.frames.map((frame) => frame.event)).toEqual(["worker.turn.steer"]);
        await vi.advanceTimersByTimeAsync(39);
        expect(slow.frames).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(2);
        expect(slow.frames.map((frame) => frame.event)).toEqual(withdrawnAtDeadline);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps an input committed before or despite its delivery deadline", async () => {
      const taken = sendWithDeadline(5);
      await vi.waitFor(() =>
        expect(taken.frames.map((frame) => frame.event)).toEqual(withdrawnAtDeadline),
      );
      taken.receive("queued");
      taken.receive("not_withdrawn");
      await taken.steering.settleCommitted("input-1", row, async () => anchor);
      await expect(taken.result).resolves.toBeUndefined();

      const committed = sendWithDeadline(200);
      await vi.waitFor(() => expect(committed.frames).toHaveLength(1), { interval: 1 });
      committed.receive("queued");
      await committed.steering.settleCommitted("input-1", row, async () => anchor);
      await expect(committed.result).resolves.toBeUndefined();
      await new Promise((resolve) => {
        setTimeout(resolve, 300);
      });
      expect(committed.frames).toHaveLength(1);
    });

    it("falls back once for an input a stopped run reports unused, never for the rest", async () => {
      const { steering, frames, receive, options, send } = setup(true, true);
      steering.attach((frame) => frames.push(frame) > 0, true);
      const unused = send();
      const taken = steering.messageInjection.queueMessageAsync(
        "other",
        { ...options, queueIdentity: "input-2" },
        { assertCurrent: () => {}, prepareCurrent: async () => {}, compatAssertCurrent: () => {} },
      );
      unused.catch(() => undefined);
      taken.catch(() => undefined);
      await vi.waitFor(() => expect(frames).toHaveLength(2));
      receive("queued");
      receive("queued", "input-2");
      receive("withdrawn");
      steering.observe({
        kind: "lifecycle",
        payload: { phase: "finishing", endedAt: 1, aborted: true },
      });
      steering.close();
      await expect(unused).rejects.toMatchObject({ runtimeReason: "session_ended" });
      await expect(taken).resolves.toEqual(unconfirmed);
    });

    it("lets a clean terminal withdraw input still in flight when the run closed", async () => {
      const { result, steering, options } = await (async () => {
        const context = setup(false, true);
        return { ...context, ...(await context.sent()) };
      })();
      steering.observe({ kind: "lifecycle", payload: { phase: "finishing", endedAt: 1 } });
      steering.close();
      await expect(result).rejects.toBeInstanceOf(MessageInjectionWithdrawnError);
      expect(options.onQueueAccepted).toHaveBeenCalledWith(false);
    });

    const withdrawFrame = {
      type: "event",
      event: "worker.turn.steer.withdraw",
      payload: { runId: "run-1", runEpoch: 3, steerIdentity: "input-1" },
    };
    const queuedThenDetached = async (deliveryTimeoutMs?: number) => {
      const context = setup(true, true, deliveryTimeoutMs);
      const detach = context.steering.attach((frame) => context.frames.push(frame) > 0, true);
      const result = context.send();
      result.catch(() => undefined);
      await vi.waitFor(() => expect(context.frames).toHaveLength(1), { interval: 1 });
      context.receive("queued");
      detach();
      return { ...context, result };
    };
    const reattach = (steering: ReturnType<typeof setup>["steering"], receipts = true) => {
      const frames: (WorkerTurnSteerFrame | WorkerTurnSteerWithdrawFrame)[] = [];
      const detach = steering.attach((frame) => frames.push(frame) > 0, receipts);
      return { frames, detach };
    };

    it.each(["source_cancelled", "transcript_commit_timeout"] as const)(
      "asks the reattached worker again for a %s withdrawal requested while it was detached",
      async (reason) => {
        const { steering, frames, receive, abort, options, result } = await queuedThenDetached(
          reason === "transcript_commit_timeout" ? 100 : undefined,
        );
        if (reason === "source_cancelled") {
          abort.abort();
        } else {
          await new Promise((resolve) => {
            setTimeout(resolve, 150);
          });
        }
        // Detached: the withdrawal is requested, but nothing could carry it.
        expect(frames.map((frame) => frame.event)).toEqual(["worker.turn.steer"]);
        expect(await settled(result)).toBe(false);

        // The same run's worker reconnects: only the exact withdrawal is repeated.
        expect(reattach(steering).frames).toEqual([withdrawFrame]);
        receive("withdrawn");
        await expect(result).rejects.toMatchObject({ runtimeReason: reason });
        await expect(result).rejects.toBeInstanceOf(MessageInjectionWithdrawnError);
        expect(options.onQueueSettled).toHaveBeenCalledOnce();
        // A settled input is never asked about again.
        expect(reattach(steering).frames).toEqual([]);
      },
    );

    it("repeats no withdrawal to a worker without receipts or for an input being committed", async () => {
      const { steering, abort, result } = await queuedThenDetached();
      abort.abort();
      const older = reattach(steering, false);
      expect(older.frames).toEqual([]);
      older.detach();
      // The model already took it while detached: the commit wins over the cancellation.
      steering.prepareCommittedMessage("input-1", row);
      expect(reattach(steering).frames).toEqual([]);
      await steering.settleCommitted("input-1", row, async () => anchor);
      await expect(result).resolves.toBeUndefined();
    });

    it("never falls back a cancelled input whose withdrawal answer was lost", async () => {
      const clean = setup(true, true);
      const { result: cancelled } = await clean.sent();
      clean.receive("queued");
      clean.abort.abort();
      expect(clean.frames.map((frame) => frame.event)).toEqual([
        "worker.turn.steer",
        "worker.turn.steer.withdraw",
      ]);
      // Its answer is lost; the clean terminal still proves the input unused.
      clean.steering.observe({ kind: "lifecycle", payload: { phase: "finishing", endedAt: 1 } });
      clean.steering.close();
      await expect(cancelled).rejects.toMatchObject({ runtimeReason: "source_cancelled" });

      // Without a clean terminal the outcome stays unconfirmed, never replayed.
      const stopped = setup(true, true);
      const { result: unproven } = await stopped.sent();
      stopped.receive("queued");
      stopped.abort.abort();
      stopped.steering.observe({
        kind: "lifecycle",
        payload: { phase: "finishing", endedAt: 1, aborted: true },
      });
      stopped.steering.close();
      await expect(unproven).resolves.toEqual(unconfirmed);
    });

    it("never replays an admission-only input whose worker disconnected unconfirmed", async () => {
      const { result, steering, options } = await (async () => {
        const context = setup(false, true);
        return { ...context, ...(await context.sent()) };
      })();
      steering.close();
      await expect(result).resolves.toEqual(unconfirmed);
      expect(options.onQueueAccepted).toHaveBeenCalledWith(true);
    });
  });
});
