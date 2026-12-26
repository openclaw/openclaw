import assert from "node:assert/strict";
import { onAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { readVisibleSessionTranscriptMessageEntries } from "openclaw/plugin-sdk/session-transcript-runtime";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  hasCodexAppServerLiveThread,
  isCodexAppServerLiveThreadClaimed,
  retainCodexAppServerLiveThread,
} from "./client-runtime.js";
import { CodexNativeSubagentAssignmentInventory } from "./native-subagent-assignment-inventory.js";
import { createNativeSubagentCompletionCustodyFixture } from "./native-subagent-custody.test-support.js";
import {
  fixture,
  completeInForeground,
  submitFollowup,
} from "./native-subagent-inventory.test-support.js";
import { defaultNativeSubagentMonitorRuntime } from "./native-subagent-monitor-runtime.js";
import { codexNativeSubagentMonitorRuntime } from "./native-subagent-monitor.js";
import {
  collabItem,
  agentMessage,
  createClient,
  createNativeModelSourceFixture,
  deliveredNativeCompletion,
  notifyChildStarted,
  threadRead,
} from "./native-subagent-monitor.test-support.js";
import { CodexNativeSubagentSubmissionOwner } from "./native-subagent-submission-owner.js";
import { readCodexNativeSubagentSubmissions } from "./native-subagent-submission.js";
import { setupRunAttemptTestHooks } from "./run-attempt-test-harness.js";
import { bindingStoreKey } from "./session-binding-record.js";
import { scopeCodexRunBindingStore } from "./session-binding-scope.js";

setupRunAttemptTestHooks();

type History = ReturnType<typeof threadRead>;
type HistoryOptions = Parameters<typeof threadRead>[0];

function finalHistory(turnId: string, result: string, options?: HistoryOptions) {
  return threadRead({ turnId, result, resultPhase: "final_answer", ...options });
}

function emptyHistory(parentThreadId = "parent-thread"): History {
  return { thread: { ...threadRead({ parentThreadId }).thread, turns: [] } };
}

function initialAndRecorded(f: Inventory) {
  const first = {
    runId: "codex-thread:child-thread",
    childThreadId: "child-thread",
    nativeParentThreadId: "parent-thread",
    owner: f.historyOwner(),
  };
  const second = {
    ...first,
    runId: first.runId + ":turn:second-turn",
    nativeTurnId: "second-turn",
  };
  const recorded = {
    ...second,
    recordedCompletion: {
      childThreadId: first.childThreadId,
      status: "succeeded" as const,
      statusLabel: "recorded_task_result" as const,
      result: "Recorded result",
    },
  };
  return { first, second, recorded };
}

function storedReceipts(f: Inventory) {
  const row = f.state.lookup(bindingStoreKey(f.identity));
  assert(row?.state === "active");
  return readCodexNativeSubagentSubmissions(row.nativeSubagentSubmissions)?.receipts ?? [];
}

function submittedReply(f: Inventory) {
  const { first, second, recorded } = initialAndRecorded(f);
  const submission = {
    parentTurnId: "parent-turn",
    callId: "send-input",
    childThreadId: second.childThreadId,
    submissionId: second.nativeTurnId,
    predecessorRunId: first.runId,
    predecessorNativeTurnId: "first-turn",
  };
  const save = (receipt = submission) =>
    f.store.mutate(
      f.identity,
      { kind: "record-native-subagent-submission", owner: f.historyOwner(), receipt },
      () => {},
    );
  return { second, recorded, submission, save };
}

type Inventory = Awaited<ReturnType<typeof fixture>>;
type Client = ReturnType<typeof createClient>;
type Parent = Awaited<ReturnType<Inventory["register"]>>;

async function closeAssignment(parent: Parent, client: Client) {
  await parent.unregister();
  client.close();
}

function changeOwner(owner: ReturnType<Inventory["historyOwner"]>, scenario: string) {
  if (scenario === "connection") {
    owner.connectionFingerprint = "f".repeat(64);
  } else if (scenario === "lifecycle") {
    owner.lifecycleRevision = "replacement";
  } else if (scenario === "session") {
    owner.sessionId = "replacement";
  }
  return owner;
}

function interceptMutation(
  f: Inventory,
  intercept: (
    mutation: Parameters<Inventory["store"]["mutate"]>[1],
    commit: () => Promise<boolean>,
  ) => Promise<boolean>,
) {
  const mutate = f.store.mutate.bind(f.store);
  vi.spyOn(f.store, "mutate").mockImplementation((identity, mutation, guard, authority) =>
    intercept(mutation, () => mutate(identity, mutation, guard, authority)),
  );
}

function setOldestTurn(
  client: Client,
  id: string,
  status: "completed" | "interrupted" | "inProgress" = "completed",
) {
  client.setThreadTurns("child-thread", {
    data: [{ id, status, items: [], itemsView: "notLoaded" }],
    nextCursor: "more",
  });
}

function prependHistory(history: History, prior: History) {
  assert(history.thread.turns && prior.thread.turns);
  history.thread.turns.unshift(...prior.thread.turns);
  return history;
}

async function startAssignment(
  observeTurn = true,
  source?: ReturnType<typeof createNativeModelSourceFixture>,
) {
  const f = await fixture();
  const client = createClient();
  const parent = await f.register(client, f.historyOwner(), source);
  await parent.ready;
  parent.bindTurn("parent-turn");
  await f.spawn(client, observeTurn);
  return { f, client, parent };
}

async function detachedAssignment(observeTurn = true) {
  const { f, client, parent } = await startAssignment(observeTurn);
  await closeAssignment(parent, client);
  return f;
}

function workerRoster(f: Inventory, client: Client, owner = f.historyOwner()) {
  return codexNativeSubagentMonitorRuntime
    .readNativeSubagents({
      client: client.client,
      agentId: f.identity.agentId,
      sessionKey: f.identity.sessionKey,
      sessionId: f.identity.sessionId,
      lifecycleRevision: owner.lifecycleRevision,
      storePath: resolveStorePath(undefined, { agentId: f.identity.agentId }),
      parentThreadId: owner.parentThreadId,
      historyOwner: owner,
      assertCurrent: vi.fn(),
    })
    ?.children.map((child) => [child.id, child.status]);
}

function holdHistory(
  client: Client,
  { fallback, first }: { fallback?: History; first?: History } = {},
) {
  let served = false;
  const entered = createDeferred<void>();
  const history = createDeferred<History>();
  client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
    if (first && !served) {
      if (includeTurns === false) {
        return { thread: { ...first.thread, turns: [] } };
      }
      served = true;
      return first;
    }
    if (fallback && includeTurns !== false) {
      return fallback;
    }
    entered.resolve();
    return history.promise;
  });
  return { entered: entered.promise, history };
}

async function pauseRecovery(f: Inventory, first?: History, client = createClient()) {
  const { entered, history } = holdHistory(client, { first });
  const parent = await f.register(client);
  await Promise.race([
    entered,
    parent.ready.then(() => {
      throw new Error("Recovery completed without reading pending history");
    }),
  ]);
  return { client, parent, history };
}

function completeChild(
  client: Client,
  text: string,
  turnId = "child-turn",
  threadId = "child-thread",
) {
  return client.completeTurn({
    threadId,
    turnId,
    status: "completed",
    items: [agentMessage("final", text, "final_answer")],
  });
}

function observeWait(
  client: Client,
  id: string,
  state: { status: string; message: string | null },
) {
  return client.item(
    collabItem("wait", ["child-thread"], {
      id,
      agentsStates: { "child-thread": state },
    }),
  );
}

async function consumeAssignment(
  f: Inventory,
  assignment: Parameters<Inventory["record"]>[0],
  store = f.store,
) {
  const applied = await store.mutate(
    f.identity,
    { kind: "consume-native-subagent-assignment", owner: assignment.owner, assignment },
    () => {},
  );
  expect(applied).toBe(true);
}

function captureSource(
  client: Client,
  threadId = "child-thread",
  parentThreadId = "parent-thread",
  turnId = threadId === "grandchild" ? "grandchild-turn" : "child-turn",
) {
  return codexNativeSubagentMonitorRuntime.captureModelSource({
    client: client.client,
    threadId,
    turnId,
    parentThreadId,
    parentTurnId: parentThreadId === "child-thread" ? "child-turn" : "parent-turn",
    rootTurnId: "parent-turn",
  });
}

function prepareInput(client: Client, threadId: string, turnId: string, target: string) {
  return codexNativeSubagentMonitorRuntime.prepareModelInput({
    client: client.client,
    threadId,
    turnId,
    itemId: target === "/root" ? "native-root" : "followup",
    target,
    readQualification: () => undefined,
    assertCurrent: () => {},
  });
}

async function startNestedAssignment() {
  const { f, client, parent } = await startAssignment(
    true,
    createNativeModelSourceFixture(["model-a"]),
  );
  await notifyChildStarted(client, "child-thread", "grandchild", "/root/child/grandchild");
  await client.spawn("grandchild", "child-turn", "v2", "child-thread");
  await client.startTurn("grandchild-turn", { threadId: "grandchild" });
  const capture = await captureSource(client, "grandchild", "child-thread");
  assert(capture);
  capture.release();
  return { f, client, parent };
}

async function recordedPair({
  path = false,
  distinct = false,
  unresolved = false,
  unavailable = false,
  sibling = false,
} = {}) {
  const f = await fixture();
  const { recorded } = initialAndRecorded(f);
  const message = path ? "The build passed." : recorded.recordedCompletion.result;
  const result = distinct ? "Other" : message;
  const later = {
    ...recorded,
    recordedCompletion: { ...recorded.recordedCompletion, result: message },
  };
  const earlier = {
    ...recorded,
    nativeTurnId: "first-turn",
    runId: "codex-thread:child-thread:turn:first-turn",
    recordedCompletion: unresolved ? undefined : { ...recorded.recordedCompletion, result },
  };
  await f.record(later);
  await f.record(earlier);
  const client = createClient();
  if (sibling) {
    await f.record({
      runId: "codex-thread:sibling",
      childThreadId: "sibling",
      nativeParentThreadId: "parent-thread",
      owner: f.historyOwner(),
    });
    client.setThreadRead("sibling", new Error("Sibling history offline"));
  }
  client.setThreadRead(
    "child-thread",
    unavailable ? new Error("History not ready") : emptyHistory(),
  );
  const parent = await f.register(client);
  const full = prependHistory(
    finalHistory(later.nativeTurnId, message, path ? { agentPath: "/root/worker" } : undefined),
    finalHistory(earlier.nativeTurnId, result),
  );
  onTestFinished(() => closeAssignment(parent, client));
  await parent.ready;
  parent.bindTurn("parent-turn");
  return { f, client, parent, earlier, later, message, full };
}

