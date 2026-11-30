import assert from "node:assert/strict";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { readVisibleSessionTranscriptMessageEntries } from "openclaw/plugin-sdk/session-transcript-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexNativeSubagentAssignmentInventory } from "./native-subagent-assignment-inventory.js";
import { fixture } from "./native-subagent-inventory.test-support.js";
import {
  CodexNativeSubagentMonitor,
  childTurnCompletedNotification,
  createClient,
  createRuntime,
  nativeCompletionNotification,
  notifyChildStarted,
  observeCompletionAttempts,
  registerParent,
} from "./native-subagent-monitor.test-support.js";
import { setupRunAttemptTestHooks } from "./run-attempt-test-harness.js";

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => clearRuntimeConfigSnapshot());

const result = "Keep the accepted native result.";
const completedChild = () =>
  childTurnCompletedNotification({
    status: "completed",
    items: [{ type: "agentMessage", id: "final", phase: "final_answer", text: result }],
  });

describe("native completion durable receipts", () => {
  setupRunAttemptTestHooks();
  it("settles a receipt received during queued retirement without an undelivered note", async () => {
    const f = await fixture();
    const client = createClient();
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    const mutate = f.store.mutate.bind(f.store);
    vi.spyOn(f.store, "mutate").mockImplementation(async (...args) => {
      const mutation = args[1];
      if (mutation.kind === "consume-native-subagent-assignment" && mutation.undelivered) {
        entered.resolve();
        await release.promise;
      }
      return await mutate(...args);
    });
    f.deliver.mockResolvedValue({ delivered: false, path: "none", recoveryBlocked: true });
    const parent = await f.register(client);
    let observer: Awaited<ReturnType<typeof f.register>> | undefined;
    let retirement: Promise<void> | undefined;
    try {
      await parent.ready;
      parent.bindTurn("parent-turn");
      await f.spawn(client);
      await client.notify(completedChild());
      retirement = parent.unregister();
      await entered.promise;
      observer = await f.register(client);
      observer.bindTurn("observer-turn");
      await client.notify(nativeCompletionNotification({ turnId: "observer-turn", result }));
      release.resolve();
      // Restoration drains the retirement write, so release the test gate before awaiting it.
      await observer.ready;
      await retirement;
      await observer.unregister();
      expect(await f.store.readNativeSubagentAssignments?.(f.identity, f.historyOwner())).toEqual(
        [],
      );
      expect(await readVisibleSessionTranscriptMessageEntries(f.identity)).toEqual([]);
      expect(f.deliver).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await retirement;
      await observer?.unregister();
      await parent.unregister();
      client.close();
    }
  });

  it("keeps a durable delivery receipt when its next ownership read fails", async () => {
    const f = await fixture();
    const client = createClient();
    const read = f.store.read.bind(f.store);
    let failNextRead = false;
    let failedReads = 0;
    vi.spyOn(f.store, "read").mockImplementation((identity) => {
      if (failNextRead) {
        failNextRead = false;
        failedReads += 1;
        throw new Error("ownership read unavailable after delivery");
      }
      return read(identity);
    });
    const mutate = f.store.mutate.bind(f.store);
    const writes: Promise<boolean>[] = [];
    const mutations = vi.spyOn(f.store, "mutate").mockImplementation((...args) => {
      const write = mutate(...args);
      writes.push(write);
      return write;
    });
    f.deliver.mockImplementation(async ({ completionCustody }) => {
      assert(completionCustody?.isCurrent());
      failNextRead = true;
      return { delivered: true, path: "direct" };
    });
    const parent = await f.register(client);
    try {
      await parent.ready;
      parent.bindTurn("parent-turn");
      await f.spawn(client);
      await parent.unregister();
      await client.notify(completedChild());
      expect(failedReads).toBe(1);
      expect(f.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ result }));
      expect(
        mutations.mock.calls.filter(
          ([, mutation]) => mutation.kind === "consume-native-subagent-assignment",
        ),
      ).toHaveLength(1);
      await Promise.all(writes);
      expect(await f.store.readNativeSubagentAssignments?.(f.identity, f.historyOwner())).toEqual(
        [],
      );
      client.close();
      const replacement = await f.register(createClient());
      await replacement.ready;
      await replacement.unregister();
      expect(f.deliver).toHaveBeenCalledOnce();
    } finally {
      failNextRead = false;
      await parent.unregister();
      client.close();
      await Promise.allSettled(writes);
    }
  });
});

