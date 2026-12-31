import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  ensureCodexAppServerClientRuntime,
  hasCodexAppServerLiveThread,
  isCodexAppServerLiveThreadClaimed,
  isCodexAppServerLiveThreadProtected,
  protectCodexAppServerLiveThread,
  releaseCodexAppServerLiveThread,
  retainCodexAppServerLiveThread,
} from "./client-runtime.js";
import {
  createNativeSubagentAssignmentStore,
  createNativeSubagentSubmissionStore,
} from "./native-subagent-assignment-store.js";
import { createNativeSubagentCompletionCustodyFixture as createCustody } from "./native-subagent-custody.test-support.js";
import { createCodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import {
  agentMessage,
  closeAgentNotification,
  registerDetachedChild,
  CodexNativeSubagentMonitor,
  createClient,
  createMonitorFixture,
  createRuntime,
  createCompletionScope,
  notifyChildStarted,
  childTurnCompletedNotification,
  collabItem,
  nativeCompletionNotification,
  registerParent,
  successfulSendInputOutput,
  turnStartedNotification,
  registerCodexNativeSubagentMonitor,
  threadRead,
} from "./native-subagent-monitor.test-support.js";
import type {
  CodexNativeSubagentSubmissionStore,
  CodexNativeSubagentSubmission,
} from "./native-subagent-submission.js";
import { matchesCodexNativeSubagentSubmissionBinding } from "./session-binding-record.js";
import { createCodexTestBindingStore } from "./session-binding.test-helpers.js";
import { createCodexThreadLifecycleTimingTracker } from "./thread-lifecycle-timing.js";
import { releaseCodexBoundLiveThread } from "./thread-lifecycle-warm.js";

afterEach(() => vi.useRealTimers());

function disposableMonitor() {
  const fixture = createMonitorFixture();
  return {
    ...fixture,
    async [Symbol.asyncDispose]() {
      await fixture.monitor.dispose();
      fixture.client.close();
    },
  };
}

describe("native assignment completion custody", () => {
  it.each(["ready", "dispose", "replace", "revoked", "caller-revoked", "pending-reject"] as const)(
    "keeps pending capture outside native admission and settles on %s",
    async (ending) => {
      const claimChildThread = vi.fn(async () => undefined);
      const claimDirectChild = vi.fn(() => vi.fn());
      const { client, runtime, monitor } = createMonitorFixture({ claimChildThread });
      const source = createCustody();
      const replacement = createCustody();
      const capture = createDeferred<AgentHarnessCompletionCustody | undefined>();
      const nextCapture = createDeferred<AgentHarnessCompletionCustody | undefined>();
      runtime.captureAgentHarnessCompletionCustody
        .mockImplementationOnce(() => capture.promise)
        .mockImplementationOnce(async () =>
          ending === "pending-reject" ? nextCapture.promise : replacement.root,
        );
      let current = true;
      const modelSource = { sourceIdentity: {}, assertCurrent: vi.fn(), release: vi.fn() };
      const registration = {
        modelSource,
        parentThreadId: "parent-thread",
        requesterSessionKey: "agent:main:original",
        completionScope: createCompletionScope("agent:main:original"),
        agentId: "main",
        claimDirectChild,
        assertCurrentAsync: async () => {
          await Promise.resolve();
          if (!current) {
            throw new Error("Caller registration is no longer current");
          }
        },
      };
      const pending = monitor.registerParent(registration);
      const failure = new Error("capture failed");
      const captureFailed = ending === "pending-reject";
      const rejected =
        ending === "ready"
          ? undefined
          : expect(pending).rejects.toThrow(
              captureFailed ? failure : "registration is no longer current",
            );
      let pendingSuccessor: ReturnType<typeof registerParent> | undefined;
      try {
        await notifyChildStarted(client, "parent-thread", "early-child");
        await client.spawn("early-child");
        expect(claimChildThread).not.toHaveBeenCalled();
        expect(claimDirectChild).not.toHaveBeenCalled();
        expect(runtime.createAgentHarnessCompletionEventSink).not.toHaveBeenCalled();
        await expect(registerParent(monitor, "parent-thread", "agent:main:other")).rejects.toThrow(
          "already bound to another session",
        );
        expect(runtime.captureAgentHarnessCompletionCustody).toHaveBeenCalledOnce();
        registration.requesterSessionKey = "agent:main:mutated";
        registration.completionScope = createCompletionScope("agent:main:mutated");
        let successor: Awaited<ReturnType<typeof registerParent>> | undefined;
        if (ending === "pending-reject") {
          pendingSuccessor = registerParent(monitor, "parent-thread", "agent:main:original");
        } else if (ending === "caller-revoked") {
          current = false;
        } else if (ending === "dispose") {
          await monitor.dispose();
        } else if (ending === "replace") {
          await monitor.retireParent("parent-thread");
          successor = await registerParent(monitor, "parent-thread", "agent:main:replacement");
        }
        if (captureFailed) {
          source.root.release();
          capture.reject(failure);
        } else {
          if (ending === "revoked") {
            source.root.release();
          }
          capture.resolve(source.root);
        }
        if (ending === "ready") {
          const owner = await pending;
          owner.bindTurn("parent-turn");
          await client.spawn();
          expect(claimDirectChild).toHaveBeenCalledExactlyOnceWith("child-thread");
          expect(runtime.createAgentHarnessCompletionEventSink).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              scope: expect.objectContaining({ requesterSessionKey: "agent:main:original" }),
            }),
          );
          await owner.unregister();
        } else {
          await rejected;
          expect(source.live()).toHaveLength(0);
          expect(runtime.createAgentHarnessCompletionEventSink).not.toHaveBeenCalled();
          if (pendingSuccessor) {
            nextCapture.resolve(replacement.root);
            successor = await pendingSuccessor;
          }
          if (successor) {
            successor.bindTurn("replacement-turn");
            await notifyChildStarted(client);
            expect(runtime.createAgentHarnessCompletionEventSink).not.toHaveBeenCalled();
            expect(replacement.live()).toHaveLength(1);
            await client.spawn("child-thread", "replacement-turn");
            expect(runtime.createAgentHarnessCompletionEventSink).toHaveBeenCalledOnce();
            expect(replacement.live()).toHaveLength(2);
            await successor.unregister();
            expect(replacement.live()).toHaveLength(1);
          }
        }
      } finally {
        await monitor.dispose();
        capture.resolve(source.root);
        nextCapture.resolve(replacement.root);
        await pending.catch(() => {});
        await pendingSuccessor?.then(
          (owner) => owner.unregister(),
          () => {},
        );
        source.root.release();
        replacement.root.release();
      }
      expect(source.live()).toHaveLength(0);
      expect(replacement.live()).toHaveLength(0);
      expect(modelSource.release).toHaveBeenCalledOnce();
    },
  );

  it.each(["closed", "a late save", "blocked"] as const)(
    "retains the exact overlapping owner through parent yield and releases on %s",
    async (ending) => {
      vi.useFakeTimers();
      const { client, runtime, monitor } = createMonitorFixture();
      const first = createCustody();
      const second = createCustody();
      runtime.captureAgentHarnessCompletionCustody
        .mockResolvedValueOnce(first.root)
        .mockResolvedValueOnce(second.root);
      runtime.deliverAgentHarnessCompletion.mockResolvedValue({
        delivered: false,
        path: "none",
        ...(ending === "blocked" ? { recoveryBlocked: true } : {}),
      });
      try {
        const owner = await registerParent(monitor);
        const other = await registerParent(monitor);
        other.bindTurn("other-turn");
        await client.spawn();
        owner.bindTurn("parent-turn");
        await owner.unregister();
        expect(first.live()).toHaveLength(1);
        await other.unregister();
        expect(second.live()).toHaveLength(0);
        await client.notify(nativeCompletionNotification({ agentPath: "/root/child-thread" }));
        expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledOnce();
        expect(first.holds).toContain(
          runtime.deliverAgentHarnessCompletion.mock.calls[0]![0].completionCustody,
        );
        expect(first.executions.size).toBe(0);
        if (ending === "blocked") {
          expect(first.live()).toHaveLength(0);
          await vi.advanceTimersByTimeAsync(530_000);
          expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledOnce();
          await using successor = disposableMonitor();
          await registerDetachedChild(successor.client, successor.monitor);
          await successor.client.notify(nativeCompletionNotification());
          expect(successor.runtime.deliverAgentHarnessCompletion).toHaveBeenCalledOnce();
        } else if (ending === "closed") {
          await monitor.dispose();
          expect(first.live()).toHaveLength(1);
          runtime.deliverAgentHarnessCompletion.mockResolvedValue({
            delivered: true,
            path: "direct",
          });
          await vi.advanceTimersByTimeAsync(5_000);
        } else {
          let attempts = 1;
          for (const delayMs of [5_000, 15_000, 30_000, 60_000, 120_000, 300_000]) {
            await vi.advanceTimersByTimeAsync(delayMs - 1);
            expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledTimes(attempts);
            expect(first.live()).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledTimes(++attempts);
          }
          expect(first.live()).toHaveLength(1);
          runtime.deliverAgentHarnessCompletion.mockResolvedValue({
            delivered: true,
            path: "direct",
          });
          await vi.advanceTimersByTimeAsync(300_000);
          expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledTimes(++attempts);
        }
        expect(first.live()).toHaveLength(0);
      } finally {
        await monitor.retireParent("parent-thread");
        await monitor.dispose();
        first.root.release();
        second.root.release();
      }
    },
  );

  it("releases interrupted execution and disposes all children after stale event custody", async () => {
    const { client, runtime, monitor } = createMonitorFixture();
    const source = createCustody();
    runtime.captureAgentHarnessCompletionCustody.mockResolvedValue(source.root);
    const emit = vi.fn();
    runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
    const parent = await registerParent(monitor);
    parent.bindTurn("parent-turn");
    for (const child of ["child-thread", "other-child"]) {
      await client.spawn(child);
      await client.notify(turnStartedNotification("child-turn", { threadId: child }));
    }
    await parent.unregister();
    expect(source.live()).toHaveLength(2);
    await client.notify(childTurnCompletedNotification({ status: "interrupted" }));
    expect(source.live()).toHaveLength(1);
    expect(source.executions.size).toBe(1);
    emit.mockImplementation(() => {
      throw new Error("requester lifecycle replaced");
    });
    await expect(monitor.dispose()).resolves.toBeUndefined();
    expect(source.live()).toHaveLength(0);
    expect(source.executions.size).toBe(0);
  });

  it("releases an accepted submission whose predecessor never acquired a turn anchor", async () => {
    const { client, runtime, monitor } = createMonitorFixture({
      hasObservationBacking: () => true,
    });
    const source = createCustody();
    runtime.captureAgentHarnessCompletionCustody.mockResolvedValue(source.root);
    const parent = await registerParent(monitor);
    parent.bindTurn("parent-turn");
    await client.spawn();
    await client.item(collabItem("sendInput", ["child-thread"], { id: "send-child" }));
    await client.notify(
      successfulSendInputOutput({ callId: "send-child", submissionId: "followup-turn" }),
    );
    await parent.unregister();
    expect(source.live()).toHaveLength(2);
    await monitor.dispose();
    expect(source.live()).toHaveLength(0);
  });

  it("settles execution when a resumed child's first observed turn is the accepted submission", async () => {
    vi.useFakeTimers();
    const { client, runtime, monitor } = createMonitorFixture({
      hasObservationBacking: () => true,
    });
    const source = createCustody();
    runtime.captureAgentHarnessCompletionCustody.mockResolvedValue(source.root);
    try {
      const parent = await registerParent(monitor);
      parent.bindTurn("parent-turn");
      await client.item(
        collabItem("resumeAgent", ["child-thread"], {
          id: "resume-child",
          agentsStates: { "child-thread": { status: "completed", message: "Earlier result" } },
        }),
      );
      await submitFollowup(client);
      await startTurn(client, "turn-b");
      expect(source.executions.size).toBeGreaterThan(1);

      await completeTurn(client, "turn-b", "A result");
      await deliverInitialResult(client);
      await parent.unregister();
      expect(source.executions.size).toBe(0);
    } finally {
      await monitor.dispose();
    }
  });
});

describe("Codex native parent retirement", () => {
  it.each([false, true])(
    "retires the parent during capture without stale close effects (completed=%s)",
    async (completed) => {
      const forget = vi.fn();
      const capture = createDeferred<() => void>();
      const captureChildThreadForget = vi.fn(() => capture.promise);
      const claimChildThread = vi.fn(async () => {});
      const releaseChildThread = vi.fn(async () => {});
      onTestFinished(() => capture.resolve(forget));
      const { client, runtime, monitor } = createMonitorFixture({
        captureChildThreadForget,
        claimChildThread,
        releaseChildThread,
      });
      client.setLoadedThreads([]);
      const parent = await registerParent(monitor);
      parent.bindTurn("parent-turn");
      await notifyChildStarted(client);
      expect(claimChildThread).toHaveBeenCalledExactlyOnceWith("child-thread");

      let confirmation: Promise<void> | undefined;
      let retirement: Promise<void> | undefined;
      let confirmationSettled = false;
      try {
        await client.notify(closeAgentNotification({ method: "item/started" }));
        expect(captureChildThreadForget).toHaveBeenCalledOnce();
        if (completed) {
          confirmation = client
            .notify(closeAgentNotification({ method: "item/completed" }))
            .then(() => {
              confirmationSettled = true;
            });
          expect(confirmationSettled).toBe(false);
        }
        retirement = monitor.retireParent("parent-thread");
        await retirement;
        expect(releaseChildThread).toHaveBeenCalledExactlyOnceWith("child-thread");
        expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
        expect(confirmationSettled).toBe(false);
        capture.resolve(forget);
        if (confirmation) {
          await confirmation;
        } else {
          await client.notify(closeAgentNotification({ method: "item/completed" }));
        }
        expect(claimChildThread).toHaveBeenCalledOnce();
        expect(releaseChildThread).toHaveBeenCalledOnce();
        expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
        expect(forget).not.toHaveBeenCalled();
        expect(client.request).not.toHaveBeenCalled();
      } finally {
        capture.resolve(forget);
        await Promise.allSettled([confirmation, retirement]);
        await parent.unregister();
        await monitor.dispose();
      }
    },
  );
});

