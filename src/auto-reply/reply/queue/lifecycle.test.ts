import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { IngressDispatchStoppedError } from "../../../channels/message/ingress-drain-state.js";
import { captureSessionControllerSourceSettlement as settleSource } from "../../../sessions/session-controller.mailbox.js";
import { createTestReplyOperation } from "../reply-run-registry.test-helpers.js";
import {
  admitFollowupRunLifecycle as admit,
  completeFollowupRunLifecycle as complete,
  markFollowupRunEnqueued as markEnqueued,
} from "./lifecycle.js";
import { queueFixture } from "./lifecycle.test-support.js";
import { clearFollowupQueue } from "./state.js";
import type { FollowupRun } from "./types.js";

let run: FollowupRun;
const queue = queueFixture("followup");

function watchSource(abortSignal: AbortSignal) {
  return { abortSignal, assertDispatchable: () => abortSignal.throwIfAborted() };
}

beforeEach(() => {
  run = queue.source("lifecycle");
});
afterEach(async () => {
  queue.release();
  try {
    complete(run);
    await settleSource(run.controllerInput!);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the public deferral callback free of internal observation arguments", async () => {
  const lifecycle = { onAdopted: vi.fn(), onDeferred: vi.fn() };
  run.turnAdoptionLifecycle = lifecycle;
  expect(markEnqueued(run)).toBe(true);
  expect(lifecycle.onDeferred).toHaveBeenCalledExactlyOnceWith();
});

it.each([false, true])(
  "abandons queued=%s input when cancelled before dispatch takes custody",
  async (enqueued) => {
    const watch = new AbortController();
    const cancelled = queue.source("cancelled");
    const onAdopted = vi.fn();
    const onAbandoned = vi.fn();
    cancelled.turnAdoptionLifecycle = {
      admission: "exclusive",
      ...watchSource(watch.signal),
      onAdopted,
      onAbandoned,
    };
    if (enqueued) {
      expect(markEnqueued(cancelled)).toBe(true);
    }
    const abort = vi.fn(() => true);
    const pending = admit(cancelled, { abort });
    const reason = new Error("watch stopped");
    watch.abort(reason);
    try {
      await expect(pending).rejects.toBe(reason);
      expect(abort).not.toHaveBeenCalled();
    } finally {
      complete(cancelled);
    }
    await expect(queue.settle(cancelled)).rejects.toBe(reason);
    expect(onAdopted).not.toHaveBeenCalled();
    expect(onAbandoned).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "cancels joined dispatch only for an ingress stop (stopped=%s)",
  async (stopped) => {
    const input = queue.source("joined");
    const refusal = new IngressDispatchStoppedError("watch stopped");
    const failure = stopped ? refusal : new Error("write failed", { cause: refusal });
    const onAdopted = vi.fn(async () => {
      throw failure;
    });
    input.turnAdoptionLifecycle = { onAdopted };
    const first = createTestReplyOperation({ sessionKey: "agent:main:joined-admission" });
    onTestFinished(() => first.complete());
    const joined = { abort: vi.fn(() => true) };
    const outcomes = await Promise.allSettled([admit(input, first), admit(input, joined)]);
    complete(input);
    await expect(queue.settle(input)).rejects.toBe(failure);
    expect(outcomes).toEqual(
      Array.from({ length: 2 }, () => ({ status: "rejected", reason: failure })),
    );
    expect(onAdopted).toHaveBeenCalledExactlyOnceWith({ beforeDispatch: true });
    expect(first.result?.kind).toBe(stopped ? "aborted" : undefined);
    if (stopped) {
      expect(first.abortSignal.reason).toBe(refusal);
      expect(joined.abort).toHaveBeenCalledExactlyOnceWith(refusal);
    } else {
      expect(joined.abort).not.toHaveBeenCalled();
    }
  },
);

it("acknowledges an already consumed input after the watch stops", async () => {
  const onAdopted = vi.fn();
  run.turnAdoptionLifecycle = { ...watchSource(AbortSignal.abort()), onAdopted };
  await admit(run);
  expect(onAdopted.mock.calls).toEqual([[]]);
});

it.each([false, true])(
  "adopts queued=%s input once across concurrent attempts",
  async (enqueued) => {
    const release = queue.gate();
    const failure = new Error("source adoption failed");
    const onAdopted = vi.fn(release.wait).mockRejectedValueOnce(failure);
    const watch = new AbortController();
    run.turnAdoptionLifecycle = {
      ...watchSource(watch.signal),
      onAdopted,
    };
    if (enqueued) {
      expect(markEnqueued(run)).toBe(true);
    }
    await expect(admit(run)).rejects.toThrow(failure);
    const dispatch = { abort: vi.fn(() => true) };
    const retry = admit(run, dispatch);
    await release.entered;
    watch.abort();
    const concurrent = admit(run, dispatch);
    expect(onAdopted.mock.calls).toEqual([[], [{ beforeDispatch: true }]]);
    release.resolve();
    await Promise.all([retry, concurrent]);
    await admit(run, dispatch);
    expect(onAdopted).toHaveBeenCalledTimes(2);
    expect(dispatch.abort).not.toHaveBeenCalled();
  },
);

it.each(["abandonment", "publication failure", "adoption"] as const)(
  "retains source custody during pending %s",
  async (phase) => {
    const release = queue.gate();
    const failure = new Error("deferral publication failed");
    const onAbandoned = vi.fn();
    const onSettled = vi.fn(phase === "publication failure" ? release.wait : undefined);
    run.turnAdoptionLifecycle = {
      onAdopted: phase === "adoption" ? release.wait : () => {},
      onAbandoned:
        phase === "abandonment" ? release.wait : phase === "adoption" ? onAbandoned : undefined,
      onSettled,
    };
    let admission: Promise<void> | undefined;
    if (phase === "adoption") {
      admission = admit(run);
      await release.entered;
      complete(run);
    } else if (phase === "publication failure") {
      run.turnAdoptionLifecycle.onDeferred = () => {
        throw failure;
      };
      expect(() => queue.enqueue(run)).toThrow(failure);
    } else {
      run.messageId = "source-1";
      queue.enqueue(run);
      clearFollowupQueue(queue.key, "reset", run.controllerInput!.mailbox);
      await release.entered;
    }
    expect(onSettled).toHaveBeenCalledTimes(phase === "publication failure" ? 1 : 0);
    const settled = vi.fn();
    const completion = settleSource(expectDefined(run.controllerInput, "pending source"));
    void completion.then(settled);
    expect(settled).not.toHaveBeenCalled();
    release.resolve();
    await admission;
    await completion;
    expect(settled).toHaveBeenCalledOnce();
    expect(onSettled).toHaveBeenCalledOnce();
    if (phase === "adoption") {
      expect(onAbandoned).not.toHaveBeenCalled();
    }
  },
);

it.each(["admitted", "completed", "aborted"] as const)(
  "does not start renewal for an already %s lifecycle",
  async (state) => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const lifecycle = {
      admission: "exclusive" as const,
      abortSignal: abort.signal,
      onAdopted: vi.fn(),
      onDeferredHeartbeat: vi.fn(),
      deferredHeartbeatIntervalMs: 100,
    };
    run.turnAdoptionLifecycle = lifecycle;
    if (state === "admitted") {
      await admit(run);
    } else if (state === "completed") {
      complete(run);
    } else {
      abort.abort();
    }
    markEnqueued(run);
    await vi.advanceTimersByTimeAsync(500);
    expect(lifecycle.onDeferredHeartbeat).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  },
);