describe("native completion settlement", () => {
  it("delivers after the parent detaches while a foreground deferral is settling", async () => {
    const client = createClient();
    const runtime = createRuntime();
    const entered = createDeferred<void>();
    const lookup = createDeferred<boolean>();
    const monitor = new CodexNativeSubagentMonitor(client.client, runtime, {
      recoveryPollDelaysMs: [],
    });
    const completions = observeCompletionAttempts();
    const nested = vi.spyOn(
      CodexNativeSubagentAssignmentInventory.prototype,
      "settleNestedCompletion",
    );
    nested.mockImplementationOnce(() => {
      entered.resolve();
      return lookup.promise;
    });
    const parent = await registerParent(monitor);
    let completion: Promise<void> | undefined;
    try {
      parent.bindTurn("parent-turn");
      await notifyChildStarted(client);
      completion = client.notify(completedChild());
      await entered.promise;
      lookup.resolve(false);
      // Let the foreground attempt defer, but detach before its outer promise settles.
      await lookup.promise;
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      await parent.unregister();
      await completion;
      await completions.settle();
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ result }),
      );
    } finally {
      lookup.resolve(false);
      await completion;
      await parent.unregister();
      await monitor.retireParent("parent-thread");
      await monitor.dispose();
      nested.mockRestore();
      client.close();
    }
  });

  it.each(["receipt", "pre-admission receipt", "retired-turn-receipt", "retirement"] as const)(
    "rechecks %s while completion delivery is in flight",
    async (change) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const client = createClient();
      const runtime = createRuntime();
      const entered = createDeferred<void>();
      const delivery = createDeferred<{ delivered: false; path: "none" }>();
      runtime.deliverAgentHarnessCompletion.mockImplementationOnce(async () => {
        entered.resolve();
        return await delivery.promise;
      });
      const releasePin = vi.fn();
      const monitor = new CodexNativeSubagentMonitor(client.client, runtime, {
        recoveryPollDelaysMs: [],
        completionDeliveryRetryDelaysMs: [10],
        retainParentThread: () => releasePin,
      });
      const parent = await registerParent(monitor);
      let observer: Awaited<ReturnType<typeof registerParent>> | undefined;
      let completion: Promise<void> | undefined;
      let retirement: Promise<void> | undefined;
      try {
        parent.bindTurn("parent-turn");
        await notifyChildStarted(client);
        await parent.unregister();
        expect(releasePin).not.toHaveBeenCalled();
        completion = client.notify(completedChild());
        await entered.promise;
        // Terminal work releases execution protection while its result still owns delivery.
        expect(releasePin).toHaveBeenCalledOnce();
        expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ result }),
        );
        const canAdmit =
          runtime.deliverAgentHarnessCompletion.mock.calls[0]?.[0].isSourceSessionAdmissionAllowed;
        if (change !== "pre-admission receipt") {
          expect(canAdmit?.()).toBe(true);
        }
        if (change === "retirement") {
          retirement = monitor.retireParent("parent-thread");
          expect(canAdmit?.()).toBe(false);
        } else {
          observer = await registerParent(monitor);
          observer.bindTurn("observer-turn");
          expect(observer.listPendingChildren()).toMatchObject([{ state: "completing" }]);
          await client.notify(
            nativeCompletionNotification({
              turnId: change === "retired-turn-receipt" ? "parent-turn" : "observer-turn",
              result,
            }),
          );
          // A receipt cannot revoke admission while its accepted handoff is in flight.
          expect(canAdmit?.()).toBe(change !== "pre-admission receipt");
          expect(releasePin).toHaveBeenCalledOnce();
        }
        delivery.resolve({ delivered: false, path: "none" });
        await completion;
        await retirement;
        expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledOnce();
        if (change === "retired-turn-receipt") {
          expect(releasePin).toHaveBeenCalledOnce();
          expect(canAdmit?.()).toBe(true);
          expect(observer?.listPendingChildren()).toMatchObject([{ state: "completing" }]);
          expect(vi.getTimerCount()).toBe(1);
          await observer?.unregister();
          await vi.advanceTimersByTimeAsync(10);
          expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledTimes(2);
          expect(runtime.deliverAgentHarnessCompletion).toHaveBeenLastCalledWith(
            expect.objectContaining({ result }),
          );
        }
        expect(canAdmit?.()).toBe(false);
        expect(releasePin).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        delivery.resolve({ delivered: false, path: "none" });
        await completion;
        await monitor.retireParent("parent-thread");
        await observer?.unregister();
        await parent.unregister();
        await monitor.dispose();
        client.close();
        vi.useRealTimers();
      }
    },
  );
});