async function createSubmissionFixture(
  acknowledgePredecessor = true,
  completionCustody?: AgentHarnessCompletionCustody,
  withModelSource = false,
  beforeCompletion?: (client: Client) => Promise<void>,
  storage?: "failed" | "refused" | "unavailable" | "assignment" | "both",
) {
  const identity = { kind: "session" as const, agentId: "main", sessionId: "parent-session" };
  const binding = {
    threadId: "parent-thread",
    cwd: "/workspace",
    appServerRuntimeFingerprint: "runtime",
  };
  const bindingStore = createCodexTestBindingStore();
  await bindingStore.mutate(identity, { kind: "set", binding });
  const owner = createCodexNativeSubagentHistoryOwner({
    parentThreadId: binding.threadId,
    sessionId: identity.sessionId,
    binding,
  });
  if (!owner) {
    throw new Error("The binding must provide a history owner.");
  }
  const client = createClient();
  client.setThreadRead("child-thread", threadRead({ turnId: "turn-a", result: "result A" }));
  ensureCodexAppServerClientRuntime(client.client, { agentDir: "/workspace/agent" });
  const unsubscribe = vi.fn(async (_threadId: string) => undefined);
  for (const id of [binding.threadId, "child-thread"]) {
    await retainCodexAppServerLiveThread(client.client, id, unsubscribe);
  }
  const runtime = createRuntime();
  if (completionCustody) {
    runtime.captureAgentHarnessCompletionCustody.mockResolvedValueOnce(completionCustody);
  }
  const holds = { client: 0, parent: 0, child: 0 };
  const stores = {
    bindingStore,
    identity,
    owner,
    assertBindingCurrent: () => {
      const current = bindingStore.read(identity);
      if (!current || !matchesCodexNativeSubagentSubmissionBinding(current, owner)) {
        throw new Error("Submission binding changed.");
      }
    },
    assertLifecycleCurrentAsync: async () => {},
  };
  const submissionStore = createNativeSubagentSubmissionStore(stores);
  const storePath = "/sessions/index.sqlite";
  const consume = vi.spyOn(submissionStore, "consume");
  const assignmentStore =
    storage === "assignment" || storage === "both"
      ? createNativeSubagentAssignmentStore(stores)
      : undefined;
  const record =
    storage && storage !== "unavailable" ? vi.spyOn(submissionStore, "record") : undefined;
  if (storage === "failed") {
    record?.mockRejectedValueOnce(new Error("Test write failure"));
  }
  if (storage === "refused" || storage === "assignment") {
    record?.mockResolvedValueOnce(false);
  }
  const parent = await registerCodexNativeSubagentMonitor({
    requesterStorePath: storePath,
    client: client.client,
    ...(withModelSource ? { modelSource: undefined } : {}),
    agentId: identity.agentId,
    requesterTurnRunId: "parent-run",
    parentThreadId: binding.threadId,
    requesterSessionKey: "agent:main:main",
    completionScope: createCompletionScope("agent:main:main"),
    historyOwner: owner,
    assignmentStore,
    submissionStore: storage === "unavailable" ? undefined : submissionStore,
    runtime,
    retainClient: () => {
      holds.client += 1;
      return () => {
        holds.client -= 1;
      };
    },
    retainParentThread: (id) => {
      const key = id === binding.threadId ? "parent" : "child";
      const release = protectCodexAppServerLiveThread(client.client, id);
      holds[key] += 1;
      return () => {
        holds[key] -= 1;
        release();
      };
    },
  });
  onTestFinished(async () => {
    await codexNativeSubagentMonitorRuntime.retireParent(client.client, binding.threadId);
    client.close();
    await parent.unregister();
  });
  if (assignmentStore) {
    await parent.ready;
  }
  parent.bindTurn("parent-turn-a");
  await notifyChildStarted(client);
  await client.notify(turnStartedNotification("turn-a"));
  await beforeCompletion?.(client);
  await client.finishTurn("turn-a", { id: "a", type: "agentMessage", text: "result A" });
  const acknowledgeInitialResult = (turnId = "parent-turn-a") =>
    client.item(
      collabItem("wait", ["child-thread"], {
        agentsStates: { "child-thread": { status: "completed", message: "result A" } },
      }),
      turnId,
    );
  if (acknowledgePredecessor) {
    await acknowledgeInitialResult();
    await vi.waitFor(() =>
      expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(false),
    );
    expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
  }
  runtime.deliverAgentHarnessCompletion.mockClear();

  const submit = async (submissionId: string, detach = true) => {
    parent.bindTurn("parent-turn-b");
    await client.item(
      collabItem("sendInput", ["child-thread"], {
        id: "send-b",
        agentsStates: { "child-thread": { status: "running" } },
      }),
      "parent-turn-b",
    );
    await client.notify(
      successfulSendInputOutput({
        parentThreadId: binding.threadId,
        turnId: "parent-turn-b",
        callId: "send-b",
        submissionId,
      }),
    );
    if (!storage) {
      await vi.waitFor(async () => expect(await submissionStore.read()).toHaveLength(1));
    } else if (record) {
      await vi.waitFor(() => expect(record).toHaveBeenCalledOnce());
    }
    if (detach) {
      await parent.unregister();
      expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
    }
  };
  return {
    client,
    parent,
    runtime,
    holds,
    readWorkerStatus: () =>
      codexNativeSubagentMonitorRuntime
        .readNativeSubagents({
          client: client.client,
          agentId: identity.agentId,
          sessionKey: "agent:main:main",
          sessionId: identity.sessionId,
          lifecycleRevision: owner.lifecycleRevision,
          storePath,
          parentThreadId: binding.threadId,
          historyOwner: owner,
          assertCurrent: vi.fn(),
        })
        ?.children.find((child) => child.id === "child-thread")?.status,
    consume,
    submissionStore,
    assignmentStore,
    unsubscribe,
    submit,
    acknowledgeInitialResult,
  };
}

it.each([true, false])(
  "allows parent resume with an unacknowledged follow-up (predecessor acknowledged first=%s)",
  async (acknowledgeFirst) => {
    vi.useFakeTimers();
    const fixture = await createSubmissionFixture(acknowledgeFirst);
    const { client, parent, runtime, holds, consume, submissionStore } = fixture;
    runtime.deliverAgentHarnessCompletion.mockResolvedValue({
      delivered: false,
      path: "direct",
      error: "requester temporarily unavailable",
    });
    await fixture.submit("turn-b", false);
    await startTurn(client, "turn-b");
    if (!acknowledgeFirst) {
      await fixture.acknowledgeInitialResult("parent-turn-b");
    }
    await parent.unregister();
    const releaseForResume = () =>
      releaseCodexBoundLiveThread({
        client: client.client,
        threadId: "parent-thread",
        lifecycleTiming: createCodexThreadLifecycleTimingTracker(false),
      });
    await expect(releaseForResume()).rejects.toThrow("claimed by active work; stop it first");
    const receipt = structuredClone(await submissionStore.read());
    await completeTurn(client, "turn-b", "result B");

    await expect(releaseForResume()).resolves.toBe(true);
    expect(holds.parent).toBe(0);
    expect(isCodexAppServerLiveThreadProtected(client.client, "child-thread")).toBe(false);
    expect(await submissionStore.read()).toEqual(receipt);
    expect(consume).not.toHaveBeenCalled();
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ result: "result B" }),
    );

    runtime.deliverAgentHarnessCompletion.mockResolvedValue({ delivered: true, path: "direct" });
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(async () => expect(await submissionStore.read()).toEqual([]));
    await completeTurn(client, "turn-b", "result B");
    expect(consume).toHaveBeenCalledOnce();
    expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
  },
);

it("stops observing opaque receipts when existing warm subscriptions expire", async () => {
  const fixture = await createSubmissionFixture();
  const { client, runtime, holds, consume, submissionStore, unsubscribe } = fixture;
  vi.useFakeTimers({ shouldClearNativeTimers: true });
  await fixture.submit("815dc55d-2d19-4bfe-9fd3-038ce4d6aada");
  const receipt = structuredClone(await submissionStore.read());
  const reads = () =>
    client.request.mock.calls.filter(([method]) => method === "thread/read").length;
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  expect(hasCodexAppServerLiveThread(client.client, "parent-thread")).toBe(false);
  expect(hasCodexAppServerLiveThread(client.client, "child-thread")).toBe(false);
  expect(unsubscribe.mock.calls.map(([id]) => id).toSorted()).toEqual([
    "child-thread",
    "parent-thread",
  ]);
  const readsAtExpiry = reads();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reads()).toBe(readsAtExpiry);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(reads()).toBe(readsAtExpiry);
  expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
  expect(await submissionStore.read()).toEqual(receipt);
  expect(consume).not.toHaveBeenCalled();
  expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
  await client.notify(turnStartedNotification(receipt[0]!.submissionId));
  expect(await submissionStore.read()).toEqual(receipt);
  expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
});

it("keeps a verified successor across alternating page outages", async () => {
  const { client, runtime, submissionStore, submit } = await createSubmissionFixture();
  vi.useFakeTimers({ shouldClearNativeTimers: true });
  await submit("turn-b");
  const { thread } = threadRead({ threadStatus: "idle" });
  client.setThreadRead("child-thread", {
    thread: { ...thread, historyMode: "paginated", turns: [] },
  });
  const successor = { id: "turn-b", status: "completed", items: [] };
  client.setThreadTurns("child-thread", {
    data: [successor, { id: "turn-a", status: "completed", items: [] }],
  });
  const request = client.request.getMockImplementation();
  assert(request);
  let reads = 0;
  const older = vi.fn();
  client.request.mockImplementation(async (method, params, options) => {
    if (method === "thread/turns/list" && (params as { cursor?: string }).cursor) {
      older();
      throw new Error("predecessor unavailable");
    }
    if (method === "thread/items/list") {
      if (++reads === 1) {
        client.setThreadTurns("child-thread", { data: [successor], nextCursor: "older" });
        throw new Error("items unavailable");
      }
      return { data: [{ turnId: "turn-b", item: agentMessage("b", "result B", "final_answer") }] };
    }
    return request(method, params, options);
  });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(older).not.toHaveBeenCalled();
  expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      childSessionKey: "codex-thread:child-thread:turn:turn-b",
      status: "succeeded",
      result: "result B",
    }),
  );
  expect(await submissionStore.read()).toEqual([]);
});

it("leaves an absent receipt pending without reading older turns", async () => {
  const { client, submit, submissionStore, runtime } = await createSubmissionFixture();
  vi.useFakeTimers({ shouldClearNativeTimers: true });
  const { thread } = threadRead({ threadStatus: "idle" });
  client.setThreadRead("child-thread", {
    thread: { ...thread, historyMode: "paginated", turns: [] },
  });
  client.setThreadTurns("child-thread", {
    data: [{ id: "turn-a", status: "completed", items: [] }],
    nextCursor: "older",
  });
  await submit("delayed");
  await vi.advanceTimersByTimeAsync(5_000);
  const pages = client.request.mock.calls.filter(([method]) => method === "thread/turns/list");
  expect(pages.length).toBeGreaterThan(0);
  for (const [, input] of pages) {
    expect(input).not.toHaveProperty("cursor");
  }
  expect(await submissionStore.read()).toHaveLength(1);
  expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
});

it.each([
  {
    source: "explicit",
    result: "submission failed",
    readsNeeded: 0,
    error: { message: "submission failed" },
  },
  { source: "history", result: "failure details", readsNeeded: 1, error: { message: "  " } },
  { source: "retry", result: "failure details", readsNeeded: 2, error: null },
  { source: "unavailable", result: "Subagent failed.", readsNeeded: 2, error: null },
  { source: "live", result: "live result", readsNeeded: 1, error: null },
])(
  "settles a verified failed submission with $source details",
  async ({ source, result, readsNeeded, error }) => {
    const { client, runtime, submissionStore, submit } = await createSubmissionFixture();
    vi.useFakeTimers({ shouldClearNativeTimers: true });
    await submit("turn-b");
    const { thread } = threadRead({ threadStatus: "systemError" });
    client.setThreadRead("child-thread", {
      thread: { ...thread, historyMode: "paginated", turns: [] },
    });
    client.setThreadTurns("child-thread", {
      data: [
        { id: "turn-b", status: "failed", items: [], error },
        { id: "turn-a", status: "completed", items: [] },
      ],
    });
    const original = client.request.getMockImplementation();
    assert(original);
    let reads = 0;
    client.request.mockImplementation(async (method, params, options) => {
      if (method !== "thread/items/list") {
        return original(method, params, options);
      }
      reads++;
      if (source === "unavailable" || (source === "retry" && reads === 1)) {
        throw new Error("unavailable");
      }
      if (source === "live") {
        await startTurn(client, "turn-b");
        await completeTurn(client, "turn-b", "live result");
      }
      return {
        data: [
          { turnId: "turn-b", item: agentMessage("message", "failure details", "final_answer") },
        ],
      };
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        childSessionKey: "codex-thread:child-thread:turn:turn-b",
        status: source === "live" ? "succeeded" : "failed",
        result,
      }),
    );
    if (readsNeeded === 0) {
      expect(reads).toBe(0);
    } else {
      expect(reads).toBeGreaterThanOrEqual(readsNeeded);
    }
    expect(await submissionStore.read()).toEqual([]);
  },
);

it.each(["notification", "history"])(
  "admits a delayed exact start from %s and retains completion ownership",
  async (source) => {
    const fixture = await createSubmissionFixture();
    const { client, runtime, holds, submissionStore } = fixture;
    await releaseCodexAppServerLiveThread(client.client, "parent-thread");
    expect(hasCodexAppServerLiveThread(client.client, "child-thread")).toBe(true);
    if (source === "history") {
      vi.useFakeTimers({ shouldClearNativeTimers: true });
    }
    await fixture.submit("turn-b");
    if (source === "notification") {
      await client.notify(turnStartedNotification("turn-b"));
    } else {
      const { thread } = threadRead({ threadStatus: "active" });
      client.setThreadRead("child-thread", {
        thread: { ...thread, historyMode: "paginated", turns: [] },
      });
      client.setThreadTurns("child-thread", {
        data: [
          { id: "turn-b", status: "inProgress", items: [] },
          { id: "turn-a", status: "completed", items: [] },
        ],
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(client.request).toHaveBeenCalledWith(
        "thread/turns/list",
        expect.objectContaining({
          threadId: "child-thread",
          itemsView: "notLoaded",
          sortDirection: "desc",
        }),
        expect.anything(),
      );
      expect(client.request.mock.calls.some(([method]) => method === "thread/items/list")).toBe(
        false,
      );
    }
    const runId = "codex-thread:child-thread:turn:turn-b";
    expect(await submissionStore.read()).toHaveLength(1);
    expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(true);
    expect(holds.client).toBe(1);
    expect(holds.parent).toBe(1);
    await expect(releaseCodexAppServerLiveThread(client.client, "child-thread")).resolves.toBe(
      false,
    );
    await client.finishTurn("turn-b", { id: "b", type: "agentMessage", text: "result B" });
    await vi.waitFor(async () => expect(await submissionStore.read()).toEqual([]));
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ childSessionKey: runId, result: "result B" }),
    );
    expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
  },
);

