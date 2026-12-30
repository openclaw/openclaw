import { AsyncLocalStorage } from "node:async_hooks";
import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { runWithProcessCleanupBudget } from "../../process/supervisor/cleanup-budget.js";
import { GatewayRetainedWorkScope, getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { drainGlobalSingletonLifecycleState as drain } from "../../shared/global-singleton.js";
import * as database from "../../state/openclaw-state-db.js";
import { captureClientVoiceSessionSettlement } from "../../talk/client-voice-session-lifecycle.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { isGatewayCleanupRetainedError } from "../server-shutdown.js";
import {
  cleanupTalkConnection as disconnect,
  prepareTalkConnectionClose as prepareClose,
  registerTalkConnectionCleanup as register,
} from "./session-registry.js";

const log = { warn: vi.fn() };
beforeEach(() => log.warn.mockClear());

it("joins a late realtime relay on the same connection while early cleanup is pending", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const earlyGate = createDeferred();
    const lateGate = createDeferred();
    const early = vi.fn(() => earlyGate.promise);
    const late = vi.fn(() => lateGate.promise);
    const close = prepareClose([{ connId: "same-connection" }], log);
    register("same-connection", "realtime-relay", early);
    close.beginProviderClose();
    register("same-connection", "realtime-relay", late);
    const draining = close.drain();
    try {
      expect(early).toHaveBeenCalledOnce();
      expect(late).toHaveBeenCalledOnce();
      earlyGate.resolve();
      const state = await Promise.race([
        draining.then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 25)),
      ]);
      expect(state).toBe("pending");
    } finally {
      earlyGate.resolve();
      lateGate.resolve();
      await draining;
    }
  }));

it("joins a late browser Talk owner on the same connection while early cleanup is pending", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const earlyGate = createDeferred();
    const lateGate = createDeferred();
    const early = vi.fn(() => earlyGate.promise);
    const late = vi.fn(() => lateGate.promise);
    const close = prepareClose([{ connId: "late-browser" }], log);
    register("late-browser", "browser-control", early);
    close.beginProviderClose();
    register("late-browser", "browser-control", late);
    const draining = close.drain();
    try {
      expect(early).toHaveBeenCalledOnce();
      expect(late).toHaveBeenCalledOnce();
      earlyGate.resolve();
      const state = await Promise.race([
        draining.then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 25)),
      ]);
      expect(state).toBe("pending");
    } finally {
      earlyGate.resolve();
      lateGate.resolve();
      await draining;
    }
  }));

it("joins a late transcription relay on the same connection while early cleanup is pending", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const earlyGate = createDeferred();
    const lateGate = createDeferred();
    const early = vi.fn(() => earlyGate.promise);
    const late = vi.fn(() => lateGate.promise);
    const close = prepareClose([{ connId: "late-transcription" }], log);
    register("late-transcription", "transcription-relay", early);
    close.beginProviderClose();
    register("late-transcription", "transcription-relay", late);
    const draining = close.drain();
    try {
      expect(early).toHaveBeenCalledOnce();
      expect(late).toHaveBeenCalledOnce();
      earlyGate.resolve();
      const state = await Promise.race([
        draining.then(() => "settled"),
        new Promise((resolve) => setTimeout(() => resolve("pending"), 25)),
      ]);
      expect(state).toBe("pending");
    } finally {
      earlyGate.resolve();
      lateGate.resolve();
      await draining;
    }
  }));

it.each(["realtime-relay", "browser-control", "transcription-relay"] as const)(
  "joins a late %s cleanup after the early provider close rejects",
  (kind) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const lateGate = createDeferred();
      const early = vi.fn(() => {
        throw new Error("provider close failed");
      });
      const late = vi.fn(() => lateGate.promise);
      const close = prepareClose([{ connId: "late-after-reject" }], log);
      register("late-after-reject", kind, early);
      close.beginProviderClose();
      expect(early).toHaveBeenCalledOnce();
      register("late-after-reject", kind, late);
      const draining = close.drain();
      try {
        expect(late).toHaveBeenCalledOnce();
        const state = await Promise.race([
          draining.then(
            () => "settled",
            () => "rejected",
          ),
          new Promise((resolve) => setTimeout(() => resolve("pending"), 25)),
        ]);
        expect(state).toBe("pending");
      } finally {
        lateGate.resolve();
      }
      await expect(draining).rejects.toThrow("Talk provider cleanup did not complete");
    }),
);

it("starts the Talk persistence grace period at close, not at early provider cleanup", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const gate = createDeferred();
    let signal: AbortSignal | undefined;
    const cleanup = vi.fn(() => {
      signal = getAsyncWorkSignal();
      signal?.addEventListener("abort", () => gate.resolve(), { once: true });
      return gate.promise;
    });
    const close = prepareClose([{ connId: "early-provider" }], log);
    register("early-provider", "realtime-relay", cleanup);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await runWithProcessCleanupBudget(
        { deadline: performance.now() + 4_000, warn: log.warn },
        async () => {
          close.beginProviderClose();
          expect(cleanup).toHaveBeenCalledOnce();
          await vi.advanceTimersByTimeAsync(2_000);
          expect(signal?.aborted).toBe(false);

          const draining = close.drain();
          await vi.advanceTimersByTimeAsync(1_100);
          expect(signal?.aborted).toBe(true);
          await draining;
          expect(cleanup).toHaveBeenCalledOnce();
        },
      );
    } finally {
      gate.resolve();
      await Promise.allSettled([close.drain()]);
      vi.useRealTimers();
    }
  }));

