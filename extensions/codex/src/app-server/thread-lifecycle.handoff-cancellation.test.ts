import { setImmediate } from "node:timers/promises";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { expect, it, vi } from "vitest";
import {
  ensureCodexAppServerClientRuntime,
  protectCodexAppServerLiveThread,
  releaseCodexAppServerLiveThread,
  retainCodexAppServerLiveThread,
} from "./client-runtime.js";
import { bindingStoreKey, createCodexAppServerBindingStore } from "./session-binding.js";
import { createCodexTestBindingStateStore } from "./session-binding.test-helpers.js";
import {
  getOrCreateSharedClientEntry,
  getSharedCodexAppServerClientState,
  retainSharedClientEntry,
  retireSharedCodexAppServerClientIfCurrent,
} from "./shared-client-lifecycle.js";
import { createClientHarness } from "./test-support.js";
import { createCodexThreadLifecycleTimingTracker } from "./thread-lifecycle-timing.js";
import { releaseCodexBoundLiveThread } from "./thread-lifecycle-warm.js";
import { createAppServerOptions } from "./thread-lifecycle.test-fixtures.js";
import { withCodexAppServerThreadMutation } from "./thread-ownership-queue.js";

async function createHandoffFixture(
  label: string,
  readThread?: { id?: string; status: "notLoaded" | "idle" },
) {
  const threadId = `handoff-cancellation:${label}`;
  const old = createClientHarness({
    autoEmitExit: false,
    onWrite: (line, send) => {
      const request = JSON.parse(line) as { id: number; method: string };
      if (readThread && request.method === "thread/read") {
        send({
          id: request.id,
          result: {
            thread: { id: readThread.id ?? threadId, status: { type: readThread.status } },
          },
        });
      }
    },
  });
  const successor = createClientHarness({
    onWrite: (line, send) => {
      const request = JSON.parse(line) as { id: number };
      send({ id: request.id, result: {} });
    },
  });
  const shared = getSharedCodexAppServerClientState();
  const entry = getOrCreateSharedClientEntry(shared, `handoff-cancellation:${label}`);
  entry.client = old.client;
  shared.liveClients.add(old.client);
  shared.entriesByClient.set(old.client, entry);
  const releaseOriginalLease = retainSharedClientEntry(entry);
  const rawBindings = createCodexTestBindingStateStore();
  const bindings = createCodexAppServerBindingStore(rawBindings);
  const identity = { kind: "session" as const, agentId: "main", sessionId: label };
  ensureCodexAppServerClientRuntime(old.client, { agentDir: "" });
  expect(await retainCodexAppServerLiveThread(old.client, threadId, async () => undefined)).toBe(
    true,
  );
  const handoff = (
    signal?: AbortSignal,
    onHandoffCancelled?: () => void,
    withCurrent?: (write: () => void) => Promise<void>,
  ) =>
    releaseCodexBoundLiveThread({
      client: successor.client,
      clientId: successor.client.getInstanceId(),
      ownerClientId: old.client.getInstanceId(),
      threadId,
      lifecycleTiming: createCodexThreadLifecycleTimingTracker(false),
      resumeStart: createAppServerOptions().start,
      onHandoffCancelled,
      withCurrent,
      signal,
    });
  return {
    old,
    successor,
    shared,
    entry,
    bindings,
    threadId,
    identity,
    handoff,
    bindingLease: () => rawBindings.lookup(bindingStoreKey(identity))?.lease,
    cleanup: () => {
      releaseOriginalLease();
      old.client.close();
      old.emitExit();
      successor.client.close();
      successor.emitExit();
      shared.liveClients.delete(old.client);
      shared.entriesByClient.delete(old.client);
      if (shared.clients.get(entry.key) === entry) {
        shared.clients.delete(entry.key);
      }
    },
  };
}