it.each([
  "children",
  "ended",
  "adjacent",
  "idle then wait",
  "approval then end",
  "approval cleared",
  "error then wait",
  "error then end",
] as const)("tracks only outstanding collaboration waits across admission (%s)", async (mode) => {
  vi.useFakeTimers();
  const open = createDeferred<void>();
  let closed = false;
  const custody = createCustody(() => (closed ? () => open.promise : true));
  const { client, submit, runtime, submissionStore } = await createSubmissionFixture(
    true,
    custody.root,
    true,
  );
  const emit = vi.fn();
  runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
  await submit("turn-b");
  closed = mode !== "adjacent";
  const started = startTurn(client, "turn-b");
  const status = (type: string, activeFlags: string[] = []) =>
    client.notify({
      method: "thread/status/changed",
      params: { threadId: "child-thread", status: { type, activeFlags } },
    });
  const wait = (phase: "started" | "completed", id = "wait-b") =>
    client.notify({
      method: `item/${phase}`,
      params: {
        threadId: "child-thread",
        turnId: "turn-b",
        item: collabItem("wait", phase === "started" ? ["grandchild"] : [], {
          id,
          senderThreadId: "child-thread",
          status: phase === "started" ? "inProgress" : "completed",
        }),
      },
    });
  const failed = mode === "error then wait" || mode === "error then end";
  const ended = mode === "ended" || mode === "approval then end" || mode === "error then end";
  if (mode === "idle then wait" || failed) {
    await started;
    await status(failed ? "systemError" : "idle");
  }
  await Promise.all([started, wait("started")]);
  if (mode === "approval then end" || mode === "approval cleared") {
    await status("active", ["waitingOnApproval"]);
    if (mode === "approval cleared") {
      await status("active");
    }
  }
  await wait("completed", ended ? "wait-b" : "other");
  if (closed) {
    expect(emit).not.toHaveBeenCalled();
  }
  closed = false;
  open.resolve();
  await vi.advanceTimersByTimeAsync(0);
  if (!ended) {
    expect(
      emit.mock.calls.filter(
        ([event]) => event.stream === "execution" && event.data.state === "waiting",
      ),
    ).toHaveLength(1);
    expect(emit).toHaveBeenLastCalledWith({
      stream: "execution",
      data: expect.objectContaining({
        executionId: "turn-b",
        state: "waiting",
        wait: {
          kind: "children",
          pendingCount: 1,
          dependencies: [{ runId: "codex-thread:grandchild" }],
        },
      }),
    });
    await wait("completed");
  }
  expect(emit).toHaveBeenLastCalledWith({
    stream: "execution",
    data: expect.objectContaining({ executionId: "turn-b", state: "running" }),
  });
  if (failed) {
    await vi.advanceTimersByTimeAsync(7_000);
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        childSessionKey: followupRunId,
        status: "failed",
        result: "Subagent runtime reported a system error.",
      }),
    );
  } else {
    await completeTurn(client, "turn-b", "result B");
  }
  expect(await submissionStore.read()).toEqual([]);
  expect(custody.live()).toEqual([]);
});

it.each(["unavailable", "failed", "refused", "assignment"] as const)(
  "preserves the local observer until a restart path is saved (%s)",
  async (storage) => {
    vi.useFakeTimers();
    const recoverable = storage === "assignment";
    const resume = vi.fn(() => recoverable);
    const custody = createCustody(resume);
    const { client, submit, runtime, submissionStore, assignmentStore } =
      await createSubmissionFixture(true, custody.root, true, undefined, storage);
    await submit("turn-b");
    await vi.advanceTimersByTimeAsync(0);
    expect(await submissionStore.read()).toEqual([]);
    if (recoverable) {
      expect(await assignmentStore?.read()).toMatchObject([{ nativeTurnId: "turn-b" }]);
      expect(custody.executions.size).toBe(0);
    } else {
      expect(custody.executions.size).toBeGreaterThan(0);
    }
    await startTurn(client, "turn-b");
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ childSessionKey: followupRunId, result: "result B" }),
    );
    if (recoverable) {
      expect(resume).toHaveBeenCalled();
      expect(await assignmentStore?.read()).toEqual([]);
    } else {
      expect(resume).not.toHaveBeenCalled();
    }
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

it.each([
  ["idle", true],
  ["systemError", true],
  ["idle", false],
  ["systemError", false],
] as const)(
  "keeps terminal worker status off the preceding active turn (%s, start %s)",
  async (lateStatus, started) => {
    vi.useFakeTimers();
    const open = createDeferred<void>();
    let closed = false;
    const custody = createCustody(() => (closed ? () => open.promise : true));
    const { client, runtime, expectBothDelivered } = await queueFollowups(custody.root);
    const emit = vi.fn();
    runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
    const status = (type: string, activeFlags: string[] = []) =>
      client.notify({
        method: "thread/status/changed",
        params: { threadId: "child-thread", status: { type, activeFlags } },
      });
    await startTurn(client, "turn-b");
    await status("active", ["waitingOnApproval"]);
    expect(emit).toHaveBeenLastCalledWith({
      stream: "execution",
      data: expect.objectContaining({
        executionId: "turn-b",
        state: "waiting",
        wait: { kind: "approval" },
      }),
    });
    closed = true;
    if (started) {
      await startTurn(client, "turn-c");
      if (lateStatus === "systemError") {
        await status("idle");
      }
    }
    await completeTurn(client, "turn-c", "result C");
    emit.mockClear();
    await status(lateStatus);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(emit).not.toHaveBeenCalled();
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    closed = false;
    open.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(7_000);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

const deferredStatusCases = [
  ["systemError", undefined],
  ["approval", "approval"],
  ["user_input", "user_input"],
  ["cleared", undefined],
  ["rejected", "approval"],
  ["rejected error", "approval"],
  ["rejected wait", "approval"],
  ["duplicate start", "user_input"],
] as const;

it.each(deferredStatusCases)(
  "applies the latest status to a deferred worker start (%s)",
  async (mode, expectedWait) => {
    vi.useFakeTimers();
    const open = createDeferred<void>();
    let closed = false;
    const custody = createCustody(() => (closed ? () => open.promise : true));
    const { client, submit, runtime, submissionStore } = await createSubmissionFixture(
      true,
      custody.root,
      true,
    );
    const emit = vi.fn();
    runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
    await submit("turn-b");
    const status = (type: string, activeFlags: string[] = []) =>
      client.notify({
        method: "thread/status/changed",
        params: { threadId: "child-thread", status: { type, activeFlags } },
      });

    closed = true;
    await startTurn(client, "turn-b");
    await status("systemError");
    if (mode !== "systemError") {
      const flag = mode === "user_input" ? "waitingOnUserInput" : "waitingOnApproval";
      await status("active", mode === "cleared" ? [] : [flag]);
    }
    if (mode === "rejected" || mode === "rejected error" || mode === "rejected wait") {
      await startTurn(client, "unrelated");
      if (mode === "rejected error") {
        await status("systemError");
      }
      if (mode === "rejected wait") {
        await status("active", ["waitingOnUserInput"]);
      }
    }
    if (mode === "duplicate start") {
      await startTurn(client, "turn-b");
      await status("active", ["waitingOnUserInput"]);
    }
    expect(custody.executions.size).toBe(0);
    expect(emit).not.toHaveBeenCalled();
    closed = false;
    open.resolve();
    await vi.advanceTimersByTimeAsync(7_000);
    if (mode !== "systemError") {
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      expect(emit).toHaveBeenLastCalledWith({
        stream: "execution",
        data: expect.objectContaining({
          executionId: "turn-b",
          ...(mode === "cleared"
            ? { state: "running" }
            : { state: "waiting", wait: { kind: expectedWait } }),
        }),
      });
      await completeTurn(client, "turn-b", "result B");
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        childSessionKey: followupRunId,
        ...(mode === "systemError"
          ? { status: "failed", result: "Subagent runtime reported a system error." }
          : { result: "result B" }),
      }),
    );
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

it.each([
  "start",
  "completed",
  "pair",
  "both",
  "control",
  "late",
  "queued-error",
  "queued-wait",
  "queued-end",
  "queued-drain",
  "queued-duplicate",
  "queued-older",
] as const)("follows exact starts after admission reopens (%s)", async (mode) => {
  vi.useFakeTimers();
  const open = createDeferred<void>();
  const wait = vi.fn(() => open.promise);
  let closed = false;
  let draining = false;
  const custody = createCustody(() => (draining ? false : closed ? wait : true));
  const fixture = await createSubmissionFixture(true, custody.root, true);
  const { client, parent, submissionStore, runtime, consume } = fixture;
  const pair = mode !== "start" && mode !== "completed";
  const queued = mode.startsWith("queued-");
  const failed = mode === "late" || mode === "queued-error";
  const emit = vi.fn();
  runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
  const mailbox = (phase: "started" | "completed") =>
    client.notify({
      method: `item/${phase}`,
      params: {
        threadId: "child-thread",
        turnId: "turn-c",
        item: collabItem("wait", [], {
          senderThreadId: "child-thread",
          id: "wait-c",
          status: phase === "started" ? "inProgress" : "completed",
        }),
      },
    });
  await fixture.submit("turn-b", false);
  if (pair) {
    await client.item(collabItem("sendInput", ["child-thread"], { id: "send-c" }), "parent-turn-b");
    await client.sendInputOutput({
      turnId: "parent-turn-b",
      callId: "send-c",
      submissionId: "turn-c",
    });
    expect(
      (await submissionStore.read()).map(({ predecessorNativeTurnId }) => predecessorNativeTurnId),
    ).toEqual(["turn-a", "turn-a"]);
  }
  await parent.unregister();
  await vi.advanceTimersByTimeAsync(29 * 60_000 + 59_000);
  closed = mode !== "control";
  await startTurn(client, "turn-b");
  if (mode !== "start" && mode !== "late" && !queued) {
    await completeTurn(client, "turn-b", "result B");
  }
  if (pair) {
    await startTurn(client, "turn-c");
    if (failed) {
      await client.notify({
        method: "thread/status/changed",
        params: { threadId: "child-thread", status: { type: "systemError" } },
      });
      if (!queued) {
        await completeTurn(client, "turn-b", "result B");
      }
    } else if (queued) {
      await mailbox("started");
      if (mode === "queued-older") {
        await startTurn(client, "turn-b");
      }
    }
    if (mode === "both") {
      await completeTurn(client, "turn-c", "result C");
    }
  }
  if (closed) {
    expect(custody.executions.size).toBe(0);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    expect(wait).toHaveBeenCalledTimes(pair ? 2 : 1);
    closed = false;
    open.resolve();
    await vi.advanceTimersByTimeAsync(0);
  }
  if (queued) {
    if (mode === "queued-end") {
      await mailbox("completed");
    }
    await completeTurn(client, "turn-b", "result B");
    if (!failed) {
      expect(emit).toHaveBeenLastCalledWith({
        stream: "execution",
        data: expect.objectContaining({
          executionId: "turn-c",
          ...(mode === "queued-end"
            ? { state: "running" }
            : { state: "waiting", wait: { kind: "agent_messages" } }),
        }),
      });
      if (mode !== "queued-end") {
        await mailbox("completed");
      }
      if (mode === "queued-duplicate") {
        await startTurn(client, "turn-c");
        await client.notify({
          method: "thread/status/changed",
          params: {
            threadId: "child-thread",
            status: { type: "active", activeFlags: ["waitingOnApproval"] },
          },
        });
        expect(emit).toHaveBeenLastCalledWith({
          stream: "execution",
          data: expect.objectContaining({
            executionId: "turn-c",
            state: "waiting",
            wait: { kind: "approval" },
          }),
        });
      }
      draining = mode === "queued-drain";
    }
  }
  if (failed) {
    await vi.advanceTimersByTimeAsync(7_000);
  } else if (mode !== "completed" && mode !== "both") {
    expect.soft(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect.soft(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(true);
    await completeTurn(client, pair ? "turn-c" : "turn-b", pair ? "result C" : "result B");
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(
    runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
      event.childSessionKey,
      event.result,
    ]),
  ).toEqual([
    [followupRunId, "result B"],
    ...(pair
      ? [
          [
            "codex-thread:child-thread:turn:turn-c",
            failed ? "Subagent runtime reported a system error." : "result C",
          ],
        ]
      : []),
  ]);
  expect(consume).toHaveBeenCalledTimes(pair ? 2 : 1);
  expect(await submissionStore.read()).toEqual([]);
  expect(custody.live()).toEqual([]);
});

async function queueFollowups(custody: AgentHarnessCompletionCustody, ...laterTurns: string[]) {
  return submitFollowups(await createSubmissionFixture(true, custody, true), laterTurns);
}
async function submitFollowups(
  fixture: Awaited<ReturnType<typeof createSubmissionFixture>>,
  laterTurns: string[] = [],
  state: "attached" | "detached" = "detached",
) {
  const { client, parent, submit } = fixture;
  await submit("turn-b", false);
  for (const suffix of ["c", ...laterTurns]) {
    const callId = `send-${suffix}`;
    await client.item(collabItem("sendInput", ["child-thread"], { id: callId }), "parent-turn-b");
    await client.sendInputOutput({
      turnId: "parent-turn-b",
      callId,
      submissionId: `turn-${suffix}`,
    });
  }
  if (state === "detached") {
    await parent.unregister();
  }
  const capture = (turnId: string) =>
    codexNativeSubagentMonitorRuntime.captureModelSource({
      client: client.client,
      threadId: "child-thread",
      turnId,
      parentThreadId: "parent-thread",
      parentTurnId: "parent-turn-b",
      rootTurnId: "parent-turn-b",
    });
  const expectDelivered = async () => {
    const { runtime, consume, submissionStore } = fixture;
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        result: "result C",
        childSessionKey: "codex-thread:child-thread:turn:turn-c",
      }),
    );
    expect(consume).toHaveBeenCalledTimes(2);
    expect(await submissionStore.read()).toEqual([]);
  };
  const expectBothDelivered = async (resultC = "result C") => {
    const { runtime, consume, submissionStore } = fixture;
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
        event.childSessionKey,
        event.result,
      ]),
    ).toEqual([
      [followupRunId, "result B"],
      ["codex-thread:child-thread:turn:turn-c", resultC],
    ]);
    expect(consume).toHaveBeenCalledTimes(2);
    expect(await submissionStore.read()).toEqual([]);
  };
  return { ...fixture, capture, expectDelivered, expectBothDelivered };
}