it("passes the close phase to registered cleanup callbacks", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const phases: string[] = [];
    const close = prepareClose([{ connId: "phase-callback" }], log);
    register("phase-callback", "browser-control", (phase) => {
      phases.push(phase);
    });
    close.beginProviderClose();
    await Promise.resolve();
    expect(phases).toEqual(["early"]);
    // A registration landing after the early scan is a fresh record for the
    // final scan, which runs callbacks with the "final" phase.
    register("phase-callback", "browser-control", (phase) => {
      phases.push(phase);
    });
    await close.drain();
    expect(phases).toEqual(["early", "final"]);
  }));

it("cancels voice selection without reopening settlement during database close", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    database.openOpenClawStateDatabase();
    const close = prepareClose([{ connId: "voice-final" }], log);
    const provider = vi.fn(async () => {});
    const cancel = vi.fn();
    register("voice-final", "browser-control", provider);
    register("voice-final", "voice-selection", cancel);
    close.beginProviderClose();
    await provider.mock.results[0]?.value;
    expect(provider).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    const closing = database.closeOpenClawStateDatabaseAsync();
    try {
      close.beginClose();
      await expect(close.drain()).resolves.toBeUndefined();
      expect(cancel).toHaveBeenCalledOnce();
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      await closing;
    }
  }));

it("does not enter voice-session settlement for an empty final scan", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const early = vi.fn(() => Promise.resolve());
    const close = prepareClose([{ connId: "empty-final" }], log);
    register("empty-final", "realtime-relay", early);
    close.beginProviderClose();
    await early.mock.results[0]?.value;
    // Run the final scan with a released settlement context.
    const accepted = captureClientVoiceSessionSettlement();
    const beginClose = accepted.run(() => AsyncLocalStorage.bind(close.beginClose));
    accepted.release();
    beginClose();
    await expect(close.drain()).resolves.toBeUndefined();
    expect(log.warn).not.toHaveBeenCalled();
  }));

it.each(["reopened", "revoked"])("drains cleanup with %s admission", (admission) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const gate = createDeferred();
    const cleanup = vi.fn(() => gate.promise);
    const second = vi.fn();
    const original = prepareClose([{ connId: "original" }], log);
    register("original", "realtime-relay", cleanup);
    register("original", "browser-control", second);
    let nested: ReturnType<typeof prepareClose> | undefined;
    try {
      if (admission === "reopened") {
        await database.closeOpenClawStateDatabaseAsync();
        database.openOpenClawStateDatabase();
        nested = prepareClose([], log);
        await nested.drain();
      } else {
        const accepted = captureClientVoiceSessionSettlement();
        const beginClose = accepted.run(() => AsyncLocalStorage.bind(original.beginClose));
        accepted.release();
        beginClose();
      }
      const draining = original.drain();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(second).toHaveBeenCalledOnce();
      gate.resolve();
      if (admission === "revoked") {
        await expect(draining).rejects.toThrow("lost its accepted owner");
      } else {
        await draining;
        expect(log.warn).not.toHaveBeenCalled();
      }
    } finally {
      gate.resolve();
      await Promise.allSettled([original.drain(), nested?.drain()]);
      disconnect("original", log);
    }
  }),
);
it.each(["sync", "abort", "ignore"])("retries failed cleanup and drains %s settlement", (mode) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const first = createDeferred();
    const retry = createDeferred();
    let signal: AbortSignal | undefined;
    const fail = () => {
      throw new Error("cleanup failed");
    };
    const cleanup = vi
      .fn()
      .mockImplementationOnce(mode === "sync" ? fail : () => first.promise)
      .mockImplementation(() => {
        signal = getAsyncWorkSignal();
        if (mode === "abort") {
          signal!.addEventListener("abort", () => retry.resolve(), { once: true });
        }
        return retry.promise;
      });
    const replaced = vi.fn();
    const sibling = vi.fn();
    register("retry", "realtime-relay", replaced);
    register("retry", "realtime-relay", cleanup);
    register("retry", "transcription-relay", sibling);
    disconnect("retry", log);
    expect(replaced).not.toHaveBeenCalled();
    expect(sibling).toHaveBeenCalledOnce();
    if (mode !== "sync") {
      disconnect("retry", log);
      expect(cleanup).toHaveBeenCalledOnce();
      first.reject(new Error("cleanup failed"));
      await first.promise.catch(() => undefined);
    }
    const close = prepareClose([{ connId: "retry" }], log);
    const generic = new GatewayRetainedWorkScope();
    const genericWork = createDeferred();
    void generic.scope.track(() => genericWork.promise);
    const genericDrain = generic.retainGateway().drain();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const result = vi.fn();
    const drains = [
      runWithProcessCleanupBudget({ deadline: performance.now() + 4_000, warn: log.warn }, () =>
        close.drain(),
      ),
      drain("restart"),
      drain("restart"),
    ];
    const joined = Promise.all(drains).then(
      () => result("settled"),
      (error: unknown) => result(isGatewayCleanupRetainedError(error) ? "retained" : error),
    );
    try {
      expect(cleanup).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(signal?.aborted).toBe(false);
      expect(result).not.toHaveBeenCalled();
      if (mode === "sync") {
        retry.resolve();
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect(generic.scope.signal.aborted).toBe(false);
      expect(result).toHaveBeenCalledWith(mode === "ignore" ? "retained" : "settled");
      expect(signal?.aborted).toBe(true);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("cleanup failed"));
    } finally {
      retry.resolve();
      genericWork.resolve();
      await Promise.allSettled([...drains, genericDrain, joined]);
      vi.useRealTimers();
    }
    disconnect("retry", log);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(sibling).toHaveBeenCalledOnce();
  }),
);