it("cancels a closed owner handoff and admits a successor without releasing the physical writer fence", async () => {
  const fixture = await createHandoffFixture("closed");
  fixture.old.client.close();
  const controller = new AbortController();
  const reason = new Error("startup deadline");
  let firstOutcome: unknown = "pending";
  let successorEntered = false;
  const first = withCodexAppServerThreadMutation(fixture.threadId, () =>
    fixture.bindings.withLease(
      fixture.identity,
      async () => {
        await fixture.handoff(controller.signal);
        controller.signal.throwIfAborted();
        await fixture.successor.client.request("thread/resume", { threadId: "obsolete-writer" });
      },
      { assertCurrent: () => controller.signal.throwIfAborted() },
    ),
  );
  void first.then(
    () => {
      firstOutcome = "resolved";
    },
    (error: unknown) => {
      firstOutcome = error;
    },
  );
  const next = withCodexAppServerThreadMutation(fixture.threadId, () =>
    fixture.bindings.withLease(fixture.identity, async () => {
      successorEntered = true;
      await fixture.handoff();
      await fixture.successor.client.request("thread/resume", { threadId: fixture.threadId });
      expect(fixture.old.process.exitCode).toBe(0);
    }),
  );
  void next.catch(() => {});
  try {
    await setImmediate();
    const firstLeaseToken = fixture.bindingLease()?.token;
    expect(firstLeaseToken).toBeDefined();
    expect(firstOutcome).toBe("pending");
    expect(successorEntered).toBe(false);
    controller.abort(reason);
    await setImmediate();

    expect(firstOutcome).toBe(reason);
    expect(successorEntered).toBe(true);
    expect(fixture.bindingLease()?.token).toBeDefined();
    expect(fixture.bindingLease()?.token).not.toBe(firstLeaseToken);
    expect(fixture.entry.activeLeases).toBe(1);
    expect(fixture.shared.liveClients.has(fixture.old.client)).toBe(true);
    expect(fixture.shared.entriesByClient.get(fixture.old.client)).toBe(fixture.entry);
    expect(fixture.old.process.exitCode).toBeNull();
    expect(fixture.successor.writes).toEqual([]);

    fixture.old.emitExit();
    await expect(first).rejects.toBe(reason);
    await next;
    expect(fixture.successor.writes.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        method: "thread/resume",
        params: { threadId: fixture.threadId },
      }),
    ]);
    expect(fixture.bindingLease()).toBeUndefined();
  } finally {
    fixture.old.emitExit();
    await Promise.allSettled([first, next]);
    fixture.cleanup();
  }
});

it("keeps a live writer fenced across a timeout and retry until the exact thread closes", async () => {
  const fixture = await createHandoffFixture("live-writer", { status: "idle" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const handoff = fixture.handoff().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(handoff).resolves.toMatchObject({ reason: "timed_out" });
    let resumed = false;
    const retry = fixture.handoff().then(() => {
      resumed = true;
    });
    await setImmediate();
    expect(resumed).toBe(false);
    fixture.old.send({ method: "thread/closed", params: { threadId: fixture.threadId } });
    await retry;
    expect(fixture.old.process.exitCode).toBeNull();
  } finally {
    vi.useRealTimers();
    fixture.cleanup();
  }
});

it.each([
  ["loaded", "thread_loaded"],
  ["failed", "read_unavailable"],
  ["pending", "read_pending"],
  ["missing status", "unknown"],
  ["unrecognized status", "unknown"],
  ["closed during read", "transport_closed_without_exit"],
] as const)(
  "reports only the last old-writer observation at timeout: %s",
  async (mode, observation) => {
    const fixture = await createHandoffFixture(mode);
    using debug = vi.spyOn(embeddedAgentLog, "debug").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const handoff = fixture.handoff().catch((error: unknown) => error);
      const read = async (index: number) => {
        const request = JSON.parse(await fixture.old.waitForWrite(index));
        expect(request).toMatchObject({
          method: "thread/read",
          params: { threadId: fixture.threadId, includeTurns: false },
        });
        return request.id;
      };
      const first = await read(0);
      fixture.old.send({
        id: first,
        result: { thread: { id: fixture.threadId, status: { type: "idle" } } },
      });
      await vi.advanceTimersByTimeAsync(9_999);
      const id = await read(1);
      if (mode === "closed during read") {
        fixture.old.client.close();
      } else if (mode === "failed") {
        fixture.old.send({ id, error: { code: -32000, message: "private fixture error" } });
      } else if (mode !== "pending") {
        const status =
          mode === "missing status"
            ? undefined
            : { type: mode === "loaded" ? "active" : "private fixture status" };
        fixture.old.send({
          id,
          result: { thread: { id: fixture.threadId, status, preview: "private fixture text" } },
        });
      }
      await setImmediate();
      expect(debug).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(handoff).resolves.toMatchObject({ reason: "timed_out" });
      expect(fixture.old.writes).toHaveLength(2);
      expect(fixture.successor.writes).toEqual([]);
      expect(debug.mock.calls).toEqual([
        ["codex app-server retired writer shutdown timed out", { lastObservation: observation }],
      ]);
    } finally {
      vi.useRealTimers();
      fixture.cleanup();
    }
  },
);