it.each([
  "partial",
  "in-order",
  "late-B",
  "replayed B",
  "late unstarted B",
  "wait-activity",
] as const)("keeps status on the exact deferred submission (%s)", async (mode) => {
  vi.useFakeTimers();
  const open = createDeferred<void>();
  let closed = false;
  const wait = vi.fn(() => open.promise);
  const custody = createCustody(() => (closed ? wait : true));
  const { client, runtime, submissionStore, consume, holds } = await queueFollowups(custody.root);
  const emit = vi.fn<ReturnType<typeof runtime.createAgentHarnessCompletionEventSink>>();
  runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
  const status = (type: "systemError" | "idle" | "active", activeFlags: string[] = []) =>
    client.notify({
      method: "thread/status/changed",
      params: { threadId: "child-thread", status: { type, activeFlags } },
    });
  const mail = (turnId: string) =>
    client.notify({
      method: "item/started",
      params: {
        threadId: "child-thread",
        turnId,
        item: collabItem("wait", [], {
          senderThreadId: "child-thread",
          id: "wait-" + turnId,
          status: "inProgress",
        }),
      },
    });
  closed = true;
  const missed = mode === "late unstarted B";
  if (!missed) {
    await startTurn(client, "turn-b");
    if (mode === "wait-activity") {
      await mail("turn-b");
    } else {
      await status("systemError");
    }
    if (mode === "in-order") {
      await status("active");
    }
  }
  await startTurn(client, "turn-c");
  await status("active", ["waitingOnApproval"]);
  if (mode === "late-B" || mode === "replayed B" || missed) {
    await completeTurn(client, "turn-b", "result B");
  }
  if (missed) {
    await completeTurn(client, "turn-b", "duplicate B");
    const history = completedFollowupHistory("B");
    history.thread.turns?.push(
      ...(threadRead({ turnId: "turn-c", status: "inProgress" }).thread.turns ?? []),
    );
    client.setThreadRead("child-thread", history);
  }
  if (mode === "replayed B") {
    await startTurn(client, "turn-b");
  }
  if (mode === "replayed B" || missed) {
    await status("active", ["waitingOnUserInput"]);
  }
  expect(wait).toHaveBeenCalledTimes(2);
  expect(custody.executions.size).toBe(0);
  expect(emit).not.toHaveBeenCalled();
  closed = false;
  open.resolve();
  await vi.advanceTimersByTimeAsync(7_000);
  const calls = () =>
    runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
      event.childSessionKey,
      event.result,
    ]);
  const failed = mode === "partial";
  if (failed) {
    expect(holds.parent).toBe(1);
    expect(calls()).toEqual([]);
    expect((await submissionStore.read()).map((item) => item.submissionId)).toEqual([
      "turn-b",
      "turn-c",
    ]);
  }
  if (mode === "in-order" || mode === "wait-activity") {
    expect(calls()).toEqual([]);
    const fromB = emit.mock.calls
      .map(([event]) => event)
      .filter((event) => event.stream === "execution" && event.data.executionId === "turn-b");
    const last = fromB.at(-1);
    expect(last?.data).toMatchObject({ executionId: "turn-b", state: "unknown" });
    expect(fromB.slice(0, -1)).toContainEqual({
      stream: "execution",
      data: expect.objectContaining({
        executionId: "turn-b",
        ...(mode === "in-order"
          ? { state: "running" }
          : { state: "waiting", wait: { kind: "agent_messages" } }),
      }),
    });
    expect(emit).toHaveBeenLastCalledWith(last);
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(emit).toHaveBeenLastCalledWith({
    stream: "execution",
    data: expect.objectContaining({
      executionId: "turn-c",
      state: "waiting",
      wait: { kind: mode === "replayed B" || missed ? "user_input" : "approval" },
    }),
  });
  await completeTurn(client, "turn-c", "result C");
  await vi.advanceTimersByTimeAsync(0);
  expect(calls()).toEqual([
    [followupRunId, failed ? "Subagent runtime reported a system error." : "result B"],
    ["codex-thread:child-thread:turn:turn-c", "result C"],
  ]);
  expect(consume).toHaveBeenCalledTimes(2);
  expect(await submissionStore.read()).toEqual([]);
  expect(custody.live()).toEqual([]);
  expect(holds.parent).toBe(0);
});
it("keeps an interrupted reply settled when a stale snapshot proves its position", async () => {
  vi.useFakeTimers();
  const custody = createCustody(() => true);
  const { client, holds, readWorkerStatus, submissionStore, runtime } = await queueFollowups(
    custody.root,
  );
  const history = threadRead({ turnId: "turn-a", result: "result A", threadStatus: "active" });
  history.thread.turns?.push(
    ...(threadRead({ turnId: "turn-c", status: "inProgress" }).thread.turns ?? []),
  );
  const stale = createDeferred<typeof history>();
  onTestFinished(() => stale.resolve(history));
  const read = vi.fn(() => stale.promise);
  client.setThreadReadFactory("child-thread", read);
  await startTurn(client, "turn-c");
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(2);
  await client.notify(childTurnCompletedNotification({ status: "interrupted", turnId: "turn-c" }));
  stale.resolve(history);
  await vi.advanceTimersByTimeAsync(0);
  expect(readWorkerStatus()).toBe("interrupted");
  expect((await submissionStore.read()).map((item) => item.submissionId)).toEqual([
    "turn-b",
    "turn-c",
  ]);
  expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
  expect(custody.executions.size).toBe(0);
  expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
});

it.each(["single", "duplicate", "stale error", "missed start"])(
  "settles a queued interrupted successor (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, runtime, submissionStore, readWorkerStatus } = await queueFollowups(
      custody.root,
    );
    const status = (type: "systemError" | "idle" | "active") =>
      client.notify({
        method: "thread/status/changed",
        params: { threadId: "child-thread", status: { type } },
      });
    const snapshot = async () => ({
      deliveries: runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
        event.childSessionKey,
        event.result,
      ]),
      status: readWorkerStatus(),
      executions: custody.executions.size,
      ids: (await submissionStore.read()).map((item) => item.submissionId),
    });
    await startTurn(client, "turn-b");
    if (mode !== "missed start") {
      await startTurn(client, "turn-c");
    }
    await status("idle");
    await client.notify(
      childTurnCompletedNotification({ status: "interrupted", turnId: "turn-c" }),
    );
    if (mode === "duplicate") {
      await startTurn(client, "turn-c");
    }
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(0);
    const expected = {
      deliveries: [[followupRunId, "result B"]],
      status: "interrupted",
      executions: 0,
      ids: ["turn-c"],
    };
    const before = await snapshot();
    expect(before).toEqual(expected);
    if (mode === "stale error" || mode === "missed start") {
      await status("systemError");
    }
    await vi.advanceTimersByTimeAsync(20000);
    const later = await snapshot();
    expect(later).toEqual(expected);
  },
);

it.each(["during cleanup", "between attempts"] as const)(
  "hands off the queued result only after a successful Stop retry (%s)",
  async (timing) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, capture, runtime, expectDelivered } = await queueFollowups(custody.root);
    for (const id of ["turn-b", "turn-c"]) {
      await startTurn(client, id);
      const source = await capture(id);
      expect(source).toBeDefined();
      source?.release();
    }
    const original = client.request.getMockImplementation();
    if (!original) {
      throw new Error("Missing transport fixture");
    }
    let interrupts = 0;
    let cleanups = 0;
    client.request.mockImplementation(async (method, params, options) => {
      if (method === "turn/interrupt") {
        expect(params).toEqual({ threadId: "child-thread", turnId: "turn-b" });
        interrupts++;
        await client.notify(
          childTurnCompletedNotification({ status: "interrupted", turnId: "turn-b" }),
        );
        return {};
      }
      if (method === "thread/backgroundTerminals/list") {
        if (++cleanups === 1) {
          if (timing === "during cleanup") {
            await completeTurn(client, "turn-c", "result C");
          }
          throw new Error("Owned process cleanup failed");
        }
        return { data: [], nextCursor: null };
      }
      return original(method, params, options);
    });
    const stop = () =>
      codexNativeSubagentMonitorRuntime.withDescendantCancellation(
        client.client,
        {
          agentId: "main",
          sessionId: "parent-session",
          sessionKey: "agent:main:main",
          parentThreadId: "parent-thread",
          acceptsRequest: () => true,
          assertCurrent: () => {},
        },
        (cancel) => cancel(),
      );
    const first = await stop();
    expect(first.killed).toBe(0);
    expect(first.errors?.[0]).toMatchObject({
      message: expect.stringContaining("Codex background-terminal cleanup failed"),
    });
    if (timing === "between attempts") {
      await completeTurn(client, "turn-c", "result C");
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    const retry = await stop();
    expect(retry.killed).toBe(1);
    expect(retry.errors).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(interrupts).toBe(1);
    expect(cleanups).toBe(2);
    await expectDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it.each(["stalled", "retry", "throw", "blocked", "adjacent", "closed"] as const)(
  "holds later replies through an earlier delivery attempt (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, runtime, submissionStore, readWorkerStatus } = await queueFollowups(
      custody.root,
    );
    const release = createDeferred<void>();
    const delivered: string[] = [];
    const deliver = runtime.deliverAgentHarnessCompletion;
    deliver.mockImplementation(async ({ result }) => {
      delivered.push(result);
      return { delivered: true, path: "direct" };
    });
    deliver.mockImplementationOnce(async ({ result }) => {
      if (mode === "throw") {
        throw new Error("requester temporarily unavailable");
      }
      if (mode === "retry" || mode === "closed") {
        return { delivered: false, path: "none" };
      }
      await release.promise;
      if (mode === "blocked") {
        return { delivered: false, path: "none", recoveryBlocked: true };
      }
      delivered.push(result);
      return { delivered: true, path: "direct" };
    });
    await startTurn(client, "turn-b");
    await startTurn(client, "turn-c");
    if (mode !== "adjacent") {
      await completeTurn(client, "turn-c", "result C");
    }
    const first = completeTurn(client, "turn-b", "result B");
    const retry = mode === "retry" || mode === "throw" || mode === "closed";
    let second: Promise<void> | undefined;
    try {
      if (mode === "adjacent") {
        await Promise.resolve();
        second = completeTurn(client, "turn-c", "result C");
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ result: "result B" }),
      );
      expect(readWorkerStatus()).toBe("completed");
      expect(await submissionStore.read()).toHaveLength(2);
      expect(custody.executions.size).toBe(retry ? 0 : 1);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    if (mode === "closed") {
      client.close();
      await vi.advanceTimersByTimeAsync(0);
    }
    await vi.advanceTimersByTimeAsync(retry ? 5_000 : 0);
    expect(delivered).toEqual(mode === "blocked" ? ["result C"] : ["result B", "result C"]);
    expect((await submissionStore.read()).map((receipt) => receipt.submissionId)).toEqual(
      mode === "blocked" ? ["turn-b"] : [],
    );
    expect(custody.live()).toEqual([]);
  },
);

function completedFollowupHistory(...replies: string[]) {
  const history = threadRead({ turnId: "turn-a", result: "result A" });
  for (const reply of replies) {
    const turn = threadRead({
      turnId: `turn-${reply.toLowerCase()}`,
      result: `result ${reply}`,
      resultPhase: "final_answer",
    });
    history.thread.turns?.push(...(turn.thread.turns ?? []));
  }
  return history;
}

it.each(["before", "after"] as const)(
  "drains a retained parent's replies in order when C starts %s B's empty completion",
  async (when) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, runtime, expectBothDelivered } = await queueFollowups(custody.root);
    const history = completedFollowupHistory("B", "C");
    const hold = createDeferred<typeof history>();
    const read = vi.fn(() => hold.promise);
    client.setThreadReadFactory("child-thread", read);
    await startTurn(client, "turn-b");
    if (when === "before") {
      await startTurn(client, "turn-c");
    }
    const first = client.finishTurn("turn-b");
    let later: Promise<void> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(read).toHaveBeenCalled();
      if (when === "after") {
        await startTurn(client, "turn-c");
      }
      later = completeTurn(client, "turn-c", "result C");
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    } finally {
      hold.resolve(history);
      await Promise.all([first, later]);
    }
    await vi.advanceTimersByTimeAsync(0);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it.each(["first", "second"] as const)(
  "keeps all three follow-ups in history order when the %s receipt read stalls",
  async (delayed) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, runtime, submissionStore, consume } = await queueFollowups(custody.root, "d");
    if (delayed === "second") {
      await startTurn(client, "turn-b");
      await completeTurn(client, "turn-b", "result B");
    }
    const history = completedFollowupHistory("B", "C", "D");
    const first = createDeferred<ReturnType<typeof threadRead>>();
    const read = vi.fn(async () => history).mockReturnValueOnce(first.promise);
    client.setThreadReadFactory("child-thread", read);
    const results = () =>
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => event.result);
    try {
      await vi.advanceTimersByTimeAsync(4_000);
      expect(read.mock.calls.length).toBeGreaterThan(1);
      expect(results()).toEqual(delayed === "second" ? ["result B"] : []);
    } finally {
      first.resolve(history);
    }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(results()).toEqual(["result B", "result C", "result D"]);
    expect(consume).toHaveBeenCalledTimes(3);
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

it.each(["missed turn", "missed starts", "opaque steer"] as const)(
  "orders a later live reply after checking history (%s)",
  async (middle) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, runtime, submissionStore, consume } = await queueFollowups(custody.root, "d");
    if (middle === "missed starts") {
      await completeTurn(client, "turn-b", "result B");
      await completeTurn(client, "turn-d", "result D");
    } else {
      await startTurn(client, "turn-b");
      await startTurn(client, "turn-d");
      await completeTurn(client, "turn-d", "result D");
      await completeTurn(client, "turn-b", "result B");
    }

    const results = () =>
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => event.result);
    const history = threadRead({ turnId: "turn-a", result: "result A" });
    const reply = (id: string) =>
      threadRead({
        turnId: `turn-${id.toLowerCase()}`,
        result: `result ${id}`,
        resultPhase: "final_answer",
      }).thread.turns ?? [];
    history.thread.turns?.push(...reply("B"));
    client.setThreadRead("child-thread", history);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(results()).toEqual(["result B"]);
    expect(consume).toHaveBeenCalledOnce();
    expect(custody.executions.size).toBe(0);

    const missed = middle !== "opaque steer";
    history.thread.turns?.push(
      ...(missed ? reply("C") : []),
      ...(threadRead({
        turnId: "turn-d",
        status: "completed",
        result: "",
        resultPhase: "final_answer",
      }).thread.turns ?? []),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(results()).toEqual(["result B", ...(missed ? ["result C"] : []), "result D"]);
    expect(consume).toHaveBeenCalledTimes(missed ? 3 : 2);
    expect((await submissionStore.read()).map((receipt) => receipt.submissionId)).toEqual(
      missed ? [] : ["turn-c"],
    );
    if (!missed) {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(hasCodexAppServerLiveThread(client.client, "child-thread")).toBe(false);
      await vi.advanceTimersToNextTimerAsync();
    }
    expect(custody.live()).toEqual([]);
  },
);

async function startQueuedWorker(state: "attached" | "detached" = "detached") {
  vi.useFakeTimers();
  const custody = createCustody(() => true);
  const fixture = await submitFollowups(
    await createSubmissionFixture(true, custody.root, true),
    [],
    state,
  );
  const { client } = fixture;
  const history = threadRead({ turnId: "turn-a", result: "result A" });
  const read = vi.fn(() => history);
  client.setThreadReadFactory("child-thread", read);
  await startTurn(client, "turn-b");
  const a = history.thread.turns ?? [];
  const b = threadRead({ turnId: "turn-b", status: "interrupted" }).thread.turns ?? [];
  const c =
    threadRead({ turnId: "turn-c", result: "result C", resultPhase: "final_answer" }).thread
      .turns ?? [];
  return { ...fixture, custody, a, b, c, history, read };
}