describe("native pending assignment inventory through registered monitor admission", () => {
  it("acknowledges a grandchild's native completion without root delivery or restart replay", async () => {
    const { f, client, parent } = await startNestedAssignment();
    await completeChild(client, "Nested result", "grandchild-turn", "grandchild");
    await completeInForeground(client);
    await parent.unregister();
    expect(await f.assignments()).toEqual([]);
    client.close();
    const recovered = await f.settle(createClient());
    expect(recovered.listPendingChildren()).toEqual([]);
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it.each(["available", "unavailable", "revoked"] as const)(
    "settles a restored grandchild only with native lineage and current custody (%s)",
    async (scenario) => {
      const { f, client, parent } = await startNestedAssignment();
      await completeInForeground(client);
      await closeAssignment(parent, client);
      const saved = await f.assignments();
      expect(saved).toMatchObject([{ childThreadId: "grandchild" }]);
      const recoveredClient = createClient();
      recoveredClient.setThreadRead(
        "grandchild",
        finalHistory("grandchild-turn", "Nested result", {
          childThreadId: "grandchild",
          parentThreadId: "child-thread",
        }),
      );
      const metadata = threadRead({ childThreadId: "child-thread", directParentField: false });
      const { entered, history: release } = holdHistory(recoveredClient);
      if (scenario !== "revoked") {
        recoveredClient.setThreadReadFactory("child-thread", () => {
          if (scenario === "unavailable") {
            throw new Error("Native middle thread is temporarily unavailable");
          }
          return metadata;
        });
      }
      const recovered = await f.register(recoveredClient);
      if (scenario === "revoked") {
        await entered;
        recovered.closeGateway();
        release.resolve(metadata);
      }
      await recovered.ready;
      await recovered.unregister();
      expect(await f.assignments()).toEqual(scenario === "available" ? [] : saved);
      if (scenario !== "available") {
        recoveredClient.setThreadRead("child-thread", metadata);
        await f.settle(recoveredClient);
        expect(await f.assignments()).toEqual([]);
      }
      recoveredClient.close();
      const restarted = await f.settle(createClient());
      expect(restarted.listPendingChildren()).toEqual([]);
      expect(f.deliver).not.toHaveBeenCalled();
    },
  );

  it("retains a verified legacy assignment when full history times out during restore", async () => {
    const f = await detachedAssignment();
    const client = createClient();
    const history = finalHistory("child-turn", "Recovered from legacy history");
    let attempts = 0;
    client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
      if (!includeTurns) {
        return { thread: { ...history.thread, turns: [] } };
      }
      if (++attempts === 1) {
        throw new Error("Full history timed out");
      }
      return history;
    });
    const parent = await f.register(client);
    try {
      await parent.ready;
      expect(attempts).toBe(1);
      expect(parent.listPendingChildren()).toHaveLength(1);
      expect(f.deliver).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(attempts).toBe(2);
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([completion]) => completion.result)).toEqual([
        "Recovered from legacy history",
      ]);
      expect(await f.assignments()).toEqual([]);
    } finally {
      await closeAssignment(parent, client);
    }
  });

  it("restores healthy siblings while one child's second page is unavailable", async () => {
    const f = await fixture();
    const client = createClient();
    const assignments = ["first-child", "second-child"].map((childThreadId) => ({
      runId: `codex-thread:${childThreadId}`,
      childThreadId,
      nativeTurnId: `${childThreadId}-turn`,
      nativeParentThreadId: "parent-thread",
      owner: f.historyOwner(),
    }));
    for (const assignment of assignments) {
      await f.record(assignment);
      const { thread } = finalHistory(
        assignment.nativeTurnId,
        `Recovered ${assignment.childThreadId}`,
        { childThreadId: assignment.childThreadId },
      );
      client.setThreadRead(assignment.childThreadId, {
        thread: { ...thread, historyMode: "paginated", turns: [] },
      });
      client.setThreadTurns(assignment.childThreadId, {
        data: [{ id: assignment.nativeTurnId, status: "completed", items: [] }],
      });
    }
    const original = client.request.getMockImplementation();
    assert(original);
    const observed: string[] = [];
    let available = false;
    client.request.mockImplementation(async (method, params, options) => {
      if (method !== "thread/items/list") {
        return original(method, params, options);
      }
      const { threadId, turnId, cursor } = params as {
        threadId: string;
        turnId: string;
        cursor?: string;
      };
      if (threadId === "first-child" && !cursor) {
        return {
          data: [{ turnId, item: agentMessage("note", "partial", "commentary") }],
          nextCursor: "tail",
        };
      }
      observed.push(threadId);
      if (threadId === "first-child" && !available) {
        throw new Error("second page unavailable");
      }
      return {
        data: [{ turnId, item: agentMessage("message", `Recovered ${threadId}`, "final_answer") }],
      };
    });
    const parent = await f.register(client);
    try {
      await parent.ready;
      expect(observed).toEqual(["first-child", "second-child"]);
      expect(await f.assignments()).toHaveLength(2);
      expect(f.deliver).not.toHaveBeenCalled();
      available = true;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(observed).toEqual(["first-child", "second-child", "first-child"]);
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([completion]) => completion.result).toSorted()).toEqual([
        "Recovered first-child",
        "Recovered second-child",
      ]);
      expect(await f.assignments()).toEqual([]);
    } finally {
      await closeAssignment(parent, client);
    }
  });

  it.each([
    "unverified",
    "verified active",
    "verified ended",
    "other",
    "fork",
    "empty",
    "summary",
    "unloaded",
    "interrupted",
    "different parent",
  ] as const)(
    "anchors a live initial completion during a history outage (%s)",
    async (scenario) => {
      const f = await fixture({ sqlite: true });
      const { first } = initialAndRecorded(f);
      expect(await f.record(first)).toBe(true);
      const client = createClient();
      const metadata = emptyHistory(
        scenario === "different parent" ? "another-parent" : "parent-thread",
      );
      if (scenario === "fork") {
        metadata.thread.forkedFromId = "source-thread";
      }
      client.setThreadReadFactory(first.childThreadId, ({ includeTurns }) => {
        if (includeTurns && scenario !== "empty") {
          throw new Error("history unavailable");
        }
        return metadata;
      });
      const verified = scenario.startsWith("verified") || scenario === "empty";
      const turnId = scenario === "other" ? "later-turn" : "child-turn";
      const message = "Original result";
      const full = finalHistory("child-turn", message);
      if (scenario === "verified active" || scenario === "empty" || scenario === "fork") {
        setOldestTurn(client, "child-turn", "inProgress");
      }
      if (scenario === "interrupted") {
        setOldestTurn(client, "child-turn", "interrupted");
      }
      const parent = await f.register(client);
      try {
        await parent.ready;
        if (
          scenario === "verified ended" ||
          scenario === "summary" ||
          scenario === "unloaded" ||
          scenario === "different parent"
        ) {
          const itemsView =
            scenario === "summary" ? "summary" : scenario === "unloaded" ? "notLoaded" : "full";
          const text = itemsView === "full" ? message : "Display text";
          const items =
            itemsView === "notLoaded" ? [] : [agentMessage("message-1", text, "final_answer")];
          client.setThreadTurns(first.childThreadId, {
            data: [{ id: turnId, status: "completed", itemsView, items }],
            nextCursor: null,
          });
        }
        await client.startTurn(turnId);
        await completeChild(client, scenario === "other" ? "Unrelated result" : message, turnId);
        if (!verified) {
          expect(f.deliver).not.toHaveBeenCalled();
          expect(await f.assignments()).toEqual([first]);
          if (scenario === "different parent") {
            expect(
              client.request.mock.calls.some(([method]) => method === "thread/turns/list"),
            ).toBe(false);
            await parent.unregister();
            client.setThreadRead(first.childThreadId, full);
            await f.settle(client);
          } else {
            const later = finalHistory("later-turn", "Unrelated result");
            client.setThreadRead(first.childThreadId, prependHistory(later, full));
            await vi.advanceTimersByTimeAsync(2_000);
          }
        }
        await parent.unregister();
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ childSessionKey: first.runId, result: message }),
        );
        expect(await f.assignments()).toEqual([]);
      } finally {
        await closeAssignment(parent, client);
      }
    },
  );

  it("checks again if a worker completes between the oldest page and registration", async () => {
    const f = await fixture({ sqlite: true });
    const { first } = initialAndRecorded(f);
    expect(await f.record(first)).toBe(true);
    const client = createClient();
    let metadata = false;
    client.setThreadReadFactory(first.childThreadId, ({ includeTurns }) => {
      if (includeTurns) {
        throw new Error("history unavailable");
      }
      metadata = true;
      return emptyHistory();
    });
    setOldestTurn(client, "child-turn", "inProgress");
    const read = f.store.readNativeSubagentAssignments!.bind(f.store);
    const release = createDeferred<void>();
    let suspended = false;
    vi.spyOn(f.store, "readNativeSubagentAssignments").mockImplementation(async (...args) => {
      const rows = await read(...args);
      if (metadata && !suspended) {
        suspended = true;
        await release.promise;
      }
      return rows;
    });
    const parent = await f.register(client);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(suspended).toBe(true);
      const items = [agentMessage("message-1", "Verified result", "final_answer")];
      client.setThreadTurns(first.childThreadId, {
        data: [{ id: "child-turn", status: "completed", itemsView: "full", items }],
        nextCursor: null,
      });
      await completeChild(client, "Live signal", "child-turn");
      release.resolve();
      await parent.ready;
      await parent.unregister();
      expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ childSessionKey: first.runId, result: "Verified result" }),
      );
      expect(await f.assignments()).toEqual([]);
    } finally {
      release.resolve();
      await closeAssignment(parent, client);
    }
  });

  it.each([
    "first",
    "followup",
    "later start",
    "later completion",
    "empty history",
    "missing successor",
    "missing predecessor",
    "active predecessor",
  ])("recovers a rotated assignment after history becomes available (%s)", async (scenario) => {
    const partialHistory = [
      "missing successor",
      "missing predecessor",
      "active predecessor",
    ].includes(scenario);
    const followup = scenario === "followup" || partialHistory;
    const { f, client: firstClient, parent: first } = await startAssignment(followup);
    if (followup) {
      await completeInForeground(firstClient);
      await submitFollowup(firstClient);
    }
    await first.unregister();
    first.closeCaller();
    firstClient.close();
    const owner = f.historyOwner("rotated-parent");
    await f.rotate(owner.parentThreadId);
    expect(await f.submissions(owner)).toEqual([]);
    const saved = await f.assignments(owner);
    const client = createClient();
    const turnId = followup ? "followup-turn" : "child-turn";
    const history = finalHistory(turnId, "Original result");
    if (followup) {
      prependHistory(history, threadRead({ turnId: "child-turn", result: "Native result" }));
    }
    const later = finalHistory("later-turn", "Unrelated result");
    const available = prependHistory(later, history);
    let complete = false;
    let partial = false;
    client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
      if (partial && !complete) {
        if (scenario === "missing predecessor" || scenario === "active predecessor") {
          const target = finalHistory(turnId, "Original result");
          return scenario === "missing predecessor"
            ? target
            : prependHistory(target, threadRead({ turnId: "child-turn", status: "inProgress" }));
        }
        return {
          thread: { ...history.thread, turns: followup ? history.thread.turns?.slice(0, 1) : [] },
        };
      }
      if (!includeTurns) {
        return { thread: { ...history.thread, turns: [] } };
      }
      if (!complete) {
        throw new Error("history not ready");
      }
      return available;
    });
    const recovered = await f.register(client, owner);
    try {
      await recovered.ready;
      if (scenario === "empty history" || partialHistory) {
        partial = true;
        await vi.advanceTimersByTimeAsync(2_000);
        if (!followup) {
          await completeChild(client, "Unrelated result", "later-turn");
        }
      }
      if (scenario === "later start") {
        await client.startTurn("later-turn");
      }
      if (scenario === "later completion") {
        await completeChild(client, "Unrelated result", "later-turn");
      }
      expect(await f.assignments(owner)).toEqual(saved);
      expect(f.deliver).not.toHaveBeenCalled();
      complete = true;
      await vi.advanceTimersByTimeAsync(partial ? 5_000 : 2_000);
      await recovered.unregister();
      expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          childSessionKey: followup
            ? "codex-thread:child-thread:turn:followup-turn"
            : "codex-thread:child-thread",
          result: "Original result",
        }),
      );
      expect(await f.assignments(owner)).toEqual([]);
      expect(await f.submissions(owner)).toEqual([]);
    } finally {
      await closeAssignment(recovered, client);
    }
  });

  it("retries just the unresolved assignment while restoring siblings immediately", async () => {
    const f = await fixture();
    const client = createClient();
    let attempts = 0;
    const unavailable = vi.fn(({ includeTurns }: { includeTurns?: boolean }) => {
      if (!includeTurns && ++attempts < 3) {
        throw new Error("temporarily unavailable");
      }
      const history = finalHistory("first-turn", "first", { childThreadId: "first" });
      return includeTurns ? history : { thread: { ...history.thread, turns: [] } };
    });
    const available = vi.fn(() =>
      finalHistory("second-turn", "second", { childThreadId: "second" }),
    );
    for (const childThreadId of ["first", "second"]) {
      await f.record({
        runId: `codex-thread:${childThreadId}`,
        childThreadId,
        nativeParentThreadId: "parent-thread",
        owner: f.historyOwner(),
      });
    }
    client.setThreadReadFactory("first", unavailable);
    client.setThreadReadFactory("second", available);
    const recovered = await f.register(client);
    try {
      await recovered.ready;
      expect(recovered.listPendingChildren()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(unavailable.mock.calls.map(([q]) => q.includeTurns)).toEqual([false, false]);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(unavailable.mock.calls.map(([q]) => q.includeTurns)).toEqual([false, false]);
      await vi.advanceTimersByTimeAsync(1);
      expect(recovered.listPendingChildren()).toHaveLength(2);
      expect(unavailable.mock.calls.map(([q]) => q.includeTurns)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      expect(available).toHaveBeenCalledOnce();
      await recovered.unregister();
      expect(f.deliver.mock.calls.map(([input]) => input.result).toSorted()).toEqual([
        "first",
        "second",
      ]);
      expect(await f.assignments()).toEqual([]);
    } finally {
      await closeAssignment(recovered, client);
    }
  });

  it.each(["reopen", "unregister", "refresh", "drain"])(
    "waits for admission without spending a history retry (%s)",
    async (action) => {
      const f = await detachedAssignment(false);
      const client = createClient();
      const modes: (boolean | undefined)[] = [];
      const read = ({ includeTurns }: { includeTurns?: boolean }) => {
        modes.push(includeTurns);
        throw new Error("history not ready");
      };
      client.setThreadReadFactory("child-thread", read);
      const gate = createDeferred<void>();
      const initial = createDeferred<void>();
      const wait = vi.fn((_signal?: AbortSignal) => gate.promise);
      if (action === "refresh") {
        wait.mockReturnValueOnce(initial.promise);
      }
      let closed = true;
      const source = createNativeSubagentCompletionCustodyFixture(() => (closed ? wait : true));
      const capture = vi
        .spyOn(defaultNativeSubagentMonitorRuntime, "captureAgentHarnessCompletionCustody")
        .mockResolvedValueOnce(source.root);
      const parent = await f.register(client).finally(() => capture.mockRestore());
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(modes).toEqual([false]);
      expect(wait).toHaveBeenCalledOnce();
      const [signal] = wait.mock.calls[0]!;
      expect(signal?.aborted).toBe(false);
      if (action === "unregister") {
        await parent.unregister();
        expect(signal?.aborted).toBe(true);
      }
      if (action === "refresh") {
        const peer = await parent.registerAgain();
        onTestFinished(() => peer.unregister());
        await peer.ready;
        expect(signal?.aborted).toBe(true);
        expect(wait).toHaveBeenCalledTimes(2);
        initial.reject(new Error("superseded admission"));
        await vi.advanceTimersByTimeAsync(0);
        expect(modes).toEqual([false]);
        expect(wait.mock.calls[1]?.[0]?.aborted).toBe(false);
        await peer.unregister();
      }
      closed = false;
      if (action === "drain") {
        gate.reject(new Error("Gateway draining"));
      } else {
        gate.resolve();
      }
      await vi.advanceTimersByTimeAsync(0);
      if (action === "reopen" || action === "refresh") {
        expect(modes).toEqual([false, false]);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(modes).toEqual([false, false, false]);
      } else {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(modes).toEqual([false]);
      }
      await parent.unregister();
      expect(source.live()).toEqual([]);
      expect(f.deliver).not.toHaveBeenCalled();
    },
  );

  it.each(["unregistered", "retired", "closed", "binding rotated", "custody revoked"])(
    "stops pending history polls when %s",
    async (reason) => {
      const f = await detachedAssignment(false);
      const client = createClient();
      const modes: (boolean | undefined)[] = [];
      const request = ({ includeTurns }: { includeTurns?: boolean }) => {
        modes.push(includeTurns);
        throw new Error("history not ready");
      };
      client.setThreadReadFactory("child-thread", request);
      const recovered = await f.register(client);
      try {
        await recovered.ready;
        expect(modes).toEqual([false]);
        if (reason === "closed") {
          client.close();
        } else if (reason === "retired") {
          await codexNativeSubagentMonitorRuntime.retireParent(client.client, "parent-thread");
        } else if (reason === "binding rotated") {
          await f.rotate("new-parent");
        } else if (reason === "custody revoked") {
          recovered.closeGateway();
        } else {
          await recovered.unregister();
        }
        await vi.advanceTimersByTimeAsync(7_000);
        expect(modes).toEqual([false]);
        expect(f.deliver).not.toHaveBeenCalled();
      } finally {
        await closeAssignment(recovered, client);
      }
    },
  );

  it("discards a history retry that resolves after the parent retires", async () => {
    const f = await detachedAssignment(false);
    const client = createClient();
    client.setThreadReadFactory("child-thread", () => {
      throw new Error("history not ready");
    });
    const recovered = await f.register(client);
    await recovered.ready;
    const { entered, history } = holdHistory(client);
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      await entered;
      await codexNativeSubagentMonitorRuntime.retireParent(client.client, "parent-thread");
      history.resolve(finalHistory("child-turn", "retired"));
      await vi.advanceTimersByTimeAsync(5_000);
      await recovered.unregister();
      expect(f.deliver).not.toHaveBeenCalled();
      expect(await f.assignments()).toHaveLength(1);
    } finally {
      history.resolve(finalHistory("child-turn", "retired"));
      await closeAssignment(recovered, client);
    }
  });

  it("settles restoration writes before reading the next assignment or reporting readiness", async () => {
    const f = await fixture();
    const assignments = ["first-child", "second-child"].map((childThreadId) => ({
      runId: `codex-thread:${childThreadId}`,
      childThreadId,
      nativeTurnId: `${childThreadId}-turn`,
      nativeParentThreadId: "parent-thread",
      owner: f.historyOwner(),
    }));
    for (const assignment of assignments) {
      await f.record(assignment);
    }
    const entered = createDeferred<void>();
    const releaseWrite = createDeferred<void>();
    let writing = false;
    interceptMutation(f, async (mutation, commit) => {
      if (mutation.kind !== "record-native-subagent-assignment") {
        return await commit();
      }
      writing = true;
      entered.resolve();
      try {
        await releaseWrite.promise;
        return await commit();
      } finally {
        writing = false;
      }
    });
    const readAssignments = f.store.readNativeSubagentAssignments!.bind(f.store);
    const conflictingRead = vi.fn();
    vi.spyOn(f.store, "readNativeSubagentAssignments").mockImplementation(async (...args) => {
      if (writing) {
        conflictingRead();
        throw new Error("Plugin state authority is unavailable");
      }
      return await readAssignments(...args);
    });
    const client = createClient();
    for (const assignment of assignments) {
      client.setThreadRead(
        assignment.childThreadId,
        finalHistory(assignment.nativeTurnId, `Recovered ${assignment.childThreadId}`, {
          childThreadId: assignment.childThreadId,
        }),
      );
    }
    const parent = await f.register(client);
    let ready = false;
    void parent.ready.then(() => {
      ready = true;
    });
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(ready).toBe(false);
      expect(conflictingRead).not.toHaveBeenCalled();
      releaseWrite.resolve();
      await parent.ready;
      expect(conflictingRead).not.toHaveBeenCalled();
      expect(parent.listPendingChildren()).toHaveLength(2);
      expect(await f.assignments()).toMatchObject(assignments);
    } finally {
      releaseWrite.resolve();
      await closeAssignment(parent, client);
    }
  });

  it.each(["committed", "rejected", "failed", "source-revoked", "binding-retired"] as const)(
    "withholds native inference authority until its exact assignment is acknowledged (%s)",
    async (outcome) => {
      const source = createNativeModelSourceFixture(["model-a"]);
      const { f, client, parent } = await startAssignment(false, source);
      const entered = createDeferred<void>();
      const releaseWrite = createDeferred<void>();
      interceptMutation(f, async (mutation, commit) => {
        if (
          mutation.kind === "record-native-subagent-assignment" &&
          mutation.assignment.nativeTurnId === "child-turn"
        ) {
          entered.resolve();
          await releaseWrite.promise;
          if (outcome === "failed") {
            throw new Error("Synthetic binding write failure");
          }
          if (outcome === "rejected") {
            return false;
          }
        }
        return await commit();
      });
      const granted = vi.fn();
      const capture = captureSource(client);
      void capture.then(granted, () => {});
      await Promise.race([
        entered.promise,
        capture.then(() => {
          throw new Error("Source grant settled without exact assignment persistence");
        }),
      ]);
      await Promise.resolve();
      expect(granted).not.toHaveBeenCalled();
      if (outcome === "source-revoked") {
        source.release();
      }
      if (outcome === "binding-retired") {
        await f.store.retireSessionGeneration(f.identity);
      }
      releaseWrite.resolve();
      if (outcome === "committed") {
        const value = await capture;
        assert(value);
        value.assertCurrent();
        expect(await f.assignments()).toMatchObject([{ nativeTurnId: "child-turn" }]);
        value.release();
      } else {
        await expect(capture).rejects.toBeInstanceOf(Error);
      }
      await closeAssignment(parent, client);
    },
  );

  it.each([
    { rotate: false, observeTurn: true, followup: false },
    { rotate: true, observeTurn: false, followup: false },
    { rotate: true, observeTurn: true, followup: true },
    { rotate: true, observeTurn: false, followup: false, delayed: true },
    { rotate: true, observeTurn: true, followup: true, delayed: true },
    { rotate: true, observeTurn: false, followup: false, delayed: true, delayedHeader: true },
    { rotate: true, observeTurn: true, followup: true, delayed: true, delayedHeader: true },
  ])(
    "recovers durable work after monitor loss ($rotate rotation, $observeTurn turn observed, $followup followup, $delayed delayed, $delayedHeader late turn page)",
    async ({ rotate, observeTurn, followup, delayed, delayedHeader }) => {
      const { f, client: firstClient, parent: first } = await startAssignment(observeTurn);
      if (followup) {
        await completeInForeground(firstClient);
        await submitFollowup(firstClient);
      }
      await first.unregister();
      first.closeCaller();
      if (!followup) {
        expect(await f.submissions()).toEqual([]);
      }
      expect(f.deliver).not.toHaveBeenCalled();
      firstClient.close();
      const owner = f.historyOwner(rotate ? "rotated-parent" : "parent-thread");
      if (rotate) {
        await f.rotate(owner.parentThreadId);
      }
      expect(await f.submissions(owner)).toEqual([]);
      const turnId = followup ? "followup-turn" : "child-turn";
      const result = followup ? "Recovered follow-up" : "Recovered initial result";
      const history = finalHistory(turnId, result);
      if (followup) {
        prependHistory(history, threadRead({ turnId: "child-turn", result: "Native result" }));
      }
      const client = createClient();
      let available = false;
      if (delayed) {
        assert(history.thread.turns);
        client.setThreadRead("child-thread", {
          thread: { ...history.thread, historyMode: "paginated", turns: [] },
        });
        client.setThreadTurns("child-thread", {
          data: history.thread.turns
            .toReversed()
            .map(({ id }) => ({ id, status: "completed", items: [] })),
        });
        const original = client.request.getMockImplementation();
        assert(original);
        client.request.mockImplementation(async (method, params, options) => {
          if (delayedHeader && !available && method === "thread/turns/list") {
            throw new Error("turn page unavailable");
          }
          if (method !== "thread/items/list") {
            return original(method, params, options);
          }
          if (!(params as { cursor?: string }).cursor) {
            return {
              data: [{ turnId, item: agentMessage("part", "partial", "commentary") }],
              nextCursor: "tail",
            };
          }
          if (!available) {
            throw new Error("missing tail");
          }
          return { data: [{ turnId, item: agentMessage("message", result, "final_answer") }] };
        });
      } else {
        client.setThreadRead("child-thread", history);
      }
      const recovered = await f.register(client, owner);
      await recovered.ready;
      if (delayed) {
        const saved = await f.assignments(owner);
        await client.startTurn("later-turn");
        if (delayedHeader) {
          expect(recovered.listPendingChildren()).toEqual([]);
          expect(await f.assignments(owner)).toEqual(saved);
        } else {
          expect(await f.assignments(owner)).toMatchObject([{ nativeTurnId: turnId }]);
        }
        available = true;
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(f.deliver).not.toHaveBeenCalled();
      await recovered.unregister();
      expect(f.deliver).toHaveBeenCalledOnce();
      const delivered = f.deliver.mock.calls[0]?.[0];
      expect(delivered).toMatchObject({
        childSessionKey: followup
          ? "codex-thread:child-thread:turn:followup-turn"
          : "codex-thread:child-thread",
        result,
      });
      if (followup) {
        recovered.closeCaller();
      }
      expect(await f.assignments(owner)).toEqual([]);
      expect(await f.submissions(owner)).toEqual([]);
      client.close();
      await f.settle(createClient(), owner);
      expect(f.deliver).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "does not infer fork provenance from the current parent history (observed turn: %s)",
    async (observeTurn) => {
      const f = await detachedAssignment(observeTurn);
      const client = createClient();
      const history = prependHistory(
        finalHistory("child-turn", "Actual child result"),
        finalHistory("copied-parent-turn", "Parent final copied before rollback"),
      );
      history.thread.forkedFromId = "parent-thread";
      client.setThreadRead("child-thread", history);
      const parentHistory = threadRead({ childThreadId: "parent-thread" });
      parentHistory.thread.turns = [];
      client.setThreadRead("parent-thread", parentHistory);
      const parent = await f.register(client);
      await parent.ready;
      parent.bindTurn("parent-turn");
      await client.item(
        collabItem("wait", ["child-thread"], { id: "delayed", status: "inProgress" }),
        "parent-turn",
        "parent-thread",
        "started",
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await parent.unregister();
      if (observeTurn) {
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ result: "Actual child result" }),
        );
        expect(await f.assignments()).toEqual([]);
      } else {
        expect(f.deliver).not.toHaveBeenCalled();
        expect(await f.assignments()).toMatchObject([{ childThreadId: "child-thread" }]);
      }
    },
  );

  it.each(["missing-lineage", "wrong-lineage", "connection", "lifecycle", "session"])(
    "does not adopt pending native work under %s history ownership",
    async (scenario) => {
      const f = await detachedAssignment();
      const owner = changeOwner(f.historyOwner(), scenario);
      const client = createClient();
      const history = threadRead({
        turnId: "child-turn",
        parentThreadId: scenario === "wrong-lineage" ? "foreign-parent" : "parent-thread",
        result: "Must not deliver",
      });
      if (scenario === "missing-lineage") {
        delete history.thread.parentThreadId;
        history.thread.source = "unknown";
      }
      client.setThreadRead("child-thread", history);
      await f.settle(client, owner);
      expect(f.deliver).not.toHaveBeenCalled();
      expect(await f.assignments()).toHaveLength(1);
    },
  );

  it.each(["binding", "gateway"] as const)(
    "revalidates %s authority after an awaited history read",
    async (authority) => {
      const f = await detachedAssignment();
      const { parent: recovered, history } = await pauseRecovery(f);
      if (authority === "binding") {
        await f.store.retireSessionGeneration(f.identity);
      } else {
        recovered.closeGateway();
      }
      history.resolve(threadRead({ turnId: "child-turn", result: "Revoked result" }));
      await recovered.ready;
      await recovered.unregister();
      expect(f.deliver).not.toHaveBeenCalled();
    },
  );

  it.each(["current", "session", "lifecycle", "connection", "lineage", "revoked"] as const)(
    "admits a fresh follow-up after native parent rotation only with current matching custody (%s)",
    async (scenario) => {
      const { f, client, parent: first } = await startAssignment();
      onTestFinished(async () => {
        await codexNativeSubagentMonitorRuntime.retireParent(client.client, "parent-thread");
        await codexNativeSubagentMonitorRuntime.retireParent(client.client, "rotated-parent");
        client.close();
      });
      f.deliver.mockImplementation(async ({ completionCustody }) => {
        assert(completionCustody?.isCurrent());
        return { delivered: false, path: "direct" };
      });
      const history = threadRead({
        turnId: "child-turn",
        result: "A result",
        agentPath: "/root/worker",
        threadStatus: "notLoaded",
      });
      history.thread.modelProvider = "provider-b";
      await notifyChildStarted(client, "parent-thread", "child-thread", "/root/worker");
      await client.finishTurn("child-turn", agentMessage("a-final", "A result"));
      await first.unregister();
      expect(f.deliver).toHaveBeenCalledOnce();
      await f.rotate("rotated-parent");
      const owner = changeOwner(f.historyOwner("rotated-parent"), scenario);
      client.setThreadRead("child-thread", history);
      const source = createNativeModelSourceFixture(["model-b"]);
      const replacement = await f.register(client, owner, source, {
        assertCurrent: source.assertCurrent,
        hasProvider: (provider) => provider === "provider-b",
      });
      await replacement.ready;
      replacement.bindTurn("rotated-turn");
      const { entered, history: read } = holdHistory(client, { fallback: history });
      const input = prepareInput(client, "rotated-parent", "rotated-turn", "child-thread");
      if (scenario === "session" || scenario === "lifecycle" || scenario === "connection") {
        await expect(input).rejects.toThrow("outside the sender's admitted tree");
        await closeAssignment(replacement, client);
        return;
      }
      await entered;
      if (scenario === "revoked") {
        replacement.closeGateway();
      }
      const metadata = structuredClone(history);
      if (scenario === "lineage") {
        metadata.thread.parentThreadId = "foreign-parent";
      }
      read.resolve(metadata);
      if (scenario !== "current") {
        await expect(input).rejects.toThrow();
        await closeAssignment(replacement, client);
        return;
      }
      await input;
      await client.item(
        collabItem("sendInput", ["child-thread"], {
          id: "followup",
          senderThreadId: "rotated-parent",
        }),
        "rotated-turn",
        "rotated-parent",
      );
      await client.sendInputOutput({
        parentThreadId: "rotated-parent",
        turnId: "rotated-turn",
        callId: "followup",
        submissionId: "followup-turn",
      });
      await client.startTurn("followup-turn");
      const nativeRoot = threadRead({ childThreadId: "parent-thread", threadStatus: "notLoaded" });
      nativeRoot.thread.parentThreadId = null;
      nativeRoot.thread.source = "cli";
      nativeRoot.thread.modelProvider = "provider-a";
      client.setThreadRead("parent-thread", nativeRoot);
      await expect(prepareInput(client, "child-thread", "followup-turn", "/root")).rejects.toThrow(
        "does not admit this model",
      );
      await client.item(
        collabItem("wait", ["child-thread"], {
          id: "wait-a",
          senderThreadId: "rotated-parent",
          agentsStates: { "child-thread": { status: "completed", message: "A result" } },
        }),
        "rotated-turn",
        "rotated-parent",
      );
      await completeChild(client, "B result", "followup-turn");
      await replacement.unregister();
      expect(f.deliver).toHaveBeenCalledOnce();
      expect(await f.assignments(owner)).toMatchObject([
        {
          runId: "codex-thread:child-thread:turn:followup-turn",
          nativeParentThreadId: "parent-thread",
        },
      ]);
      client.close();
    },
  );

  it("resolves a follow-up by canonical task name after the parent registers again", async () => {
    const f = await fixture();
    const client = createClient();
    onTestFinished(async () => {
      await codexNativeSubagentMonitorRuntime.retireParent(client.client, "parent-thread");
      client.close();
    });
    const first = await f.register(client);
    await first.ready;
    first.bindTurn("parent-turn");
    await f.spawn(client);
    await notifyChildStarted(client, "parent-thread", "child-thread", "/root/worker");
    await completeInForeground(client);
    await first.unregister();
    const history = threadRead({
      turnId: "child-turn",
      result: "Native result",
      agentPath: "/root/worker",
      threadStatus: "notLoaded",
    });
    history.thread.modelProvider = "provider-b";
    client.setThreadRead("child-thread", history);
    const source = createNativeModelSourceFixture(["model-b"]);
    const next = await f.register(client, f.historyOwner(), source, {
      assertCurrent: source.assertCurrent,
      hasProvider: (provider) => provider === "provider-b",
    });
    await next.ready;
    next.bindTurn("next-turn");
    const followup = (target: string) =>
      codexNativeSubagentMonitorRuntime.prepareModelInput({
        client: client.client,
        threadId: "parent-thread",
        turnId: "next-turn",
        itemId: `followup-${target}`,
        target,
        readQualification: () => undefined,
        assertCurrent: () => {},
      });
    await expect(followup("worker")).resolves.toBeUndefined();
    await expect(followup("/root/worker")).resolves.toBeUndefined();
    await expect(followup("Plato")).rejects.toThrow(
      "Codex native target is not currently identified. Pass the exact agent ID as the target; agent IDs for this thread: child-thread",
    );
    await next.unregister();
  });

  it.each(["followup", "empty", "blocked"] as const)(
    "retires terminal give-up without restoring the completion (%s)",
    async (assignment) => {
      const { f, client, parent } = await startAssignment();
      if (assignment === "followup") {
        await completeInForeground(client);
        await submitFollowup(client);
        await client.startTurn("followup-turn");
      }
      const turnId = assignment === "followup" ? "followup-turn" : "child-turn";
      if (assignment !== "empty") {
        await completeChild(client, "Pending result", turnId);
      }
      client.setLoadedThreads([]);
      await client.closeAgent({ method: "item/started" });
      await client.closeAgent({ method: "item/completed" });
      f.deliver.mockResolvedValue({
        delivered: false,
        path: "direct",
        error: "Delivery unavailable",
        ...(assignment === "blocked" ? { recoveryBlocked: true as const } : {}),
      });
      await parent.unregister();
      await vi.advanceTimersByTimeAsync(530_000);
      const attempts = f.deliver.mock.calls.length;
      expect(attempts).toBe({ empty: 0, blocked: 1, followup: 7 }[assignment]);
      await f.settle(client);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(f.deliver).toHaveBeenCalledTimes(attempts);
      expect(await f.assignments()).toEqual([]);
      expect(await f.submissions()).toEqual([]);
      const notes = await readVisibleSessionTranscriptMessageEntries(f.identity);
      expect(notes).toHaveLength(assignment === "empty" ? 0 : 1);
      if (assignment !== "empty") {
        expect(notes[0]?.message).toMatchObject({
          role: "custom",
          customType: "openclaw.system-note",
          display: true,
          content:
            "OpenClaw couldn’t deliver a background task’s result and has stopped retrying. Check the helper’s chat in Codex. Not sure which one? Ask an admin to check the Gateway logs at the time of this notice.",
        });
      }
      parent.closeCaller();
      client.close();
      f.deliver.mockClear();
      f.deliver.mockImplementation(async ({ completionCustody }) => {
        assert(completionCustody?.isCurrent());
        return { delivered: true, path: "direct" };
      });
      const recoveredClient = createClient();
      const history = finalHistory(turnId, "Pending result");
      if (assignment === "followup") {
        prependHistory(history, threadRead({ turnId: "child-turn", result: "Native result" }));
      }
      recoveredClient.setThreadRead("child-thread", history);
      await f.settle(recoveredClient);
      expect(f.deliver).not.toHaveBeenCalled();
      recoveredClient.close();
      expect(await readVisibleSessionTranscriptMessageEntries(f.identity)).toHaveLength(
        assignment === "empty" ? 0 : 1,
      );
    },
  );

  it.each([
    ["interrupted", "immediate"],
    ["interrupted", "intermediate"],
    ["completed", "immediate"],
    ["interrupted", "partial"],
    ["interrupted", "stale active"],
    ["interrupted", "metadata"],
    ["interrupted", "owner"],
    ["completed", "owner"],
    ["completed", "overlap"],
    ["interrupted", "missing first"],
    ["completed", "missing first"],
  ] as const)(
    "checks whether a saved turn was %s before following its new ID during backoff (%s)",
    async (status, scenario) => {
      const f = await fixture();
      const initial = {
        runId: "codex-thread:child-thread",
        childThreadId: "child-thread",
        nativeTurnId: "child-turn",
        nativeParentThreadId: "parent-thread",
        owner: f.historyOwner(),
      };
      await f.record(initial);
      const client = createClient();
      client.setThreadReadFactory("child-thread", () => {
        throw new Error("history unavailable");
      });
      const sibling = createDeferred<History>();
      const entered = createDeferred<void>();
      const blocked = scenario === "overlap";
      if (blocked) {
        await f.record({ ...initial, runId: "codex-thread:sibling", childThreadId: "sibling" });
        client.setThreadReadFactory("sibling", () => {
          entered.resolve();
          return sibling.promise;
        });
      }
      const recovered = await f.register(client);
      try {
        await (blocked ? entered.promise : recovered.ready);
        const surviving = {
          ...initial,
          nativeTurnId: scenario === "intermediate" ? "middle-turn" : "resumed-turn",
        };
        await f.record(surviving);
        const incomplete = ["metadata", "partial", "stale active", "missing first"].includes(
          scenario,
        );
        if (incomplete) {
          let reads = 0;
          client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
            reads++;
            if (scenario === "missing first") {
              return finalHistory("resumed-turn", "Resumed result");
            }
            if (scenario === "stale active") {
              return threadRead({
                turnId: initial.nativeTurnId,
                status: "inProgress",
                threadStatus: "active",
              });
            }
            const earlier = threadRead({ turnId: initial.nativeTurnId, status });
            if (scenario === "partial") {
              return earlier;
            }
            if (includeTurns) {
              throw new Error("history unavailable");
            }
            return { thread: { ...earlier.thread, turns: [] } };
          });
          await vi.advanceTimersByTimeAsync(2_000);
          expect(reads).toBeGreaterThan(0);
          expect(f.deliver).not.toHaveBeenCalled();
          if (scenario === "missing first") {
            expect(workerRoster(f, client)).toEqual([]);
          }
          expect(await f.assignments()).toEqual([surviving]);
        }
        client.setThreadReadFactory("child-thread", () =>
          prependHistory(
            finalHistory("resumed-turn", "Resumed result"),
            scenario === "intermediate"
              ? prependHistory(
                  threadRead({ turnId: "middle-turn", status: "interrupted" }),
                  threadRead({ turnId: initial.nativeTurnId, status }),
                )
              : threadRead({ turnId: initial.nativeTurnId, status }),
          ),
        );
        const peer = scenario === "owner" || blocked ? await f.register(client) : undefined;
        try {
          if (blocked) {
            await vi.advanceTimersByTimeAsync(0);
            sibling.resolve(
              finalHistory("child-turn", "Sibling result", { childThreadId: "sibling" }),
            );
          }
          await Promise.all([peer?.ready, recovered.ready]);
          await vi.advanceTimersByTimeAsync(incomplete ? 5_000 : 2_000);
        } finally {
          await peer?.unregister();
        }
        await recovered.unregister();
        if (status === "interrupted") {
          expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              childSessionKey: initial.runId,
              result: "Resumed result",
            }),
          );
          expect(await f.assignments()).toEqual([]);
        } else {
          expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(
            blocked ? ["Sibling result"] : [],
          );
          expect(await f.assignments()).toEqual([surviving]);
        }
      } finally {
        sibling.resolve(finalHistory("child-turn", "Sibling result", { childThreadId: "sibling" }));
        await closeAssignment(recovered, client);
      }
    },
  );

  it("does not invent an initial assignment when a wait starts during follow-up recovery", async () => {
    const { f, client, parent } = await startAssignment();
    await completeInForeground(client);
    await submitFollowup(client);
    await closeAssignment(parent, client);
    parent.closeCaller();
    const [pending] = (await f.assignments()) ?? [];
    assert(pending?.submission);
    const next = createClient();
    next.setThreadRead("child-thread", new Error("history not ready"));
    const recovered = await f.register(next);
    try {
      await recovered.ready;
      recovered.bindTurn("parent-turn");
      await next.item(
        collabItem("wait", ["child-thread"], { id: "start", status: "inProgress" }),
        "parent-turn",
        "parent-thread",
        "started",
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(await f.assignments()).toEqual([pending]);
      next.setThreadRead(
        "child-thread",
        prependHistory(
          finalHistory("followup-turn", "Second result"),
          finalHistory("child-turn", "Native result"),
        ),
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await recovered.unregister();
      expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(["Second result"]);
      expect(await f.assignments()).toEqual([]);
      expect(await f.submissions()).toEqual([]);
    } finally {
      await closeAssignment(recovered, next);
    }
  });

  it.each([
    ["unavailable", "completed", null],
    ["unavailable", "shutdown", null],
    ["metadata", "completed", null],
    ["metadata", "shutdown", null],
    ["metadata", "completed", "Other"],
    ["metadata", "completed", "Recovered"],
  ] as const)(
    "checks a saved answer after %s with a %s wait (%s)",
    async (read, status, message) => {
      const f = await detachedAssignment();
      const client = createClient();
      client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
        if (includeTurns || read === "unavailable") {
          throw new Error("history not ready");
        }
        return emptyHistory();
      });
      const parent = await f.register(client);
      try {
        await parent.ready;
        parent.bindTurn("parent-turn");
        await observeWait(client, "early", { status, message });
        client.setThreadRead("child-thread", finalHistory("child-turn", "Recovered"));
        await vi.advanceTimersByTimeAsync(2_000);
        await parent.unregister();
        expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(
          message === "Recovered" ? [] : ["Recovered"],
        );
        expect(await f.assignments()).toEqual([]);
      } finally {
        await closeAssignment(parent, client);
      }
    },
  );

  it.each(["child-turn", "other-turn"])(
    "settles a wait only for the restored turn refreshed as active (%s)",
    async (turnId) => {
      const f = await detachedAssignment();
      const client = createClient();
      client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
        if (includeTurns) {
          throw new Error("Turn list offline");
        }
        return emptyHistory();
      });
      const first = await f.register(client);
      onTestFinished(() => closeAssignment(first, client));
      await first.ready;
      expect(first.listPendingChildren()).toHaveLength(1);
      client.setThreadRead(
        "child-thread",
        threadRead({ turnId, status: "inProgress", threadStatus: "active" }),
      );
      await first.unregister();
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      expect
        .soft(workerRoster(f, client))
        .toEqual(turnId === "child-turn" ? [["child-thread", "running"]] : []);
      parent.bindTurn("parent-turn");
      await observeWait(client, "active", { status: "completed", message: "Recovered" });
      client.close();
      await parent.unregister();
      const matching = turnId === "child-turn";
      expect.soft(await f.assignments()).toHaveLength(matching ? 0 : 1);
      const restart = createClient();
      restart.setThreadRead("child-thread", finalHistory("child-turn", "Recovered"));
      await f.settle(restart);
      expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(
        matching ? [] : ["Recovered"],
      );
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each([
    { firstDelivery: "wait", message: "Native result" },
    { firstDelivery: "wait", message: "Different result" },
    { firstDelivery: "announcement", message: "Native result" },
    { firstDelivery: "announcement", message: "Different result" },
  ])(
    "matches a wait for a separately restored successor after $firstDelivery ($message)",
    async ({ firstDelivery, message }) => {
      const f = await detachedAssignment();
      const client = createClient();
      client.setThreadRead(
        "child-thread",
        threadRead({ turnId: "child-turn", status: "inProgress", threadStatus: "active" }),
      );
      const first = await f.register(client);
      onTestFinished(() => closeAssignment(first, client));
      await first.ready;
      first.bindTurn("parent-turn");
      const announced = firstDelivery === "announcement";
      if (announced) {
        await completeChild(client, "Native result");
      } else {
        await completeInForeground(client);
      }
      await submitFollowup(client);
      await client.startTurn("followup-turn");
      await first.unregister();
      const firstResults = announced ? ["Native result"] : [];
      expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(firstResults);
      expect(await f.assignments()).toMatchObject([{ nativeTurnId: "followup-turn" }]);
      client.setThreadRead(
        "child-thread",
        prependHistory(
          threadRead({ turnId: "followup-turn", status: "inProgress", threadStatus: "active" }),
          finalHistory("child-turn", "Native result"),
        ),
      );
      const next = await f.register(client);
      onTestFinished(() => closeAssignment(next, client));
      await next.ready;
      next.bindTurn("next-parent-turn");
      await completeChild(client, message, "followup-turn");
      await client.item(
        collabItem("wait", ["child-thread"], {
          id: "again",
          agentsStates: { "child-thread": { status: "completed", message } },
        }),
        "next-parent-turn",
      );
      await next.unregister();
      const expected =
        message === "Native result"
          ? [["codex-thread:child-thread:turn:followup-turn", message]]
          : [];
      expect(
        f.deliver.mock.calls
          .slice(firstResults.length)
          .map(([input]) => [input.childSessionKey, input.result]),
      ).toEqual(expected);
      expect(await f.assignments()).toEqual([]);
      expect(await f.submissions()).toEqual([]);
      await f.settle(createClient());
      expect(f.deliver).toHaveBeenCalledTimes(firstResults.length + expected.length);
    },
  );

  it("settles a wait for a restored turn verified active before the client closes", async () => {
    const f = await detachedAssignment();
    const client = createClient();
    client.setThreadRead(
      "child-thread",
      threadRead({ turnId: "child-turn", status: "inProgress", threadStatus: "active" }),
    );
    const parent = await f.register(client);
    try {
      await parent.ready;
      parent.bindTurn("parent-turn");
      await observeWait(client, "active", { status: "completed", message: "Recovered" });
      client.close();
      await parent.unregister();
      expect(await f.assignments()).toEqual([]);
      expect(f.deliver).not.toHaveBeenCalled();
    } finally {
      await closeAssignment(parent, client);
    }
  });

  it.each([
    { status: "completed", message: "Native result", start: "before" },
    { status: "completed", message: "Native result", start: "after" },
    { status: "completed", message: "Native result", start: "missing" },
    { status: "completed", message: "Native result", start: "model" },
    { status: "shutdown", message: null, start: "before" },
    { status: "shutdown", message: null, start: "after" },
    { status: "shutdown", message: null, start: "missing" },
    { status: "shutdown", message: null, start: "model" },
  ])(
    "settles a live $status wait if the client closes before the turn ends (start: $start)",
    async ({ start, ...state }) => {
      const source = start === "model" ? createNativeModelSourceFixture(["model-a"]) : undefined;
      const { f, client, parent } = await startAssignment(start === "before", source);
      if (source) {
        const capture = await captureSource(client);
        assert(capture);
        capture.release();
        expect(await f.assignments()).toMatchObject([{ nativeTurnId: "child-turn" }]);
      }
      await observeWait(client, "wait", state);
      if (start === "after") {
        await client.startTurn("child-turn");
      }
      client.close();
      await parent.unregister();
      const afterClose = await f.assignments();
      const restart = createClient();
      restart.setThreadRead("child-thread", finalHistory("child-turn", "Native result"));
      await f.settle(restart);
      expect(f.deliver).not.toHaveBeenCalled();
      expect(afterClose).toEqual([]);
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each([
    { turnId: "child-turn", paginated: false },
    { turnId: "other-turn", paginated: false },
    { turnId: "child-turn", paginated: true },
    { turnId: "other-turn", paginated: true },
  ])(
    "retires only a matching peer binding after a delayed start ($turnId, paginated=$paginated)",
    async ({ turnId, paginated }) => {
      const { f, client, parent } = await startAssignment(false);
      const peerClient = createClient();
      const serve = (target: Client, history: History) => {
        if (!paginated) {
          target.setThreadRead("child-thread", history);
          return;
        }
        const { thread } = history;
        assert(thread.turns);
        target.setThreadRead("child-thread", {
          thread: { ...thread, historyMode: "paginated", turns: [] },
        });
        target.setThreadTurns("child-thread", {
          data: thread.turns.map(({ id, status }) => {
            assert(status);
            return { id, status, items: [] };
          }),
        });
      };
      serve(peerClient, threadRead({ turnId, status: "inProgress", threadStatus: "active" }));
      const peer = await f.register(peerClient);
      onTestFinished(() => closeAssignment(peer, peerClient));
      await peer.ready;
      const bound = await f.assignments();
      expect(bound).toMatchObject([{ nativeTurnId: turnId }]);
      const requests = (target: Client) => target.request.mock.calls.map(([method]) => method);
      if (paginated) {
        expect(requests(peerClient)).toContain("thread/turns/list");
        expect(requests(peerClient)).not.toContain("thread/items/list");
      }
      await observeWait(client, "wait", { status: "completed", message: "Native result" });
      await client.startTurn("child-turn");
      client.close();
      await parent.unregister();
      peerClient.close();
      await peer.unregister();
      const matches = turnId === "child-turn";
      expect.soft(await f.assignments()).toEqual(matches ? [] : bound);
      const restart = createClient();
      serve(restart, finalHistory(turnId, matches ? "Native result" : "Other result"));
      if (paginated) {
        const original = restart.request.getMockImplementation();
        assert(original);
        restart.request.mockImplementation(async (method, params, options) => {
          if (method !== "thread/items/list") {
            return original(method, params, options);
          }
          expect(params).toMatchObject({ threadId: "child-thread", turnId });
          return {
            data: [{ turnId, item: agentMessage("message-1", "Other result", "final_answer") }],
          };
        });
      }
      await f.settle(restart);
      if (paginated) {
        expect(requests(restart).filter((method) => method === "thread/items/list")).toHaveLength(
          matches ? 0 : 1,
        );
        if (matches) {
          expect(requests(restart)).not.toContain("thread/turns/list");
        }
        for (const target of [peerClient, restart]) {
          expect(
            target.request.mock.calls.filter(
              ([method, params]) =>
                method === "thread/read" && (params as { includeTurns?: boolean })?.includeTurns,
            ),
          ).toHaveLength(0);
        }
      }
      expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(
        matches ? [] : ["Other result"],
      );
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each(["first", "second"])(
    "checks a %s result against the sole saved assignment during backoff",
    async (message) => {
      const f = await detachedAssignment(false);
      const [first] = (await f.assignments()) ?? [];
      assert(first && !first.nativeTurnId);
      const second = { ...first, runId: first.runId + ":turn:later", nativeTurnId: "later" };
      const client = createClient();
      client.setThreadRead("child-thread", new Error("history not ready"));
      const parent = await f.register(client);
      try {
        await parent.ready;
        parent.bindTurn("parent-turn");
        await observeWait(client, "early", { status: "completed", message });
        await f.record(second);
        client.setThreadRead(
          "child-thread",
          prependHistory(finalHistory("later", "second"), finalHistory("earlier", "first")),
        );
        await vi.advanceTimersByTimeAsync(2_000);
        await parent.unregister();
        expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(
          message === "first" ? ["second"] : ["first", "second"],
        );
        expect(await f.assignments()).toEqual([]);
      } finally {
        await closeAssignment(parent, client);
      }
    },
  );

  it.each([
    "detached",
    "early wait",
    "late wait",
    "second registration wait",
    "other client wait",
    "follow-up",
    "saved predecessor",
    "retired wait",
    "retry wait",
    "retry initial",
    "shorter read",
    "live initial",
    "resumed",
    "resumed follow-up",
    "unbound",
    "unbound follow-up",
    "unbound partial",
    "unbound partial reverse",
  ])("reconciles version 1 rows rewritten out of order (%s)", async (mode) => {
    const f = await fixture();
    const unbound = mode.startsWith("unbound");
    const resumed = mode.startsWith("resumed");
    const first = {
      runId: unbound ? "codex-thread:child-thread" : "codex-thread:child-thread:turn:first-turn",
      childThreadId: "child-thread",
      nativeTurnId: unbound ? undefined : "first-turn",
      nativeParentThreadId: "parent-thread",
      owner: f.historyOwner(),
    };
    const second = {
      ...first,
      runId: "codex-thread:child-thread:turn:second-turn",
      nativeTurnId: "second-turn",
      ...(mode === "saved predecessor"
        ? {
            submission: {
              parentTurnId: "parent-turn",
              callId: "send-input",
              childThreadId: first.childThreadId,
              submissionId: "second-turn",
              predecessorRunId: first.runId,
              predecessorNativeTurnId: "first-turn",
            },
          }
        : {}),
    };
    const third = {
      ...second,
      runId: "codex-thread:child-thread:turn:third-turn",
      nativeTurnId: "third-turn",
    };
    const shorter = mode === "shorter read";
    const partial = mode.startsWith("unbound partial");
    const rows = shorter
      ? [third, second, first]
      : mode.endsWith("reverse")
        ? [first, second]
        : [second, first];
    const key = bindingStoreKey(f.identity);
    const row = f.state.lookup(key);
    assert(row?.state === "active");
    f.state.register(key, {
      ...row,
      nativeSubagentAssignments: { version: 1, assignments: rows },
    });
    expect((await f.assignments())?.map((entry) => entry.runId)).toEqual(
      rows.map((entry) => entry.runId),
    );
    const full = prependHistory(
      finalHistory("second-turn", "Same"),
      resumed
        ? prependHistory(
            finalHistory("continued", "Same"),
            threadRead({ turnId: "first-turn", status: "interrupted" }),
          )
        : finalHistory("first-turn", "Same"),
    );
    const { client, parent, history } = await pauseRecovery(
      f,
      shorter ? prependHistory(finalHistory("third-turn", "Same"), full) : undefined,
    );
    const wait = () => observeWait(client, "wait", { status: "completed", message: "Same" });
    try {
      const retry = mode.startsWith("retry ");
      if (retry) {
        history.reject(new Error("first history unavailable"));
        await parent.ready;
      }
      parent.bindTurn("parent-turn");
      if (retry || mode === "early wait" || mode === "retired wait" || mode === "live initial") {
        await wait();
        if (mode !== "early wait") {
          const consumed = mode.endsWith("wait") ? first : second;
          await consumeAssignment(f, consumed);
          expect(await f.assignments()).toEqual([consumed === first ? second : first]);
        }
      }
      if (partial) {
        history.resolve(finalHistory("second-turn", "Same"));
        await parent.ready;
        expect(parent.listPendingChildren()).toHaveLength(0);
        expect(await f.assignments()).toEqual(rows);
        client.setThreadRead("child-thread", full);
        await vi.advanceTimersByTimeAsync(2_000);
      } else if (retry) {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(f.deliver).not.toHaveBeenCalled();
        client.setThreadRead("child-thread", full);
        await vi.advanceTimersByTimeAsync(5_000);
      } else {
        history.resolve(full);
        await parent.ready;
      }
      if (mode === "late wait") {
        await wait();
      }
      if (mode === "second registration wait" || mode === "other client wait") {
        const peer = await pauseRecovery(
          f,
          undefined,
          mode === "other client wait" ? createClient() : client,
        );
        try {
          await wait();
          peer.history.resolve(full);
          await peer.parent.ready;
        } finally {
          peer.history.resolve(full);
          await peer.parent.unregister();
          if (peer.client !== client) {
            peer.client.close();
          }
        }
      }
      if (mode.endsWith("follow-up")) {
        await submitFollowup(client);
        expect(await f.submissions()).toMatchObject([
          {
            predecessorRunId: second.runId,
            predecessorNativeTurnId: "second-turn",
          },
        ]);
        return;
      }
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual(
        mode.endsWith("initial")
          ? []
          : mode.endsWith("wait")
            ? [second.runId]
            : partial
              ? [first.runId, second.runId]
              : rows.toReversed().map((entry) => entry.runId),
      );
      expect(await f.assignments()).toEqual([]);
    } finally {
      history.resolve(full);
      await closeAssignment(parent, client);
    }
  });

  const sameWait = { status: "completed", message: "Same" };
  const olderWait = { status: "completed", message: "Old" };
  const normalizedWait = { status: "completed", message: " Same\n" };
  it.each([
    ...[
      "latest only",
      "imported first",
      "imported last",
      "imported distinct",
      "partial",
      "duplicate",
      "duplicate reversed",
      "shorter",
      "interrupted",
    ].map((scenario) => ({ scenario, waits: [sameWait], retired: false, needsOrder: true })),
    ...[
      { scenario: "identical wait", waits: [sameWait], needsOrder: true },
      { scenario: "no wait", waits: [], needsOrder: false },
      {
        scenario: "null shutdown",
        waits: [{ status: "shutdown", message: null }],
        needsOrder: false,
      },
      {
        scenario: "null completed",
        waits: [{ status: "completed", message: null }],
        needsOrder: false,
      },
      { scenario: "different wait", waits: [olderWait], needsOrder: false },
      { scenario: "different wait after metadata", waits: [olderWait], needsOrder: false },
      { scenario: "matching wait last", waits: [olderWait, normalizedWait], needsOrder: true },
      { scenario: "matching wait first", waits: [normalizedWait, olderWait], needsOrder: true },
    ].map(({ scenario, waits, needsOrder }) => ({ scenario, waits, needsOrder, retired: true })),
  ])("resolves the correct assignment during $scenario recovery", async (test) => {
    const { scenario, waits, retired, needsOrder } = test;
    const f = await fixture();
    const { first: initial, recorded } = initialAndRecorded(f);
    const named = (nativeTurnId: string) => ({
      ...initial,
      runId: initial.runId + ":turn:" + nativeTurnId,
      nativeTurnId,
    });
    const imported = scenario.startsWith("imported");
    const distinct = scenario === "imported distinct";
    const earlierResult = distinct ? "Old" : "Same";
    const first = imported
      ? {
          ...initial,
          recordedCompletion: { ...recorded.recordedCompletion, result: earlierResult },
        }
      : named("first");
    const next = named("next");
    const incomplete = retired || scenario === "partial" || scenario === "latest only";
    const rows = incomplete || imported ? [next, first] : [initial, first, next];
    if (scenario === "duplicate reversed" || scenario === "imported first") {
      rows.reverse();
    }
    for (const row of rows) {
      await f.record(row);
    }
    expect(await f.assignments()).toEqual(rows);
    const client = createClient();
    client.setThreadRead(initial.childThreadId, new Error("history unavailable"));
    const parent = await f.register(client);
    try {
      await parent.ready;
      parent.bindTurn("parent-turn");
      for (const [index, wait] of waits.entries()) {
        await observeWait(client, `early-${index}`, wait);
      }
      const latest = finalHistory("next", "Same");
      if (retired) {
        await consumeAssignment(f, first, f.newBindingStore());
        expect(await f.assignments()).toEqual([next]);
      }
      if (incomplete) {
        const afterMetadata = scenario === "different wait after metadata";
        if (afterMetadata) {
          client.setThreadRead(initial.childThreadId, emptyHistory());
          await vi.advanceTimersByTimeAsync(2_000);
          expect(await f.assignments()).toEqual([next]);
          expect(f.deliver).not.toHaveBeenCalled();
        }
        if (scenario === "partial") {
          client.setThreadRead(initial.childThreadId, latest);
        } else {
          client.setThreadReadFactory(initial.childThreadId, ({ includeTurns }) => {
            if (includeTurns) {
              throw new Error("full history unavailable");
            }
            return { thread: { ...latest.thread, status: { type: "systemError" }, turns: [] } };
          });
          client.setThreadTurns(initial.childThreadId, {
            data: [
              {
                id: "next",
                status: "completed",
                items: [agentMessage("same", "Same", "final_answer")],
              },
            ],
          });
        }
        await vi.advanceTimersByTimeAsync(afterMetadata ? 5_000 : 2_000);
        if (!needsOrder) {
          await parent.unregister();
          expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([
            next.runId,
          ]);
          expect(await f.assignments()).toEqual([]);
          const restart = createClient();
          onTestFinished(() => restart.close());
          restart.setThreadRead(initial.childThreadId, latest);
          await f.settle(restart);
          expect(f.deliver).toHaveBeenCalledOnce();
          return;
        }
        expect(await f.assignments()).toEqual(retired ? [next] : rows);
        expect(parent.listPendingChildren()).toHaveLength(0);
        expect(f.deliver).not.toHaveBeenCalled();
      }
      const interrupted = scenario === "interrupted";
      const full = prependHistory(
        latest,
        interrupted
          ? threadRead({ turnId: "first", status: "interrupted" })
          : finalHistory("first", earlierResult),
      );
      if (scenario === "shorter") {
        let reads = 0;
        client.setThreadReadFactory(initial.childThreadId, ({ includeTurns }) => {
          if (!includeTurns) {
            return { thread: { ...full.thread, turns: [] } };
          }
          if (++reads === 2) {
            throw new Error("second history unavailable");
          }
          return full;
        });
      } else {
        client.setThreadRead(initial.childThreadId, full);
      }
      await vi.advanceTimersByTimeAsync(
        incomplete ? 5_000 : scenario === "shorter" ? 4_000 : 2_000,
      );
      await parent.unregister();
      const expected = interrupted ? [] : [distinct ? first.runId : next.runId];
      expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual(expected);
      expect(await f.assignments()).toEqual(
        incomplete || imported ? [] : rows.filter((row) => interrupted || row !== next),
      );
      const restart = createClient();
      restart.setThreadRead(initial.childThreadId, full);
      await f.settle(restart);
      expect(f.deliver).toHaveBeenCalledTimes(expected.length);
      restart.close();
    } finally {
      await closeAssignment(parent, client);
    }
  });

  it.each(["missing predecessor row", "disjoint reads", "retired during read"])(
    "keeps an early wait until a single history orders its candidates (%s)",
    async (scenario) => {
      const f = await fixture();
      const saved = (nativeTurnId: string) => ({
        runId: "codex-thread:child-thread:turn:" + nativeTurnId,
        childThreadId: "child-thread",
        nativeParentThreadId: "parent-thread",
        owner: f.historyOwner(),
        nativeTurnId,
      });
      const a = saved("a");
      const b = saved("b");
      const c = saved("c");
      const d = saved("d");
      const disjoint = scenario === "disjoint reads";
      const retired = scenario === "retired during read";
      const rows = disjoint
        ? [c, d, a, b]
        : retired
          ? [c, a]
          : [
              {
                ...c,
                submission: {
                  parentTurnId: "parent-turn",
                  callId: "send-input",
                  childThreadId: c.childThreadId,
                  submissionId: c.nativeTurnId,
                  predecessorRunId: b.runId,
                  predecessorNativeTurnId: b.nativeTurnId,
                },
              },
              a,
            ];
      for (const row of rows) {
        await f.record(row);
      }
      expect(await f.assignments()).toEqual(rows);
      const history = (...ids: string[]) =>
        ids
          .map((id) => finalHistory(id, "Same"))
          .reduce((prior, next) => prependHistory(next, prior));
      const client = createClient();
      const hold = retired ? holdHistory(client) : undefined;
      if (!hold) {
        client.setThreadRead(a.childThreadId, new Error("history unavailable"));
      }
      const parent = await f.register(client);
      try {
        await (hold?.entered ?? parent.ready);
        parent.bindTurn("parent-turn");
        await client.item(
          collabItem("wait", [a.childThreadId], {
            id: "early",
            agentsStates: { [a.childThreadId]: { status: "completed", message: "Same" } },
          }),
        );
        if (hold) {
          await consumeAssignment(f, a, f.newBindingStore());
          hold.history.resolve(history("c"));
          await parent.ready;
        }
        client.setThreadRead(
          a.childThreadId,
          disjoint ? history("c", "d") : retired ? history("c") : history("b", "c"),
        );
        await vi.advanceTimersByTimeAsync(2_000);
        if (disjoint) {
          client.setThreadRead(a.childThreadId, history("a", "b"));
          await vi.advanceTimersByTimeAsync(5_000);
          client.setThreadRead(a.childThreadId, history("c", "d"));
          await vi.advanceTimersByTimeAsync(10_000);
        }
        expect(f.deliver).not.toHaveBeenCalled();
        expect(await f.assignments()).toEqual(retired ? [c] : rows);
        const full = disjoint ? history("a", "b", "c", "d") : history("a", "b", "c");
        client.setThreadRead(a.childThreadId, full);
        await vi.advanceTimersByTimeAsync(disjoint ? 15_000 : 5_000);
        await parent.unregister();
        const expected = disjoint ? [b.runId, c.runId, d.runId] : [c.runId];
        expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual(expected);
        expect(await f.assignments()).toEqual([]);
        const next = createClient();
        next.setThreadRead(a.childThreadId, full);
        await f.settle(next);
        expect(f.deliver).toHaveBeenCalledTimes(expected.length);
        next.close();
      } finally {
        hold?.history.resolve(history("c"));
        await closeAssignment(parent, client);
      }
    },
  );

  it.each(["receipt", "inventory"])(
    "follows an interrupted submission with the same parent when %s reads first",
    async (firstReader) => {
      const { f, client, parent } = await startAssignment();
      await completeInForeground(client);
      await submitFollowup(client);
      await closeAssignment(parent, client);
      parent.closeCaller();
      const [saved] = (await f.assignments()) ?? [];
      assert(saved?.submission);
      expect(await f.submissions()).toEqual([saved.submission]);

      const next = createClient();
      const header = threadRead({
        turnId: "resumed-turn",
        status: "inProgress",
        threadStatus: "active",
      });
      next.setThreadRead("child-thread", {
        thread: { ...header.thread, historyMode: "paginated", turns: [] },
      });
      const original = next.request.getMockImplementation();
      assert(original);
      const blocked = createDeferred<void>();
      const release = createDeferred<void>();
      const calls: string[] = [];
      let offline = false;
      let reads = 0;
      next.request.mockImplementation(async (method, params, options) => {
        if (method !== "thread/turns/list") {
          return original(method, params, options);
        }
        if (offline) {
          throw new Error("History offline");
        }
        const cursor = (params as { cursor?: string }).cursor;
        if (!cursor) {
          return {
            data: [
              { id: "resumed-turn", status: "inProgress", items: [] },
              { id: "followup-turn", status: "interrupted", items: [] },
            ],
            nextCursor: ++reads === 1 ? "receipt" : "inventory",
          };
        }
        if (cursor !== firstReader) {
          blocked.resolve();
          await release.promise;
        }
        calls.push(cursor);
        return { data: [{ id: "child-turn", status: "completed", items: [] }] };
      });
      const promoted = createDeferred<void>();
      const recovered = await f.register(next, undefined, undefined, undefined, {
        retainParentThread: (id) => () => {
          if (id === "child-thread") {
            promoted.resolve();
          }
        },
      });
      try {
        await blocked.promise;
        await (firstReader === "inventory" ? recovered.ready : promoted.promise);
        expect(calls).toEqual([firstReader]);
        release.resolve();
        await Promise.all([recovered.ready, promoted.promise]);
        expect(workerRoster(f, next)).toEqual([["child-thread", "running"]]);
        expect(calls.slice(0, 2)).toEqual(
          firstReader === "receipt" ? ["receipt", "inventory"] : ["inventory", "receipt"],
        );
        expect(await f.assignments()).toMatchObject([
          { runId: saved.runId, nativeTurnId: "resumed-turn" },
        ]);
        offline = true;
        next.setThreadRead("child-thread", new Error("History offline"));
        await completeChild(next, "Continuation result", "resumed-turn");
        await recovered.unregister();
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ childSessionKey: saved.runId, result: "Continuation result" }),
        );
        expect(await f.assignments()).toEqual([]);
        expect(await f.submissions()).toEqual([]);
      } finally {
        release.resolve();
        await closeAssignment(recovered, next);
      }
      const restarted = createClient();
      try {
        await f.settle(restarted);
        expect(f.deliver).toHaveBeenCalledOnce();
      } finally {
        restarted.close();
      }
    },
  );

  it.each(["legacy", "paginated", "active"])(
    "allows a verified result past an opaque submission after rotation (%s)",
    async (mode) => {
      const { f, client, parent } = await startAssignment(true);
      await completeInForeground(client);
      await submitFollowup(client);
      await parent.unregister();
      parent.closeCaller();
      client.close();
      const [pending] = (await f.assignments()) ?? [];
      assert(pending?.submission);
      const saved = {
        runId: "codex-thread:child-thread:turn:later-turn",
        childThreadId: pending.childThreadId,
        nativeTurnId: "later-turn",
        nativeParentThreadId: pending.nativeParentThreadId,
        owner: pending.owner,
      };
      await f.record(saved);
      const owner = f.historyOwner("rotated-parent");
      await f.rotate(owner.parentThreadId);
      expect(await f.submissions(owner)).toEqual([]);
      const completed = finalHistory("child-turn", "Native result");
      const next = createClient();
      try {
        if (mode === "legacy") {
          next.setThreadRead(
            "child-thread",
            prependHistory(finalHistory("later-turn", "Independent result"), completed),
          );
          await f.settle(next, owner);
        } else {
          const active = mode === "active";
          next.setThreadRead("child-thread", {
            thread: { ...completed.thread, historyMode: "paginated", turns: [] },
          });
          let older = 0;
          let itemReads = 0;
          let offline = false;
          const original = next.request.getMockImplementation();
          assert(original);
          next.request.mockImplementation(async (method, params, options) => {
            if (method === "thread/turns/list") {
              if ((params as { cursor?: string }).cursor) {
                older++;
                throw new Error("older page unavailable");
              }
              if (offline) {
                throw new Error("offline");
              }
              return {
                data: [
                  { id: "later-turn", status: active ? "inProgress" : "completed", items: [] },
                  { id: "child-turn", status: "completed", items: [] },
                ],
                nextCursor: "older",
              };
            }
            if (method === "thread/items/list") {
              itemReads++;
              if (offline) {
                throw new Error("offline");
              }
              expect(params).toMatchObject({ turnId: "later-turn" });
              return {
                data: [
                  {
                    turnId: "later-turn",
                    item: agentMessage("final", "Independent result", "final_answer"),
                  },
                ],
              };
            }
            return original(method, params, options);
          });
          const recovered = await f.register(next, owner);
          try {
            await recovered.ready;
            if (active) {
              expect(workerRoster(f, next, owner)).toEqual([["child-thread", "running"]]);
              expect(f.deliver).not.toHaveBeenCalled();
              offline = true;
              next.setThreadRead("child-thread", new Error("offline"));
              await completeChild(next, "Notification only", "later-turn");
            }
          } finally {
            await recovered.unregister();
          }
          expect(older).toBe(0);
          expect(itemReads).toBe(active ? 0 : 1);
        }
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            childSessionKey: saved.runId,
            result: mode === "active" ? "Notification only" : "Independent result",
          }),
        );
        expect(await f.assignments(owner)).toMatchObject([{ runId: pending.runId }]);
      } finally {
        next.close();
      }
      const returned = createClient();
      try {
        returned.setThreadRead(
          "child-thread",
          prependHistory(finalHistory("followup-turn", "Delayed result"), completed),
        );
        await f.settle(returned, owner);
        expect(f.deliver).toHaveBeenCalledTimes(2);
        expect(f.deliver).toHaveBeenLastCalledWith(
          expect.objectContaining({ childSessionKey: pending.runId, result: "Delayed result" }),
        );
        expect(await f.assignments(owner)).toEqual([]);
      } finally {
        returned.close();
      }
    },
  );

  it.each(["wait", "detached"])(
    "retains a promoted reply until history can retire its interrupted peer (%s)",
    async (delivery) => {
      const f = await fixture();
      const { second, submission, save } = submittedReply(f);
      const interrupted = {
        ...second,
        nativeTurnId: "interrupted-turn",
        runId: "codex-thread:child-thread:turn:interrupted-turn",
      };
      const next = { ...second, submission };
      const rows = delivery === "wait" ? [next, interrupted] : [interrupted, next];
      for (const row of rows) {
        await f.record(row);
      }
      expect(await save()).toBe(true);
      const client = createClient();
      const promotion = createDeferred<History>();
      const prior = prependHistory(
        threadRead({ turnId: interrupted.nativeTurnId, status: "interrupted" }),
        finalHistory(submission.predecessorNativeTurnId, "Original result"),
      );
      const complete = prependHistory(finalHistory(second.nativeTurnId, "Next result"), prior);
      let promoting = true;
      client.setThreadReadFactory("child-thread", () => {
        if (promoting) {
          promoting = false;
          return promotion.promise;
        }
        throw new Error("inventory offline");
      });
      const parent = await f.register(client);
      const held = createDeferred<History>();
      onTestFinished(async () => {
        promotion.resolve(complete);
        held.resolve(complete);
        await closeAssignment(parent, client);
      });
      await parent.ready;
      promotion.resolve(
        prependHistory(
          threadRead({ turnId: second.nativeTurnId, status: "inProgress", threadStatus: "active" }),
          prior,
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(parent.listPendingChildren()).toContainEqual(
        expect.objectContaining({ runId: second.runId }),
      );
      const read = vi.fn(() => held.promise);
      client.setThreadReadFactory("child-thread", read);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(read).toHaveBeenCalled();
      await completeChild(client, "Next result", second.nativeTurnId);
      if (delivery === "wait") {
        parent.bindTurn("parent-turn");
        await observeWait(client, "wait", { status: "completed", message: "Next result" });
      } else {
        assert(
          await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}),
        );
        await parent.unregister();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect((await f.assignments())?.map((row) => row.runId)).toEqual(
        rows.map((row) => row.runId),
      );
      expect(storedReceipts(f)).toEqual([submission]);
      expect(f.deliver).not.toHaveBeenCalled();

      held.resolve(complete);
      await vi.advanceTimersByTimeAsync(0);
      expect(await f.assignments()).toEqual([]);
      expect(storedReceipts(f)).toEqual([]);
      const replies = () => f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result]);
      const expected = delivery === "wait" ? [] : [[second.runId, "Next result"]];
      expect(replies()).toEqual(expected);
      read.mockClear();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read).not.toHaveBeenCalled();
      await closeAssignment(parent, client);
      const restart = createClient();
      onTestFinished(() => restart.close());
      restart.setThreadRead("child-thread", complete);
      await f.settle(restart);
      expect(replies()).toEqual(expected);
    },
  );

  it.each([
    ["missing", "submitted"],
    ["active", "submitted"],
    ["disconnect", "submitted"],
    ["active", "plain"],
    ["unavailable", "plain"],
    ["unavailable", "recorded"],
    ["both unavailable", "recorded"],
    ["still unavailable", "recorded"],
    ["active then partial", "recorded"],
  ] as const)(
    "keeps an interrupted turn's successor across incomplete history (%s, %s)",
    async (state, source) => {
      const f = await fixture();
      const { second, submission, recorded } = submittedReply(f);
      const pending = source === "submitted" ? { ...second, submission } : second;
      const successor = {
        ...second,
        nativeTurnId: "next-turn",
        runId: "codex-thread:child-thread:turn:next-turn",
        ...(source === "recorded"
          ? {
              recordedCompletion: { ...recorded.recordedCompletion, result: "Next result" },
            }
          : {}),
      };
      const missing = state === "missing" || state === "disconnect";
      const disconnected = state === "disconnect";
      const rows = missing ? [successor, pending] : [pending, successor];
      for (const row of rows) {
        await f.record(row);
      }
      const first = finalHistory(submission.predecessorNativeTurnId, "Original result");
      const next = () => finalHistory(successor.nativeTurnId, "Next result");
      const partial = state.endsWith("unavailable")
        ? emptyHistory()
        : prependHistory(
            missing
              ? next()
              : threadRead({
                  turnId: second.nativeTurnId,
                  status: "inProgress",
                  threadStatus: "active",
                }),
            first,
          );
      const complete = prependHistory(
        next(),
        prependHistory(threadRead({ turnId: second.nativeTurnId, status: "interrupted" }), first),
      );
      const { client, parent, history } = await pauseRecovery(f, partial);
      onTestFinished(async () => {
        history.resolve(complete);
        await closeAssignment(parent, client);
      });
      if (missing) {
        parent.bindTurn("parent-turn");
        await observeWait(client, "wait", { status: "completed", message: "Next result" });
        await vi.advanceTimersByTimeAsync(0);
        expect((await f.assignments())?.map((row) => row.runId)).toEqual(
          rows.map((row) => row.runId),
        );
      }
      const unavailable = state === "both unavailable" || state === "still unavailable";
      if (disconnected) {
        client.close();
        await vi.advanceTimersByTimeAsync(0);
        expect((await f.assignments())?.map((row) => row.runId)).toEqual(
          rows.map((row) => row.runId),
        );
      } else if (!unavailable) {
        client.setThreadRead("child-thread", complete);
      }
      history.resolve(
        unavailable ? emptyHistory() : state === "active then partial" ? next() : complete,
      );
      await parent.ready;
      if (unavailable) {
        client.setThreadRead("child-thread", complete);
      }
      if (!missing) {
        assert(
          await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}),
        );
        await parent.unregister();
        await vi.advanceTimersByTimeAsync(0);
        if (unavailable || state === "active then partial") {
          expect(f.deliver).toHaveBeenCalledOnce();
          expect(await f.assignments()).toEqual([pending]);
          if (state === "still unavailable") {
            client.setThreadRead("child-thread", emptyHistory());
            await vi.advanceTimersByTimeAsync(2_000);
            expect(await f.assignments()).toEqual([pending]);
            expect(f.deliver).toHaveBeenCalledOnce();
            client.setThreadRead("child-thread", complete);
          }
        } else {
          expect(f.deliver).not.toHaveBeenCalled();
          expect((await f.assignments())?.map((row) => row.runId)).toEqual(
            rows.map((row) => row.runId),
          );
        }
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await f.assignments())?.map((row) => row.runId)).toEqual(
        disconnected ? rows.map((row) => row.runId) : [],
      );
      await closeAssignment(parent, client);
      const restart = createClient();
      onTestFinished(() => restart.close());
      restart.setThreadRead("child-thread", complete);
      await f.settle(restart);
      expect(await f.assignments()).toEqual([]);
      expect(f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result])).toEqual(
        state === "missing" ? [] : [[successor.runId, "Next result"]],
      );
    },
  );

  it.each([
    "earlier first",
    "recorded first",
    "rotated",
    "completed",
    "intervening",
    "unrelated",
  ] as const)(
    "checks delivery in SQLite after a restart with missing peer history (%s)",
    async (mode) => {
      const f = await fixture({ sqlite: true });
      const { second, recorded } = initialAndRecorded(f);
      const earlier = {
        ...second,
        runId: "codex-thread:child-thread:turn:earlier",
        nativeTurnId: "earlier",
      };
      for (const row of mode === "earlier first" ? [earlier, recorded] : [recorded, earlier]) {
        expect(await f.record(row)).toBe(true);
      }
      const acknowledgements = () => {
        const row = f.state.lookup(bindingStoreKey(f.identity));
        assert(row?.state === "active");
        return row.nativeSubagentAcknowledgements;
      };
      const client = createClient();
      client.setThreadRead("child-thread", emptyHistory());
      const parent = await f.settle(client);
      await vi.advanceTimersByTimeAsync(0);
      parent.closeCaller();
      client.close();
      expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([
        recorded.runId,
      ]);
      expect(await f.assignments()).toEqual([earlier]);
      expect(acknowledgements()).toEqual({ version: 1, assignments: [second] });

      const owner = mode === "rotated" ? f.historyOwner("rotated-parent") : f.historyOwner();
      if (mode === "rotated") {
        expect(await f.rotate(owner.parentThreadId)).toBe(true);
      }
      const fresh = createClient();
      const earlierHistory =
        mode === "completed"
          ? finalHistory(earlier.nativeTurnId, "Earlier")
          : threadRead({ turnId: earlier.nativeTurnId, status: "interrupted" });
      const saved = finalHistory(second.nativeTurnId, recorded.recordedCompletion.result);
      const other = finalHistory("other", "Other");
      fresh.setThreadRead(
        "child-thread",
        mode === "unrelated"
          ? prependHistory(prependHistory(other, earlierHistory), saved)
          : mode === "intervening"
            ? prependHistory(saved, prependHistory(other, earlierHistory))
            : prependHistory(saved, earlierHistory),
      );
      const reopened = await f.register(fresh, owner, undefined, undefined, {
        bindingStore: f.newBindingStore(),
      });
      await reopened.ready;
      await reopened.unregister();
      await vi.advanceTimersByTimeAsync(0);
      reopened.closeCaller();
      fresh.close();
      const extra =
        mode === "completed"
          ? "Earlier"
          : mode === "intervening" || mode === "unrelated"
            ? "Other"
            : undefined;
      expect(f.deliver.mock.calls.map(([input]) => [input.childSessionKey, input.result])).toEqual([
        [recorded.runId, recorded.recordedCompletion.result],
        ...(extra ? [[earlier.runId, extra]] : []),
      ]);
      expect(await f.assignments(owner)).toEqual([]);
      expect(acknowledgements()).toBeUndefined();
    },
  );

  it.each(["absent", "replacement", "unrelated", "intervening"] as const)(
    "rechecks an acknowledged successor against the current turn and binding (%s)",
    async (mode) => {
      const f = await fixture();
      const { second, recorded } = initialAndRecorded(f);
      const original = {
        ...second,
        runId: "codex-thread:child-thread:turn:earlier",
        nativeTurnId: "earlier",
      };
      await f.record(original);
      await f.record(recorded);
      const client = createClient();
      client.setThreadRead("child-thread", emptyHistory());
      let intercepted = false;
      const outcomes = [] as boolean[];
      const replacement = { ...recorded, nativeTurnId: "replacement" };
      interceptMutation(f, async (mutation, commit) => {
        if (mutation.kind !== "consume-native-subagent-assignment" || intercepted) {
          return commit();
        }
        if (
          (mode === "absent" && mutation.assignment.runId === recorded.runId) ||
          (mode === "replacement" &&
            mutation.assignment.runId === original.runId &&
            mutation.supersededBy)
        ) {
          intercepted = true;
          if (mode === "absent") {
            await consumeAssignment(f, recorded, f.newBindingStore());
          } else {
            expect(await f.record(replacement)).toBe(true);
          }
          const applied = await commit();
          outcomes.push(applied);
          return applied;
        }
        return commit();
      });
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
      await parent.unregister();
      await vi.advanceTimersByTimeAsync(0);
      expect(await f.assignments()).toEqual([original]);
      const prior = threadRead({ turnId: original.nativeTurnId, status: "interrupted" });
      const unrelated = mode === "unrelated" || mode === "intervening";
      const later = finalHistory("another-turn", "Another result");
      const history =
        mode === "intervening"
          ? prependHistory(
              later,
              prependHistory(
                threadRead({ turnId: second.nativeTurnId, status: "interrupted" }),
                prior,
              ),
            )
          : mode === "unrelated"
            ? prependHistory(
                later,
                prependHistory(prior, finalHistory(second.nativeTurnId, "Recorded result")),
              )
            : prependHistory(finalHistory(second.nativeTurnId, "Recorded result"), prior);
      client.setThreadRead("child-thread", history);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(outcomes).toEqual(unrelated ? [] : [false]);
      expect(await f.assignments()).toEqual(
        mode === "replacement" ? [original, replacement] : unrelated ? [] : [original],
      );
      expect(f.deliver.mock.calls.map(([e]) => e.result)).toEqual(
        unrelated ? ["Recorded result", "Another result"] : ["Recorded result"],
      );
    },
  );

  it.each(["malformed submissions", "lost acknowledgement"])(
    "recovers a healthy worker independently of %s",
    async (failure) => {
      const f = await fixture({ sqlite: true });
      const { second } = initialAndRecorded(f);
      const later = {
        ...second,
        runId: "codex-thread:child-thread:turn:later",
        nativeTurnId: "later",
      };
      const peer = {
        ...second,
        runId: "codex-thread:peer:turn:peer-turn",
        childThreadId: "peer",
        nativeTurnId: "peer-turn",
      };
      for (const row of [second, later, peer]) {
        expect(await f.record(row)).toBe(true);
      }
      const key = bindingStoreKey(f.identity);
      const damaged = failure === "malformed submissions";
      if (damaged) {
        const original = f.state.lookup(key);
        assert(original?.state === "active");
        f.state.register(key, {
          ...original,
          nativeSubagentSubmissions: { version: 1, receipts: [{}] },
        });
      }
      const delivered = createDeferred<void>();
      const retried = createDeferred<void>();
      interceptMutation(f, async (mutation, commit) => {
        const applied = await commit();
        if (applied && mutation.kind === "consume-native-subagent-assignment") {
          if (!damaged && mutation.supersededBy) {
            throw new Error("Retirement acknowledgement lost after commit");
          }
          if (mutation.assignment.runId === peer.runId) {
            delivered.resolve();
          }
          if (mutation.assignment.runId === later.runId) {
            retried.resolve();
          }
        }
        return applied;
      });
      const client = createClient();
      client.setThreadRead(
        "child-thread",
        prependHistory(
          finalHistory("later", "Later result"),
          threadRead({ turnId: second.nativeTurnId, status: "interrupted" }),
        ),
      );
      client.setThreadRead(
        "peer",
        finalHistory(peer.nativeTurnId, "Healthy result", { childThreadId: "peer" }),
      );
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
      await parent.unregister();
      await delivered.promise;
      const results = () => f.deliver.mock.calls.map(([e]) => e.result);
      expect(results()).toEqual(["Healthy result"]);
      expect(await f.assignments()).toEqual(damaged ? [second, later] : [later]);
      if (damaged) {
        const remaining = f.state.lookup(key);
        assert(remaining?.state === "active");
        const { nativeSubagentSubmissions: _invalid, ...fixed } = remaining;
        f.state.register(key, fixed);
      }
      await vi.advanceTimersByTimeAsync(2_000);
      await retried.promise;
      expect(results()).toEqual(["Healthy result", "Later result"]);
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each(["wait", "detach"])(
    "settles an earlier answer despite a later retirement conflict (%s)",
    async (delivery) => {
      const f = await fixture();
      const { second, submission, save } = submittedReply(f);
      const earlier = {
        ...second,
        nativeTurnId: "older-turn",
        runId: "codex-thread:child-thread:turn:older-turn",
      };
      const interrupted = { ...second, submission };
      const successor = {
        ...second,
        nativeTurnId: "next-turn",
        runId: "codex-thread:child-thread:turn:next-turn",
      };
      for (const row of [earlier, interrupted, successor]) {
        await f.record(row);
      }
      expect(await save()).toBe(true);
      expect(await save({ ...submission, callId: "conflict" })).toBe(true);
      const completed = prependHistory(
        finalHistory(submission.predecessorNativeTurnId, "Original result"),
        finalHistory(earlier.nativeTurnId, "Older result"),
      );
      const history = prependHistory(
        finalHistory(successor.nativeTurnId, "Next result"),
        prependHistory(
          threadRead({ turnId: second.nativeTurnId, status: "interrupted" }),
          completed,
        ),
      );
      const client = createClient();
      client.setThreadRead("child-thread", history);
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      if (delivery === "wait") {
        parent.bindTurn("parent-turn");
        await observeWait(client, "wait", { status: "completed", message: "Older result" });
      } else {
        assert(
          await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}),
        );
        await parent.unregister();
      }
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await f.assignments())?.map((row) => row.runId)).toEqual([
        interrupted.runId,
        successor.runId,
      ]);
      expect(f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result])).toEqual(
        delivery === "wait" ? [] : [[earlier.runId, "Older result"]],
      );
    },
  );

  it.each([
    "unchanged",
    "recorded again",
    "canonical locator",
    "bound during backoff",
    "another owner",
    "live receipt",
    "live before retry",
    "live followup",
    "live unbound",
    "live resumed",
    "live earlier wait",
    "live consumed successor",
  ])(
    "restores an earlier run before a newer active run on the same worker (%s)",
    async (change) => {
      const f = await fixture();
      const saved = (turnId: string) => ({
        runId: `codex-thread:child-thread:turn:${turnId}`,
        childThreadId: "child-thread",
        nativeTurnId: turnId,
        nativeParentThreadId: "parent-thread",
        owner: f.historyOwner(),
      });
      const first = saved("first-turn");
      await f.record(
        change === "bound during backoff" ||
          change === "live unbound" ||
          change === "live earlier wait"
          ? { ...first, runId: "codex-thread:child-thread", nativeTurnId: undefined }
          : change === "live resumed"
            ? saved("interrupted-turn")
            : change === "canonical locator"
              ? { ...first, runId: "codex-thread:child-thread" }
              : first,
      );
      const receipt = {
        parentTurnId: "parent-turn",
        callId: "send-input",
        childThreadId: first.childThreadId,
        submissionId: "second-turn",
        predecessorRunId: first.runId,
        predecessorNativeTurnId: first.nativeTurnId,
      };
      const live = change.startsWith("live ");
      await f.record({ ...saved("second-turn"), ...(live ? { submission: receipt } : {}) });
      if (live) {
        await f.store.mutate(
          f.identity,
          { kind: "record-native-subagent-submission", owner: first.owner, receipt },
          () => {},
        );
      }
      const promotion = createDeferred<History>();
      let reconciling = live;
      const client = createClient();
      const latest = prependHistory(
        threadRead({ turnId: "second-turn", status: "inProgress", threadStatus: "active" }),
        finalHistory("first-turn", "First result"),
      );
      if (change === "live resumed") {
        prependHistory(latest, threadRead({ turnId: "interrupted-turn", status: "interrupted" }));
      }
      let unavailable = true;
      client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
        if (reconciling) {
          reconciling = false;
          return promotion.promise;
        }
        if (unavailable) {
          if (includeTurns === false) {
            unavailable = false;
          }
          throw new Error("one failed lookup");
        }
        return latest;
      });
      const recovered = await f.register(client);
      let peer: Awaited<ReturnType<typeof f.register>> | undefined;
      try {
        await recovered.ready;
        const pending = recovered.listPendingChildren().length;
        unavailable = false;
        if (change === "bound during backoff") {
          await f.record({ ...first, runId: "codex-thread:child-thread" });
        }
        if (!live && change !== "unchanged") {
          await f.record(first);
        }
        expect((await f.assignments())?.map((entry) => entry.nativeTurnId)).toEqual([
          change === "live unbound" || change === "live earlier wait"
            ? undefined
            : change === "live resumed"
              ? "interrupted-turn"
              : "first-turn",
          "second-turn",
        ]);
        if (change === "another owner") {
          peer = await f.register(client);
          await peer.ready;
        }
        if (live) {
          promotion.resolve(latest);
          await vi.advanceTimersByTimeAsync(0);
          expect(recovered.listPendingChildren()).toHaveLength(1);
        }
        const consumed = change === "live consumed successor";
        const earlierWait = change === "live earlier wait";
        const finished = change === "live before retry" || change === "live followup" || consumed;
        if (finished) {
          await completeChild(client, "Second result", "second-turn");
        }
        if (earlierWait || consumed) {
          recovered.bindTurn("parent-turn");
          await client.item(
            collabItem("wait", ["child-thread"], {
              id: "wait-late",
              senderThreadId: "parent-thread",
              agentsStates: {
                "child-thread": {
                  status: "completed",
                  message: consumed ? "Second result" : "First result",
                },
              },
            }),
            "parent-turn",
            "parent-thread",
          );
          await vi.advanceTimersByTimeAsync(0);
        }
        await vi.advanceTimersByTimeAsync(2_000);
        if (live) {
          expect((await f.assignments())?.map((entry) => entry.nativeTurnId)).toEqual(
            consumed
              ? ["first-turn"]
              : earlierWait
                ? ["second-turn"]
                : ["first-turn", "second-turn"],
          );
          client.setThreadRead("child-thread", new Error("notifications only"));
        }
        if (!finished) {
          await completeChild(client, "Second result", "second-turn");
        }
        if (change === "live followup" || consumed) {
          if (!consumed) {
            recovered.bindTurn("parent-turn");
          }
          await submitFollowup(client);
          const next = (await f.submissions())?.find(
            (entry) => entry.submissionId === "followup-turn",
          );
          expect(next).toMatchObject({
            predecessorRunId: saved("second-turn").runId,
            predecessorNativeTurnId: "second-turn",
          });
          return;
        }
        await peer?.unregister();
        await recovered.unregister();
        const expected = earlierWait ? ["Second result"] : ["First result", "Second result"];
        expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(expected);
        expect(pending).toBe(0);
        expect(await f.assignments()).toEqual([]);
        if (live) {
          expect(await f.submissions()).toEqual([]);
          const restart = createClient();
          restart.setThreadRead("child-thread", latest);
          try {
            await f.settle(restart);
            expect(f.deliver).toHaveBeenCalledTimes(expected.length);
          } finally {
            restart.close();
          }
        }
      } finally {
        promotion.resolve(latest);
        await peer?.unregister();
        await closeAssignment(recovered, client);
      }
    },
  );

  it.each([
    ["before", "unbound", "ordered"],
    ["before", "unbound", "reversed"],
    ["after", "unbound", "reversed"],
    ["retired", "unbound", "reversed"],
    ["detach", "unbound", "ordered"],
    ["detach", "unbound", "reversed"],
    ["detach", "unbound distinct", "ordered"],
    ["detach", "unbound distinct", "reversed"],
    ["before", "linked", "reversed"],
    ["after", "linked", "ordered"],
    ["before", "same", "reversed"],
    ["before", "same", "ordered"],
    ["after", "same", "reversed"],
    ["after", "same", "ordered"],
    ["before", "different", "reversed"],
    ["after", "different", "ordered"],
    ["before", "both recorded", "reversed"],
    ["after", "both recorded", "ordered"],
    ["before", "earlier recorded", "reversed"],
    ["after", "earlier recorded", "ordered"],
    ["none", "same", "reversed"],
    ["none", "same", "ordered"],
  ])(
    "orders a saved reply and a named peer (wait %s metadata, %s, rows %s)",
    async (timing, result, position) => {
      const f = await fixture();
      const { first: initial, second, recorded } = initialAndRecorded(f);
      const message = recorded.recordedCompletion.result;
      const different = result === "different" || result === "unbound distinct";
      const first = result.startsWith("unbound")
        ? initial
        : {
            ...second,
            nativeTurnId: "first-turn",
            runId: "codex-thread:child-thread:turn:first-turn",
            ...(result.endsWith("recorded")
              ? { recordedCompletion: recorded.recordedCompletion }
              : {}),
          };
      const later =
        result === "earlier recorded"
          ? second
          : result === "linked"
            ? {
                ...recorded,
                submission: {
                  parentTurnId: "parent-turn",
                  callId: "send-input",
                  childThreadId: first.childThreadId,
                  submissionId: second.nativeTurnId,
                  predecessorRunId: first.runId,
                  predecessorNativeTurnId: "first-turn",
                },
              }
            : recorded;
      const rows = position === "reversed" ? [later, first] : [first, later];
      for (const row of rows) {
        await f.record(row);
      }
      const { client, parent, history } = await pauseRecovery(f);
      const full = prependHistory(
        finalHistory(second.nativeTurnId, message),
        finalHistory("first-turn", different ? "Other" : message),
      );
      try {
        parent.bindTurn("parent-turn");
        const wait = () => observeWait(client, "wait", { status: "completed", message });
        if (timing === "before") {
          await wait();
        }
        client.setThreadRead("child-thread", emptyHistory());
        history.resolve(emptyHistory());
        await parent.ready;
        if (timing === "after" || timing === "retired" || timing === "detach") {
          await wait();
        }
        if (timing === "detach") {
          assert(
            await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}),
          );
          await parent.unregister();
          expect(f.deliver).not.toHaveBeenCalled();
          expect(await f.assignments()).toHaveLength(2);
        }
        if (timing === "retired") {
          await consumeAssignment(f, first, f.newBindingStore());
          expect(await f.assignments()).toEqual([recorded]);
        }
        client.setThreadRead("child-thread", full);
        await vi.advanceTimersByTimeAsync(2_000);
        await parent.unregister();
        const expected = timing === "none" ? [first, second] : different ? [first] : [second];
        expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual(
          expected.map((entry) => entry.runId),
        );
        expect(await f.assignments()).toEqual([]);
        const restart = createClient();
        try {
          restart.setThreadRead("child-thread", full);
          await f.settle(restart);
          expect(f.deliver).toHaveBeenCalledTimes(expected.length);
          expect(await f.assignments()).toEqual([]);
        } finally {
          restart.close();
        }
      } finally {
        history.resolve(emptyHistory());
        await closeAssignment(parent, client);
      }
    },
  );

  it.each(["earlier", "later"] as const)(
    "uses the only visible turn order when the %s saved reply lost its predecessor",
    async (position) => {
      const f = await fixture({ sqlite: true });
      const { recorded, submission, save } = submittedReply(f);
      const earlier = position === "earlier";
      const peerId = earlier ? "third-turn" : "other-turn";
      const peer = {
        ...recorded,
        nativeTurnId: peerId,
        runId: "codex-thread:child-thread:turn:" + peerId,
      };
      const paired = { ...recorded, submission };
      const [first, last] = earlier ? [paired, peer] : [peer, paired];
      expect(await save()).toBe(true);
      // The peer supplies metadata only. Only the submitted turn's read can
      // locate the wait, even though it cannot verify the original send.
      await f.record(peer);
      await f.record(paired);
      const { client, parent, history } = await pauseRecovery(f);
      try {
        parent.bindTurn("parent-turn");
        const message = recorded.recordedCompletion.result;
        await observeWait(client, "one-wait", { status: "completed", message });
        const ordered = prependHistory(
          finalHistory(last.nativeTurnId, earlier ? message : "Raw answer"),
          finalHistory(first.nativeTurnId, earlier ? "Raw answer" : message),
        );
        let reads = 0;
        client.setThreadReadFactory("child-thread", () =>
          ++reads === 1 ? ordered : emptyHistory(),
        );
        history.resolve(emptyHistory());
        await parent.ready;
        await parent.unregister();
        expect(reads).toBeGreaterThan(0);
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ childSessionKey: last.runId, result: message }),
        );
        expect(await f.assignments()).toEqual([]);
        expect(storedReceipts(f)).toEqual([]);
        const restart = createClient();
        try {
          restart.setThreadRead("child-thread", ordered);
          await f.settle(restart);
          expect(f.deliver).toHaveBeenCalledTimes(1);
        } finally {
          restart.close();
        }
      } finally {
        history.resolve(emptyHistory());
        await closeAssignment(parent, client);
      }
    },
  );

  it.each([
    "wait",
    "path",
    "detach with wait",
    "detach with path",
    "detach before path",
    "detach without wait",
    "detach distinct",
    "detach with unresolved peer",
  ])("reconciles recorded turns after metadata only (%s)", async (scenario) => {
    const path = scenario.endsWith("path");
    const distinct = scenario === "detach distinct";
    const none = scenario === "detach without wait";
    const { f, client, parent, earlier, later, message, full } = await recordedPair({
      path,
      distinct,
      unresolved: scenario === "detach with unresolved peer",
      unavailable: scenario === "detach before path",
    });
    if (path) {
      await client.notify(deliveredNativeCompletion());
    } else if (!none) {
      await observeWait(client, "receipt", { status: "completed", message });
    }
    if (scenario.startsWith("detach")) {
      assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
      await parent.unregister();
      if (!none && !distinct) {
        expect(f.deliver).not.toHaveBeenCalled();
        expect(await f.assignments()).toMatchObject([
          { runId: later.runId },
          { runId: earlier.runId },
        ]);
      }
    }
    if (scenario === "detach before path") {
      client.setThreadRead("child-thread", emptyHistory());
      await vi.advanceTimersByTimeAsync(2_000);
      expect.soft(f.deliver).not.toHaveBeenCalled();
      expect.soft(await f.assignments()).toHaveLength(2);
    }
    client.setThreadRead("child-thread", full);
    await vi.advanceTimersByTimeAsync(scenario === "detach before path" ? 5_000 : 2_000);
    await parent.unregister();
    const expected = none ? [earlier, later] : distinct ? [earlier] : [later];
    expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey).toSorted()).toEqual(
      expected.map((entry) => entry.runId).toSorted(),
    );
    expect(await f.assignments()).toEqual([]);
    const restart = createClient();
    try {
      restart.setThreadRead("child-thread", full);
      await f.settle(restart);
      expect(f.deliver).toHaveBeenCalledTimes(expected.length);
    } finally {
      restart.close();
    }
  });

  it.each([
    "attached",
    "detached",
    "detached with retrying sibling",
    "detached with matching path and retrying sibling",
  ])("releases verified saved turns independently of another worker (%s)", async (status) => {
    const sibling = status.endsWith("retrying sibling");
    const matching = status.includes("matching path");
    const { f, client, parent, earlier, later, message } = await recordedPair({
      path: true,
      sibling,
    });
    await client.notify(deliveredNativeCompletion());
    if (status !== "attached") {
      assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
      await parent.unregister();
      expect(f.deliver).not.toHaveBeenCalled();
    }
    client.setThreadRead(
      "child-thread",
      prependHistory(
        finalHistory(
          later.nativeTurnId,
          message,
          matching ? { agentPath: "/root/worker" } : undefined,
        ),
        finalHistory(earlier.nativeTurnId, message),
      ),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await parent.unregister();
    const delivered = () => f.deliver.mock.calls.map(([input]) => input.childSessionKey);
    const expected = matching ? [later.runId] : [earlier.runId, later.runId];
    expect(delivered()).toEqual(expected);
    if (sibling) {
      const retry = vi.fn(() => {
        throw new Error("Still offline");
      });
      client.setThreadReadFactory("sibling", retry);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(retry).toHaveBeenCalled();
      expect(delivered()).toEqual(expected);
    }
    expect(await f.assignments()).toEqual(
      sibling ? [expect.objectContaining({ childThreadId: "sibling" })] : [],
    );
  });

  it.each(["unbacked", "completed", "active", "interrupted again"])(
    "retries a missing peer after interruption only with independent backing (%s)",
    async (continuation) => {
      const backed = continuation !== "unbacked";
      const f = await fixture();
      const { first, second } = initialAndRecorded(f);
      const earlier = {
        ...first,
        runId: first.runId + ":turn:first-turn",
        nativeTurnId: "first-turn",
      };
      await f.record(earlier);
      await f.record(second);
      const client = createClient();
      const active = threadRead({
        turnId: second.nativeTurnId,
        status: "inProgress",
        threadStatus: "active",
      });
      client.setThreadRead("child-thread", active);
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      parent.bindTurn("parent-turn");
      if (backed) {
        assert(
          await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}),
        );
      }
      await client.completeTurn({ status: "interrupted", turnId: second.nativeTurnId });
      expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(true);
      await parent.unregister();
      expect(hasCodexAppServerLiveThread(client.client, "parent-thread")).toBe(backed);
      const read = vi.fn(() => emptyHistory());
      client.setThreadReadFactory("child-thread", read);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(read.mock.calls.length > 0).toBe(backed);
      expect(f.deliver).not.toHaveBeenCalled();
      expect(await f.assignments()).toEqual([earlier, second]);

      const history = (last: History) => {
        if (continuation === "interrupted again") {
          prependHistory(last, threadRead({ turnId: "middle-turn", status: "interrupted" }));
        }
        prependHistory(last, threadRead({ turnId: second.nativeTurnId, status: "interrupted" }));
        return prependHistory(last, finalHistory(earlier.nativeTurnId, "Earlier"));
      };
      const resumed = history(finalHistory("resumed-turn", "Resumed"));
      const running = continuation === "active";
      read.mockClear();
      read.mockReturnValue(
        running
          ? history(
              threadRead({ turnId: "resumed-turn", status: "inProgress", threadStatus: "active" }),
            )
          : resumed,
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(read.mock.calls.length > 0).toBe(backed);
      const delivered = () =>
        f.deliver.mock.calls.map(([input]) => [input.childSessionKey, input.result]);
      const expected = [
        [earlier.runId, "Earlier"],
        [second.runId, "Resumed"],
      ];
      if (running) {
        expect(delivered()).toEqual(expected.slice(0, 1));
        expect(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
        read.mockReturnValue(resumed);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(delivered()).toEqual(backed ? expected : []);
      expect(await f.assignments()).toEqual(backed ? [] : [earlier, second]);
      client.close();
      const restart = createClient();
      onTestFinished(() => restart.close());
      restart.setThreadRead("child-thread", resumed);
      await f.settle(restart);
      expect(delivered()).toEqual(expected);
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each([
    ["retry", "none"],
    ["retry", "same"],
    ["retry", "distinct"],
    ["cold", "none"],
    ["cold", "same"],
    ["cold", "distinct"],
  ] as const)(
    "observes a continuation while its earlier peer is missing (%s, %s wait)",
    async (start, wait) => {
      const f = await fixture();
      const { first, second } = initialAndRecorded(f);
      const earlier = {
        ...first,
        runId: first.runId + ":turn:first-turn",
        nativeTurnId: "first-turn",
      };
      for (const row of wait === "same" ? [second, earlier] : [earlier, second]) {
        await f.record(row);
      }
      const client = createClient();
      const active = (turnId: string) =>
        threadRead({ turnId, status: "inProgress", threadStatus: "active" });
      const interrupted = threadRead({ turnId: second.nativeTurnId, status: "interrupted" });
      const current = prependHistory(active("resumed-turn"), interrupted);
      client.setThreadRead(
        "child-thread",
        start === "retry" ? active(second.nativeTurnId) : current,
      );
      const sinks = vi.spyOn(
        defaultNativeSubagentMonitorRuntime,
        "createAgentHarnessCompletionEventSink",
      );
      onTestFinished(() => {
        sinks.mockRestore();
      });
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      parent.bindTurn("parent-turn");
      assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
      if (start === "retry") {
        await client.completeTurn({ status: "interrupted", turnId: second.nativeTurnId });
      }
      if (wait !== "none") {
        await observeWait(client, "early", { status: "completed", message: "Resumed" });
      }
      await parent.unregister();
      if (start === "retry") {
        client.setThreadRead("child-thread", active("resumed-turn"));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await f.assignments()).toContainEqual(second);
        client.setThreadRead("child-thread", current);
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect.soft(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
      expect
        .soft(await f.assignments())
        .toContainEqual({ ...second, nativeTurnId: "resumed-turn" });
      const read = vi.fn(() => emptyHistory());
      client.setThreadReadFactory("child-thread", read);
      const index = sinks.mock.calls.findLastIndex(([input]) => input.runId === second.runId);
      const sink = sinks.mock.results[index];
      assert(sink?.type === "return");
      const progress = () => sink.value({ stream: "assistant", data: { text: "Resuming" } });
      expect(progress).not.toThrow();
      await completeChild(client, "Resumed", "resumed-turn");
      if (wait !== "none") {
        expect(sinks.mock.calls[index]?.[0].completionCustody.isCurrent()).toBe(true);
        expect(progress).toThrow(/settled/);
      }
      expect(read).not.toHaveBeenCalled();
      const delivered = () =>
        f.deliver.mock.calls.map(([input]) => [input.childSessionKey, input.result]);
      const reply = [second.runId, "Resumed"];
      expect.soft(delivered()).toEqual(wait === "none" ? [reply] : []);
      expect.soft(await f.assignments()).toHaveLength(wait === "none" ? 1 : 2);
      const full = prependHistory(
        prependHistory(finalHistory("resumed-turn", "Resumed"), interrupted),
        finalHistory(earlier.nativeTurnId, wait === "same" ? "Resumed" : "Earlier"),
      );
      read.mockReturnValue(full);
      await vi.advanceTimersByTimeAsync(start === "retry" ? 10_000 : 2_000);
      expect(read).toHaveBeenCalled();
      const prior = [earlier.runId, "Earlier"];
      const expected = wait === "none" ? [reply, prior] : wait === "same" ? [reply] : [prior];
      expect(delivered()).toEqual(expected);
      expect(await f.assignments()).toEqual([]);
      client.close();
      const restart = createClient();
      onTestFinished(() => restart.close());
      restart.setThreadRead("child-thread", full);
      await f.settle(restart);
      expect(delivered()).toEqual(expected);
    },
  );

  it.each([
    "ordered",
    "reversed",
    "same wait",
    "distinct wait",
    "rebound first",
    "rebound last",
    "inserted during read",
    "live interruption",
  ])(
    "keeps an interrupted request from claiming a separately saved turn (%s)",
    async (scenario) => {
      const f = await fixture();
      const { first, second } = initialAndRecorded(f);
      const named = (nativeTurnId: string) => ({
        ...first,
        nativeTurnId,
        runId: first.runId + ":turn:" + nativeTurnId,
      });
      const earlier = named("first-turn");
      const current = named("current-turn");
      const inserted = scenario === "inserted during read";
      const interrupted = scenario === "live interruption";
      const ordered = inserted ? [earlier, second] : [earlier, second, current];
      for (const row of scenario === "ordered" ? ordered : ordered.toReversed()) {
        await f.record(row);
      }
      const live = prependHistory(
        threadRead({ turnId: current.nativeTurnId, status: "inProgress", threadStatus: "active" }),
        threadRead({ turnId: second.nativeTurnId, status: "interrupted" }),
      );
      const client = createClient();
      const waited = scenario.endsWith("wait");
      const paused = inserted ? holdHistory(client) : undefined;
      if (!paused) {
        client.setThreadRead(
          "child-thread",
          interrupted
            ? threadRead({
                turnId: second.nativeTurnId,
                status: "inProgress",
                threadStatus: "active",
              })
            : waited
              ? emptyHistory()
              : live,
        );
      }
      const store = f.newBindingStore();
      const changed = scenario.startsWith("rebound")
        ? scenario === "rebound first"
          ? second
          : current
        : undefined;
      let replaced = false;
      interceptMutation({ ...f, store }, async (mutation, commit) => {
        if (
          changed &&
          !replaced &&
          mutation.kind === "consume-native-subagent-assignment" &&
          mutation.assignment.runId === second.runId
        ) {
          replaced = true;
          await f.record({ ...changed, nativeTurnId: "replacement" });
        }
        return commit();
      });
      const parent = await f.register(client, f.historyOwner(), undefined, undefined, {
        bindingStore: store,
      });
      onTestFinished(() => closeAssignment(parent, client));
      if (paused) {
        try {
          await paused.entered;
          await f.record(current);
        } finally {
          paused.history.resolve(live);
        }
      }
      await parent.ready;
      parent.bindTurn("parent-turn");
      if (changed) {
        expect(replaced).toBe(true);
        expect(await f.assignments()).toContainEqual({ ...changed, nativeTurnId: "replacement" });
        expect(await f.assignments()).toHaveLength(3);
        expect(f.deliver).not.toHaveBeenCalled();
        return;
      }
      if (interrupted || waited) {
        if (interrupted) {
          await client.completeTurn({ status: "interrupted", turnId: second.nativeTurnId });
        } else {
          await observeWait(client, "early", { status: "completed", message: "Latest" });
        }
        client.setThreadRead("child-thread", live);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(await f.assignments()).toEqual(
        scenario === "ordered" || inserted ? [earlier, current] : [current, earlier],
      );
      expect(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
      assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
      await parent.unregister();
      client.setThreadRead("child-thread", emptyHistory());
      await completeChild(client, "Latest", current.nativeTurnId);
      const delivered = () => f.deliver.mock.calls.map(([i]) => i.childSessionKey);
      expect(delivered()).toEqual(waited ? [] : [current.runId]);
      const full = prependHistory(
        prependHistory(
          finalHistory(current.nativeTurnId, "Latest"),
          threadRead({ turnId: second.nativeTurnId, status: "interrupted" }),
        ),
        finalHistory(earlier.nativeTurnId, scenario === "same wait" ? "Latest" : "Earlier"),
      );
      client.setThreadRead("child-thread", full);
      await vi.advanceTimersByTimeAsync(waited || interrupted ? 5_000 : 2_000);
      const expected = waited
        ? [scenario === "same wait" ? current.runId : earlier.runId]
        : [current.runId, earlier.runId];
      expect(delivered()).toEqual(expected);
      expect(await f.assignments()).toEqual([]);
      client.close();
      const restart = createClient();
      onTestFinished(() => restart.close());
      restart.setThreadRead("child-thread", full);
      await f.settle(restart);
      expect(delivered()).toEqual(expected);
    },
  );

  it.each([
    "oldest first",
    "newest first",
    "partial newest first",
    "poll",
    "registration",
    "held poll",
  ])("stops at the next saved request across interruptions (%s)", async (scenario) => {
    const f = await fixture();
    const { first, second } = initialAndRecorded(f);
    const chain = scenario.endsWith("first");
    const client = createClient();
    onTestFinished(() => client.close());
    const active = (turnId: string) =>
      threadRead({ turnId, status: "inProgress", threadStatus: "active" });
    const interrupted = (turnId: string) => threadRead({ turnId, status: "interrupted" });
    const next = { ...first, nativeTurnId: "latest", runId: first.runId + ":turn:latest" };
    const history = (last: History) =>
      prependHistory(
        chain ? prependHistory(last, interrupted("latest")) : last,
        interrupted(second.nativeTurnId),
      );
    const newest = scenario.endsWith("newest first");
    if (newest) {
      await f.record(next);
    }
    await f.record(second);
    let previous: Parent | undefined;
    if (!chain) {
      client.setThreadRead("child-thread", active(second.nativeTurnId));
      previous = await f.register(client);
      await previous.ready;
      onTestFinished(() => previous?.unregister());
    }
    if (!newest) {
      await f.record(next);
    }
    const turnId = chain ? "continued" : "latest";
    const live = history(active(turnId));
    const paused = scenario === "held poll" ? holdHistory(client) : undefined;
    try {
      if (paused) {
        await vi.advanceTimersByTimeAsync(2_000);
        await paused.entered;
      }
      let partial = scenario === "partial newest first";
      client.setThreadReadFactory("child-thread", () => {
        if (partial) {
          partial = false;
          return prependHistory(active(turnId), interrupted("latest"));
        }
        return live;
      });
      if (previous && scenario !== "poll") {
        const fresh = await previous.registerAgain();
        await fresh.ready;
        await fresh.unregister();
      } else if (!previous) {
        await f.settle(client);
      }
    } finally {
      paused?.history.resolve(live);
    }
    assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
    await previous?.unregister();
    await vi.advanceTimersByTimeAsync(previous ? 2_000 : 0);
    expect(await f.assignments()).toEqual([{ ...next, nativeTurnId: turnId }]);
    expect(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
    client.setThreadRead("child-thread", emptyHistory());
    await completeChild(client, "Reply", turnId);
    expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ childSessionKey: next.runId, result: "Reply" }),
    );
    const full = history(finalHistory(turnId, "Reply"));
    client.setThreadRead("child-thread", full);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await f.assignments()).toEqual([]);
    client.close();
    const restart = createClient();
    onTestFinished(() => restart.close());
    restart.setThreadRead("child-thread", full);
    await f.settle(restart);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  async function startQueuedTurns(chained = false, beforeThird?: (f: Inventory) => void) {
    const f = await fixture({ sqlite: true });
    const client = createClient();
    const parent = await f.register(
      client,
      f.historyOwner(),
      createNativeModelSourceFixture(["model-a"]),
    );
    await parent.ready;
    parent.bindTurn("parent-turn");
    for (const id of ["parent-thread", "child-thread"]) {
      assert(await retainCodexAppServerLiveThread(client.client, id, async () => {}));
    }
    const first = finalHistory("child-turn", "Native result");
    client.setThreadRead("child-thread", first);
    await f.spawn(client);
    await completeInForeground(client);
    await submitFollowup(client);
    beforeThird?.(f);
    await client.item(collabItem("sendInput", ["child-thread"], { id: "third" }));
    await client.sendInputOutput({ callId: "third", submissionId: "third-turn" });
    if (chained) {
      await client.item(collabItem("sendInput", ["child-thread"], { id: "fourth" }));
      await client.sendInputOutput({ callId: "fourth", submissionId: "fourth-turn" });
    }
    await parent.unregister();
    await client.startTurn("followup-turn");
    return { f, client, parent, first };
  }
  it.each([
    ["embedded", false],
    ["pending", false],
    ["rotated", false],
    ["rotated", true],
    ["embedded", true],
    ["pending", true],
  ] as const)(
    "saves a restored assignment before delivery (%s receipt, retry=%s)",
    async (receipt, retry) => {
      const f = await fixture({ sqlite: true });
      const { second, submission, save } = submittedReply(f);
      const pending = receipt === "pending";
      const rotated = receipt === "rotated";
      const owner = rotated ? f.historyOwner("rotated-parent") : f.historyOwner();
      const committed = createDeferred<boolean>();
      let writes = 0;
      interceptMutation(f, async (mut, commit) => {
        if (receipt === "embedded" && mut.kind === "record-native-subagent-submission") {
          return false;
        }
        if (mut.kind === "record-native-subagent-assignment" && mut.assignment.recordedCompletion) {
          writes++;
          if (retry && writes === 1) {
            return false;
          }
          const applied = await commit();

          committed.resolve(applied);
          return applied;
        }
        return commit();
      });
      expect(await save()).toBe(pending || rotated);
      expect(await f.record({ ...second, submission })).toBe(true);
      if (rotated) {
        expect(await f.rotate(owner.parentThreadId)).toBe(true);
        expect(await f.assignments(owner)).toEqual([{ ...second, submission }]);
      }
      expect(storedReceipts(f)).toHaveLength(pending ? 1 : 0);
      const client = createClient();
      const history = createDeferred<History>();
      const release = createDeferred<void>();
      const first = finalHistory("first-turn", "Original result");
      const active = prependHistory(
        threadRead({ turnId: second.nativeTurnId, status: "inProgress", threadStatus: "active" }),
        first,
      );
      let held = false;
      client.setThreadReadFactory("child-thread", () => {
        if (pending && !held) {
          held = true;
          return history.promise;
        }
        return active;
      });
      const parent = await f.register(client, owner);
      onTestFinished(async () => {
        release.resolve();
        history.resolve(active);
        client.close();
        parent.closeCaller();
      });
      await parent.ready;
      expect(held).toBe(pending);
      expect(parent.listPendingChildren()).toContainEqual(
        expect.objectContaining({ runId: second.runId }),
      );
      await parent.unregister();
      client.setThreadRead("child-thread", new Error("Worker unloaded"));
      f.deliver.mockImplementationOnce(async ({ completionCustody }) => {
        assert(completionCustody?.isCurrent());
        await release.promise;
        return { delivered: true, path: "direct" };
      });
      const completed = completeChild(client, "Only reply", second.nativeTurnId);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ childSessionKey: second.runId, result: "Only reply" }),
        );
        if (retry) {
          expect(writes).toBe(1);
          await vi.advanceTimersByTimeAsync(5000);
        }
        expect(writes).toBe(retry ? 2 : 1);
        expect(await committed.promise).toBe(true);
        const store = f.newBindingStore();
        expect(await store.readNativeSubagentAssignments?.(f.identity, owner)).toMatchObject([
          { ...second, submission, recordedCompletion: { result: "Only reply" } },
        ]);
      } finally {
        release.resolve();
        history.resolve(active);
        await completed;
      }
      await vi.waitFor(async () => {
        expect(await f.assignments(owner)).toEqual([]);
        expect(storedReceipts(f)).toEqual([]);
      });
      expect(f.deliver).toHaveBeenCalledTimes(1);
    },
  );
  it("recovers the only queued answer after restoring a receipt without its assignment", async () => {
    let refused = false;
    const { f, client, parent, first } = await startQueuedTurns(false, (inv) =>
      interceptMutation(inv, async (mut, commit) => {
        if (
          !refused &&
          mut.kind === "record-native-subagent-assignment" &&
          mut.assignment.nativeTurnId === "third-turn"
        ) {
          refused = true;
          return false;
        }
        return commit();
      }),
    );
    client.close();
    parent.closeCaller();
    expect(refused).toBe(true);
    expect(storedReceipts(f).some((row) => row.submissionId === "third-turn")).toBe(true);
    expect((await f.assignments())?.map((row) => row.nativeTurnId)).toEqual(["followup-turn"]);
    const restored = createClient();
    const active = prependHistory(
      threadRead({ turnId: "followup-turn", status: "inProgress", threadStatus: "active" }),
      first,
    );
    restored.setThreadRead("child-thread", active);
    const wake = await f.settle(restored);
    try {
      restored.setThreadRead("child-thread", new Error("Worker unloaded"));
      await restored.startTurn("third-turn");
      await completeChild(restored, "Only answer", "third-turn");
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.deliver).not.toHaveBeenCalled();
      await vi.waitFor(async () =>
        expect(
          (await f.assignments())?.find((row) => row.nativeTurnId === "third-turn")
            ?.recordedCompletion?.result,
        ).toBe("Only answer"),
      );
    } finally {
      restored.close();
      wake.closeCaller();
    }
    const peer = createClient();
    onTestFinished(() => peer.close());
    const second = prependHistory(finalHistory("followup-turn", "Earlier answer"), first);
    peer.setThreadRead(
      "child-thread",
      prependHistory(threadRead({ turnId: "third-turn" }), second),
    );
    const next = await f.settle(peer);
    onTestFinished(() => next.closeCaller());
    await vi.waitFor(() =>
      expect(f.deliver.mock.calls.map(([event]) => [event.childSessionKey, event.result])).toEqual([
        ["codex-thread:child-thread:turn:followup-turn", "Earlier answer"],
        ["codex-thread:child-thread:turn:third-turn", "Only answer"],
      ]),
    );
    expect(await f.assignments()).toEqual([]);
    expect(storedReceipts(f)).toEqual([]);
  });
  it.each([
    ["assignment", 1],
    ["promoted", 1],
    ["promoted refusal", 2],
    ["before", 2],
    ["during", 2],
    ["twice", 3],
    ["saved", 1],
  ] as const)("keeps C recoverable while B delivery stalls (%s)", async (mode, attempts) => {
    const saving: string[] = [];
    let initial = false;
    const release = createDeferred<void>();
    const blocked = createDeferred<void>();
    const { f, client, parent } = await startQueuedTurns(false, (inv) =>
      interceptMutation(inv, async (mut, commit) => {
        if (
          mut.kind === "record-native-subagent-assignment" &&
          mut.assignment.nativeTurnId === "third-turn"
        ) {
          const result = mut.assignment.recordedCompletion?.result;
          if (result) {
            saving.push(result);
            if (mode === "twice" && saving.length <= 2) {
              return false;
            }
            if (saving.length === 1) {
              if (mode === "before" || mode === "promoted refusal") {
                return false;
              }
              if (mode === "during") {
                await blocked.promise;
                throw new Error("Transient write failure");
              }
            }
          } else if (mode === "assignment" && !initial) {
            initial = true;
            return false;
          }
        }
        return commit();
      }),
    );
    onTestFinished(() => {
      client.close();
      parent.closeCaller();
    });
    client.setThreadRead("child-thread", new Error("Worker unloaded"));
    await client.startTurn("third-turn");
    f.deliver.mockImplementationOnce(async () => {
      await release.promise;
      return { delivered: true, path: "direct" };
    });
    let later: Promise<void> | undefined;
    const promoted = mode === "promoted" || mode === "promoted refusal";
    let first: Promise<void> | undefined;
    try {
      if (!promoted) {
        await completeChild(client, "Third reply", "third-turn");
        await vi.waitFor(() => expect(saving).toEqual(["Third reply"]));
      }
      expect(storedReceipts(f).some((row) => row.submissionId === "third-turn")).toBe(true);
      if (mode === "assignment") {
        expect(initial).toBe(true);
        await vi.advanceTimersByTimeAsync(2000);
      }
      first = completeChild(client, "Second reply", "followup-turn");
      await vi.advanceTimersByTimeAsync(0);
      expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ result: "Second reply" }),
      );
      if (promoted) {
        later = completeChild(client, "Third reply", "third-turn");
        await vi.waitFor(() => expect(saving).toEqual(["Third reply"]));
      }
      blocked.resolve();
      if (mode === "twice") {
        await vi.waitFor(() => expect(saving).toHaveLength(2));
      }
      if (mode === "during" || mode === "twice" || mode === "promoted refusal") {
        await vi.advanceTimersByTimeAsync(5000);
      }
      const reopened = f.newBindingStore();
      await vi.waitFor(async () =>
        expect(
          (await reopened.readNativeSubagentAssignments?.(f.identity, f.historyOwner()))?.find(
            (row) => row.nativeTurnId === "third-turn",
          ),
        ).toMatchObject({
          submission: { submissionId: "third-turn" },
          recordedCompletion: { result: "Third reply" },
        }),
      );
      expect(saving).toHaveLength(attempts);
      expect(new Set(saving)).toEqual(new Set(["Third reply"]));
      expect(f.deliver).toHaveBeenCalledTimes(1);
    } finally {
      blocked.resolve();
      release.resolve();
      await Promise.all([first, later]);
    }
    await vi.waitFor(() =>
      expect(f.deliver.mock.calls.map(([event]) => [event.childSessionKey, event.result])).toEqual([
        ["codex-thread:child-thread:turn:followup-turn", "Second reply"],
        ["codex-thread:child-thread:turn:third-turn", "Third reply"],
      ]),
    );
    await vi.waitFor(async () => {
      expect(await f.assignments()).toEqual([]);
      expect(storedReceipts(f)).toEqual([]);
    });
  });
  it("recovers a missing assignment only from the exact live submission", async () => {
    const f = await fixture({ sqlite: true });
    const { second, recorded, submission, save } = submittedReply(f);
    const assignment = { ...recorded, submission };
    const complete = {
      kind: "record-native-subagent-assignment",
      owner: second.owner,
      mode: "complete",
      assignment,
    } as const;
    const recovery = { ...complete, recoverAdmission: true } as const;
    const write = (mutation: Parameters<Inventory["store"]["mutate"]>[1]) =>
      f.store.mutate(f.identity, mutation, () => {});
    expect(await write(recovery)).toBe(false);
    expect(await save()).toBe(true);
    expect(await write(complete)).toBe(false);
    expect(
      await write({
        ...recovery,
        assignment: { ...assignment, submission: { ...submission, predecessorRunId: "other" } },
      }),
    ).toBe(false);
    expect(await f.assignments()).toEqual([]);
    expect(await write(recovery)).toBe(true);
    expect(await f.assignments()).toEqual([assignment]);
    expect(
      await write({
        ...recovery,
        assignment: {
          ...assignment,
          recordedCompletion: { ...recorded.recordedCompletion, result: "Conflicting result" },
        },
      }),
    ).toBe(false);
    expect(
      await write({ kind: "consume-native-subagent-assignment", owner: second.owner, assignment }),
    ).toBe(true);
    expect(storedReceipts(f)).toEqual([]);
    expect(await write(recovery)).toBe(false);
    expect(await f.assignments()).toEqual([]);
  });
  it.each(["active", "notLoaded", "systemError", "unload", "register"] as const)(
    "recovers an empty queued completion across worker updates (%s)",
    async (type) => {
      const { f, client, parent, first } = await startQueuedTurns();
      onTestFinished(() => {
        client.close();
        parent.closeCaller();
      });
      await client.startTurn("third-turn");
      await client.finishTurn("third-turn");
      client.setThreadRead("child-thread", new Error("Worker unloaded"));
      await completeChild(client, "Second reply", "followup-turn");
      await vi.advanceTimersByTimeAsync(0);
      const events: string[] = [];
      const unsubscribe = onAgentEvent((event) => {
        if (event.runId.endsWith(":third-turn")) {
          events.push(event.stream);
        }
      });
      onTestFinished(unsubscribe);
      await vi.waitFor(async () =>
        expect(await f.assignments()).toMatchObject([{ nativeTurnId: "third-turn" }]),
      );
      const notify = (value: string) =>
        client.notify({
          method: "thread/status/changed",
          params: {
            threadId: "child-thread",
            status: value === "active" ? { type: value, activeFlags: [] } : { type: value },
          },
        });
      const fallback = type === "systemError" || type === "unload";
      if (type === "register") {
        const duringRegistration = vi.fn(() =>
          prependHistory(
            finalHistory("third-turn", "Third reply"),
            prependHistory(finalHistory("followup-turn", "Second reply"), first),
          ),
        );
        client.setThreadReadFactory("child-thread", duringRegistration);
        const peer = await f.register(
          client,
          f.historyOwner(),
          createNativeModelSourceFixture(["model-a"]),
        );
        try {
          await peer.ready;
          expect(duringRegistration).toHaveBeenCalled();
        } finally {
          client.setThreadRead("child-thread", new Error("Worker unloaded"));
          await peer.unregister();
          peer.closeCaller();
        }
      } else {
        await notify(fallback ? "systemError" : type);
        if (type === "unload") {
          await notify("notLoaded");
        }
        expect(events).toEqual([]);
        if (!fallback) {
          await completeChild(client, "Third reply", "third-turn");
        }
      }
      await vi.advanceTimersByTimeAsync(fallback ? 17_000 : 5000);
      await vi.waitFor(() =>
        expect(
          f.deliver.mock.calls.map(([event]) => [event.childSessionKey, event.result]),
        ).toEqual([
          ["codex-thread:child-thread:turn:followup-turn", "Second reply"],
          [
            "codex-thread:child-thread:turn:third-turn",
            fallback ? "Subagent completed without a final assistant message." : "Third reply",
          ],
        ]),
      );
      await vi.waitFor(async () => {
        expect(await f.assignments()).toEqual([]);
        expect(storedReceipts(f)).toEqual([]);
      });
    },
  );
  it("delivers a receipt after its assignment-only predecessor loses execution", async () => {
    const f = await fixture({ sqlite: true });
    const { second, submission, save } = submittedReply(f);
    expect(await f.record({ ...second, submission })).toBe(true);
    const next = { ...submission, callId: "another", submissionId: "third-turn" };
    expect(await save(next)).toBe(true);
    expect(storedReceipts(f)).toEqual([next]);
    const client = createClient();
    const first = finalHistory("first-turn", "First reply");
    client.setThreadRead(
      "child-thread",
      prependHistory(
        threadRead({ turnId: second.nativeTurnId, status: "inProgress", threadStatus: "active" }),
        first,
      ),
    );
    const parent = await f.register(client);
    await parent.ready;
    assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
    await parent.unregister();
    onTestFinished(() => {
      client.close();
      parent.closeCaller();
    });
    expect(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
    const stopped = prependHistory(
      threadRead({ turnId: second.nativeTurnId, status: "interrupted" }),
      first,
    );
    client.setThreadRead("child-thread", stopped);
    await client.completeTurn({ turnId: second.nativeTurnId, status: "interrupted" });
    expect(workerRoster(f, client)).toEqual([["child-thread", "interrupted"]]);
    client.setThreadRead(
      "child-thread",
      prependHistory(finalHistory("third-turn", "Third reply"), stopped),
    );
    await completeChild(client, "Third reply", "third-turn");
    await vi.advanceTimersByTimeAsync(7000);
    await vi.waitFor(() =>
      expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          childSessionKey: "codex-thread:child-thread:turn:third-turn",
          result: "Third reply",
        }),
      ),
    );
    await vi.waitFor(async () => {
      expect(await f.assignments()).toEqual([]);
      expect(storedReceipts(f)).toEqual([]);
    });
  });

  async function queueBehindInterruptedTurn(chained = false) {
    const { f, client, parent, first } = await startQueuedTurns(chained);
    const stopped = prependHistory(
      threadRead({ turnId: "followup-turn", status: "interrupted" }),
      first,
    );
    client.setThreadRead("child-thread", stopped);
    await client.completeTurn({ turnId: "followup-turn", status: "interrupted" });
    return { f, client, parent, stopped };
  }

  it.each([
    { mode: "legacy", status: "failed", result: "Missing worktree" },
    { mode: "paginated", status: "succeeded", result: "Queued reply" },
  ] as const)(
    "retains the $status detail when only $mode history supplies the queued reply",
    async ({ mode, status, result }) => {
      const { f, client, parent, first } = await startQueuedTurns();
      const release = createDeferred<void>();
      onTestFinished(() => {
        parent.closeCaller();
        client.close();
      });
      f.deliver.mockImplementationOnce(async () => {
        await release.promise;
        return { delivered: true, path: "direct" };
      });
      if (mode === "paginated") {
        client.setThreadRead("child-thread", {
          thread: { ...first.thread, historyMode: "paginated", turns: [] },
        });
        client.setThreadTurns("child-thread", {
          data: ["third-turn", "followup-turn", "child-turn"].map((id) => ({
            id,
            status: "completed",
            items: [],
          })),
        });
        const original = client.request.getMockImplementation();
        assert(original);
        client.request.mockImplementation(async (method, params, options) => {
          if (method !== "thread/items/list") {
            return original(method, params, options);
          }
          const { turnId, cursor } = params as { turnId: string; cursor?: string };
          if (turnId === "third-turn" && !cursor) {
            return {
              data: [{ turnId, item: agentMessage("note", "Still working", "commentary") }],
              nextCursor: "answer",
            };
          }
          if (turnId === "followup-turn" || (turnId === "third-turn" && cursor === "answer")) {
            return {
              data: [
                {
                  turnId,
                  item: agentMessage(
                    "reply",
                    turnId === "third-turn" ? result : "Earlier reply",
                    "final_answer",
                  ),
                },
              ],
            };
          }
          throw new Error("Unexpected item page");
        });
      } else {
        const history = prependHistory(
          threadRead({
            turnId: "third-turn",
            status: "failed",
            error: " ",
            result,
          }),
          prependHistory(finalHistory("followup-turn", "Earlier reply"), first),
        );
        client.setThreadRead("child-thread", history);
      }
      try {
        await vi.advanceTimersByTimeAsync(4000);
        const store = f.newBindingStore();
        await vi.waitFor(async () =>
          expect(
            (await store.readNativeSubagentAssignments?.(f.identity, f.historyOwner()))?.find(
              (row) => row.nativeTurnId === "third-turn",
            )?.recordedCompletion,
          ).toMatchObject({ status, result }),
        );
        client.setThreadRead("child-thread", new Error("Worker unloaded"));
        expect(f.deliver).toHaveBeenCalledTimes(1);
      } finally {
        release.resolve();
      }
      await vi.waitFor(() =>
        expect(f.deliver.mock.calls.map(([event]) => [event.status, event.result])).toEqual([
          ["succeeded", "Earlier reply"],
          [status, result],
        ]),
      );
      await vi.waitFor(async () => {
        expect(await f.assignments()).toEqual([]);
        expect(storedReceipts(f)).toEqual([]);
      });
    },
  );
  it("keeps revocation when only history supplies the queued reply", async () => {
    const { f, client, parent, stopped } = await queueBehindInterruptedTurn();
    onTestFinished(() => {
      parent.closeCaller();
      client.close();
    });
    await client.startTurn("third-turn");
    const source = await captureSource(client, "child-thread", "parent-thread", "third-turn");
    assert(source);
    try {
      source.cancel();
      await client.notify({ method: "thread/closed", params: { threadId: "child-thread" } });
      client.setThreadRead(
        "child-thread",
        prependHistory(finalHistory("third-turn", "Raw worker output"), stopped),
      );
      const next = await parent.registerAgain();
      await next.ready;
      await next.unregister();
    } finally {
      source.release();
    }
    await vi.waitFor(() =>
      expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          childSessionKey: "codex-thread:child-thread:turn:third-turn",
          status: "cancelled",
          result: "Native model execution authority was revoked.",
        }),
      ),
    );
    await vi.waitFor(async () => {
      expect(await f.assignments()).toEqual([]);
      expect(storedReceipts(f)).toEqual([]);
    });
  });

  async function reconnectDuringRetirement({
    f,
    client,
    parent,
  }: Awaited<ReturnType<typeof queueBehindInterruptedTurn>>) {
    const committed = createDeferred<void>();
    const release = createDeferred<void>();
    onTestFinished(() => release.resolve());
    interceptMutation(f, async (mutation, commit) => {
      const applied = await commit();
      if (
        applied &&
        mutation.kind === "consume-native-subagent-assignment" &&
        mutation.assignment.nativeTurnId === "followup-turn"
      ) {
        committed.resolve();
        await release.promise;
      }
      return applied;
    });
    await client.startTurn("third-turn");
    await committed.promise;
    const restore = vi.spyOn(CodexNativeSubagentAssignmentInventory.prototype, "restore");
    const drop = vi.spyOn(CodexNativeSubagentSubmissionOwner.prototype, "dropInterrupted");
    onTestFinished(() => {
      restore.mockRestore();
      drop.mockRestore();
    });
    const peer = await parent.registerAgain();
    try {
      await vi.waitFor(() => expect(restore).toHaveBeenCalled());
    } finally {
      release.resolve();
    }
    await peer.ready;
    await peer.unregister();
    expect(drop.mock.calls.map(([, receipt]) => receipt.submissionId)).toEqual(["followup-turn"]);
  }

  it.each(["completed", "start", "poll", "two interruptions", "reconnect"] as const)(
    "delivers a live successor under its own receipt after interruption (%s)",
    async (source) => {
      const chained = source === "two interruptions";
      const queued = await queueBehindInterruptedTurn(chained);
      const { f, client, parent, stopped } = queued;
      const turnId = chained ? "fourth-turn" : "third-turn";
      const runId = `codex-thread:child-thread:turn:${turnId}`;
      const events: string[] = [];
      const unsubscribe = onAgentEvent((event) => {
        if (event.stream === "assistant" && event.data.delta === "Continuing") {
          events.push(event.runId);
        }
      });
      onTestFinished(() => {
        unsubscribe();
        parent.closeCaller();
        client.close();
      });
      const prior = chained
        ? prependHistory(threadRead({ turnId: "third-turn", status: "interrupted" }), stopped)
        : stopped;
      const history =
        source === "completed"
          ? finalHistory(turnId, "Queued reply")
          : threadRead({ turnId, status: "inProgress", threadStatus: "active" });
      client.setThreadRead("child-thread", prependHistory(history, prior));
      if (source === "reconnect") {
        await reconnectDuringRetirement(queued);
      } else if (source === "poll") {
        await vi.advanceTimersByTimeAsync(2_000);
      } else {
        await client.startTurn(turnId);
      }
      if (source !== "completed") {
        await vi.waitFor(async () => {
          expect(await f.assignments()).toMatchObject([{ nativeTurnId: turnId, runId }]);
          expect(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
        });
        await client.notify({
          method: "item/agentMessage/delta",
          params: { threadId: "child-thread", turnId, itemId: "reply", delta: "Continuing" },
        });
        expect(events).toEqual([runId]);
      }
      await completeChild(client, "Queued reply", turnId);
      await vi.waitFor(() =>
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ childSessionKey: runId, result: "Queued reply" }),
        ),
      );
      await vi.waitFor(async () => {
        expect(await f.assignments()).toEqual([]);
        expect(storedReceipts(f)).toEqual([]);
      });
    },
  );

  it.each(["refused twice", "gateway closed"] as const)(
    "bounds the final queued save when storage is unavailable (%s)",
    async (scenario) => {
      const { f, client, parent } = await queueBehindInterruptedTurn();
      await client.startTurn("third-turn");
      const saves: string[] = [];
      interceptMutation(f, async (mutation, commit) => {
        if (
          mutation.kind === "record-native-subagent-assignment" &&
          mutation.assignment.nativeTurnId === "third-turn" &&
          mutation.assignment.recordedCompletion
        ) {
          saves.push(mutation.assignment.recordedCompletion.result);
          if (saves.length === 1 || scenario === "refused twice") {
            return false;
          }
        }
        return commit();
      });
      await completeChild(client, "Third reply", "third-turn");
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(saves).toEqual(["Third reply"]));
      if (scenario === "gateway closed") {
        parent.closeGateway();
      }
      client.close();
      parent.closeCaller();
      await vi.advanceTimersByTimeAsync(30_000);
      const remaining = (await f.assignments())?.find((row) => row.nativeTurnId === "third-turn");
      expect(remaining?.nativeTurnId).toBe("third-turn");
      expect(saves).toHaveLength(scenario === "refused twice" ? 2 : 1);
      expect(remaining?.recordedCompletion).toBeUndefined();
      expect(f.deliver).not.toHaveBeenCalled();
      expect(storedReceipts(f).some((row) => row.submissionId === "third-turn")).toBe(true);
    },
  );

  it("saves a queued reply before client disposal during a blocked predecessor read", async () => {
    const { f, client, parent, stopped } = await queueBehindInterruptedTurn();
    await client.startTurn("third-turn");
    const resumed = prependHistory(finalHistory("continued", "Resumed"), stopped);
    const third = prependHistory(finalHistory("third-turn", "Third reply"), resumed);
    const waiting = holdHistory(client, { first: third });
    const blocked = vi.fn();
    void waiting.entered.then(blocked);
    const release = createDeferred<void>();
    const saving = vi.fn();
    const committed = vi.fn();
    interceptMutation(f, async (mutation, commit) => {
      if (
        mutation.kind === "record-native-subagent-assignment" &&
        mutation.assignment.nativeTurnId === "third-turn" &&
        mutation.assignment.recordedCompletion
      ) {
        saving(mutation.assignment.recordedCompletion.result);
        await release.promise;
        const applied = await commit();
        committed(applied);
        return applied;
      }
      return commit();
    });
    try {
      try {
        await vi.advanceTimersByTimeAsync(2000);
        await vi.waitFor(() => expect(saving).toHaveBeenCalledOnce());
        expect(blocked).toHaveBeenCalledOnce();
        const seen = workerRoster(f, client);
        await completeChild(client, "Late duplicate", "third-turn");
        expect(seen).toEqual([["child-thread", "completed"]]);
        expect(workerRoster(f, client)).toEqual(seen);
      } finally {
        client.close();
        release.resolve();
      }
      expect(blocked).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(committed).toHaveBeenCalledExactlyOnceWith(true));
      expect(saving).toHaveBeenCalledExactlyOnceWith("Third reply");
      expect(
        (await f.assignments())?.find((row) => row.nativeTurnId === "third-turn")
          ?.recordedCompletion?.result,
      ).toBe("Third reply");
      expect(f.deliver).not.toHaveBeenCalled();
    } finally {
      waiting.history.resolve(stopped);
      parent.closeCaller();
    }
    await vi.advanceTimersByTimeAsync(0);
    const full = prependHistory(threadRead({ turnId: "third-turn" }), resumed);
    const peer = createClient();
    onTestFinished(() => peer.close());
    peer.setThreadRead("child-thread", full);
    const next = await f.settle(peer);
    onTestFinished(() => next.closeCaller());
    await vi.waitFor(() =>
      expect(f.deliver.mock.calls.map(([event]) => [event.childSessionKey, event.result])).toEqual([
        ["codex-thread:child-thread:turn:followup-turn", "Resumed"],
        ["codex-thread:child-thread:turn:third-turn", "Third reply"],
      ]),
    );
    expect(await f.assignments()).toEqual([]);
    expect(storedReceipts(f)).toEqual([]);
  });

  it.each([
    "empty",
    "omitted",
    "refused",
    "rejected",
    "refused before close",
    "rejected during close",
    "revoked",
    "failed after revoke",
    "revoked then closed",
  ] as const)(
    "keeps the queued reply behind a resumed turn across client disposal (%s)",
    async (scenario) => {
      const { f, client, parent, stopped } = await queueBehindInterruptedTurn();
      await client.startTurn("third-turn");
      const retry = scenario === "refused" || scenario === "rejected";
      const closing = scenario === "refused before close" || scenario === "rejected during close";
      const release = createDeferred<void>();
      const saves: string[] = [];
      let retired: boolean | undefined;
      interceptMutation(f, async (mutation, commit) => {
        if (
          (retry || closing) &&
          mutation.kind === "record-native-subagent-assignment" &&
          mutation.assignment.nativeTurnId === "third-turn" &&
          mutation.assignment.recordedCompletion
        ) {
          saves.push(mutation.assignment.recordedCompletion.result);
          if (saves.length === 1) {
            if (scenario === "rejected during close") {
              await release.promise;
            }
            if (scenario === "rejected" || scenario === "rejected during close") {
              throw new Error("Temporary storage failure");
            }
            return false;
          }
        }
        const applied = await commit();
        if (
          mutation.kind === "consume-native-subagent-assignment" &&
          mutation.assignment.nativeTurnId === "third-turn"
        ) {
          retired = applied;
        }
        return applied;
      });
      const revoked =
        scenario === "revoked" ||
        scenario === "failed after revoke" ||
        scenario === "revoked then closed";
      const source = revoked
        ? await captureSource(client, "child-thread", "parent-thread", "third-turn")
        : undefined;
      try {
        if (revoked) {
          assert(source);
          source.cancel();
          if (scenario === "revoked then closed") {
            await client.notify({ method: "thread/closed", params: { threadId: "child-thread" } });
          }
        }
        if (scenario === "failed after revoke") {
          await client.completeTurn({
            turnId: "third-turn",
            status: "failed",
            error: "Third worker failed.",
          });
        } else {
          await completeChild(client, "Third reply", "third-turn");
        }
      } finally {
        source?.release();
      }
      await vi.advanceTimersByTimeAsync(0);
      if (retry || closing) {
        await vi.waitFor(() => expect(saves).toHaveLength(1));
        client.setThreadRead("child-thread", new Error("Worker unloaded"));
      }
      if (retry) {
        for (const delay of [2000, 5000, 10000]) {
          await vi.advanceTimersByTimeAsync(delay);
        }
        await vi.waitFor(async () =>
          expect(
            (await f.assignments())?.find((row) => row.nativeTurnId === "third-turn")
              ?.recordedCompletion?.result,
          ).toBe("Third reply"),
        );
      }
      client.close();
      release.resolve();
      parent.closeCaller();
      const result = revoked ? "Native model execution authority was revoked." : "Third reply";
      await vi.waitFor(async () =>
        expect(
          (await f.assignments())?.find((entry) => entry.nativeTurnId === "third-turn")
            ?.recordedCompletion?.result,
        ).toBe(result),
      );
      expect(f.deliver).not.toHaveBeenCalled();
      const resumed = prependHistory(finalHistory("continued", "Resumed"), stopped);
      if (retry || closing) {
        expect(saves).toEqual(["Third reply", "Third reply"]);
      }
      const last = revoked
        ? finalHistory("third-turn", "Raw worker output")
        : threadRead({ turnId: "third-turn" });
      const full = prependHistory(last, resumed);
      const peer = createClient();
      const delayed = scenario === "omitted";
      peer.setThreadRead("child-thread", delayed ? resumed : full);
      const next = await f.register(peer);
      await next.ready;
      if (delayed) {
        assert(await retainCodexAppServerLiveThread(peer.client, "parent-thread", async () => {}));
      }
      await next.unregister();
      if (delayed) {
        expect(storedReceipts(f).some((receipt) => receipt.submissionId === "third-turn")).toBe(
          true,
        );
        expect(
          f.deliver.mock.calls.some(([input]) => input.childSessionKey?.endsWith(":third-turn")),
        ).toBe(false);
        peer.setThreadRead("child-thread", full);
        await vi.advanceTimersByTimeAsync(2_000);
      }
      await vi.waitFor(() => expect(retired).toBe(true));
      const delivered = () =>
        f.deliver.mock.calls.map(([input]) => [input.childSessionKey, input.result]);
      expect(delivered()).toEqual([
        ["codex-thread:child-thread:turn:followup-turn", "Resumed"],
        ["codex-thread:child-thread:turn:third-turn", result],
      ]);
      expect(await f.assignments()).toEqual([]);
      expect(storedReceipts(f)).toEqual([]);
      next.closeCaller();
      peer.close();
      const restart = createClient();
      restart.setThreadRead("child-thread", full);
      await f.settle(restart);
      expect(f.deliver).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    "same parent",
    "rotated parent",
    "second submission",
    "delayed reads",
    "delayed first",
    "delayed second",
    "conflicting receipt",
  ])(
    "retires an interrupted submission with its own receipt before an independent result (%s)",
    async (scenario) => {
      const { f, client, parent } = await startAssignment();
      await completeInForeground(client);
      await submitFollowup(client);
      await parent.unregister();
      parent.closeCaller();
      client.close();
      const [pending] = (await f.assignments()) ?? [];
      assert(pending?.submission);
      const { second } = initialAndRecorded(f);
      const conflict = scenario === "conflicting receipt";
      const delay = scenario.startsWith("delayed ");
      const submitted = scenario === "second submission" || delay;
      const receipt = {
        ...pending.submission,
        callId: "another",
        submissionId: submitted ? second.nativeTurnId : pending.submission.submissionId,
      };
      const newer = submitted ? { ...second, submission: receipt } : second;
      await f.record(newer);
      if (submitted || conflict) {
        expect(
          await f.store.mutate(
            f.identity,
            { kind: "record-native-subagent-submission", owner: f.historyOwner(), receipt },
            () => {},
          ),
        ).toBe(true);
      }
      const rotated = scenario === "rotated parent";
      const owner = rotated ? f.historyOwner("rotated-parent") : f.historyOwner();
      if (rotated) {
        await f.rotate(owner.parentThreadId);
      }
      const receipts = await f.submissions(owner);
      expect(receipts).toHaveLength(rotated ? 0 : submitted || conflict ? 2 : 1);
      const full = prependHistory(
        prependHistory(
          finalHistory(second.nativeTurnId, "Independent"),
          threadRead({ turnId: "followup-turn", status: "interrupted" }),
        ),
        finalHistory("child-turn", "Native result"),
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        const next = createClient();
        const pendingReads = createDeferred<History>();
        let reads = 0;
        const hold = delay && attempt === 0;
        next.setThreadReadFactory("child-thread", ({ includeTurns }) => {
          if (!includeTurns) {
            return emptyHistory();
          }
          return hold &&
            ++reads <= receipts.length &&
            (scenario === "delayed reads" || reads === (scenario === "delayed second" ? 2 : 1))
            ? pendingReads.promise
            : full;
        });
        try {
          await f.settle(next, owner);
          if (hold) {
            expect(reads).toBeGreaterThan(receipts.length);
            pendingReads.resolve(full);
            await vi.advanceTimersByTimeAsync(0);
          }
          if (conflict) {
            expect(f.deliver).not.toHaveBeenCalled();
            expect(await f.assignments(owner)).toEqual([pending, newer]);
            expect(await f.submissions(owner)).toEqual(receipts);
            continue;
          }
          expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ childSessionKey: second.runId, result: "Independent" }),
          );
          expect(await f.assignments(owner)).toEqual([]);
          expect(await f.submissions(owner)).toEqual([]);
        } finally {
          pendingReads.resolve(full);
          next.close();
        }
      }
    },
  );

  it("releases a detached worker without independent observation and leaves both rows recoverable", async () => {
    const { f, client, parent, message, full, later } = await recordedPair();
    expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(true);
    await observeWait(client, "receipt", { status: "completed", message });
    const read = vi.fn(() => emptyHistory());
    client.setThreadReadFactory("child-thread", read);
    await parent.unregister();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(read).not.toHaveBeenCalled();
    expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(false);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(await f.assignments()).toHaveLength(2);
    const restart = createClient();
    restart.setThreadRead("child-thread", full);
    const resumed = await f.register(restart);
    await resumed.ready;
    resumed.bindTurn("parent-turn");
    await observeWait(restart, "replayed", { status: "completed", message });
    await resumed.unregister();
    expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([later.runId]);
    expect(await f.assignments()).toEqual([]);
  });

  it.each(["ordered", "reversed"])(
    "admits the active successor after a foreground wait consumed its predecessor (%s)",
    async (order) => {
      const f = await fixture();
      const { first, second } = initialAndRecorded(f);
      const earlier = {
        ...first,
        runId: first.runId + ":turn:first-turn",
        nativeTurnId: "first-turn",
      };
      for (const row of order === "ordered" ? [earlier, second] : [second, earlier]) {
        await f.record(row);
      }
      const { client, parent, history } = await pauseRecovery(f);
      onTestFinished(() => closeAssignment(parent, client));
      parent.bindTurn("parent-turn");
      await observeWait(client, "receipt", { status: "completed", message: "First result" });
      history.resolve(
        prependHistory(
          threadRead({ turnId: second.nativeTurnId, status: "inProgress", threadStatus: "active" }),
          finalHistory(earlier.nativeTurnId, "First result"),
        ),
      );
      await parent.ready;
      expect(await f.assignments()).toEqual([second]);
      const read = vi.fn(() => {
        throw new Error("History offline");
      });
      client.setThreadReadFactory("child-thread", read);
      await client.startTurn(earlier.nativeTurnId);
      await completeChild(client, "First result", earlier.nativeTurnId);
      expect(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
      await client.startTurn(second.nativeTurnId);
      await completeChild(client, "Worker notification", second.nativeTurnId);
      expect(workerRoster(f, client)).toEqual([["child-thread", "completed"]]);
      expect(parent.listPendingChildren()).toContainEqual(
        expect.objectContaining({ runId: second.runId, state: "completing" }),
      );
      await parent.unregister();
      await vi.advanceTimersByTimeAsync(0);
      expect(read).not.toHaveBeenCalled();
      expect(f.deliver.mock.calls.map(([input]) => [input.childSessionKey, input.result])).toEqual([
        [second.runId, "Worker notification"],
      ]);
      expect(await f.assignments()).toEqual([]);
    },
  );

  async function restoreActiveSuccessor(order: string) {
    const f = await fixture();
    const { recorded, second } = initialAndRecorded(f);
    const earlier = {
      ...recorded,
      runId: "codex-thread:child-thread:turn:first-turn",
      nativeTurnId: "first-turn",
    };
    for (const row of order.endsWith("ordered") ? [earlier, second] : [second, earlier]) {
      await f.record(row);
    }
    const client = createClient();
    client.setThreadRead("child-thread", emptyHistory());
    const parent = await f.register(client);
    onTestFinished(() => closeAssignment(parent, client));
    await parent.ready;
    parent.bindTurn("parent-turn");
    assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
    await parent.unregister();
    expect(await f.assignments()).toEqual([second]);
    const head = threadRead({
      turnId: second.nativeTurnId,
      status: "inProgress",
      threadStatus: "active",
    });
    client.setThreadRead("child-thread", head);
    const original = client.request.getMockImplementation();
    assert(original);
    let olderReads = 0;
    if (order.startsWith("paginated")) {
      client.setThreadRead("child-thread", {
        thread: { ...head.thread, historyMode: "paginated", turns: [] },
      });
      client.request.mockImplementation(async (method, params, options) => {
        if (method === "thread/turns/list") {
          if ((params as { cursor?: string }).cursor) {
            olderReads++;
            throw new Error("Predecessor page offline");
          }
          return {
            data: [{ id: second.nativeTurnId, status: "inProgress", items: [] }],
            nextCursor: "older",
          };
        }
        return original(method, params, options);
      });
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(olderReads).toBe(0);
    client.request.mockImplementation(original);
    expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([earlier.runId]);
    return { f, client, earlier, second, recorded };
  }

  it.each(["ordered", "reversed", "paginated ordered", "paginated reversed"])(
    "uses the active turn after delivering its saved predecessor (%s)",
    async (order) => {
      const { f, client, earlier, second, recorded } = await restoreActiveSuccessor(order);
      const read = vi.fn(() => {
        throw new Error("History offline");
      });
      client.setThreadReadFactory("child-thread", read);
      await completeChild(client, "Worker notification", second.nativeTurnId);
      await vi.advanceTimersByTimeAsync(0);
      expect(read).not.toHaveBeenCalled();
      expect(f.deliver.mock.calls.map(([input]) => [input.childSessionKey, input.result])).toEqual([
        [earlier.runId, recorded.recordedCompletion.result],
        [second.runId, "Worker notification"],
      ]);
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each(["ordered", "reversed"])(
    "keeps a successor deliverable when a new wait matches an announced reply (%s)",
    async (order) => {
      const { f, client, earlier, second, recorded } = await restoreActiveSuccessor(order);
      const next = await f.register(client);
      onTestFinished(() => closeAssignment(next, client));
      await next.ready;
      next.bindTurn("next-parent-turn");
      const message = recorded.recordedCompletion.result;
      await completeChild(client, message, second.nativeTurnId);
      await client.item(
        collabItem("wait", ["child-thread"], {
          id: "fresh",
          agentsStates: { "child-thread": { status: "completed", message } },
        }),
        "next-parent-turn",
      );
      await next.unregister();
      expect(f.deliver.mock.calls.map(([input]) => [input.childSessionKey, input.result])).toEqual([
        [earlier.runId, message],
        [second.runId, message],
      ]);
      expect(await f.assignments()).toEqual([]);
      await f.settle(createClient());
      expect(f.deliver).toHaveBeenCalledTimes(2);
    },
  );

  it("observes an unresolved follow-up only until the consumed worker subscription expires", async () => {
    const f = await fixture();
    vi.useFakeTimers({ shouldClearNativeTimers: true });
    const { first, second } = initialAndRecorded(f);
    const later = {
      ...second,
      submission: {
        parentTurnId: "parent-turn",
        callId: "send-input",
        childThreadId: first.childThreadId,
        submissionId: second.nativeTurnId,
        predecessorRunId: first.runId,
        predecessorNativeTurnId: "first-turn",
      },
    };
    await f.record(first);
    await f.record(later);
    const client = createClient();
    const history = finalHistory("first-turn", "First result");
    client.setThreadRead("child-thread", history);
    const parent = await f.register(client);
    onTestFinished(() => closeAssignment(parent, client));
    await parent.ready;
    parent.bindTurn("parent-turn");
    await observeWait(client, "wait", { status: "completed", message: "First result" });
    await vi.advanceTimersByTimeAsync(0);
    expect(await f.assignments()).toEqual([later]);
    await parent.unregister();
    expect(hasCodexAppServerLiveThread(client.client, "parent-thread")).toBe(false);
    expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(false);
    expect(hasCodexAppServerLiveThread(client.client, "child-thread")).toBe(true);
    const read = vi.fn(() => history);
    client.setThreadReadFactory("child-thread", read);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(read).toHaveBeenCalled();
    expect(hasCodexAppServerLiveThread(client.client, "child-thread")).toBe(false);
    read.mockClear();
    await vi.advanceTimersByTimeAsync(2 * 300_000);
    expect(read).not.toHaveBeenCalled();
    expect(f.deliver).not.toHaveBeenCalled();
    expect(await f.assignments()).toEqual([later]);
  });

  it("discards an inventory read that raced a detached delivery", async () => {
    const { f, client, parent, full } = await recordedPair();
    assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
    let observe = false;
    client.setThreadReadFactory("child-thread", () => {
      observe = true;
      return full;
    });
    const read = f.store.readNativeSubagentAssignments!.bind(f.store);
    const release = createDeferred<void>();
    let suspended = false;
    vi.spyOn(f.store, "readNativeSubagentAssignments").mockImplementation(async (...args) => {
      const rows = await read(...args);
      if (observe && !suspended) {
        suspended = true;
        await release.promise;
      }
      return rows;
    });
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(suspended).toBe(true);
      await parent.unregister();
      expect(await f.assignments()).toEqual([]);
      expect(f.deliver).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(await f.assignments()).toEqual([]);
  });

  it.each(["both pending", "later consumed", "newer active", "newer complete"])(
    "checks the next predecessor after metadata only (%s)",
    async (scenario) => {
      const consumed = scenario === "later consumed";
      const { f, client, later, full, message } = await recordedPair({
        distinct: consumed,
      });
      if (consumed) {
        await observeWait(client, "receipt", { status: "completed", message });
        await vi.advanceTimersByTimeAsync(0);
        expect(await f.assignments()).toHaveLength(1);
      }
      const live = scenario.startsWith("newer");
      if (live) {
        await client.item(collabItem("sendInput", ["child-thread"], { id: "third" }));
        await client.sendInputOutput({ callId: "third", submissionId: "third-turn" });
        await client.startTurn("third-turn");
        if (scenario === "newer complete") {
          await completeChild(client, "Third result", "third-turn");
        }
      }
      client.setThreadRead("child-thread", full);
      await vi.advanceTimersByTimeAsync(2_000);
      if (scenario === "newer active") {
        await completeChild(client, "Third result", "third-turn");
      }
      await submitFollowup(client);
      const receipt = (await f.submissions())?.find((row) => row.submissionId === "followup-turn");
      expect(receipt).toMatchObject({
        predecessorRunId: live ? "codex-thread:child-thread:turn:third-turn" : later.runId,
        predecessorNativeTurnId: live ? "third-turn" : later.nativeTurnId,
      });
    },
  );

  it.each(["different", "equal", "unknown"])(
    "does not transfer a wait to a later turn at the start of a partial history (%s)",
    async (result) => {
      const f = await detachedAssignment(false);
      const [saved] = (await f.assignments()) ?? [];
      assert(saved && !saved.nativeTurnId);
      const { second } = initialAndRecorded(f);
      const client = createClient();
      client.setThreadRead("child-thread", new Error("history not ready"));
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      parent.bindTurn("parent-turn");
      await observeWait(client, "early", { status: "completed", message: "First result" });
      await consumeAssignment(f, saved);
      expect(await f.record(second)).toBe(true);
      const latest = result === "different" ? "Another answer" : "First result";
      client.setThreadRead("child-thread", finalHistory(second.nativeTurnId, latest));
      if (result === "unknown") {
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await f.assignments()).toEqual([second]);
        expect(workerRoster(f, client)).not.toContainEqual(["child-thread", "completed"]);
      }
      setOldestTurn(client, "first-turn");
      await vi.advanceTimersByTimeAsync(result === "unknown" ? 5_000 : 2_000);
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result])).toEqual([
        [second.runId, latest],
      ]);
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each(["first", "last", "unavailable", "wrong state"])(
    "keeps an unbound request when a partial history starts with another interruption (%s)",
    async (mode) => {
      const f = await fixture({ sqlite: true });
      const { first, second } = initialAndRecorded(f);
      const rows = mode === "last" ? [second, first] : [first, second];
      for (const row of rows) {
        expect(await f.record(row)).toBe(true);
      }
      const client = createClient();
      const tail = () =>
        prependHistory(
          finalHistory(second.nativeTurnId, "Later reply"),
          threadRead({ turnId: "middle", status: "interrupted" }),
        );
      client.setThreadRead("child-thread", tail());
      if (mode !== "unavailable") {
        setOldestTurn(client, mode === "wrong state" ? "middle" : "first-turn");
      }
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      expect(await f.assignments()).toEqual(rows);
      client.setThreadRead(
        "child-thread",
        prependHistory(tail(), finalHistory("first-turn", "First reply")),
      );
      await vi.advanceTimersByTimeAsync(7_000);
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result])).toEqual([
        [first.runId, "First reply"],
        [second.runId, "Later reply"],
      ]);
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each([
    "initial first",
    "initial last",
    "named first",
    "named last",
    "successor alone",
    "shorter refresh",
    "later interruption",
    "matching wait",
    "different wait",
    "competing binding",
  ])("remembers a retired interruption without reassigning the reply (%s)", async (scenario) => {
    const f = await fixture();
    const { first, second } = initialAndRecorded(f);
    const current = {
      ...first,
      nativeTurnId: "first-turn",
      runId: first.runId + ":turn:first-turn",
    };
    const earlier = scenario.startsWith("named") ? current : first;
    const rows =
      scenario === "successor alone" || scenario === "later interruption"
        ? [second]
        : [earlier, second];
    for (const row of scenario.endsWith("last") ? rows.toReversed() : rows) {
      await f.record(row);
    }
    const client = createClient();
    setOldestTurn(client, current.nativeTurnId, "interrupted");
    const done = finalHistory(second.nativeTurnId, "For second");
    const history = prependHistory(
      finalHistory(second.nativeTurnId, "For second"),
      threadRead({ turnId: current.nativeTurnId, status: "interrupted" }),
    );
    const waited = scenario.endsWith("wait");
    let partial = waited;
    let reads = 0;
    client.setThreadReadFactory("child-thread", () => {
      if (partial) {
        return emptyHistory();
      }
      reads++;
      return (reads > 1 && scenario === "shorter refresh") ||
        (reads === 1 && scenario === "later interruption")
        ? done
        : history;
    });
    const store = f.newBindingStore();
    let inserted = false;
    if (scenario === "competing binding") {
      interceptMutation({ ...f, store }, async (mutation, commit) => {
        if (
          !inserted &&
          mutation.kind === "consume-native-subagent-assignment" &&
          mutation.supersededBy
        ) {
          inserted = true;
          await f.record(current);
        }
        return commit();
      });
    }
    const parent = await f.register(client, f.historyOwner(), undefined, undefined, {
      bindingStore: store,
    });
    onTestFinished(() => closeAssignment(parent, client));
    await parent.ready;
    parent.bindTurn("parent-turn");
    if (scenario === "competing binding") {
      expect(inserted).toBe(true);
      await parent.unregister();
      expect(f.deliver).not.toHaveBeenCalled();
      expect(await f.assignments()).toEqual([...rows, current]);
      return;
    }
    if (waited) {
      await observeWait(client, "early", {
        status: "completed",
        message: scenario === "matching wait" ? "For second" : "Other",
      });
      partial = false;
      await vi.advanceTimersByTimeAsync(2_000);
    }
    if (scenario === "later interruption") {
      const again = await parent.registerAgain();
      await again.ready;
      await again.unregister();
    }
    if (scenario === "shorter refresh" || scenario === "later interruption") {
      expect(reads).toBeGreaterThan(1);
    }
    if (!waited) {
      expect(await f.assignments()).toEqual([second]);
      expect(workerRoster(f, client)).toEqual([["child-thread", "completed"]]);
      await client.startTurn(current.nativeTurnId);
      expect(workerRoster(f, client)).toEqual([["child-thread", "completed"]]);
      await client.completeTurn({ turnId: current.nativeTurnId, status: "interrupted" });
    }
    await parent.unregister();
    const expected = scenario === "matching wait" ? [] : [[second.runId, "For second"]];
    const delivered = () =>
      f.deliver.mock.calls.map(([event]) => [event.childSessionKey, event.result]);
    expect(delivered()).toEqual(expected);
    expect(await f.assignments()).toEqual([]);
    client.close();
    const restart = createClient();
    onTestFinished(() => restart.close());
    restart.setThreadRead("child-thread", history);
    await f.settle(restart);
    expect(delivered()).toEqual(expected);
  });

  it.each([
    "earlier",
    "second-turn",
    "failed",
    "followup-turn",
    "partial start",
    "partial completion",
    "partial pair",
    "active",
    "unbound",
    "unknown oldest",
    "confirmed alias",
  ] as const)(
    "keeps the acknowledged successor settled after a delayed start (%s)",
    async (mode) => {
      const f = await fixture({ sqlite: true });
      const { first, second, recorded } = initialAndRecorded(f);
      const earlier = {
        ...second,
        runId: "codex-thread:child-thread:turn:earlier",
        nativeTurnId: "earlier",
      };
      const failed = mode === "failed";
      const unbound = mode === "unbound" || mode === "unknown oldest" || mode === "confirmed alias";
      const pending = unbound ? first : earlier;
      await f.record(pending);
      await f.record(
        failed
          ? {
              ...recorded,
              recordedCompletion: { ...recorded.recordedCompletion, status: "failed" },
            }
          : recorded,
      );
      const previous = createClient();
      previous.setThreadRead("child-thread", emptyHistory());
      const old = await f.settle(previous);
      await vi.advanceTimersByTimeAsync(0);
      old.closeCaller();
      previous.close();
      expect(f.deliver).toHaveBeenCalledOnce();
      expect(await f.assignments()).toEqual([pending]);
      const client = createClient();
      const partial = threadRead({ turnId: earlier.nativeTurnId, status: "interrupted" });
      const delivered = () => finalHistory(second.nativeTurnId, recorded.recordedCompletion.result);
      const stale = threadRead({ turnId: second.nativeTurnId, status: "inProgress" });
      if (mode === "confirmed alias") {
        setOldestTurn(client, second.nativeTurnId);
      } else if (mode === "unbound") {
        setOldestTurn(client, earlier.nativeTurnId);
      }
      client.setThreadRead(
        "child-thread",
        unbound ? delivered() : mode === "active" ? prependHistory(stale, partial) : partial,
      );
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      parent.bindTurn("parent-turn");
      const status = () => workerRoster(f, client);
      if (mode === "partial start" || mode === "partial pair") {
        await client.startTurn(second.nativeTurnId);
      }
      await vi.advanceTimersByTimeAsync(0);
      if (mode === "partial pair" || mode === "partial completion") {
        await completeChild(client, recorded.recordedCompletion.result, second.nativeTurnId);
        await vi.advanceTimersByTimeAsync(0);
      }
      if (mode === "confirmed alias") {
        await parent.unregister();
        expect(await f.assignments()).toEqual([]);
        expect(f.deliver).toHaveBeenCalledOnce();
        return;
      }
      expect(await f.assignments()).toEqual([pending]);
      const row = f.state.lookup(bindingStoreKey(f.identity));
      assert(row?.state === "active");
      expect(row.nativeSubagentAcknowledgements).toEqual({ version: 1, assignments: [second] });
      expect(f.deliver).toHaveBeenCalledOnce();
      if (unbound) {
        client.setThreadRead(
          "child-thread",
          prependHistory(delivered(), finalHistory(earlier.nativeTurnId, "First reply")),
        );
        await vi.advanceTimersByTimeAsync(7_000);
        await parent.unregister();
        expect(f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result])).toEqual([
          [second.runId, recorded.recordedCompletion.result],
          [first.runId, "First reply"],
        ]);
        expect(await f.assignments()).toEqual([]);
        return;
      }
      if (mode !== "active") {
        expect(status()).toEqual([["child-thread", "interrupted"]]);
      }
      const successor = failed
        ? threadRead({ turnId: second.nativeTurnId, status: "failed", error: "Worker failed" })
        : delivered();
      client.setThreadRead("child-thread", prependHistory(successor, partial));
      const peer = await f.register(client);
      onTestFinished(() => closeAssignment(peer, client));
      await peer.ready;
      await peer.unregister();
      await vi.advanceTimersByTimeAsync(0);
      const ended = mode === "active" ? [] : [["child-thread", failed ? "failed" : "completed"]];
      expect(status()).toEqual(ended);
      expect(await f.assignments()).toEqual([]);
      if (mode === "followup-turn") {
        await submitFollowup(client);
        expect(await f.submissions()).toMatchObject([
          { predecessorRunId: second.runId, predecessorNativeTurnId: second.nativeTurnId },
        ]);
        await client.startTurn(mode);
        expect(status()).toEqual([["child-thread", "running"]]);
        await completeChild(client, "Next answer", mode);
      } else {
        await client.startTurn(mode === "earlier" ? mode : second.nativeTurnId);
        await vi.advanceTimersByTimeAsync(0);
        expect(await f.assignments()).toEqual([]);
        expect(status()).toEqual(ended);
        if (mode === "second-turn") {
          await completeChild(client, recorded.recordedCompletion.result, mode);
        }
      }
      await parent.unregister();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([
        second.runId,
        ...(mode === "followup-turn" ? ["codex-thread:child-thread:turn:followup-turn"] : []),
      ]);
      expect(await f.assignments()).toEqual([]);
    },
  );

  it.each([
    { active: false, prior: 0, offline: false },
    { active: false, prior: 99, offline: false },
    { active: true, prior: 0, offline: false },
    { active: true, prior: 99, offline: false },
    { active: true, prior: 99, offline: true },
  ])(
    "keeps interrupted turns from restarting a resumed worker (active=$active, preceding=$prior, offline=$offline)",
    async ({ active, prior, offline }) => {
      const f = await fixture();
      const { first } = initialAndRecorded(f);
      expect(await f.record({ ...first, nativeTurnId: "resumed-turn" })).toBe(true);
      const client = createClient();
      const { thread } = emptyHistory();
      client.setThreadRead(first.childThreadId, {
        thread: { ...thread, historyMode: "paginated" },
      });
      const request = client.request.getMockImplementation();
      assert(request);
      let status = active ? "inProgress" : "completed";
      const turns = vi.fn();
      const interrupted = (id: string) => ({ id, status: "interrupted", items: [] });
      client.request.mockImplementation(async (method, params, options) => {
        if (method === "thread/turns/list") {
          const cursor = (params as { cursor?: string }).cursor;
          turns(cursor);
          if (cursor) {
            if (offline) {
              throw new Error("interruptions unavailable");
            }
            return {
              data: [interrupted("first-turn"), { id: "prior", status: "completed", items: [] }],
              nextCursor: "unrelated",
            };
          }
          return {
            data: [
              { id: "resumed-turn", status, items: [] },
              ...Array.from({ length: prior }, (_, i) => interrupted(`middle-${i}`)),
            ],
            nextCursor: "older",
          };
        }
        if (method === "thread/items/list") {
          return {
            data: [
              { turnId: "resumed-turn", item: agentMessage("a", "Resumed result", "final_answer") },
            ],
          };
        }
        return request(method, params, options);
      });
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      parent.bindTurn("parent-turn");
      if (active) {
        expect(workerRoster(f, client)).toEqual([["child-thread", "running"]]);
        status = "completed";
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(workerRoster(f, client)).toEqual([["child-thread", "completed"]]);
      if (!offline) {
        await client.startTurn("first-turn");
        expect(workerRoster(f, client)).toEqual([["child-thread", "completed"]]);
      }
      expect(turns.mock.calls).toEqual(
        active ? [[undefined], ["older"], [undefined]] : [[undefined], ["older"]],
      );
    },
  );

  it("ignores delayed starts from the interrupted history of a resumed worker", async () => {
    const { f, client, parent: first } = await startAssignment(false);
    await first.unregister();
    setOldestTurn(client, "child-turn", "interrupted");
    client.setThreadRead(
      "child-thread",
      prependHistory(
        finalHistory("resumed-turn", "Resumed result"),
        prependHistory(
          threadRead({ turnId: "middle-turn", status: "interrupted" }),
          threadRead({ turnId: "child-turn", status: "interrupted" }),
        ),
      ),
    );
    const parent = await f.register(client);
    onTestFinished(() => closeAssignment(parent, client));
    await parent.ready;
    parent.bindTurn("parent-turn");
    const status = () => workerRoster(f, client);
    expect(status()).toEqual([["child-thread", "completed"]]);
    for (const turnId of ["child-turn", "middle-turn"]) {
      await client.startTurn(turnId);
      expect.soft(status()).toEqual([["child-thread", "completed"]]);
      await client.completeTurn({ turnId, status: "interrupted" });
    }
    await client.startTurn("resumed-turn");
    await completeChild(client, "Resumed result", "resumed-turn");
    expect.soft(status()).toEqual([["child-thread", "completed"]]);
    await submitFollowup(client);
    expect(
      (await f.submissions())?.find((row) => row.submissionId === "followup-turn"),
    ).toMatchObject({
      predecessorNativeTurnId: "resumed-turn",
    });
  });

  it.each([
    "active",
    "active before retry",
    "active partial retry",
    "active partial retry ordered",
    "active delayed start",
    "active delayed start ordered",
    "active queued start",
    "active queued start ordered",
    "active missing delayed start",
    "active missing delayed start ordered",
    "active missing submitted",
    "active missing submitted ordered",
    "active missing submitted same ordered",
    "active missing",
    "active missing ordered",
    "active missing older page",
    "active missing older page ordered",
    "active missing same",
    "active missing same ordered",
    "active missing distinct",
    "active missing distinct ordered",
    "failed",
    "failed consumed",
    "failed ordered",
    "failed first read",
  ] as const)(
    "restores the verified current worker in notifications and the roster (%s)",
    async (scenario) => {
      const f = await fixture();
      const { recorded, second } = initialAndRecorded(f);
      const missing = scenario.includes("missing");
      const submitted = scenario.includes("submitted");
      const partial = scenario.includes("partial retry");
      const same = scenario.includes("same");
      const waited = same || scenario.includes("distinct");
      const earlier = {
        ...recorded,
        recordedCompletion: missing ? undefined : recorded.recordedCompletion,
        runId: "codex-thread:child-thread:turn:first-turn",
        nativeTurnId: "first-turn",
        ...(submitted
          ? {
              submission: {
                parentTurnId: "parent-turn",
                callId: "earlier-input",
                childThreadId: second.childThreadId,
                submissionId: "first-turn",
                predecessorRunId: "codex-thread:child-thread:turn:prior-turn",
                predecessorNativeTurnId: "prior-turn",
              },
            }
          : {}),
      };
      const active = scenario.startsWith("active");
      const later = active
        ? second
        : {
            ...recorded,
            recordedCompletion: {
              ...recorded.recordedCompletion,
              status: "failed" as const,
              result: "Worker failed",
            },
          };
      for (const row of scenario.endsWith("ordered") ? [earlier, later] : [later, earlier]) {
        await f.record(row);
      }
      const client = createClient();
      const first = finalHistory(
        earlier.nativeTurnId,
        same ? "Worker notification" : recorded.recordedCompletion.result,
      );
      if (submitted) {
        prependHistory(first, finalHistory("prior-turn", "Prior result"));
      }
      const last = () =>
        threadRead({
          turnId: later.nativeTurnId,
          ...(active
            ? { status: "inProgress", threadStatus: "active" }
            : { status: "failed", error: "Worker failed" }),
        });
      const full = prependHistory(last(), first);
      client.setThreadRead(
        "child-thread",
        partial
          ? emptyHistory()
          : active
            ? last()
            : scenario === "failed first read"
              ? full
              : first,
      );
      const olderPage = scenario.includes("older page");
      let olderReads = 0;
      const original = client.request.getMockImplementation();
      assert(original);
      if (olderPage) {
        client.setThreadRead("child-thread", {
          thread: { ...last().thread, historyMode: "paginated", turns: [] },
        });
        client.request.mockImplementation(async (method, params, options) => {
          if (method === "thread/turns/list") {
            if ((params as { cursor?: string }).cursor) {
              olderReads++;
              throw new Error("earlier assignment unavailable");
            }
            return {
              data: [{ id: later.nativeTurnId, status: "inProgress", items: [] }],
              nextCursor: "missing",
            };
          }
          return original(method, params, options);
        });
      }
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      parent.bindTurn("parent-turn");
      const consumed = scenario === "failed consumed";
      if (olderPage) {
        expect(olderReads).toBeGreaterThan(0);
        client.request.mockImplementation(original);
      }
      if (consumed) {
        await observeWait(client, "receipt", { status: "errored", message: "Worker failed" });
        await vi.advanceTimersByTimeAsync(0);
        expect(await f.assignments()).toMatchObject([{ runId: earlier.runId }]);
      }
      const status = () => workerRoster(f, client);
      client.setThreadRead("child-thread", partial ? last() : full);
      const delayed = scenario.includes("delayed start");
      const queued = scenario.includes("queued start");
      if (queued) {
        await client.startTurn(earlier.nativeTurnId);
        await completeChild(client, recorded.recordedCompletion.result, earlier.nativeTurnId);
        await client.startTurn(later.nativeTurnId);
      }
      if (
        (!missing || delayed) &&
        scenario !== "active before retry" &&
        scenario !== "failed first read"
      ) {
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect.soft(status()).toEqual([["child-thread", active ? "running" : "failed"]]);
      if (active) {
        const read = vi.fn(() => {
          throw new Error("History offline");
        });
        client.setThreadReadFactory("child-thread", read);
        if (delayed) {
          await client.startTurn(earlier.nativeTurnId);
          await completeChild(client, recorded.recordedCompletion.result, earlier.nativeTurnId);
          expect.soft(status()).toEqual([["child-thread", "running"]]);
          await client.startTurn(later.nativeTurnId);
          expect.soft(status()).toEqual([["child-thread", "running"]]);
        }
        if (waited) {
          await observeWait(client, "early", {
            status: "completed",
            message: "Worker notification",
          });
        }
        await completeChild(client, "Worker notification", later.nativeTurnId);
        expect.soft(read).not.toHaveBeenCalled();
        expect.soft(status()).toEqual([["child-thread", "completed"]]);
        expect
          .soft(parent.listPendingChildren())
          .toContainEqual(expect.objectContaining({ runId: later.runId, state: "completing" }));
      }
      if (missing && !delayed) {
        expect.soft(await f.assignments()).toHaveLength(2);
        client.setThreadRead(
          "child-thread",
          prependHistory(finalHistory(later.nativeTurnId, "Worker notification"), first),
        );
        await vi.advanceTimersByTimeAsync(2_000);
      }
      await submitFollowup(client);
      const receipt = (await f.submissions())?.find((row) => row.submissionId === "followup-turn");
      expect.soft(receipt).toMatchObject({
        predecessorRunId: later.runId,
        predecessorNativeTurnId: later.nativeTurnId,
      });
      if (queued) {
        await client.startTurn("followup-turn");
        await completeChild(client, "Next result", "followup-turn");
      }
      await parent.unregister();
      if (queued) {
        expect(f.deliver.mock.calls.map(([input]) => input.result).toSorted()).toEqual(
          [recorded.recordedCompletion.result, "Worker notification", "Next result"].toSorted(),
        );
        expect(await f.assignments()).toEqual([]);
        return;
      }
      expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey).toSorted()).toEqual(
        consumed || scenario.includes("distinct")
          ? [earlier.runId]
          : same
            ? [later.runId]
            : [earlier.runId, later.runId].toSorted(),
      );
      if (!consumed && !scenario.includes("distinct")) {
        expect(
          f.deliver.mock.calls.find(([input]) => input.childSessionKey === later.runId)?.[0].result,
        ).toEqual(active ? "Worker notification" : "Worker failed");
      }
    },
  );

  it("delivers a live result despite a matching message from an unknown worker path", async () => {
    const { f, client, parent } = await startAssignment();
    try {
      await notifyChildStarted(client, "parent-thread", "child-thread", "/root/other");
      await completeChild(client, "The build passed.");
      await client.notify(deliveredNativeCompletion());
      await parent.unregister();
      expect(f.deliver).toHaveBeenCalledOnce();
      expect(await f.assignments()).toEqual([]);
    } finally {
      await closeAssignment(parent, client);
    }
  });

  it.each(["absent", "different", "matching"])(
    "keeps a recorded reply independently deliverable with %s evidence for a named peer",
    async (evidence) => {
      const f = await fixture();
      const { second, recorded } = initialAndRecorded(f);
      const first = {
        ...second,
        runId: "codex-thread:child-thread:turn:first-turn",
        nativeTurnId: "first-turn",
      };
      await f.record(recorded);
      await f.record(first);
      const client = createClient();
      const missing = evidence === "absent";
      const distinct = evidence === "different";
      const message = recorded.recordedCompletion.result;
      client.setThreadRead(
        "child-thread",
        missing ? emptyHistory() : finalHistory(first.nativeTurnId, distinct ? "Other" : message),
      );
      const parent = await f.register(client);
      try {
        await parent.ready;
        if (distinct) {
          parent.bindTurn("parent-turn");
          await observeWait(client, "wait", { status: "completed", message });
        }
        await parent.unregister();
        const expected = missing
          ? [recorded.runId]
          : distinct
            ? [first.runId]
            : [first.runId, recorded.runId];
        expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey).toSorted()).toEqual(
          expected,
        );
        expect(await f.assignments()).toEqual(missing ? [first] : []);
      } finally {
        await closeAssignment(parent, client);
      }
    },
  );

  it.each([
    "clean",
    "sibling",
    "duplicate sibling",
    "duplicate same worker",
    "same worker",
    "unknown",
    "disagreement",
    "other turn",
    "cancelled",
    "read failure",
  ])("isolates a damaged sibling without taking another turn's reply (%s)", async (mode) => {
    const f = await fixture({ sqlite: true });
    const client = createClient();
    const read = f.store.readNativeSubagentAssignments!.bind(f.store);
    let unavailable = false;
    const bindingStore = {
      ...f.store,
      readNativeSubagentAssignments: async (...args: Parameters<typeof read>) => {
        if (unavailable) {
          throw new Error("storage unavailable");
        }
        return read(...args);
      },
    };
    const bound = createDeferred<boolean>();
    const retired = createDeferred<boolean>();
    const settled = createDeferred<boolean>();
    // Retirement of the interrupted turn precedes the detached successor write.
    // Observe both commits before reopening the binding.
    interceptMutation({ ...f, store: bindingStore }, async (mutation, commit) => {
      const result = await commit();
      if (
        mutation.kind === "record-native-subagent-assignment" &&
        mutation.assignment.nativeTurnId === "child-turn"
      ) {
        bound.resolve(result);
      }
      if (mutation.kind === "consume-native-subagent-assignment" && mutation.supersededBy) {
        retired.resolve(result);
      }
      if (
        mutation.kind === "consume-native-subagent-assignment" &&
        mutation.assignment.nativeTurnId === "second-turn"
      ) {
        settled.resolve(result);
      }
      return result;
    });
    const parent = await f.register(client, f.historyOwner(), undefined, undefined, {
      bindingStore,
    });
    onTestFinished(() => closeAssignment(parent, client));
    await parent.ready;
    parent.bindTurn("parent-turn");
    await f.spawn(client, true);
    expect(await bound.promise).toBe(true);
    const [before] = (await f.assignments()) ?? [];
    assert(before?.nativeTurnId);
    const { second, recorded: saved } = initialAndRecorded(f);
    const recorded = {
      ...saved,
      recordedCompletion: {
        ...saved.recordedCompletion,
        status: "cancelled" as const,
        result: "Cancelled by the requester.",
      },
    };
    const independent = mode === "other turn" || mode === "cancelled";
    if (independent) {
      expect(await f.record(mode === "cancelled" ? recorded : second)).toBe(true);
    }
    const key = bindingStoreKey(f.identity);
    const row = f.state.lookup(key);
    assert(row?.state === "active");
    const other = { ...second, runId: "codex-thread:other", childThreadId: "other" };
    const sibling = { ...other, recordedCompletion: {} };
    const bad =
      mode === "unknown"
        ? {}
        : mode === "same worker"
          ? { ...second, recordedCompletion: {} }
          : mode === "disagreement"
            ? { ...sibling, runId: second.runId }
            : sibling;
    const damageRows =
      mode === "duplicate sibling"
        ? [other, { ...other }]
        : mode === "duplicate same worker"
          ? [before]
          : [bad];
    const damaged = {
      ...row,
      nativeSubagentAssignments: {
        version: 1,
        assignments: [...((await f.assignments()) ?? []), ...damageRows],
      },
    };
    if (mode === "read failure") {
      unavailable = true;
    } else if (mode !== "clean") {
      f.state.register(key, damaged);
    }
    const history = prependHistory(
      finalHistory(second.nativeTurnId, "Latest"),
      threadRead({ turnId: before.nativeTurnId, status: "interrupted" }),
    );
    client.setThreadRead("child-thread", history);
    await vi.advanceTimersByTimeAsync(11_000);
    const isolated = mode === "sibling" || mode === "duplicate sibling" || independent;
    const healthy = mode === "clean" || isolated;
    if (independent) {
      expect(await retired.promise).toBe(true);
    }
    if (healthy) {
      await parent.unregister();
    }
    if (independent) {
      expect(await settled.promise).toBe(true);
    }
    const snapshot = f.state.lookup(key);
    assert(snapshot?.state === "active");
    const expected = [
      [
        independent ? second.runId : before.runId,
        mode === "cancelled" ? recorded.recordedCompletion.result : "Latest",
      ],
    ];
    const events = () => f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result]);
    expect(events()).toEqual(healthy ? expected : []);
    if (isolated) {
      const { nativeSubagentAssignments: damage, ...repaired } = snapshot;
      expect(damage).toEqual({ version: 1, assignments: damageRows });
      f.state.register(key, repaired);
    } else if (!healthy) {
      expect(snapshot.nativeSubagentAssignments).toEqual(
        mode === "read failure" ? row.nativeSubagentAssignments : damaged.nativeSubagentAssignments,
      );
      unavailable = false;
      if (mode !== "read failure") {
        f.state.register(key, row);
      }
    }
    await closeAssignment(parent, client);
    const resumed = createClient();
    resumed.setThreadRead("child-thread", history);
    const next = await f.register(resumed, f.historyOwner(), undefined, undefined, {
      bindingStore: f.newBindingStore(),
    });
    onTestFinished(() => closeAssignment(next, resumed));
    await next.ready;
    await vi.advanceTimersByTimeAsync(11_000);
    await next.unregister();
    expect(events()).toEqual(expected);
    expect(await f.assignments()).toEqual([]);
  });

  it.each([false, true])(
    "keeps unrelated receipts readable beside damaged assignments (cancellation=%s)",
    async (cancelled) => {
      const f = await fixture({ sqlite: true });
      const { recorded, submission, save } = submittedReply(f);
      const next = { ...submission, callId: "next", submissionId: "next-turn" };
      expect(await save()).toBe(true);
      expect(await save(next)).toBe(true);
      const key = bindingStoreKey(f.identity);
      const row = f.state.lookup(key);
      assert(row?.state === "active");
      const cancellation = {
        ...recorded,
        recordedCompletion: {
          ...recorded.recordedCompletion,
          status: "cancelled",
          result: "Cancelled by the requester.",
        },
      };
      const assignments = cancelled ? [cancellation, {}] : [{}];
      const damaged = { ...row, nativeSubagentAssignments: { version: 1, assignments } };
      f.state.register(key, damaged);
      const reopened = f.newBindingStore();
      expect(await reopened.readNativeSubagentSubmissions(f.identity, f.historyOwner())).toEqual(
        cancelled ? [next] : [submission, next],
      );
      await expect(f.assignments()).rejects.toThrow(
        "Invalid Codex native pending assignment metadata",
      );
      expect(f.state.lookup(key)).toEqual(damaged);
    },
  );

  it.each([
    ["import", "empty"],
    ["separate", "empty"],
    ["separate", "cancelled"],
    ["attached", "empty"],
    ["attached", "cancelled"],
    ["attached", "metadata"],
    ["attached", "target only"],
    ["attached", "prior only"],
    ["attached", "interrupted"],
  ] as const)("uses a recorded reply before history (%s, %s)", async (source, outcome) => {
    const f = await fixture({ sqlite: true });
    const { second, recorded, submission, save } = submittedReply(f);
    const saved =
      outcome !== "cancelled" && outcome !== "metadata"
        ? recorded.recordedCompletion
        : {
            ...recorded.recordedCompletion,
            status: "cancelled" as const,
            result: "Cancelled by the requester.",
          };
    if (source !== "import") {
      expect(await save()).toBe(true);
    }
    expect(
      await f.record({
        ...second,
        ...(source === "attached" ? { submission } : {}),
        recordedCompletion: saved,
      }),
    ).toBe(true);
    expect(storedReceipts(f)).toEqual(source === "import" ? [] : [submission]);
    expect(await f.submissions()).toEqual([]);
    const turn =
      outcome === "empty"
        ? threadRead({ turnId: second.nativeTurnId, status: "completed" })
        : finalHistory(second.nativeTurnId, "Raw worker output");
    const history = prependHistory(turn, finalHistory("first-turn", "Previous"));
    for (let attempt = 0; attempt < 2; attempt++) {
      const client = createClient();
      client.setThreadReadFactory(second.childThreadId, ({ includeTurns }) => {
        switch (outcome) {
          case "metadata":
            if (includeTurns) {
              throw new Error("history unavailable");
            }
            return emptyHistory();
          case "target only":
            return finalHistory(second.nativeTurnId, "Raw worker output");
          case "prior only":
            return finalHistory("first-turn", "Previous");
          case "interrupted":
            return prependHistory(
              finalHistory("third-turn", "Different answer"),
              prependHistory(
                threadRead({ turnId: second.nativeTurnId, status: "interrupted" }),
                finalHistory("first-turn", "Previous"),
              ),
            );
          default:
            return history;
        }
      });
      const parent = await f.settle(client);
      try {
        expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ childSessionKey: second.runId, result: saved.result }),
        );
        expect(await f.assignments()).toEqual([]);
        expect(storedReceipts(f)).toEqual([]);
      } finally {
        parent.closeCaller();
        client.close();
      }
    }
  });

  it.each([
    "wrong parent",
    "wrong child",
    "unreadable",
    "reversed",
    "active",
    "interrupted",
  ] as const)("keeps a recorded reply pending for %s", async (scenario) => {
    const f = await fixture({ sqlite: true });
    const { second, recorded, submission, save } = submittedReply(f);
    expect(await save()).toBe(true);
    const assignment = { ...recorded, submission };
    expect(await f.record(assignment)).toBe(true);
    const client = createClient();
    client.setThreadReadFactory(second.childThreadId, ({ includeTurns }) => {
      if (scenario === "unreadable" || (scenario === "wrong parent" && includeTurns)) {
        throw new Error("history unavailable");
      }
      if (scenario === "wrong parent") {
        return emptyHistory("other-parent");
      }
      if (scenario === "wrong child") {
        return threadRead({ childThreadId: "other-child" });
      }
      const target = finalHistory(second.nativeTurnId, "Raw output");
      if (scenario === "reversed") {
        return prependHistory(finalHistory("first-turn", "Previous"), target);
      }
      return prependHistory(
        target,
        threadRead({
          turnId: "first-turn",
          status: scenario === "active" ? "inProgress" : "interrupted",
        }),
      );
    });
    const parent = await f.settle(client);
    try {
      expect(f.deliver).not.toHaveBeenCalled();
      expect(await f.assignments()).toEqual([assignment]);
      expect(storedReceipts(f)).toEqual([submission]);
    } finally {
      parent.closeCaller();
      client.close();
    }
  });

  it("observes only the follow-up without a recorded reply on the same worker", async () => {
    const f = await fixture({ sqlite: true });
    const { second, recorded, submission, save } = submittedReply(f);
    const other = { ...submission, callId: "other", submissionId: "third-turn" };
    for (const receipt of [submission, other]) {
      expect(await save(receipt)).toBe(true);
    }
    expect(await f.record(recorded)).toBe(true);
    expect(storedReceipts(f)).toEqual([submission, other]);
    expect(await f.submissions()).toEqual([other]);
    expect(
      await f.store.mutate(
        f.identity,
        {
          kind: "consume-native-subagent-assignment",
          owner: f.historyOwner(),
          assignment: second,
        },
        () => {},
      ),
    ).toBe(true);
    expect(storedReceipts(f)).toEqual([other]);
    expect(await f.submissions()).toEqual([other]);
  });

  it.each(["initial first", "recorded first", "foreign parent"])(
    "delivers only the recorded result with empty history (%s)",
    async (order) => {
      const f = await fixture();
      const { first, recorded } = initialAndRecorded(f);
      const foreign = order === "foreign parent";
      const rows = order === "initial first" ? [first, recorded] : [recorded, first];
      for (const row of rows) {
        await f.record(row);
      }
      expect(await f.assignments()).toEqual(rows);
      const history = emptyHistory(foreign ? "another-parent" : "parent-thread");
      const client = createClient();
      client.setThreadRead("child-thread", history);
      const parent = await f.register(client);
      try {
        await parent.ready;
        await vi.advanceTimersByTimeAsync(2_000);
        await parent.unregister();
        expect(await f.assignments()).toEqual(foreign ? rows : [first]);
        const restart = createClient();
        restart.setThreadRead("child-thread", history);
        await f.settle(restart);
        restart.close();
        expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(
          foreign ? [] : [recorded.recordedCompletion.result],
        );
        expect(await f.assignments()).toEqual(foreign ? rows : [first]);
      } finally {
        await closeAssignment(parent, client);
      }
    },
  );

  it.each(["read", "backoff", "recorded"])(
    "keeps a distinct survivor when another owner consumes an unbound assignment during %s",
    async (phase) => {
      const f = await fixture();
      const { first, second, recorded } = initialAndRecorded(f);
      await f.record(first);
      await f.record(
        phase === "recorded"
          ? recorded
          : {
              ...second,
              submission: {
                parentTurnId: "parent-turn",
                callId: "send-input",
                childThreadId: first.childThreadId,
                submissionId: second.nativeTurnId,
                predecessorRunId: first.runId,
                predecessorNativeTurnId: "first-turn",
              },
            },
      );
      const { client, parent, history } = await pauseRecovery(f);
      const partial = finalHistory("second-turn", "Second result");
      try {
        if (phase !== "read") {
          history.reject(new Error("first history unavailable"));
          await parent.ready;
        }
        await consumeAssignment(f, first);
        if (phase === "recorded") {
          client.setThreadReadFactory("child-thread", ({ includeTurns }) => {
            if (includeTurns) {
              throw new Error("metadata only");
            }
            return { thread: { ...partial.thread, turns: [] } };
          });
        } else {
          client.setThreadRead("child-thread", partial);
        }
        history.resolve(partial);
        await parent.ready;
        await vi.advanceTimersByTimeAsync(2_000);
        if (phase !== "recorded") {
          expect(f.deliver).not.toHaveBeenCalled();
          expect(await f.assignments()).toMatchObject([second]);
          expect(parent.listPendingChildren()).toHaveLength(0);
          client.setThreadRead(
            "child-thread",
            prependHistory(partial, finalHistory("first-turn", "First result")),
          );
          await vi.advanceTimersByTimeAsync(5_000);
        }
        await parent.unregister();
        expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual([
          phase === "recorded" ? "Recorded result" : "Second result",
        ]);
        expect(await f.assignments()).toEqual([]);
      } finally {
        history.resolve(partial);
        await closeAssignment(parent, client);
      }
    },
  );

  it("parks an unbound fork until a later registration names its worker turn", async () => {
    const f = await fixture();
    const { first } = initialAndRecorded(f);
    await f.record(first);
    const client = createClient();
    const history = prependHistory(
      finalHistory("child-turn", "Child"),
      finalHistory("copied", "Parent"),
    );
    history.thread.forkedFromId = "parent-thread";
    const read = vi.fn(() => history);
    client.setThreadReadFactory("child-thread", read);
    const parent = await f.register(client);
    onTestFinished(() => closeAssignment(parent, client));
    await parent.ready;
    parent.bindTurn("parent-turn");
    assert(await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {}));
    await parent.unregister();
    const reads = read.mock.calls.length;
    expect(reads).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(await f.assignments()).toEqual([first]);
    await f.record({ ...first, nativeTurnId: "child-turn" });
    await f.settle(client);
    expect(f.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ result: "Child" }));
    expect(await f.assignments()).toEqual([]);
  });

  it.each([
    "delayed alias",
    "consumed predecessor",
    "unbound fork",
    "single reservation",
    "different follow-up",
  ])("delivers the saved follow-up after a wait during %s", async (scenario) => {
    const f = await detachedAssignment(false);
    const [first] = (await f.assignments()) ?? [];
    assert(first && !first.nativeTurnId);
    const next = { ...first, runId: first.runId + ":turn:later", nativeTurnId: "later" };
    const delayed = scenario === "delayed alias";
    const replace =
      delayed || scenario === "single reservation" || scenario === "different follow-up";
    if (!replace) {
      await f.record(next);
    }
    const client = createClient();
    client.setThreadRead("child-thread", new Error("history not ready"));
    const parent = await f.register(client);
    const same = delayed ? "The build passed." : "Same result";
    const full = prependHistory(
      finalHistory(
        "later",
        scenario === "different follow-up" ? "Different result" : same,
        delayed ? { agentPath: "/root/worker" } : undefined,
      ),
      finalHistory("earlier", same),
    );
    try {
      await parent.ready;
      parent.bindTurn("parent-turn");
      assert(await retainCodexAppServerLiveThread(client.client, "child-thread", async () => {}));
      if (delayed) {
        await client.notify(deliveredNativeCompletion());
      } else {
        await observeWait(client, "earlier", { status: "completed", message: "Same result" });
      }
      if (scenario === "consumed predecessor" || replace) {
        if (!replace) {
          await parent.unregister();
        }
        await consumeAssignment(f, first);
        if (replace) {
          await f.record(next);
        }
        expect(await f.assignments()).toEqual([next]);
      } else {
        full.thread.forkedFromId = "parent-thread";
      }
      client.setThreadRead("child-thread", full);
      await vi.advanceTimersByTimeAsync(2_000);
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([next.runId]);
      expect(await f.assignments()).toEqual(scenario === "unbound fork" ? [first] : []);
    } finally {
      await closeAssignment(parent, client);
    }
    const restart = createClient();
    restart.setThreadRead("child-thread", full);
    await f.settle(restart);
    expect(f.deliver).toHaveBeenCalledOnce();
    restart.close();
  });

  it("matches a delayed worker path to the completed turn before a reserved follow-up", async () => {
    const f = await fixture();
    const first = {
      runId: "codex-thread:child-thread",
      childThreadId: "child-thread",
      nativeTurnId: "first",
      nativeParentThreadId: "parent-thread",
      owner: f.historyOwner(),
    };
    const second = { ...first, runId: first.runId + ":turn:second", nativeTurnId: "second" };
    await f.record(first);
    await f.record(second);
    const earlier = finalHistory("first", "The build passed.");
    const { client, parent, history } = await pauseRecovery(f, earlier);
    const both = prependHistory(
      finalHistory("second", "The build passed.", { agentPath: "/root/worker" }),
      earlier,
    );
    try {
      parent.bindTurn("parent-turn");
      await client.notify(deliveredNativeCompletion());
      history.resolve(both);
      await parent.ready;
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([second.runId]);
      expect(await f.assignments()).toEqual([]);
    } finally {
      history.resolve(both);
      await closeAssignment(parent, client);
    }
  });

  it.each(["history after release", "worker start", "start after receipt", "other parent"])(
    "matches only the saved worker path learned from %s",
    async (source) => {
      const f = await detachedAssignment(false);
      const client = createClient();
      client.setThreadRead("child-thread", new Error("history not ready"));
      const parent = await f.register(client);
      try {
        await parent.ready;
        parent.bindTurn("parent-turn");
        assert(await retainCodexAppServerLiveThread(client.client, "child-thread", async () => {}));
        if (source === "other parent") {
          await notifyChildStarted(client, "parent-thread", "other-parent", "/root/other");
          expect(isCodexAppServerLiveThreadClaimed(client.client, "other-parent")).toBe(true);
        }
        if (source === "worker start" || source === "other parent") {
          await notifyChildStarted(
            client,
            source === "other parent" ? "other-parent" : "parent-thread",
            "child-thread",
            "/root/worker",
          );
        }
        await client.notify(deliveredNativeCompletion());
        if (source === "start after receipt") {
          await notifyChildStarted(client, "parent-thread", "child-thread", "/root/worker");
        }
        expect(isCodexAppServerLiveThreadClaimed(client.client, "child-thread")).toBe(false);
        await parent.unregister();
        client.setThreadRead(
          "child-thread",
          finalHistory(
            "child-turn",
            "The build passed.",
            source === "history after release" ? { agentPath: "/root/worker" } : undefined,
          ),
        );
        await vi.advanceTimersByTimeAsync(2_000);
        expect(await f.assignments()).toEqual(
          source === "other parent"
            ? [
                {
                  runId: "codex-thread:other-parent",
                  childThreadId: "other-parent",
                  nativeParentThreadId: "parent-thread",
                  owner: f.historyOwner(),
                },
              ]
            : [],
        );
        expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual(
          source === "other parent" ? ["codex-thread:child-thread"] : [],
        );
      } finally {
        await closeAssignment(parent, client);
      }
    },
  );

  it.each([
    "active",
    "active reversed",
    "interrupted",
    "interrupted reversed",
    "with successor",
    "other oldest",
    "state changed",
  ] as const)("restores two rows for a still open first turn (%s)", async (mode) => {
    const f = await fixture({ sqlite: true });
    const { first, second } = initialAndRecorded(f);
    const named = { ...first, runId: first.runId + ":turn:first-turn", nativeTurnId: "first-turn" };
    const active = mode.startsWith("active") || mode === "state changed" || mode === "other oldest";
    const withSuccessor = mode === "with successor";
    const status = active ? "inProgress" : "interrupted";
    const pair = mode.endsWith("reversed") ? [named, first] : [first, named];
    for (const row of withSuccessor ? [...pair, second] : pair) {
      expect(await f.record(row)).toBe(true);
    }
    const client = createClient();
    const parentHistory = threadRead({
      turnId: named.nativeTurnId,
      status,
      threadStatus: active ? "active" : "idle",
    });
    const full = withSuccessor
      ? prependHistory(finalHistory(second.nativeTurnId, "Next"), parentHistory)
      : parentHistory;
    client.setThreadRead(first.childThreadId, full);
    setOldestTurn(
      client,
      mode === "other oldest" ? "hidden" : named.nativeTurnId,
      mode === "state changed" ? "interrupted" : status,
    );
    const saved = withSuccessor ? second : named;
    const turnId = withSuccessor || active ? saved.nativeTurnId : "followup-turn";
    // Unregister starts detached delivery. Earlier writes can merge two names
    // or retire a predecessor before the final acknowledgement reaches SQLite.
    const committed = createDeferred<boolean>();
    interceptMutation(f, async (mutation, commit) => {
      const applied = await commit();
      if (
        mutation.kind === "consume-native-subagent-assignment" &&
        !mutation.supersededBy &&
        !mutation.undelivered &&
        mutation.assignment.runId === saved.runId &&
        mutation.assignment.nativeTurnId === turnId
      ) {
        committed.resolve(applied);
      }
      return applied;
    });
    const parent = await f.register(client);
    onTestFinished(() => closeAssignment(parent, client));
    await parent.ready;
    parent.bindTurn("parent-turn");
    if (mode === "other oldest" || mode === "state changed") {
      expect(await f.assignments()).toEqual(pair);
      expect(workerRoster(f, client)).toEqual([]);
      expect(f.deliver).not.toHaveBeenCalled();
      return;
    }
    expect.soft(await f.assignments()).toEqual([saved]);
    if (!withSuccessor) {
      expect(workerRoster(f, client)).toEqual([
        [first.childThreadId, active ? "running" : "interrupted"],
      ]);
      expect(parent.listPendingChildren()).toHaveLength(active ? 1 : 0);
      expect(f.deliver).not.toHaveBeenCalled();
      if (!active) {
        // An interruption releases delivery custody. A bare turn notification
        // cannot renew it. Submit the continuation through this parent.
        await submitFollowup(client);
        await client.startTurn(turnId);
      }
      await completeChild(client, "Next", turnId);
    }
    await parent.unregister();
    expect(await committed.promise).toBe(true);
    expect(f.deliver.mock.calls.map(([e]) => [e.childSessionKey, e.result])).toEqual([
      [saved.runId, "Next"],
    ]);
    expect(await f.assignments()).toEqual([]);
    expect(await f.submissions()).toEqual([]);
  });

  it.each(["retire", "replaced", "adopted"] as const)(
    "rechecks a scoped delivery acknowledgement in the binding write (%s)",
    async (mode) => {
      const f = await fixture({ sqlite: true });
      const { first, second, recorded } = initialAndRecorded(f);
      const original = { ...first, nativeTurnId: "first-turn" };
      expect(await f.record(original)).toBe(true);
      expect(await f.record(recorded)).toBe(true);
      const logicalIdentity = { ...f.identity, sessionId: "logical-parent" };
      const owner = { ...first.owner, sessionId: logicalIdentity.sessionId };
      const scoped = scopeCodexRunBindingStore({
        bindingStore: f.newBindingStore(),
        logicalIdentity,
        physicalIdentity: f.identity,
      });
      const consume = () =>
        scoped.mutate(
          logicalIdentity,
          {
            kind: "consume-native-subagent-assignment",
            owner,
            assignment: { ...original, owner },
            supersededBy: { ...second, owner },
            consumedSuccessor: true,
            retiredTurnId: original.nativeTurnId,
          },
          () => {},
        );
      expect(
        await scoped.mutate(
          logicalIdentity,
          {
            kind: "consume-native-subagent-assignment",
            owner,
            assignment: { ...recorded, owner },
            acknowledge: true,
          },
          () => {},
        ),
      ).toBe(true);
      const seen: unknown[] = [];
      expect(
        await scoped.readNativeSubagentAssignments?.(
          logicalIdentity,
          owner,
          first.childThreadId,
          (entry) => seen.push(entry),
        ),
      ).toEqual([{ ...original, owner }]);
      expect(seen).toEqual([{ ...second, owner }]);
      if (mode === "adopted") {
        await f.store.adoptSessionGeneration(
          { ...f.identity, sessionId: "new-session" },
          f.identity.sessionId,
          () => {},
        );
      } else if (mode === "replaced") {
        expect(await f.record({ ...second, nativeTurnId: "replacement" })).toBe(true);
      }
      expect(await consume()).toBe(mode === "retire");
      const latest = f.state.lookup(bindingStoreKey(f.identity));
      assert(latest?.state === "active");
      expect(latest.nativeSubagentAcknowledgements).toBeUndefined();
      if (mode === "replaced") {
        expect(await f.assignments()).toEqual([
          original,
          { ...second, nativeTurnId: "replacement" },
        ]);
      } else {
        expect(latest.nativeSubagentAssignments).toBeUndefined();
      }
    },
  );

  it.each(["bind", "retire"] as const)(
    "maps the paired assignment owner in a scoped %s",
    async (mode) => {
      const f = await fixture({ sqlite: true });
      const { first, second } = initialAndRecorded(f);
      const initial = mode === "bind" ? first : { ...first, nativeTurnId: "first-turn" };
      expect(await f.record(initial)).toBe(true);
      expect(await f.record(second)).toBe(true);
      const logicalIdentity = { ...f.identity, sessionId: "logical-parent" };
      const owner = { ...first.owner, sessionId: logicalIdentity.sessionId };
      const scoped = scopeCodexRunBindingStore({
        bindingStore: f.newBindingStore(),
        logicalIdentity,
        physicalIdentity: f.identity,
      });
      const [assignment, peer] = await scoped.readNativeSubagentAssignments!(
        logicalIdentity,
        owner,
      );
      assert(assignment && peer);
      expect([assignment.owner, peer.owner]).toEqual([owner, owner]);
      const mutate = (row: NonNullable<typeof peer>) =>
        scoped.mutate(
          logicalIdentity,
          mode === "bind"
            ? { kind: "record-native-subagent-assignment", owner, assignment, firstTurn: row }
            : {
                kind: "consume-native-subagent-assignment",
                owner,
                assignment,
                supersededBy: row,
                retiredTurnId: "first-turn",
              },
          () => {},
        );
      expect(await mutate({ ...peer, owner: { ...owner, sessionId: "wrong-parent" } })).toBe(false);
      expect(await f.assignments()).toEqual([initial, second]);
      expect(await mutate(peer)).toBe(true);
      expect(await f.assignments()).toEqual([second]);
    },
  );

  it.each(["generic", "named", "advance", "earlier"] as const)(
    "keeps an ambiguous first turn on the owning row (%s)",
    async (mode) => {
      const f = await fixture({ sqlite: true });
      const { first, second } = initialAndRecorded(f);
      await f.record(first);
      await f.record(second);
      const client = createClient();
      const newest = finalHistory(second.nativeTurnId, "Next result");
      client.setThreadRead("child-thread", newest);
      client.setThreadTurns("child-thread", {
        data: [
          {
            id: mode === "earlier" ? "earlier" : second.nativeTurnId,
            status: "completed",
            itemsView: "notLoaded",
            items: [],
          },
        ],
        nextCursor: null,
      });
      const earlier = { ...first, nativeTurnId: "earlier" };
      const writes: boolean[] = [];
      interceptMutation(f, async (mutation, commit) => {
        if (
          mutation.kind === "record-native-subagent-assignment" &&
          mutation.firstTurn &&
          !writes.length
        ) {
          if (mode === "advance") {
            expect(await f.record(earlier)).toBe(true);
          } else {
            await consumeAssignment(f, mode === "generic" ? first : second, f.newBindingStore());
          }
          const applied = await commit();
          writes.push(applied);
          return applied;
        }
        return commit();
      });
      const parent = await f.register(client);
      onTestFinished(() => closeAssignment(parent, client));
      await parent.ready;
      const untouched = mode === "earlier";
      expect(writes).toEqual(untouched ? [] : [false]);
      expect(await f.assignments()).toEqual(
        untouched
          ? [first, second]
          : mode === "advance"
            ? [earlier, second]
            : [mode === "generic" ? second : first],
      );
      expect(f.deliver).not.toHaveBeenCalled();
    },
  );

  it.each([
    "wait",
    "early receipt",
    "exact alias",
    "warm release",
    "renamed first turn",
    "renamed fork turn",
    "renamed after metadata",
    "renamed fork after metadata",
  ])("binds an unbound first turn across a %s during backoff", async (scenario) => {
    const f = await detachedAssignment(false);
    const [saved] = (await f.assignments()) ?? [];
    assert(saved && !saved.nativeTurnId);
    const client = createClient();
    client.setThreadRead("child-thread", new Error("history not ready"));
    const parent = await f.register(client);
    const full = prependHistory(
      finalHistory("later-turn", "Unrelated result"),
      finalHistory("child-turn", "First result"),
    );
    try {
      await parent.ready;
      parent.bindTurn("parent-turn");
      if (scenario === "wait") {
        await client.item(
          collabItem("wait", ["child-thread"], { id: "start", status: "inProgress" }),
          "parent-turn",
          "parent-thread",
          "started",
        );
      } else if (scenario === "warm release" || scenario.startsWith("renamed")) {
        if (scenario === "warm release") {
          await retainCodexAppServerLiveThread(client.client, "parent-thread", async () => {});
        }
        await observeWait(client, "wait-before-release", {
          status: "completed",
          message: "First result",
        });
        if (scenario === "warm release") {
          await parent.unregister();
        } else {
          const bound = { ...saved, nativeTurnId: "child-turn" };
          await f.record(bound);
          await f.record({ ...bound, runId: saved.runId + ":turn:child-turn" });
          if (scenario.startsWith("renamed fork")) {
            full.thread.forkedFromId = "parent-thread";
          } else {
            setOldestTurn(client, "child-turn");
          }
          if (scenario.endsWith("after metadata")) {
            const read = vi.fn(({ includeTurns }: { includeTurns?: boolean }) => {
              if (includeTurns) {
                throw new Error("history not ready");
              }
              return { thread: { ...full.thread, turns: [] } };
            });
            client.setThreadReadFactory("child-thread", read);
            await vi.advanceTimersByTimeAsync(2_000);
            expect(read.mock.calls.map(([input]) => input.includeTurns)).toEqual([false, true]);
            expect(f.deliver).not.toHaveBeenCalled();
          }
        }
      } else if (scenario === "exact alias") {
        const named = {
          ...saved,
          nativeTurnId: "child-turn",
          runId: saved.runId + ":turn:child-turn",
        };
        await f.record(named);
        client.setThreadRead("child-thread", full);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(parent.listPendingChildren()).toHaveLength(0);
        expect(await f.assignments()).toEqual([saved, named]);
        client.setThreadTurns("child-thread", {
          data: [
            { id: named.nativeTurnId, status: "completed", items: [], itemsView: "notLoaded" },
          ],
          nextCursor: "more",
        });
      } else {
        await client.notify({
          method: "rawResponseItem/completed",
          params: {
            threadId: "parent-thread",
            turnId: "parent-turn",
            item: {
              type: "agent_message",
              author: "child-thread",
              recipient: "/root",
              content: [
                {
                  type: "input_text",
                  text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: child-thread\nPayload:\nFirst result",
                },
              ],
            },
          },
        });
      }
      client.setThreadRead("child-thread", full);
      await vi.advanceTimersByTimeAsync(scenario === "exact alias" ? 5_000 : 2_000);
      await parent.unregister();
      const expected =
        scenario === "early receipt" ||
        scenario === "warm release" ||
        scenario === "renamed first turn" ||
        scenario === "renamed after metadata"
          ? []
          : ["First result"];
      expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual(expected);
      expect(await f.assignments()).toEqual([]);
      const restart = createClient();
      restart.setThreadRead("child-thread", full);
      await f.settle(restart);
      expect(f.deliver).toHaveBeenCalledTimes(expected.length);
      restart.close();
    } finally {
      await closeAssignment(parent, client);
    }
  });

  it.each([
    ["first", false],
    ["second", false],
    ["first", true],
    ["second", true],
  ] as const)(
    "keeps a canonicalized assignment in position during the %s read (identical results %s)",
    async (read, identical) => {
      const f = await fixture();
      const first = {
        runId: "codex-thread:child-thread",
        childThreadId: "child-thread",
        nativeTurnId: "first-turn",
        nativeParentThreadId: "parent-thread",
        owner: f.historyOwner(),
      };
      await f.record(first);
      const second = {
        ...first,
        runId: first.runId + ":turn:second-turn",
        nativeTurnId: "second-turn",
      };
      await f.record(second);
      const result = prependHistory(
        finalHistory("second-turn", identical ? "First result" : "Second result"),
        finalHistory("first-turn", "First result"),
      );
      const { client, parent, history } = await pauseRecovery(
        f,
        read === "second" ? result : undefined,
      );
      try {
        const canonical = { ...first, runId: first.runId + ":turn:first-turn" };
        await f.record(canonical);
        history.resolve(result);
        await parent.ready;
        if (identical) {
          parent.bindTurn("parent-turn");
          await observeWait(client, "late", { status: "completed", message: "First result" });
          await parent.unregister();
          expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([
            second.runId,
          ]);
          expect(await f.assignments()).toEqual([]);
          return;
        }
        await parent.unregister();
        expect(f.deliver.mock.calls.map(([input]) => input.childSessionKey)).toEqual([
          read === "second" ? first.runId : canonical.runId,
          second.runId,
        ]);
        expect(f.deliver.mock.calls.map(([input]) => input.result)).toEqual([
          "First result",
          "Second result",
        ]);
        expect(await f.assignments()).toEqual([]);
      } finally {
        history.resolve(result);
        await closeAssignment(parent, client);
      }
    },
  );

  it("restores aliases once across clients while delivering distinct child turns", async () => {
    const f = await fixture();
    const assignments = ["first-turn", "second-turn"].map((turnId) => ({
      runId: `codex-thread:child-thread:turn:${turnId}`,
      childThreadId: "child-thread",
      nativeTurnId: turnId,
      nativeParentThreadId: "parent-thread",
      owner: f.historyOwner(),
    }));
    for (const assignment of assignments) {
      await f.record(assignment);
    }
    const row = f.state.lookup(bindingStoreKey(f.identity));
    assert(row?.state === "active");
    f.state.register(bindingStoreKey(f.identity), {
      ...row,
      nativeSubagentAssignments: {
        version: 1,
        assignments: [{ ...assignments[0]!, runId: "codex-thread:child-thread" }, ...assignments],
      },
    });
    const client = createClient();
    const peerClient = createClient();
    const first = finalHistory("first-turn", "First result");
    const second = finalHistory("second-turn", "Second result");
    prependHistory(second, first);
    client.setThreadRead("child-thread", second);
    peerClient.setThreadRead("child-thread", second);
    const parent = await f.register(client);
    let peer: Awaited<ReturnType<typeof f.register>> | undefined;
    try {
      await parent.ready;
      peer = await f.register(peerClient);
      await peer.ready;
      await peer.unregister();
      expect(f.deliver).not.toHaveBeenCalled();
      await parent.unregister();
      expect(f.deliver.mock.calls.map(([completion]) => completion.result)).toEqual([
        "First result",
        "Second result",
      ]);
      expect(await f.assignments()).toEqual([]);
    } finally {
      await peer?.unregister();
      await parent.unregister();
      client.close();
      peerClient.close();
    }
  });

  it.each(["rejected write", "lost reply"])(
    "retries retirement after %s without resending the completion",
    async (failure) => {
      const { f, client, parent } = await startAssignment();
      f.deliver.mockResolvedValue({ delivered: false, path: "none", recoveryBlocked: true });
      let reject = true;
      interceptMutation(f, async (mutation, commit) => {
        if (
          mutation.kind === "consume-native-subagent-assignment" &&
          mutation.undelivered &&
          reject
        ) {
          reject = false;
          if (failure === "lost reply") {
            await commit();
            throw new Error("Binding retirement reply lost after commit");
          }
          return false;
        }
        return await commit();
      });
      await completeChild(client, "Result");
      await parent.unregister();
      expect(await f.assignments()).toHaveLength(failure === "lost reply" ? 0 : 1);
      expect(await readVisibleSessionTranscriptMessageEntries(f.identity)).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(5_000);
      await f.settle(client);
      expect(f.deliver).toHaveBeenCalledOnce();
      expect(await f.assignments()).toEqual([]);
      expect(await readVisibleSessionTranscriptMessageEntries(f.identity)).toHaveLength(1);
      client.close();
    },
  );

  it("does not restart refused retirement when the parent registers again", async () => {
    const turnId = "refused-retirement";
    const { f, client, parent } = await startAssignment(false);
    await client.startTurn(turnId, { threadId: "child-thread" });
    f.deliver.mockResolvedValue({ delivered: false, path: "none", recoveryBlocked: true });
    let retirementWrites = 0;
    interceptMutation(f, async (mutation, commit) => {
      if (mutation.kind === "consume-native-subagent-assignment" && mutation.undelivered) {
        retirementWrites += 1;
        return false;
      }
      return await commit();
    });
    try {
      await completeChild(client, "Result", turnId);
      await parent.unregister();
      for (let attempt = 0; attempt < 7; attempt += 1) {
        await vi.runOnlyPendingTimersAsync();
      }
      expect(retirementWrites).toBe(7);
      client.setThreadRead("child-thread", finalHistory(turnId, "Result"));
      const replacement = await f.register(client);
      await replacement.ready;
      await replacement.unregister();
      for (let attempt = 0; attempt < 7; attempt += 1) {
        await vi.runOnlyPendingTimersAsync();
      }
      expect(retirementWrites).toBe(7);
      expect(f.deliver).toHaveBeenCalledOnce();
      expect(await f.assignments()).toHaveLength(1);
      expect(await readVisibleSessionTranscriptMessageEntries(f.identity)).toEqual([]);
    } finally {
      client.close();
      vi.clearAllTimers();
    }
  });

  it.each([
    ["observed turn", "child-turn", false],
    ["canonical locator", "child-turn", true],
    ["resumed turn", "resumed-turn", false],
    ["different turn", "other-turn", true],
  ] as const)(
    "reconciles a pending assignment's %s during its history read",
    async (change, nativeTurnId, canonical) => {
      const f = await fixture();
      const initial = {
        runId: "codex-thread:child-thread",
        childThreadId: "child-thread",
        ...(change === "observed turn" ? {} : { nativeTurnId: "child-turn" }),
        nativeParentThreadId: "parent-thread",
        owner: f.historyOwner(),
      };
      await f.record(initial);
      const { client, parent, history } = await pauseRecovery(f);
      const recovered = finalHistory(
        change === "resumed turn" ? "resumed-turn" : "child-turn",
        "Recovered result",
      );
      if (change === "resumed turn") {
        prependHistory(recovered, threadRead({ turnId: "child-turn", status: "interrupted" }));
      }
      try {
        if (change === "different turn") {
          await f.store.mutate(
            f.identity,
            {
              kind: "consume-native-subagent-assignment",
              owner: f.historyOwner(),
              assignment: initial,
            },
            () => {},
          );
        }
        const surviving = {
          ...initial,
          runId: canonical ? `${initial.runId}:turn:${nativeTurnId}` : initial.runId,
          nativeTurnId,
        };
        await f.record(surviving);
        history.resolve(recovered);
        await parent.ready;
        await parent.unregister();
        if (change === "different turn") {
          expect(f.deliver).not.toHaveBeenCalled();
          expect(await f.assignments()).toEqual([surviving]);
        } else {
          expect(f.deliver).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              childSessionKey: surviving.runId,
              result: "Recovered result",
            }),
          );
          expect(await f.assignments()).toEqual([]);
        }
      } finally {
        history.resolve(recovered);
        await parent.ready;
        await closeAssignment(parent, client);
      }
    },
  );

  it("does not restore an assignment retired while native history was being read", async () => {
    const { f, client, parent } = await startAssignment();
    f.deliver.mockResolvedValue({ delivered: false, path: "none", error: "Unavailable" });
    await completeChild(client, "Result");
    await parent.unregister();
    const { client: replacementClient, parent: replacement, history } = await pauseRecovery(f);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(await f.assignments()).toEqual([]);
    const attempts = f.deliver.mock.calls.length;
    history.resolve(finalHistory("child-turn", "Result"));
    await replacement.ready;
    await replacement.unregister();
    expect(f.deliver).toHaveBeenCalledTimes(attempts);
    expect(await f.assignments()).toEqual([]);
    client.close();
    replacementClient.close();
  });
});