it.each(["background cleanup", "unsubscribe"])(
  "marks Stop during the old client's %s before startup tears down",
  async (stage) => {
    const fixture = await createHandoffFixture(stage);
    const pending = createDeferred<void>();
    const release =
      stage === "background cleanup"
        ? protectCodexAppServerLiveThread(fixture.old.client, fixture.threadId)
        : undefined;
    if (!release) {
      await retainCodexAppServerLiveThread(
        fixture.old.client,
        fixture.threadId,
        () => pending.promise,
      );
    }
    const stop = new AbortController();
    const abandoned = vi.fn();
    try {
      const handoff = fixture.handoff(stop.signal, abandoned);
      await setImmediate();
      const reason = new Error("stop during handoff");
      stop.abort(reason);
      const markedAtStop = abandoned.mock.calls.length;
      pending.resolve();
      await expect(handoff).rejects.toBe(reason);
      expect(markedAtStop).toBe(1);
      expect(fixture.successor.writes).toEqual([]);
      expect(fixture.entry.activeLeases).toBe(1);
    } finally {
      release?.();
      fixture.cleanup();
    }
  },
);

it.each([
  ["closed", "transport_closed_without_exit"],
  ["detached", "unknown"],
] as const)("bounds the exit-only wait for a %s previous client", async (mode, observation) => {
  const fixture = await createHandoffFixture("missing-exit");
  using debug = vi.spyOn(embeddedAgentLog, "debug").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    if (mode === "closed") {
      fixture.old.client.close();
    } else {
      fixture.shared.entriesByClient.delete(fixture.old.client);
    }
    const handoff = fixture.handoff().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fixture.old.process.exitCode).toBeNull();
    fixture.old.emitExit();
    await expect(handoff).resolves.toMatchObject({ reason: "timed_out" });
    expect(debug.mock.calls).toEqual([
      ["codex app-server retired writer shutdown timed out", { lastObservation: observation }],
    ]);
    expect(fixture.old.writes).toEqual([]);
    expect(fixture.successor.writes).toEqual([]);
  } finally {
    vi.useRealTimers();
    fixture.cleanup();
  }
});

it("rejects a pre-aborted closed-owner handoff without retaining a client lease", async () => {
  const fixture = await createHandoffFixture("pre-aborted-closed");
  fixture.old.client.close();
  const controller = new AbortController();
  const reason = new Error("already cancelled");
  controller.abort(reason);
  let outcome: unknown = "pending";
  const handoff = fixture.handoff(controller.signal);
  void handoff.then(
    () => {
      outcome = "resolved";
    },
    (error: unknown) => {
      outcome = error;
    },
  );
  try {
    await setImmediate();
    expect(outcome).toBe(reason);
    expect(fixture.entry.activeLeases).toBe(1);
    expect(fixture.old.process.exitCode).toBeNull();
    expect(fixture.successor.writes).toEqual([]);
  } finally {
    fixture.old.emitExit();
    await Promise.allSettled([handoff]);
    fixture.cleanup();
  }
});

it.each(["before", "during"] as const)(
  "releases a usable retired-owner retain when cancellation arrives %s acquisition",
  async (when) => {
    const fixture = await createHandoffFixture(`usable-retired-${when}`);
    retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
    const controller = new AbortController();
    const reason = new Error("cancelled handoff");
    if (when === "before") {
      controller.abort(reason);
    }
    const handoff = fixture.handoff(controller.signal);
    try {
      if (when === "during") {
        expect(fixture.entry.activeLeases).toBe(2);
        controller.abort(reason);
      }
      await expect(handoff).rejects.toBe(reason);
      expect(fixture.entry.activeLeases).toBe(1);
      expect(fixture.old.client.getCloseError()).toBeUndefined();
      expect(fixture.old.process.exitCode).toBeNull();
      expect(fixture.successor.writes).toEqual([]);
    } finally {
      fixture.old.emitExit();
      await Promise.allSettled([handoff]);
      fixture.cleanup();
    }
  },
);