it.each(["missing", "delayed", "deferred"] as const)(
  "orders exact replies without history when the first start is %s",
  async (start) => {
    vi.useFakeTimers();
    const open = createDeferred<void>();
    let paused = false;
    const custody = createCustody(() => (paused ? () => open.promise : true));
    const { client, runtime, expectBothDelivered } = await queueFollowups(custody.root);
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    if (start === "deferred") {
      paused = true;
      await startTurn(client, "turn-b");
      paused = false;
    }
    await completeTurn(client, "turn-c", "result C");
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    if (start === "delayed") {
      await startTurn(client, "turn-b");
    }
    open.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(0);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it("keeps the earlier deferred approval when the next completion has no start", async () => {
  vi.useFakeTimers();
  const open = createDeferred<void>();
  let paused = false;
  const custody = createCustody(() => (paused ? () => open.promise : true));
  const { client, runtime, expectBothDelivered } = await queueFollowups(custody.root);
  const emit = vi.fn();
  runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
  const status = (type: string, activeFlags: string[] = []) =>
    client.notify({
      method: "thread/status/changed",
      params: { threadId: "child-thread", status: { type, activeFlags } },
    });
  paused = true;
  await startTurn(client, "turn-b");
  await status("active", ["waitingOnApproval"]);
  await completeTurn(client, "turn-c", "result C");
  await completeTurn(client, "turn-c", "duplicate");
  await status("systemError");
  paused = false;
  open.resolve();
  await vi.advanceTimersByTimeAsync(7_000);
  expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
  expect(emit).toHaveBeenLastCalledWith({
    stream: "execution",
    data: expect.objectContaining({
      executionId: "turn-b",
      state: "waiting",
      wait: { kind: "approval" },
    }),
  });
  await completeTurn(client, "turn-b", "result B");
  await vi.advanceTimersByTimeAsync(0);
  await expectBothDelivered();
  expect(custody.live()).toEqual([]);
});

it.each([
  ["inProgress", false],
  ["inProgress", true],
  ["interrupted", false],
  ["interrupted", true],
] as const)(
  "keeps B's completed turn through stale %s history (late result=%s)",
  async (status, late) => {
    const { client, custody, runtime, consume, submissionStore } = await startQueuedWorker();
    const history = threadRead({
      turnId: "turn-b",
      status,
      threadStatus: status === "inProgress" ? "active" : "idle",
    });
    history.thread.turns?.unshift(...(completedFollowupHistory().thread.turns ?? []));
    const hold = createDeferred<typeof history>();
    const reads = vi.fn(() => hold.promise);
    client.setThreadReadFactory("child-thread", reads);
    onTestFinished(() => hold.resolve(history));
    await vi.advanceTimersByTimeAsync(2000);
    expect(reads).toHaveBeenCalled();
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    const first = client.finishTurn("turn-b");
    await vi.advanceTimersByTimeAsync(0);
    await startTurn(client, "turn-c");
    const later = completeTurn(client, "turn-c", "result C");
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    hold.resolve(history);
    await Promise.all([first, later]);
    if (late) {
      await completeTurn(client, "turn-b", "result B");
    }
    await vi.advanceTimersByTimeAsync(17_000);
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
        event.childSessionKey,
        event.result,
      ]),
    ).toEqual([
      [followupRunId, late ? "result B" : "Subagent completed without a final assistant message."],
      ["codex-thread:child-thread:turn:turn-c", "result C"],
    ]);
    expect(consume).toHaveBeenCalledTimes(2);
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

it("keeps a queued completion when an earlier read reports an interruption", async () => {
  const { client, history, custody, expectBothDelivered, runtime } = await startQueuedWorker();
  await startTurn(client, "turn-c");
  const stale = completedFollowupHistory("B");
  stale.thread.turns?.push(
    ...(threadRead({ turnId: "turn-c", status: "interrupted" }).thread.turns ?? []),
  );
  const hold = createDeferred<typeof history>();
  const reads = vi
    .fn((): typeof history | Promise<typeof history> => history)
    .mockReturnValueOnce(hold.promise);
  client.setThreadReadFactory("child-thread", reads);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(reads).toHaveBeenCalled();
    await client.finishTurn("turn-c");
  } finally {
    hold.resolve(stale);
  }
  await vi.advanceTimersByTimeAsync(0);
  client.setThreadRead("child-thread", new Error("Worker unloaded"));
  expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
  await completeTurn(client, "turn-c", "result C");
  await completeTurn(client, "turn-b", "result B");
  await vi.advanceTimersByTimeAsync(17_000);
  await expectBothDelivered();
  expect(custody.live()).toEqual([]);
});

it.each([
  { status: "completed", detail: "result B", current: false },
  { status: "completed", detail: undefined, current: false },
  { status: "failed", detail: "failure B", current: false },
  { status: "completed", detail: "result B", current: true },
  { status: "failed", detail: "failure B", current: true },
] as const)(
  "routes $status with $detail when the item page is offline (current: $current)",
  async ({ status, detail, current }) => {
    const { client, history, custody, runtime, consume, submissionStore } =
      await startQueuedWorker();
    client.setThreadRead("child-thread", {
      thread: { ...history.thread, historyMode: "paginated", turns: [] },
    });
    client.setThreadTurns("child-thread", {
      data: [
        { id: "turn-b", status, error: status === "failed" ? { message: "" } : null, items: [] },
        { id: "turn-a", status: "completed", items: [] },
      ],
    });
    const request = client.request.getMockImplementation();
    assert(request);
    client.request.mockImplementation(async (method, params, options) => {
      if (method === "thread/items/list") {
        throw new Error("Worker unloaded");
      }
      return request(method, params, options);
    });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(client.request).toHaveBeenCalledWith(
      "thread/items/list",
      expect.objectContaining({ turnId: "turn-b" }),
      expect.anything(),
    );
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    const runNext = async () => {
      await startTurn(client, "turn-c");
      await completeTurn(client, "turn-c", "result C");
    };
    if (!current) {
      await runNext();
    } else if (status === "completed") {
      await client.notify({
        method: "thread/status/changed",
        params: { threadId: "child-thread", status: { type: "systemError" } },
      });
      await vi.advanceTimersByTimeAsync(7_000);
    }
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    if (status === "failed") {
      await client.completeTurn({ turnId: "turn-b", status });
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      await client.completeTurn({ turnId: "turn-b", status, error: detail });
    } else if (detail) {
      await completeTurn(client, "turn-b", detail);
    } else {
      await client.finishTurn("turn-b");
    }
    if (current) {
      await runNext();
    }
    await vi.advanceTimersByTimeAsync(17_000);
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
        event.childSessionKey,
        event.status,
        event.result,
      ]),
    ).toEqual([
      [
        followupRunId,
        status === "failed" ? "failed" : "succeeded",
        detail ?? "Subagent completed without a final assistant message.",
      ],
      ["codex-thread:child-thread:turn:turn-c", "succeeded", "result C"],
    ]);
    expect(consume).toHaveBeenCalledTimes(2);
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

async function recoverEmptyB(state: "attached" | "detached") {
  const fixture = await startQueuedWorker(state);
  const { client, read } = fixture;
  const history = completedFollowupHistory();
  history.thread.turns?.push(
    ...(threadRead({ turnId: "turn-b", status: "completed" }).thread.turns ?? []),
  );
  read.mockReturnValue(history);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(read).toHaveBeenCalled();
  client.setThreadRead("child-thread", new Error("Worker unloaded"));
  return fixture;
}

it.each(["capture", "started"] as const)(
  "routes B's late final after the newer worker closes (%s)",
  async (mode) => {
    const { client, parent, custody, runtime, capture, submissionStore } =
      await recoverEmptyB("attached");
    if (mode === "capture") {
      const source = await capture("turn-c");
      expect(source).toBeDefined();
      source?.release();
    } else {
      await startTurn(client, "turn-c");
    }
    client.setLoadedThreads([]);
    for (const method of ["item/started", "item/completed"] as const) {
      await client.notify(
        closeAgentNotification({ method, turnId: "parent-turn-b", previousStatus: "running" }),
      );
    }
    await vi.advanceTimersByTimeAsync(0);
    expect((await submissionStore.read()).map((row) => row.submissionId)).toEqual(["turn-b"]);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    await parent.unregister();
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(17_000);
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ childSessionKey: followupRunId, result: "result B" }),
    );
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

it.each(["approval", "agent_messages"] as const)(
  "keeps the queued %s wait with an attached parent",
  async (kind) => {
    const { client, parent, runtime, custody, expectBothDelivered } =
      await startQueuedWorker("attached");
    const emit = vi.fn();
    runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    await startTurn(client, "turn-c");
    if (kind === "approval") {
      await client.notify({
        method: "thread/status/changed",
        params: {
          threadId: "child-thread",
          status: { type: "active", activeFlags: ["waitingOnApproval"] },
        },
      });
    } else {
      await client.notify({
        method: "item/started",
        params: {
          threadId: "child-thread",
          turnId: "turn-c",
          item: collabItem("wait", [], {
            senderThreadId: "child-thread",
            id: "wait-c",
            status: "inProgress",
          }),
        },
      });
    }
    await parent.unregister();
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(0);
    expect(emit.mock.calls.filter(([event]) => event.data.state === "waiting")).toEqual([
      [
        {
          stream: "execution",
          data: expect.objectContaining({
            executionId: "turn-c",
            state: "waiting",
            wait: { kind },
          }),
        },
      ],
    ]);
    await completeTurn(client, "turn-c", "result C");
    await vi.advanceTimersByTimeAsync(0);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it("routes the sole B final after C starts during recovery of empty B history", async () => {
  const { client, custody, runtime, expectBothDelivered } = await recoverEmptyB("detached");
  await startTurn(client, "turn-c");
  await completeTurn(client, "turn-c", "result C");
  await vi.advanceTimersByTimeAsync(0);
  expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
  await completeTurn(client, "turn-b", "result B");
  await vi.advanceTimersByTimeAsync(17_000);
  await expectBothDelivered();
  expect(custody.live()).toEqual([]);
});

it.each(["notification", "history"] as const)(
  "accepts the final answer during recovery of an empty queued %s",
  async (source) => {
    const { client, read, history, custody, expectBothDelivered } = await startQueuedWorker();
    await startTurn(client, "turn-c");
    if (source === "history") {
      const first = completedFollowupHistory("B");
      first.thread.turns?.push(
        ...(threadRead({ turnId: "turn-c", status: "completed" }).thread.turns ?? []),
      );
      read.mockReturnValueOnce(first);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(read.mock.calls.length).toBeGreaterThan(1);
    } else {
      await client.finishTurn("turn-c");
    }
    const hold = createDeferred<typeof history>();
    const pendingRead = vi.fn(() => hold.promise);
    client.setThreadReadFactory("child-thread", pendingRead);
    const firstReply = completeTurn(client, "turn-b", "result B");
    let answer: Promise<void> | undefined;
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(pendingRead).toHaveBeenCalled();
      answer = completeTurn(client, "turn-c", "result C");
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      hold.resolve(history);
      await Promise.all([firstReply, answer]);
    }
    await vi.advanceTimersByTimeAsync(17_000);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it.each([
  "predecessor",
  "successor",
  "empty",
  "interrupted",
  "paged",
  "paged failure",
  "paged offline",
  "paged after error",
  "paged slow",
  "paged slow failure",
  "paged queued failure",
  "paged queued failure then empty",
  "paged queued failure after empty",
  "paged queued failure then detail",
  "paged queued failure without start",
] as const)("applies only a current terminal result across promotion (%s)", async (during) => {
  const {
    client,
    read,
    history,
    custody,
    expectBothDelivered,
    runtime,
    submissionStore,
    readWorkerStatus,
  } = await startQueuedWorker();
  const failed = during.includes("failure");
  const queuedFailure = during.startsWith("paged queued");
  const slow = during.startsWith("paged slow");
  if (during !== "paged queued failure without start") {
    await startTurn(client, "turn-c");
  }
  const full = completedFollowupHistory("B", "C");
  if (during === "empty") {
    full.thread.turns?.splice(-1, 1, ...(threadRead({ turnId: "turn-c" }).thread.turns ?? []));
  }
  read.mockClear();
  if (during === "predecessor") {
    read.mockReturnValueOnce(full).mockReturnValueOnce(completedFollowupHistory("B"));
    await vi.advanceTimersByTimeAsync(4000);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
  } else if (during.startsWith("paged")) {
    const missing = during !== "paged" && !failed;
    const details = createDeferred<void>();
    const reportError = () =>
      client.notify({
        method: "thread/status/changed",
        params: { threadId: "child-thread", status: { type: "systemError" } },
      });
    const headers = createDeferred<void>();
    const requested = vi.fn();
    const items = vi.fn();
    const original = client.request.getMockImplementation();
    assert(original);
    read.mockReturnValueOnce({
      thread: { ...history.thread, historyMode: "paginated", turns: [] },
    });
    client.request.mockImplementation(async (method, params, options) => {
      if (method === "thread/turns/list") {
        requested();
        await headers.promise;
        return {
          data: ["turn-c", "turn-b", "turn-a"].map((id) =>
            id === "turn-c" && failed
              ? { id, status: "failed", error: { message: "" }, items: [] }
              : { id, status: "completed", items: [] },
          ),
        };
      }
      if (method === "thread/items/list") {
        items((params as { turnId: string }).turnId);
        if (slow) {
          await details.promise;
        }
        if (
          (during !== "paged" && during !== "paged slow failure") ||
          (params as { cursor?: string }).cursor
        ) {
          throw new Error("Worker unloaded");
        }
        return {
          nextCursor: "older",
          data: [{ turnId: "turn-c", item: agentMessage("c", "result C", "final_answer") }],
        };
      }
      return original(method, params, options);
    });
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(requested).toHaveBeenCalledOnce();
      client.setThreadRead("child-thread", new Error("Worker unloaded"));
      if (during === "paged queued failure after empty") {
        await client.finishTurn("turn-c");
      }
      if (slow || queuedFailure) {
        headers.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(items).toHaveBeenCalledExactlyOnceWith("turn-c");
      }
      if (during === "paged queued failure then empty") {
        await client.finishTurn("turn-c");
      } else if (during === "paged queued failure then detail") {
        await client.notify(
          childTurnCompletedNotification({
            turnId: "turn-c",
            status: "failed",
            error: "result C",
          }),
        );
      }
      await completeTurn(client, "turn-b", "result B");
      if (!slow && !queuedFailure) {
        expect(items).not.toHaveBeenCalled();
        if (during === "paged after error") {
          await reportError();
        }
        headers.resolve();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(items).toHaveBeenCalledExactlyOnceWith("turn-c");
      if (missing || slow) {
        if (during !== "paged after error") {
          await reportError();
        }
        await vi.advanceTimersByTimeAsync(7_000);
        expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      }
    } finally {
      headers.resolve();
      details.resolve();
    }
    if (missing) {
      await vi.advanceTimersByTimeAsync(0);
      await completeTurn(client, "turn-c", "result C");
    }
  } else {
    const hold = createDeferred<typeof history>();
    const inflight = vi
      .fn((): typeof history | Promise<typeof history> => history)
      .mockReturnValueOnce(hold.promise);
    client.setThreadReadFactory("child-thread", inflight);
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(inflight).toHaveBeenCalled();
      client.setThreadRead("child-thread", new Error("Worker unloaded"));
      await completeTurn(client, "turn-b", "result B");
      if (during === "interrupted") {
        await client.notify(
          childTurnCompletedNotification({ status: "interrupted", turnId: "turn-c" }),
        );
      }
    } finally {
      hold.resolve(full);
    }
  }
  await vi.advanceTimersByTimeAsync(0);
  if (during === "interrupted") {
    expect(readWorkerStatus()).toBe("interrupted");
    expect(custody.executions.size).toBe(0);
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => event.result),
    ).not.toContain("result C");
    expect((await submissionStore.read()).map((item) => item.submissionId)).toContain("turn-c");
    return;
  }
  if (during === "empty") {
    expect(readWorkerStatus()).not.toBe("completed");
    await completeTurn(client, "turn-c", "result C");
  }
  const incompleteFailure = failed && !slow && during !== "paged queued failure then detail";
  if (incompleteFailure) {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalledWith(
      expect.objectContaining({ childSessionKey: "codex-thread:child-thread:turn:turn-c" }),
    );
  }
  await vi.advanceTimersByTimeAsync(7_000);

  await expectBothDelivered(incompleteFailure ? "Subagent failed." : "result C");
  if (failed) {
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "failed" }),
    );
  }
  expect(custody.live()).toEqual([]);
});
it.each(["late", "deferred", "both"] as const)(
  "keeps the newer wait through a reordered start (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const open = createDeferred<void>();
    let closed = false;
    const custody = createCustody(() => (closed ? () => open.promise : true));
    const { client, runtime, expectBothDelivered } = await queueFollowups(custody.root);
    const emit = vi.fn();
    runtime.createAgentHarnessCompletionEventSink.mockReturnValue(emit);
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    const wait = (flag: string) =>
      client.notify({
        method: "thread/status/changed",
        params: { threadId: "child-thread", status: { type: "active", activeFlags: [flag] } },
      });
    if (mode === "deferred") {
      closed = true;
      await startTurn(client, "turn-b");
    }
    closed = mode === "both";
    await startTurn(client, "turn-c");
    await wait("waitingOnApproval");
    if (mode !== "deferred") {
      await startTurn(client, "turn-b");
    }
    if (mode === "both") {
      await wait("waitingOnUserInput");
    }
    closed = false;
    open.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "deferred") {
      await wait("waitingOnUserInput");
    }
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(0);

    expect(emit).toHaveBeenLastCalledWith({
      stream: "execution",
      data: expect.objectContaining({
        executionId: "turn-c",
        state: "waiting",
        wait: { kind: mode === "late" ? "approval" : "user_input" },
      }),
    });
    await completeTurn(client, "turn-c", "result C");
    await vi.advanceTimersByTimeAsync(0);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it("keeps the deferred final when polling resumes before the waiter resumes", async () => {
  vi.useFakeTimers();
  const open = createDeferred<void>();
  let closed = false;
  const held = vi.fn(() => open.promise);
  const custody = createCustody(() => (closed ? held : true));
  const { client, submit, runtime, consume, submissionStore } = await createSubmissionFixture(
    true,
    custody.root,
    true,
  );
  await submit("turn-b");
  const active = threadRead({ turnId: "turn-a", result: "result A", threadStatus: "active" });
  active.thread.turns?.push(
    ...(threadRead({ turnId: "turn-b", status: "inProgress" }).thread.turns ?? []),
  );
  client.setThreadRead("child-thread", active);
  closed = true;
  await completeTurn(client, "turn-b", "result B");
  expect(held).toHaveBeenCalled();
  closed = false;
  try {
    await vi.advanceTimersByTimeAsync(4_000);
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
  } finally {
    open.resolve();
  }
  await vi.advanceTimersByTimeAsync(7_000);

  expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ result: "result B", childSessionKey: followupRunId }),
  );
  expect(consume).toHaveBeenCalledOnce();
  expect(await submissionStore.read()).toEqual([]);
  expect(custody.live()).toEqual([]);
});

it.each(["unloaded", "handoff", "missed", "missed handoff"] as const)(
  "preserves a reply across predecessor read failure (%s)",
  async (when) => {
    const { client, history, custody, expectBothDelivered } = await startQueuedWorker();
    if (!when.startsWith("missed")) {
      await startTurn(client, "turn-c");
    }
    const release = createDeferred<void>();
    const metadata = vi.fn();
    const reads = vi
      .fn(async ({ includeTurns }: { includeTurns?: boolean }): Promise<typeof history> => {
        await release.promise;
        if (!includeTurns) {
          metadata();
        }
        throw new Error("Worker unloaded");
      })
      .mockResolvedValueOnce(completedFollowupHistory("B", "C"));
    client.setThreadReadFactory("child-thread", reads);
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(reads.mock.calls.length).toBeGreaterThan(1);
      if (when.endsWith("handoff")) {
        await completeTurn(client, "turn-b", "result B");
      }
    } finally {
      release.resolve();
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(metadata).toHaveBeenCalled();
    if (!when.endsWith("handoff")) {
      await completeTurn(client, "turn-b", "result B");
    }
    await vi.advanceTimersByTimeAsync(7_000);

    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it.each([3, 2, 1, 0])(
  "holds the only later answer behind an intervening receipt (%i starts)",
  async (count) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, runtime, consume, submissionStore } = await queueFollowups(custody.root, "d");
    for (const id of ["turn-b", "turn-c", "turn-d"].slice(0, count)) {
      await startTurn(client, id);
    }
    const older = completedFollowupHistory();
    const read = vi.fn(() => older).mockReturnValueOnce(older);
    if (count === 0) {
      read.mockReturnValueOnce(older);
    }
    read.mockReturnValueOnce(completedFollowupHistory("B", "C", "D"));
    client.setThreadReadFactory("child-thread", read);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    const results = () => runtime.deliverAgentHarnessCompletion.mock.calls.map(([e]) => e.result);

    expect(results()).toEqual([]);
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(0);
    expect(results()).not.toContain("result D");
    await completeTurn(client, "turn-c", "result C");
    await vi.advanceTimersByTimeAsync(7_000);

    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([e]) => [e.childSessionKey, e.result]),
    ).toEqual([
      [followupRunId, "result B"],
      ["codex-thread:child-thread:turn:turn-c", "result C"],
      ["codex-thread:child-thread:turn:turn-d", "result D"],
    ]);
    expect(consume).toHaveBeenCalledTimes(3);
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);
it("accepts B from an in-flight read that predates the queued C final", async () => {
  vi.useFakeTimers();
  const custody = createCustody(() => true);
  const { client, runtime, expectBothDelivered } = await queueFollowups(custody.root);
  const onlyB = completedFollowupHistory("B");
  const hold = createDeferred<typeof onlyB>();
  const read = vi
    .fn(async (): Promise<typeof onlyB> => {
      throw new Error("Worker unloaded");
    })
    .mockReturnValueOnce(hold.promise);
  client.setThreadReadFactory("child-thread", read);
  try {
    await vi.advanceTimersByTimeAsync(2_000);
    expect(read).toHaveBeenCalled();
    await completeTurn(client, "turn-c", "result C");
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
  } finally {
    hold.resolve(onlyB);
  }
  await vi.advanceTimersByTimeAsync(7_000);
  await expectBothDelivered();
  expect(custody.live()).toEqual([]);
});
it.each(["saved", "refused", "failed"] as const)(
  "coalesces queued answer writes after a %s attempt",
  async (attempt) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const fixture = await createSubmissionFixture(true, custody.root, true, undefined, "both");
    const { client, runtime, assignmentStore, expectBothDelivered } =
      await submitFollowups(fixture);
    if (!assignmentStore) {
      throw new Error("Missing assignment store");
    }
    const record = vi.spyOn(assignmentStore, "record");
    if (attempt === "refused") {
      record.mockResolvedValueOnce(false);
    }
    if (attempt === "failed") {
      record.mockRejectedValueOnce(new Error("Test write failure"));
    }
    const older = completedFollowupHistory();
    const full = completedFollowupHistory("B", "C");
    const read = vi.fn(() => older);
    for (let cycle = 0; cycle < 3; cycle++) {
      read.mockReturnValueOnce(older).mockReturnValueOnce(full);
    }
    client.setThreadReadFactory("child-thread", read);
    for (const delay of [2000, 5000, 10000]) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(read.mock.calls.length).toBe(6);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    const saved = (await assignmentStore.read()).find((row) => row.nativeTurnId === "turn-c");
    expect(saved?.recordedCompletion?.result).toBe("result C");
    const attempts = record.mock.calls.filter(
      ([row, , options]) =>
        row.nativeTurnId === "turn-c" &&
        options &&
        "mode" in options &&
        options.mode === "complete",
    );
    expect(attempts.map(([row]) => row.recordedCompletion?.result)).toEqual(
      attempt === "saved" ? ["result C"] : ["result C", "result C"],
    );
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    await completeTurn(client, "turn-b", "result B");
    await vi.advanceTimersByTimeAsync(7000);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);
it.each(["stale", "unloaded", "continuation"] as const)(
  "retains a single successor result while interruption recovery is %s",
  async (mode) => {
    const {
      a,
      b,
      c,
      client,
      history,
      custody,
      expectBothDelivered,
      expectDelivered,
      submissionStore,
      runtime,
    } = await startQueuedWorker();
    const continuation = mode === "continuation";
    const resumed = continuation
      ? (threadRead({ turnId: "turn-x", result: "result B", resultPhase: "final_answer" }).thread
          .turns ?? [])
      : [];
    const once = {
      ...history,
      thread: { ...history.thread, turns: [...a, ...b, ...resumed, ...c] },
    };
    const older = {
      ...history,
      thread: {
        ...history.thread,
        turns: [
          ...a,
          ...(threadRead({ turnId: "turn-b", status: "inProgress" }).thread.turns ?? []),
        ],
      },
    };
    const read = vi
      .fn(async (): Promise<typeof history> => {
        if (mode === "unloaded") {
          throw new Error("Worker unloaded");
        }
        return older;
      })
      .mockResolvedValueOnce(once);
    client.setThreadReadFactory("child-thread", read);
    await vi.advanceTimersByTimeAsync(2000);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    expect(await submissionStore.read()).toHaveLength(2);
    const later = continuation
      ? resumed
      : (threadRead({ turnId: "turn-c", status: "inProgress" }).thread.turns ?? []);
    history.thread.turns = [...a, ...b, ...later];
    client.setThreadRead("child-thread", history);
    await vi.advanceTimersByTimeAsync(20000);
    if (continuation) {
      await expectBothDelivered();
    } else {
      await expectDelivered();
    }
    expect(custody.live()).toEqual([]);
  },
);
it.each(["unavailable", "duplicate"] as const)(
  "retains the only queued answer after an older predecessor read (%s)",
  async (later) => {
    const { client, read, runtime, expectBothDelivered, custody, submissionStore } =
      await startQueuedWorker();
    await startTurn(client, "turn-c");
    read.mockClear();
    read.mockReturnValueOnce(completedFollowupHistory("B", "C"));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    expect(await submissionStore.read()).toHaveLength(2);
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    await completeTurn(client, "turn-b", "result B");
    if (later === "duplicate") {
      await completeTurn(client, "turn-c", "duplicate C");
    }
    await vi.advanceTimersByTimeAsync(7_000);
    await expectBothDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it.each(["ordered", "missing", "earlier", "reversed"] as const)(
  "recovers the next accepted reply from history alone after interruption (%s)",
  async (snapshot) => {
    const {
      a,
      b,
      c,
      history,
      read,
      custody,
      submissionStore,
      expectDelivered,
      readWorkerStatus,
      runtime,
    } = await startQueuedWorker();
    if (snapshot !== "ordered") {
      const stale =
        threadRead({ turnId: "turn-c", result: "unverified reply", resultPhase: "final_answer" })
          .thread.turns ?? [];
      history.thread.turns =
        snapshot === "missing"
          ? [...a, ...stale]
          : snapshot === "earlier"
            ? [...a, ...stale, ...b]
            : [...b, ...a, ...stale];
      await vi.advanceTimersByTimeAsync(4_000);
      expect(read).toHaveBeenCalled();
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      expect(await submissionStore.read()).toHaveLength(2);
      if (snapshot !== "missing") {
        expect(custody.executions.size).toBe(0);
      }
    }
    let duringDelivery: string | undefined;
    runtime.deliverAgentHarnessCompletion.mockImplementationOnce(async () => {
      duringDelivery = readWorkerStatus();
      return { delivered: true, path: "direct" };
    });
    history.thread.turns = [...a, ...b, ...c];
    await vi.advanceTimersByTimeAsync(20_000);
    await expectDelivered();
    expect(duringDelivery).toBe("completed");
    expect(custody.live()).toEqual([]);
  },
);

it.each([
  "history only",
  "live start",
  "late history",
  "stale snapshot",
  "metadata",
  "read in flight",
  "unavailable",
] as const)(
  "settles a missed continuation before the next accepted reply (%s)",
  async (snapshot) => {
    const { a, b, c, client, history, read, custody, submissionStore, runtime } =
      await startQueuedWorker();
    const current: boolean[] = [];
    runtime.deliverAgentHarnessCompletion.mockImplementation(async ({ completionCustody }) => {
      current.push(completionCustody?.isCurrent() === true);
      return { delivered: true, path: "direct" };
    });
    const resumed =
      threadRead({ turnId: "turn-x", result: "resumed B", resultPhase: "final_answer" }).thread
        .turns ?? [];
    const all = [...a, ...b, ...resumed, ...c];
    if (snapshot === "history only") {
      history.thread.turns = all;
      read
        .mockReturnValueOnce(history)
        .mockReturnValueOnce({ ...history, thread: { ...history.thread, turns: [...a, ...b] } });
    } else {
      await client.notify(
        childTurnCompletedNotification({ status: "interrupted", turnId: "turn-b" }),
      );
      const stale = createDeferred<ReturnType<typeof threadRead>>();
      const readInFlight = vi.fn(() => stale.promise);
      if (snapshot === "read in flight") {
        client.setThreadReadFactory("child-thread", readInFlight);
      } else if (snapshot === "unavailable") {
        client.setThreadRead("child-thread", new Error("Worker unloaded"));
      }
      history.thread.turns = snapshot === "live start" ? all : [...a, ...b];
      await startTurn(client, "turn-c");
      const incomplete = snapshot === "stale snapshot" || snapshot === "metadata";
      history.thread.turns = snapshot === "metadata" ? [] : incomplete ? [...a, ...b] : all;
      await completeTurn(client, "turn-c", "result C");
      if (incomplete || snapshot === "unavailable" || snapshot === "read in flight") {
        if (snapshot === "read in flight") {
          expect(readInFlight).toHaveBeenCalledOnce();
          expect(custody.executions.size).toBe(1);
        }
        await vi.advanceTimersByTimeAsync(4_000);
        expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
        expect(await submissionStore.read()).toHaveLength(2);
        expect(custody.executions.size).toBe(snapshot === "read in flight" ? 1 : 0);
        history.thread.turns = all;
        client.setThreadRead("child-thread", history);
        stale.resolve({ ...history, thread: { ...history.thread, turns: [...a, ...b] } });
      }
    }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
        event.childSessionKey,
        event.result,
      ]),
    ).toEqual([
      ["codex-thread:child-thread:turn:turn-b", "resumed B"],
      ["codex-thread:child-thread:turn:turn-c", "result C"],
    ]);
    expect(current).toEqual([true, true]);
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

it.each(["delayed", "missing"] as const)(
  "keeps a separate submission across an interrupted history snapshot when its start is %s",
  async (start) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, capture, expectDelivered } = await queueFollowups(custody.root);
    await startTurn(client, "turn-b");
    (await capture("turn-b"))?.release();
    const history = threadRead({ turnId: "turn-a", result: "result A", threadStatus: "active" });
    history.thread.turns?.push(
      ...(threadRead({ turnId: "turn-b", status: "interrupted" }).thread.turns ?? []),
      ...(threadRead({ turnId: "turn-c", status: "inProgress" }).thread.turns ?? []),
    );
    const read = vi.fn(() => history);
    client.setThreadReadFactory("child-thread", read);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(read).toHaveBeenCalled();
    if (start === "delayed") {
      await startTurn(client, "turn-c");
    }
    const source = await capture("turn-c");
    expect(source).toBeDefined();
    await completeTurn(client, "turn-c", "result C");
    source?.release();
    const late = await capture("turn-c");
    late?.release();
    expect(late).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    await expectDelivered();
    expect(custody.live()).toEqual([]);
  },
);