it("admits a retired-owner handoff after exact thread closure while a sibling keeps its client alive", async () => {
  const fixture = await createHandoffFixture("closed-thread-live-sibling");
  retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
  let resumed = false;
  const handoff = fixture.handoff().then(async () => {
    await fixture.successor.client.request("thread/resume", { threadId: fixture.threadId });
    resumed = true;
  });
  try {
    await setImmediate();
    expect(resumed).toBe(false);
    fixture.successor.send({ method: "thread/closed", params: { threadId: fixture.threadId } });
    fixture.old.send({ method: "thread/closed", params: { threadId: "unrelated-thread" } });
    await setImmediate();
    expect(resumed).toBe(false);
    fixture.old.send({ method: "thread/closed", params: { threadId: fixture.threadId } });
    await setImmediate();
    expect(resumed).toBe(true);
    expect(fixture.old.client.getPendingRequestMethods()).toEqual([]);
    expect(fixture.entry.activeLeases).toBe(1);
    expect(fixture.old.client.getCloseError()).toBeUndefined();
    expect(fixture.old.process.exitCode).toBeNull();
    expect(fixture.successor.writes.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ method: "thread/resume", params: { threadId: fixture.threadId } }),
    ]);
  } finally {
    fixture.old.emitExit();
    await handoff;
    fixture.cleanup();
  }
});

it("admits a retired-owner handoff when exact thread closure preceded listener registration", async () => {
  const fixture = await createHandoffFixture("already-closed-thread-live-sibling");
  retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
  fixture.old.send({ method: "thread/closed", params: { threadId: fixture.threadId } });
  try {
    await fixture.handoff();
    await fixture.successor.client.request("thread/resume", { threadId: fixture.threadId });
    expect(fixture.entry.activeLeases).toBe(1);
    expect(fixture.old.client.getCloseError()).toBeUndefined();
    expect(fixture.old.process.exitCode).toBeNull();
    expect(fixture.successor.writes.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ method: "thread/resume", params: { threadId: fixture.threadId } }),
    ]);
  } finally {
    fixture.old.emitExit();
    fixture.cleanup();
  }
});

it("keeps waiting after ownership disappears without an exact thread closure", async () => {
  const fixture = await createHandoffFixture("released-thread-live-sibling");
  expect(await releaseCodexAppServerLiveThread(fixture.old.client, fixture.threadId)).toBe(true);
  retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
  let resumed = false;
  const handoff = fixture.handoff().then(async () => {
    await fixture.successor.client.request("thread/resume", { threadId: fixture.threadId });
    resumed = true;
  });
  try {
    await setImmediate();
    expect(resumed).toBe(false);
    expect(fixture.old.process.exitCode).toBeNull();
    fixture.old.emitExit();
    await handoff;
    expect(resumed).toBe(true);
  } finally {
    fixture.old.emitExit();
    await Promise.allSettled([handoff]);
    fixture.cleanup();
  }
});

it("rejects an unloaded status belonging to a different old thread", async () => {
  const fixture = await createHandoffFixture("wrong-thread-status", {
    id: "unrelated-thread",
    status: "notLoaded",
  });
  retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
  const handoff = fixture.handoff();
  try {
    await expect(handoff).rejects.toThrow(
      "Codex returned another thread during retired-owner handoff",
    );
    expect(fixture.successor.writes).toEqual([]);
    expect(fixture.entry.activeLeases).toBe(1);
    expect(fixture.old.process.exitCode).toBeNull();
  } finally {
    fixture.old.emitExit();
    await Promise.allSettled([handoff]);
    fixture.cleanup();
  }
});

it("keeps waiting when the old thread is still loaded", async () => {
  const fixture = await createHandoffFixture("loaded-old-thread", { status: "idle" });
  retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
  let resumed = false;
  const handoff = fixture.handoff().then(() => {
    resumed = true;
  });
  try {
    await setImmediate();
    expect(resumed).toBe(false);
    fixture.old.send({ method: "thread/closed", params: { threadId: fixture.threadId } });
    await handoff;
    expect(resumed).toBe(true);
    expect(fixture.old.process.exitCode).toBeNull();
  } finally {
    fixture.old.emitExit();
    await Promise.allSettled([handoff]);
    fixture.cleanup();
  }
});