it.each([
  "open",
  "suspended",
  "draining",
  "suspended without model",
  "draining without model",
  "provisional",
  "held",
  "fallback",
  "revoked",
  "interrupted",
  "interrupted before start",
  "interrupted after start",
] as const)(
  "delivers queued results in assignment order when the later turn finishes first (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const reopened = createDeferred<void>();
    let closed = mode === "held";
    let draining = false;
    const custody = createCustody(() =>
      draining ? false : closed ? () => reopened.promise : true,
    );
    const { client, capture, runtime, submissionStore, consume } = await queueFollowups(
      custody.root,
    );
    await vi.advanceTimersByTimeAsync(29 * 60_000 + 59_000);
    const interrupt = () =>
      client.notify(childTurnCompletedNotification({ status: "interrupted", turnId: "turn-b" }));
    const interrupted = mode.startsWith("interrupted");
    await startTurn(client, "turn-b");
    if (mode === "interrupted before start") {
      await interrupt();
    }
    await startTurn(client, "turn-c");
    if (mode === "interrupted after start") {
      await interrupt();
    }
    const withModel = mode !== "held" && !mode.endsWith("without model");
    const source = withModel ? await capture("turn-c") : undefined;
    if (withModel) {
      expect(source).toBeDefined();
    }
    if (mode === "revoked") {
      source?.cancel();
    }
    if (interrupted) {
      const history = threadRead({ turnId: "turn-a", result: "result A", threadStatus: "active" });
      history.thread.turns?.push(
        ...(threadRead({ turnId: "turn-b", status: "interrupted" }).thread.turns ?? []),
        ...(threadRead({ turnId: "turn-c", status: "inProgress" }).thread.turns ?? []),
      );
      client.setThreadRead("child-thread", history);
    }
    draining = mode.startsWith("draining");
    closed ||= mode.startsWith("suspended");
    if (mode === "provisional") {
      await client.finishTurn("turn-c");
    }
    await completeTurn(client, "turn-c", "result C");
    await completeTurn(client, "turn-c", "duplicate");
    if (mode === "open") {
      source?.cancel();
      await startTurn(client, "turn-c");
    }
    source?.release();
    if (!interrupted) {
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    }
    if (mode === "held") {
      closed = false;
      reopened.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
    if (mode === "open" || mode === "revoked") {
      const late = await capture("turn-c");
      late?.release();
      expect(late).toBeUndefined();
      const previous = await capture("turn-b");
      previous?.release();
      expect(previous).toBeDefined();
    }
    if (interrupted) {
      if (mode === "interrupted") {
        await interrupt();
      }
    } else if (mode === "fallback") {
      const response = threadRead({ threadStatus: "systemError" });
      client.setThreadRead("child-thread", {
        ...response,
        thread: { ...response.thread, turns: [] },
      });
      client.setThreadTurns("child-thread", new Error("Turns unavailable"));
      await vi.advanceTimersByTimeAsync(17_000);
    } else {
      await Promise.all([
        completeTurn(client, "turn-b", "result B"),
        completeTurn(client, "turn-c", "late duplicate"),
      ]);
    }
    closed = false;
    reopened.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([event]) => [
        event.childSessionKey,
        event.result,
      ]),
    ).toEqual([
      ...(interrupted
        ? []
        : [
            [
              followupRunId,
              mode === "fallback" ? "Subagent runtime reported a system error." : "result B",
            ],
          ]),
      [
        "codex-thread:child-thread:turn:turn-c",
        mode === "revoked" ? "Native model execution authority was revoked." : "result C",
      ],
    ]);
    expect(consume).toHaveBeenCalledTimes(2);
    expect(await submissionStore.read()).toEqual([]);
    expect(custody.live()).toEqual([]);
  },
);

it.each(["interrupted", "previously active", "without model", "delivery retry"] as const)(
  "settles the input when history first reports the worker has stopped (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const { client, holds, submit, readWorkerStatus, runtime, submissionStore, consume } =
      await createSubmissionFixture(true, custody.root, mode !== "without model");
    await submit("turn-b");
    const saved = await submissionStore.read();
    const first = threadRead({ turnId: "turn-a", result: "result A" });
    const setTurn = (response: typeof first) => {
      response.thread.turns?.unshift(...(first.thread.turns ?? []));
      client.setThreadRead("child-thread", response);
    };
    expect(custody.executions.size).toBe(0);
    if (mode === "previously active") {
      setTurn(threadRead({ turnId: "turn-b", threadStatus: "active", status: "inProgress" }));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(custody.executions.size).toBeGreaterThan(0);
    }
    const deliver = runtime.deliverAgentHarnessCompletion;
    if (mode === "delivery retry") {
      deliver.mockResolvedValueOnce({
        delivered: false,
        path: "direct",
        error: "requester temporarily unavailable",
      });
      setTurn(threadRead({ turnId: "turn-b", result: "result B", resultPhase: "final_answer" }));
    } else {
      setTurn(threadRead({ turnId: "turn-b", status: "interrupted" }));
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(readWorkerStatus()).toBe(mode === "delivery retry" ? "completed" : "interrupted");
    expect(await submissionStore.read()).toEqual(saved);
    expect(consume).not.toHaveBeenCalled();
    const late = await codexNativeSubagentMonitorRuntime.captureModelSource({
      client: client.client,
      threadId: "child-thread",
      turnId: "turn-b",
      parentThreadId: "parent-thread",
      parentTurnId: "parent-turn-b",
      rootTurnId: "parent-turn-b",
    });
    late?.release();
    expect(late).toBeUndefined();
    expect(custody.executions.size).toBe(0);
    expect(holds).toEqual({ client: 0, parent: 0, child: 0 });
    if (mode === "delivery retry") {
      expect(deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ result: "result B", childSessionKey: followupRunId }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(consume).toHaveBeenCalledOnce();
      expect(await submissionStore.read()).toEqual([]);
      expect(custody.live()).toEqual([]);
    } else {
      expect(deliver).not.toHaveBeenCalled();
    }
  },
);

it("releases execution on a missed start while delivery retries", async () => {
  vi.useFakeTimers();
  const custody = createCustody(() => true);
  const { client, submit, runtime, submissionStore, consume } = await createSubmissionFixture(
    true,
    custody.root,
    true,
  );
  await submit("turn-b");
  const deliver = runtime.deliverAgentHarnessCompletion;
  deliver.mockResolvedValueOnce({
    delivered: false,
    path: "direct",
    error: "requester temporarily unavailable",
  });
  expect(custody.executions.size).toBe(0);
  await completeTurn(client, "turn-b", "result B");
  await vi.waitFor(() =>
    expect(deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ result: "result B", childSessionKey: followupRunId }),
    ),
  );
  expect(consume).not.toHaveBeenCalled();
  expect(await submissionStore.read()).toHaveLength(1);
  expect(custody.executions.size).toBe(0);
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(async () => expect(await submissionStore.read()).toEqual([]));
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(consume).toHaveBeenCalledOnce();
  expect(custody.live()).toEqual([]);
});

it.each(["reopen", "duplicate", "provisional", "drain", "expired"] as const)(
  "rechecks an exact completion after the last warm poll (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const open = createDeferred<void>();
    const wait = vi.fn(() => open.promise);
    let closed = false;
    const custody = createCustody(() => (closed ? wait : true));
    const fixture = await createSubmissionFixture(true, custody.root, true);
    const { client, submissionStore, runtime, consume } = fixture;
    await fixture.submit("turn-b");
    const receipt = await submissionStore.read();

    await vi.advanceTimersByTimeAsync(29 * 60_000 + 59_000);
    expect(hasCodexAppServerLiveThread(client.client, "child-thread")).toBe(true);
    closed = true;
    if (mode === "provisional") {
      await client.finishTurn("turn-b");
    }
    await completeTurn(client, "turn-b", "result B");
    if (mode === "duplicate" || mode === "provisional") {
      await completeTurn(client, "turn-b", "duplicate");
    }
    expect(wait).toHaveBeenCalledOnce();
    expect(custody.executions.size).toBe(0);
    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    expect(await submissionStore.read()).toEqual(receipt);
    if (mode === "expired") {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hasCodexAppServerLiveThread(client.client, "child-thread")).toBe(false);
    }
    if (mode === "drain") {
      open.reject(new Error("Gateway draining"));
    } else {
      closed = false;
      open.resolve();
    }
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "reopen" || mode === "duplicate" || mode === "provisional") {
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ result: "result B", childSessionKey: followupRunId }),
      );
      expect(consume).toHaveBeenCalledOnce();
      expect(await submissionStore.read()).toEqual([]);
    } else {
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(await submissionStore.read()).toEqual(receipt);
    }
    expect(custody.live()).toEqual([]);
  },
);

it.each([
  "notification",
  "history",
  "busy",
  "temporarily closed",
  "deferred model",
  "wrong parent",
  "aborted model",
  "refused notification",
  "refused read",
  "refused model",
  "unloaded",
  "unrelated",
] as const)(
  "counts detached receipt work only while checking or following the exact turn (%s)",
  async (mode) => {
    vi.useFakeTimers();
    let closed = mode === "temporarily closed" || mode === "deferred model";
    const open = createDeferred<void>();
    const admit = vi.fn(() => (closed ? () => open.promise : !mode.startsWith("refused")));
    const custody = createCustody(admit);
    const fixture = await createSubmissionFixture(true, custody.root, true);
    const { client, runtime, submissionStore, consume } = fixture;
    await fixture.submit("turn-b");
    const receipt = await submissionStore.read();
    const capture = (parentThreadId = "parent-thread", signal?: AbortSignal) =>
      codexNativeSubagentMonitorRuntime.captureModelSource({
        client: client.client,
        threadId: "child-thread",
        turnId: "turn-b",
        parentThreadId,
        signal,
        parentTurnId: "parent-turn-b",
        rootTurnId: "parent-turn-b",
      });
    if (mode === "unrelated") {
      await startTurn(client, "different-turn");
      expect(admit).not.toHaveBeenCalled();
      expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(false);
    }
    expect(custody.executions.size).toBe(0);
    expect(custody.live().length).toBeGreaterThan(0);
    const historyA = threadRead({ turnId: "turn-a", result: "result A" });
    const activeReads: number[] = [];
    const reads = vi.fn(() => {
      activeReads.push(custody.executions.size);
      return historyA;
    });
    client.setThreadReadFactory("child-thread", reads);
    if (mode === "deferred model") {
      let settled = false;
      const waiting = capture().finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(settled).toBe(false);
      expect(custody.executions.size).toBe(0);
      closed = false;
      open.resolve();
      const source = await waiting;
      expect(source).toBeDefined();
      source?.release();
      expect(custody.executions.size).toBeGreaterThan(0);
      await expect(capture("other-thread")).resolves.toBeUndefined();
      expect(custody.executions.size).toBeGreaterThan(0);
    } else if (closed) {
      await vi.advanceTimersByTimeAsync(2_000);
      await startTurn(client, "turn-b");
      expect(custody.executions.size).toBe(0);
      expect(reads).not.toHaveBeenCalled();
      expect(await submissionStore.read()).toEqual(receipt);
      closed = false;
    }
    if (mode.startsWith("refused")) {
      if (mode === "refused model") {
        await expect(capture()).resolves.toBeUndefined();
      }
      if (mode === "refused read") {
        await vi.advanceTimersByTimeAsync(2_000);
      }
      await startTurn(client, "turn-b");
      await startTurn(client, "turn-b");
      await completeTurn(client, "turn-b", "result B");
      await vi.advanceTimersByTimeAsync(15_000);
      expect(admit).toHaveBeenCalledOnce();
      expect(reads).not.toHaveBeenCalled();
      expect(custody.live()).toEqual([]);
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      expect(consume).not.toHaveBeenCalled();
      expect(await submissionStore.read()).toEqual(receipt);
      return;
    }
    if (mode === "wrong parent") {
      await expect(capture("other-thread")).resolves.toBeUndefined();
      expect(custody.executions.size).toBe(0);
    }
    if (mode === "aborted model") {
      const error = new Error("Request cancelled");
      await expect(capture("parent-thread", AbortSignal.abort(error))).rejects.toBe(error);
      expect(custody.executions.size).toBe(0);
    }
    const held = createDeferred<ReturnType<typeof threadRead>>();
    if (mode === "busy") {
      client.setThreadReadFactory("child-thread", () => held.promise);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(custody.executions.size).toBeGreaterThan(0);
      await expect(capture("other-thread")).resolves.toBeUndefined();
      expect(custody.executions.size).toBeGreaterThan(0);
    } else if (mode !== "deferred model") {
      if (mode === "temporarily closed") {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(activeReads).toEqual([]);
        open.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(custody.executions.size).toBeGreaterThan(0);
      } else {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(custody.executions.size).toBe(0);
      }
      expect(activeReads).toHaveLength(1);
      expect(activeReads[0]).toBeGreaterThan(0);
    }
    if (mode === "history" || mode === "unloaded") {
      if (mode === "unloaded") {
        await client.notify({ method: "thread/closed", params: { threadId: "child-thread" } });
        expect(hasCodexAppServerLiveThread(client.client, "parent-thread")).toBe(true);
      }
      const history = threadRead({
        turnId: "turn-b",
        result: "result B",
        resultPhase: "final_answer",
      });
      history.thread.turns?.unshift(...(historyA.thread.turns ?? []));
      client.setThreadRead("child-thread", history);
      await vi.advanceTimersByTimeAsync(5_000);
    } else {
      await startTurn(client, "turn-b");
      if (mode === "busy") {
        held.resolve(historyA);
        await setImmediate();
      }
      expect(custody.executions.size).toBeGreaterThan(0);
      await completeTurn(client, "turn-b", "result B");
    }
    await vi.waitFor(async () => expect(await submissionStore.read()).toEqual([]));
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ result: "result B", childSessionKey: followupRunId }),
    );
    expect(consume).toHaveBeenCalledOnce();
    expect(custody.live()).toEqual([]);
  },
);

it.each(["reopen", "dispose", "drain"] as const)(
  "resumes a suspended receipt poll without spending retries (%s)",
  async (mode) => {
    vi.useFakeTimers();
    const open = createDeferred<void>();
    const wait = vi.fn((_signal?: AbortSignal) => open.promise);
    let closed = true;
    const custody = createCustody(() => (closed ? wait : true));
    const { client, submit, submissionStore, runtime } = await createSubmissionFixture(
      true,
      custody.root,
    );
    await submit("turn-b");
    const receipt = await submissionStore.read();
    const history = threadRead({
      turnId: "turn-b",
      result: "result B",
      resultPhase: "final_answer",
    });
    history.thread.turns?.unshift(
      ...(threadRead({ turnId: "turn-a", result: "result A" }).thread.turns ?? []),
    );
    const read = vi.fn(() => history);
    client.setThreadReadFactory("child-thread", read);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(read).not.toHaveBeenCalled();
    expect(custody.executions.size).toBe(0);
    expect(wait).toHaveBeenCalledOnce();
    if (mode === "dispose") {
      client.close();
      await vi.advanceTimersByTimeAsync(0);
      expect(wait.mock.calls[0]?.[0]?.aborted).toBe(true);
    }
    closed = false;
    if (mode === "drain") {
      open.reject(new Error("Gateway retired"));
    } else {
      open.resolve();
    }
    await vi.advanceTimersByTimeAsync(0);
    if (mode === "reopen") {
      expect(read).toHaveBeenCalledOnce();
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ childSessionKey: followupRunId, result: "result B" }),
      );
      expect(await submissionStore.read()).toEqual([]);
    } else {
      await vi.advanceTimersByTimeAsync(300_000);
      expect(read).not.toHaveBeenCalled();
      expect(await submissionStore.read()).toEqual(receipt);
    }
    expect(custody.live()).toEqual([]);
  },
);

it.each([true, false])(
  "keeps a separately admitted turn when a later steer has an opaque receipt (model first: %s)",
  async (modelFirst) => {
    vi.useFakeTimers();
    const custody = createCustody(() => true);
    const fixture = await createSubmissionFixture(true, custody.root, true, async (client) => {
      await client.item(
        collabItem("sendInput", ["child-thread"], { id: "start-b" }),
        "parent-turn-a",
      );
      await client.sendInputOutput({
        turnId: "parent-turn-a",
        callId: "start-b",
        submissionId: "turn-b",
      });
    });
    const { client, submissionStore, consume, runtime } = fixture;
    expect(await submissionStore.read()).toEqual([]);
    await fixture.submit("opaque-steer");
    const receipt = await submissionStore.read();
    await startTurn(client, "different-turn");
    if (modelFirst) {
      const source = await codexNativeSubagentMonitorRuntime.captureModelSource({
        client: client.client,
        threadId: "child-thread",
        turnId: "turn-b",
        parentThreadId: "parent-thread",
        parentTurnId: "parent-turn-a",
        rootTurnId: "parent-turn-a",
      });
      expect(source).toBeDefined();
      source?.release();
    }
    await startTurn(client, "turn-b");
    await completeTurn(client, "turn-b", "result B");
    await vi.waitFor(() =>
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ result: "result B", childSessionKey: followupRunId }),
      ),
    );
    expect(consume).not.toHaveBeenCalled();
    expect(await submissionStore.read()).toEqual(receipt);
    expect(custody.executions.size).toBe(0);
  },
);

it("does not queue an unrelated turn ahead of a saved follow-up while a sibling delays delivery", async () => {
  vi.useFakeTimers();
  const custody = createCustody(() => true);
  const fixture = await createSubmissionFixture(false, custody.root, true);
  const { client, runtime, submissionStore, consume, parent } = fixture;
  await client.spawn("sibling", "parent-turn-a");
  await notifyChildStarted(client, "parent-thread", "sibling");
  await client.startTurn("sibling-turn", { threadId: "sibling" });
  await fixture.submit("turn-b", false);
  await parent.unregister();
  expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
  await startTurn(client, "different-turn");
  await startTurn(client, "turn-b");
  await completeTurn(client, "turn-b", "result B");
  await client.completeTurn({
    status: "completed",
    turnId: "sibling-turn",
    threadId: "sibling",
    items: [{ type: "agentMessage", id: "sibling", phase: "final_answer", text: "Sibling" }],
  });
  await vi.waitFor(async () => expect(await submissionStore.read()).toEqual([]));
  expect(
    runtime.deliverAgentHarnessCompletion.mock.calls.map(([input]) => input.result).toSorted(),
  ).toEqual(["Sibling", "result A", "result B"]);
  expect(consume).toHaveBeenCalledOnce();
  expect(custody.live()).toEqual([]);
});

const initialRunId = "codex-thread:child-thread";
const followupRunId = "codex-thread:child-thread:turn:turn-b";
type Client = ReturnType<typeof createClient>;

async function startTurn(client: Client, id: string) {
  await client.notify(turnStartedNotification(id, { error: null }));
}

async function completeTurn(client: Client, id: string, text: string) {
  await client.finishTurn(id, {
    type: "agentMessage",
    id: `message-${id}`,
    phase: "final_answer",
    text,
  });
}

async function collabCall(client: Client, tool: "wait" | "sendInput", id: string) {
  for (const phase of ["started", "completed"] as const) {
    await client.item(
      collabItem(tool, ["child-thread"], {
        id,
        status: phase === "started" ? "inProgress" : "completed",
        agentsStates:
          phase === "started"
            ? {}
            : {
                "child-thread":
                  tool === "wait"
                    ? { status: "completed", message: "A result" }
                    : { status: "running" },
              },
      }),
      "parent-turn",
      "parent-thread",
      phase,
    );
  }
}

async function deliverInitialResult(client: Client) {
  await client.notify({
    method: "rawResponseItem/completed",
    params: {
      threadId: "parent-thread",
      turnId: "parent-turn",
      item: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: '<subagent_notification>\n{"agent_path":"child-thread","status":{"completed":"A result"}}\n</subagent_notification>',
          },
        ],
      },
    },
  });
  await collabCall(client, "wait", "wait-a");
}

async function submitFollowup(client: Client, submissionId = "turn-b") {
  await collabCall(client, "sendInput", "send-b");
  await client.notify(successfulSendInputOutput({ callId: "send-b", submissionId }));
}

async function createFixture(submissionStore?: CodexNativeSubagentSubmissionStore) {
  const client = createClient();
  const runtime = createRuntime();
  let connected = true;
  const heldClients = new Set<symbol>();
  const heldThreads = new Set<symbol>();
  const retain = (holds: Set<symbol>) => {
    const token = Symbol("native-subagent-retention");
    holds.add(token);
    return () => {
      holds.delete(token);
    };
  };
  const monitor = new CodexNativeSubagentMonitor(client.client, runtime, {
    retainClient: () => retain(heldClients),
    retainParentThread: () => retain(heldThreads),
    hasObservationBacking: (parentThreadId, childThreadId) =>
      connected && parentThreadId === "parent-thread" && childThreadId === "child-thread",
  });
  const { promise: historyGate, resolve: resolveHistory } =
    Promise.withResolvers<ReturnType<typeof threadRead>>();
  client.setThreadReadFactory("child-thread", () => historyGate);
  let history = threadRead({ turnId: "turn-b", result: "B result" });
  history.thread.turns!.unshift(
    ...threadRead({ turnId: "turn-a", result: "A result" }).thread.turns!,
  );
  const releaseHistory = (nextHistory = history) => {
    history = nextHistory;
    client.setThreadRead("child-thread", history);
    resolveHistory(history);
  };
  const owner = await monitor.registerParent({
    parentThreadId: "parent-thread",
    requesterSessionKey: "agent:main:discord:channel:C123",
    completionScope: createCompletionScope(),
    agentId: "main",
    submissionStore,
  });
  owner.bindTurn("parent-turn");
  return {
    client,
    runtime,
    monitor,
    owner,
    heldClients,
    heldThreads,
    releaseHistory,
    dropObservationBacking: () => {
      connected = false;
    },
    async [Symbol.asyncDispose]() {
      releaseHistory();
      await owner.unregister();
      connected = false;
      await monitor.dispose();
    },
  };
}

describe("Codex native transient predecessor anchor", () => {
  it.each(["parent-output-before-a-end", "parent-unregister-before-anchor"] as const)(
    "preserves the accepted follow-up when %s",
    async (order) => {
      const receipts = new Map<string, CodexNativeSubagentSubmission>();
      const ownerStatesAtRecord: boolean[] = [];
      let parentRegistered = true;
      const submissionStore = {
        assertCurrent: () => {},
        assertCurrentAsync: async () => {},
        read: async () => [...receipts.values()],
        record: vi.fn<CodexNativeSubagentSubmissionStore["record"]>(async (receipt, guard) => {
          guard();
          ownerStatesAtRecord.push(parentRegistered);
          receipts.set(receipt.callId, structuredClone(receipt));
          return true;
        }),
        consume: vi.fn<CodexNativeSubagentSubmissionStore["consume"]>(async (receipt, guard) => {
          guard();
          return receipts.delete(receipt.callId);
        }),
      } satisfies CodexNativeSubagentSubmissionStore;
      await using fixture = await createFixture(
        order === "parent-unregister-before-anchor" ? submissionStore : undefined,
      );
      const { client, runtime, monitor, owner } = fixture;
      await notifyChildStarted(client);
      const startObservedBeforeOutput = order === "parent-output-before-a-end";
      if (startObservedBeforeOutput) {
        await startTurn(client, "turn-a");
      }
      if (order !== "parent-output-before-a-end") {
        await deliverInitialResult(client);
      }
      await submitFollowup(client);
      if (order === "parent-unregister-before-anchor") {
        await owner.unregister();
        parentRegistered = false;
      }
      if (!startObservedBeforeOutput) {
        await startTurn(client, "turn-a");
      }
      await completeTurn(client, "turn-a", "A result");
      if (order === "parent-output-before-a-end") {
        await deliverInitialResult(client);
      }
      if (order === "parent-unregister-before-anchor") {
        expect(submissionStore.record).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            callId: "send-b",
            predecessorNativeTurnId: "turn-a",
            submissionId: "turn-b",
          }),
          expect.any(Function),
        );
        expect(ownerStatesAtRecord).toEqual([false]);
      }
      await startTurn(client, "turn-b");
      await completeTurn(client, "turn-b", "B result");
      fixture.releaseHistory();
      await monitor.reconcileChildThread("child-thread");
      await owner.unregister();
      await setImmediate();

      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ childSessionKey: followupRunId, result: "B result" }),
      );
      if (order === "parent-unregister-before-anchor") {
        expect(submissionStore.consume).toHaveBeenCalledOnce();
        expect(receipts.size).toBe(0);
      }
    },
  );

  it("persists an admitted held receipt after detached observation loses its backing", async () => {
    const receipts = new Map<string, CodexNativeSubagentSubmission>();
    const recordEntered = createDeferred<void>();
    const releaseRecord = createDeferred<void>();
    let recordCompletion: Promise<boolean> | undefined;
    const submissionStore = {
      assertCurrent: () => {},
      assertCurrentAsync: async () => {},
      read: async () => [...receipts.values()],
      record: vi.fn<CodexNativeSubagentSubmissionStore["record"]>((receipt, guard) => {
        recordCompletion = (async () => {
          recordEntered.resolve();
          await releaseRecord.promise;
          guard();
          receipts.set(receipt.callId, structuredClone(receipt));
          return true;
        })();
        return recordCompletion;
      }),
      consume: vi.fn<CodexNativeSubagentSubmissionStore["consume"]>(async () => false),
    } satisfies CodexNativeSubagentSubmissionStore;
    await using fixture = await createFixture(submissionStore);
    const { client, monitor, owner } = fixture;
    try {
      await notifyChildStarted(client);
      await deliverInitialResult(client);
      await submitFollowup(client);
      await owner.unregister();
      await startTurn(client, "turn-a");
      await completeTurn(client, "turn-a", "A result");
      await recordEntered.promise;
      fixture.dropObservationBacking();
      fixture.releaseHistory();
      await monitor.reconcileChildThread("child-thread");
      await setImmediate();
      expect(receipts.size).toBe(0);
      expect(fixture.heldClients.size).toBe(0);
      expect(fixture.heldThreads.size).toBe(0);

      releaseRecord.resolve();
      await expect(recordCompletion).resolves.toBe(true);
      await setImmediate();
      expect([...receipts.values()]).toEqual([
        {
          parentTurnId: "parent-turn",
          callId: "send-b",
          childThreadId: "child-thread",
          submissionId: "turn-b",
          predecessorRunId: initialRunId,
          predecessorNativeTurnId: "turn-a",
        },
      ]);
      expect(submissionStore.consume).not.toHaveBeenCalled();
      expect(fixture.heldClients.size).toBe(0);
      expect(fixture.heldThreads.size).toBe(0);
    } finally {
      releaseRecord.resolve();
      await recordCompletion?.catch(() => undefined);
    }
  });

  it("keeps an opaque steer from admitting completion or retaining observation after A catches up", async () => {
    await using fixture = await createFixture();
    const { client, owner, runtime } = fixture;
    await notifyChildStarted(client);
    await submitFollowup(client, "opaque-steer-submission");
    await startTurn(client, "turn-a");
    await completeTurn(client, "turn-a", "A result");
    await deliverInitialResult(client);
    fixture.releaseHistory(threadRead({ turnId: "turn-a", result: "A result" }));
    await owner.unregister();
    await setImmediate();

    expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
    expect(fixture.heldClients.size).toBe(0);
    expect(fixture.heldThreads.size).toBe(0);
  });
});