it.each(["matching hint", "no signals"] as const)(
  "confirms a missed closure against the previous owner: %s",
  async (mode) => {
    const state: { status: "idle" | "notLoaded" } = { status: "idle" };
    const fixture = await createHandoffFixture(mode, state);
    retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hint = (threadId: string) => ({
      method: "thread/status/changed",
      params: { threadId, status: { type: "notLoaded" } },
    });
    const handoff = fixture
      .handoff()
      .then(() =>
        fixture.successor.client.request("thread/resume", { threadId: fixture.threadId }),
      );
    try {
      await setImmediate();
      if (mode === "no signals") {
        fixture.old.send(hint(fixture.threadId));
        await setImmediate();
        expect(fixture.successor.writes).toEqual([]);
      }
      state.status = "notLoaded";
      fixture.old.send(hint("unrelated-thread"));
      fixture.successor.send(hint(fixture.threadId));
      await setImmediate();
      expect(fixture.successor.writes).toEqual([]);
      if (mode === "matching hint") {
        fixture.old.send(hint(fixture.threadId));
        await setImmediate();
      } else {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(fixture.successor.writes.map((line) => JSON.parse(line))).toEqual([
        expect.objectContaining({
          method: "thread/resume",
          params: { threadId: fixture.threadId },
        }),
      ]);
      await handoff;
      expect(fixture.entry.activeLeases).toBe(1);
      expect(fixture.old.process.exitCode).toBeNull();
    } finally {
      fixture.old.emitExit();
      await Promise.allSettled([handoff]);
      vi.useRealTimers();
      fixture.cleanup();
    }
  },
);

it("cancels a passive old-thread read without stopping sibling work", async () => {
  const fixture = await createHandoffFixture("cancelled-status-read");
  retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
  const controller = new AbortController();
  const reason = new Error("cancelled during old-thread status read");
  const handoff = fixture.handoff(controller.signal);
  try {
    await setImmediate();
    expect(fixture.old.client.getPendingRequestMethods()).toContain("thread/read");
    controller.abort(reason);
    await expect(handoff).rejects.toBe(reason);
    expect(fixture.old.client.getPendingRequestMethods()).toEqual([]);
    expect(fixture.successor.writes).toEqual([]);
    expect(fixture.entry.activeLeases).toBe(1);
    expect(fixture.old.client.getCloseError()).toBeUndefined();
    expect(fixture.old.process.exitCode).toBeNull();
  } finally {
    fixture.old.emitExit();
    await Promise.allSettled([handoff]);
    fixture.cleanup();
  }
});

it.each(["initial read", "recheck"] as const)(
  "preserves the session refusal during the previous owner's %s",
  async (stage) => {
    const fixture = await createHandoffFixture("superseded", { status: "idle" });
    const refused = new Error("session superseded");
    const abandoned = vi.fn();
    let current = stage === "recheck";
    const handoff = fixture
      .handoff(undefined, abandoned, async (write) => {
        if (!current) {
          throw refused;
        }
        write();
      })
      .catch((error: unknown) => error);
    try {
      await setImmediate();
      if (stage === "recheck") {
        current = false;
        fixture.old.send({
          method: "thread/status/changed",
          params: { threadId: fixture.threadId, status: { type: "notLoaded" } },
        });
      }
      await expect(handoff).resolves.toMatchObject({ cause: refused });
      expect(abandoned).toHaveBeenCalledOnce();
      expect(fixture.old.writes).toHaveLength(stage === "recheck" ? 1 : 0);
      expect(fixture.successor.writes).toEqual([]);
    } finally {
      fixture.cleanup();
    }
  },
);

it("keeps waiting for the retired process exit when its passive status read fails", async () => {
  const fixture = await createHandoffFixture("closed-during-status-read");
  retireSharedCodexAppServerClientIfCurrent(fixture.old.client);
  let outcome: unknown = "pending";
  const handoff = fixture.handoff().then(
    () => {
      outcome = "resolved";
    },
    (error: unknown) => {
      outcome = error;
    },
  );
  try {
    await setImmediate();
    expect(fixture.old.client.getPendingRequestMethods()).toContain("thread/read");
    fixture.old.client.close();
    await setImmediate();
    expect(outcome).toBe("pending");
    fixture.old.emitExit();
    await handoff;
    expect(outcome).toBe("resolved");
  } finally {
    fixture.old.emitExit();
    await Promise.allSettled([handoff]);
    fixture.cleanup();
  }
});
