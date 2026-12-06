import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createNativeSubagentCompletionCustodyFixture } from "./native-subagent-custody.test-support.js";
import {
  agentMessage,
  collabItem,
  CodexNativeSubagentMonitor,
  createClient,
  createMonitorFixture,
  createNativeModelSourceFixture,
  createRuntime,
  notifyChildStarted,
  parentRegistration,
  threadRead,
} from "./native-subagent-monitor.test-support.js";
import { assertCodexTurnStartResponse } from "./protocol-validators.js";
import {
  CodexAppServerLocalRequestCancellationError,
  CodexAppServerRpcError,
  CodexAppServerScopedRequestRejectedError,
} from "./rpc-error.js";

const target = "00000000-0000-4000-8000-000000000042";

describe("Codex native input target scope", () => {
  it.each([
    ["unknown", "idle"],
    ["unknown", "notLoaded"],
    ["unknown", "active"],
    ["unrelated root", "idle"],
    ["unrelated root", "notLoaded"],
    ["unrelated root", "active"],
    ["unrelated child", "idle"],
    ["unrelated child", "notLoaded"],
    ["unrelated child", "active"],
  ] as const)("rejects %s input with %s target state", async (kind, status) => {
    const client = createClient();
    const monitor = new CodexNativeSubagentMonitor(client.client, createRuntime());
    const sender = await monitor.registerParent({
      parentThreadId: "parent-thread",
      modelSource: undefined,
    });
    sender.bindTurn("sender-turn");
    const foreign = await monitor.registerParent({
      parentThreadId: kind === "unrelated root" ? target : "unrelated-root",
      modelSource: undefined,
    });
    foreign.bindTurn("foreign-turn");
    if (kind === "unrelated child") {
      await notifyChildStarted(client, "unrelated-root", target, "/root/worker");
    }
    const metadata = threadRead({ childThreadId: target, threadStatus: status });
    metadata.thread.modelProvider = "test-provider";
    if (kind !== "unrelated child") {
      delete metadata.thread.parentThreadId;
      delete metadata.thread.source;
    }
    client.setThreadRead(target, metadata);
    client.request.mockClear();
    const nativeWrite = vi.fn();
    try {
      await expect(
        monitor
          .prepareModelInput({
            threadId: "parent-thread",
            turnId: "sender-turn",
            itemId: "input",
            target,
            readQualification: () => undefined,
            assertCurrent: () => {},
          })
          .then(nativeWrite),
      ).rejects.toThrow("outside the sender's admitted tree");
      expect(nativeWrite).not.toHaveBeenCalled();
      if (kind !== "unknown") {
        expect(client.request).not.toHaveBeenCalledWith(
          "thread/read",
          { threadId: target, includeTurns: false },
          expect.anything(),
        );
      } else {
        // Cold same-tree recovery needs native metadata, never turn history.
        expect(client.request).toHaveBeenCalledWith(
          "thread/read",
          { threadId: target, includeTurns: false },
          expect.anything(),
        );
      }
    } finally {
      await monitor.dispose();
      await sender.unregister();
      await foreign.unregister();
    }
  });
});

async function coldChild(modelSource?: ReturnType<typeof createNativeModelSourceFixture>) {
  const { client, monitor, runtime } = createMonitorFixture();
  const custody = createNativeSubagentCompletionCustodyFixture();
  runtime.captureAgentHarnessCompletionCustody.mockResolvedValueOnce(custody.root);
  const parent = await monitor.registerParent(parentRegistration({ modelSource }));
  parent.bindTurn("parent-turn");
  onTestFinished(async () => {
    await parent.unregister();
    await monitor.dispose();
  });
  const metadata = threadRead({ childThreadId: target, agentPath: "/root/worker" });
  metadata.thread.modelProvider = "test-provider";
  metadata.thread.turns = [];
  client.setThreadRead(target, metadata);
  const first = {
    id: "first",
    status: "completed",
    completedAt: 100,
    itemsView: "summary",
    items: [agentMessage("answer-1", "First result", "final_answer")],
  };
  client.setThreadTurns(target, { data: [first], nextCursor: null });
  const prepare = (returnsSubmissionId = true, turnId = "parent-turn", itemId = "input") =>
    monitor.prepareModelInput({
      threadId: "parent-thread",
      turnId,
      itemId,
      target,
      returnsSubmissionId,
      readQualification: () => undefined,
      assertCurrent: () => {},
    });
  return { parent, client, monitor, runtime, metadata, first, prepare, custody };
}

it.each(["First result", "Second result"])(
  "attributes a receipt for %s after resuming a settled child on a fresh client",
  async (result) => {
    const { client, parent, runtime, prepare } = await coldChild();
    await client.item(
      collabItem("resumeAgent", [target], { status: "inProgress" }),
      "parent-turn",
      "parent-thread",
      "started",
    );
    await client.item(collabItem("resumeAgent", [target]));
    await prepare();
    await client.item(collabItem("sendInput", [target], { id: "input" }));
    await client.sendInputOutput({ callId: "input", submissionId: "second" });
    await client.startTurn("second", { threadId: target });
    await client.completeNative({ agentPath: "/root/worker", turnId: "parent-turn", result });
    await client.completeTurn({
      threadId: target,
      turnId: "second",
      status: "completed",
      items: [agentMessage("answer", "Second result", "final_answer")],
    });
    await parent.unregister();
    if (result === "Second result") {
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      return;
    }
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        announceId: `codex-native:parent-thread:codex-thread:${target}:turn:second:succeeded`,
        completionCustody: expect.anything(),
        result: "Second result",
      }),
    );
  },
);

it.each(["matching", "different", "history-only completion", "rejected send"] as const)(
  "recovers a reused worker from a paged summary with %s",
  async (scenario) => {
    const { client, monitor, parent, runtime, metadata, first, prepare } = await coldChild();
    const registerParentTurn = async (turnId: string) => {
      const { root } = createNativeSubagentCompletionCustodyFixture();
      runtime.captureAgentHarnessCompletionCustody.mockResolvedValueOnce(root);
      const registration = await monitor.registerParent(
        parentRegistration({ modelSource: undefined }),
      );
      onTestFinished(() => registration.unregister());
      registration.bindTurn(turnId);
      return registration;
    };
    const second = {
      ...first,
      id: "second",
      completedAt: 200,
      items: [agentMessage("answer-2", "Second result", "final_answer")],
    };

    await prepare();
    if (scenario === "history-only completion") {
      metadata.thread.turns = [
        assertCodexTurnStartResponse({ turn: first }).turn,
        assertCodexTurnStartResponse({ turn: second }).turn,
      ];
    }
    await client.sendInputOutput({ callId: "input", submissionId: "second" });
    if (scenario !== "history-only completion") {
      await client.startTurn("second", { threadId: target });
      await client.completeTurn({
        threadId: target,
        turnId: "second",
        status: "completed",
        items: second.items,
      });
    }
    await parent.unregister();
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        announceId: `codex-native:parent-thread:codex-thread:${target}:turn:second:succeeded`,
        result: "Second result",
      }),
    );
    runtime.deliverAgentHarnessCompletion.mockClear();

    client.setThreadTurns(target, {
      data: [scenario === "different" ? { ...second, id: "unobserved" } : second],
      nextCursor: "older",
    });
    if (scenario === "rejected send") {
      const rejected = await registerParentTurn("rejected-parent-turn");
      await prepare(true, "rejected-parent-turn", "rejected-input");
      await client.notify({
        method: "rawResponseItem/completed",
        params: {
          threadId: "parent-thread",
          turnId: "rejected-parent-turn",
          item: {
            type: "function_call_output",
            call_id: "rejected-input",
            output: "Native input rejected",
          },
        },
      });
      await rejected.unregister();
    }

    client.request.mockClear();
    const resumed = await registerParentTurn("resumed-parent-turn");
    await prepare(true, "resumed-parent-turn", "resumed-input");
    expect(client.request).toHaveBeenCalledWith(
      "thread/turns/list",
      { threadId: target, limit: 1, sortDirection: "desc", itemsView: "summary" },
      expect.anything(),
    );
    await client.sendInputOutput({
      callId: "resumed-input",
      submissionId: "third",
      turnId: "resumed-parent-turn",
    });
    await client.startTurn("third", { threadId: target });
    const numberedRun = `codex-thread:${target}:turn:third`;
    expect(resumed.listPendingChildren().some((child) => child.runId === numberedRun)).toBe(
      scenario !== "different",
    );
    if (scenario !== "different") {
      await client.completeTurn({
        threadId: target,
        turnId: "third",
        status: "completed",
        items: [agentMessage("answer-3", "Third result", "final_answer")],
      });
      await resumed.unregister();
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          announceId: `codex-native:parent-thread:${numberedRun}:succeeded`,
          completionCustody: expect.anything(),
          result: "Third result",
        }),
      );
    }
  },
);

it("releases a cold worker after history admits its next turn before the start notification", async () => {
  const source = createNativeModelSourceFixture(["worker"]);
  const { client, parent, runtime, prepare, metadata, custody } = await coldChild({
    ...source,
    bindModelExecution: () =>
      source.bindModelExecution?.({ provider: "test-provider", model: "worker" }),
  });
  await prepare();
  metadata.thread.turns = [
    { id: "first", status: "completed", items: [] },
    { id: "second", status: "inProgress", items: [] },
  ];
  await client.item(collabItem("sendInput", [target], { id: "input" }));
  await client.sendInputOutput({ callId: "input", submissionId: "second" });
  await client.startTurn("second", { threadId: target });
  await parent.unregister();
  expect(source.release).not.toHaveBeenCalled();
  expect(custody.live().length).toBeGreaterThan(0);
  await client.completeTurn({
    threadId: target,
    turnId: "second",
    status: "completed",
    items: [agentMessage("answer", "Second result", "final_answer")],
  });
  expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ result: "Second result", completionCustody: expect.anything() }),
  );
  expect(source.release).toHaveBeenCalledOnce();
  expect(custody.live()).toHaveLength(0);
});

it.each(["fork", "multiple turns", "more pages", "commentary only", "failed turn"] as const)(
  "does not assign an inferred follow-up to %s",
  async (kind) => {
    const { metadata, client, first, prepare, parent } = await coldChild();
    if (kind === "fork") {
      metadata.thread.forkedFromId = "parent-thread";
    } else if (kind === "multiple turns") {
      client.setThreadTurns(target, { data: [{ ...first, id: "another" }, first] });
    } else if (kind === "more pages") {
      client.setThreadTurns(target, { data: [first], nextCursor: "earlier" });
    } else if (kind === "commentary only") {
      first.items = [agentMessage("update", "Working", "commentary")];
    } else {
      first.status = "failed";
    }
    await prepare();
    await client.sendInputOutput({ callId: "input", submissionId: "second" });
    await client.startTurn("second", { threadId: target });
    expect(parent.listPendingChildren().map((child) => child.runId)).not.toContain(
      `codex-thread:${target}:turn:second`,
    );
  },
);

it.each(["timeout", "RPC error"])(
  "admits cold worker input after a %s from another copy of the shared client",
  async (outcome) => {
    const { client, prepare, parent, runtime } = await coldChild();
    vi.resetModules();
    const other = await import("./rpc-error.js");
    const error =
      outcome === "timeout"
        ? new other.CodexAppServerLocalRequestCancellationError(
            "thread/turns/list",
            "timed out",
            true,
          )
        : new other.CodexAppServerRpcError(
            { code: -32603, message: "history unavailable" },
            "thread/turns/list",
          );
    client.setThreadTurns(target, error);
    await prepare();
    await client.sendInputOutput({ callId: "input", submissionId: "second" });
    await client.startTurn("second", { threadId: target });
    expect(parent.listPendingChildren().map((child) => child.runId)).not.toContain(
      `codex-thread:${target}:turn:second`,
    );
    await client.completeTurn({
      threadId: target,
      turnId: "second",
      status: "completed",
      items: [agentMessage("answer", "Second result", "final_answer")],
    });
    await parent.unregister();
    expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        announceId: `codex-native:parent-thread:codex-thread:${target}:turn:second:succeeded`,
        result: "Second result",
      }),
    );
  },
);

it.each([
  new CodexAppServerLocalRequestCancellationError("thread/turns/list", "aborted", true),
  new CodexAppServerScopedRequestRejectedError("receiver authority revoked"),
  new CodexAppServerRpcError({ message: "unrelated RPC failure" }, "thread/read"),
  new Error("client is closed"),
])("rejects cold worker input when history lookup reports %s", async (error) => {
  const { client, prepare } = await coldChild();
  client.setThreadTurns(target, error);
  await expect(prepare()).rejects.toBe(error);
});

it("does not read history for inputs without a native submission ID", async () => {
  const { client, prepare } = await coldChild();
  await prepare(false);
  expect(client.request.mock.calls.map(([method]) => method)).not.toContain("thread/turns/list");
});

it("refuses active children without an admitted execution before reading turn metadata", async () => {
  const { metadata, client, prepare } = await coldChild();
  metadata.thread.status = { type: "active" };
  await expect(prepare()).rejects.toThrow("receiver's exact admitted execution");
  expect(client.request.mock.calls.map(([method]) => method)).not.toContain("thread/turns/list");
});

it.each(["success", "timeout"])(
  "refuses stale metadata after a receiver appears during turn lookup (%s)",
  async (outcome) => {
    const { client, first, metadata, prepare } = await coldChild();
    client.request.mockResolvedValueOnce(metadata).mockImplementationOnce(async () => {
      await notifyChildStarted(client, "parent-thread", target);
      if (outcome === "timeout") {
        throw new CodexAppServerLocalRequestCancellationError(
          "thread/turns/list",
          "timed out",
          true,
        );
      }
      return { data: [first], nextCursor: null };
    });
    await expect(prepare()).rejects.toThrow("receiver changed during input preparation");
  },
);

async function pagedChild() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fixture = await coldChild();
  const { client, metadata, first, runtime, custody } = fixture;
  const previous = {
    ...first,
    id: "previous",
    completedAt: 200,
    items: [agentMessage("old", "Previous result", "final_answer")],
  };
  const next = {
    ...first,
    id: "next",
    completedAt: 300,
    items: [agentMessage("new", "New result", "final_answer")],
  };
  const history = [first, previous].map((turn) => assertCodexTurnStartResponse({ turn }).turn);
  client.setThreadReadFactory(target, ({ includeTurns }) => ({
    thread: { ...metadata.thread, turns: includeTurns ? history : [] },
  }));
  client.setThreadTurns(target, { data: [previous], nextCursor: "older" });
  const held: boolean[] = [];
  runtime.deliverAgentHarnessCompletion.mockImplementation(async ({ completionCustody }) => {
    held.push(Boolean(completionCustody?.isCurrent() && custody.holds.includes(completionCustody)));
    return { delivered: true, path: "direct" };
  });
  return { ...fixture, history, next, held };
}

it.each([
  "waited",
  "old wait",
  "start first",
  "finish first",
  "history only",
  "detached",
  "rejected",
  "timeout",
  "timeout rejected",
] as const)(
  "does not replay a paged receiver's previous result while sending input (%s)",
  async (outcome) => {
    const { client, parent, runtime, prepare, monitor, history, next, held } = await pagedChild();
    if (outcome.startsWith("timeout")) {
      client.setThreadTurns(
        target,
        new CodexAppServerLocalRequestCancellationError("thread/turns/list", "timed out", true),
      );
    }
    await prepare();
    await client.item(
      collabItem("sendInput", [target], { id: "input", status: "inProgress" }),
      "parent-turn",
      "parent-thread",
      "started",
    );
    // Let ordinary recovery run before Codex returns the send result.
    await vi.advanceTimersByTimeAsync(5_000);
    if (outcome === "rejected" || outcome === "timeout rejected") {
      await client.notify({
        method: "rawResponseItem/completed",
        params: {
          threadId: "parent-thread",
          turnId: "parent-turn",
          item: { type: "function_call_output", call_id: "input", output: "Native input rejected" },
        },
      });
    } else {
      const finish = async () => {
        history.push(assertCodexTurnStartResponse({ turn: next }).turn);
        await client.completeTurn({
          threadId: target,
          turnId: next.id,
          status: "completed",
          items: next.items,
        });
      };
      if (outcome === "start first" || outcome === "finish first") {
        await client.startTurn(next.id, { threadId: target });
        if (outcome === "finish first") {
          await finish();
          await client.item(collabItem("sendInput", [target], { id: "input" }));
        }
      }
      await client.sendInputOutput({ callId: "input", submissionId: next.id });
      await vi.advanceTimersByTimeAsync(5_000);
      if (
        outcome !== "start first" &&
        outcome !== "finish first" &&
        outcome !== "history only" &&
        outcome !== "timeout"
      ) {
        await client.startTurn(next.id, { threadId: target });
      }
      if (outcome === "detached") {
        await parent.unregister();
      }
      if (outcome === "history only" || outcome === "timeout") {
        history.push(assertCodexTurnStartResponse({ turn: next }).turn);
        await vi.advanceTimersByTimeAsync(10_000);
      } else if (outcome !== "finish first") {
        await finish();
      }
      if (outcome === "waited" || outcome === "old wait") {
        const message = outcome === "waited" ? "New result" : "Previous result";
        await client.item(
          collabItem("wait", [target], {
            id: "wait",
            agentsStates: { [target]: { status: "completed", message } },
          }),
        );
      }
    }
    await parent.unregister();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([call]) => [
        call.result,
        call.announceId,
      ]),
    ).toEqual(
      outcome === "waited" || outcome === "rejected" || outcome === "timeout rejected"
        ? []
        : [["New result", `codex-native:parent-thread:codex-thread:${target}:turn:next:succeeded`]],
    );
    if (outcome === "finish first" || outcome === "timeout") {
      expect(held).toEqual([true]);
    }
    const resumed = await monitor.registerParent(parentRegistration({ modelSource: undefined }));
    onTestFinished(() => resumed.unregister());
    expect(resumed.listPendingChildren()).toEqual([]);
  },
);

it.each([
  "fresh",
  "missing peer",
  "errored peer",
  "before acknowledgement",
  "timeout",
  "different wait",
  "new owner",
  "new turn",
] as const)(
  "correlates an identical result with the completed submission only for its fresh wait (%s)",
  async (scenario) => {
    const { client, parent, runtime, prepare, history, next, custody, held } = await pagedChild();
    const message = "Previous result";
    next.items = [agentMessage("new", message, "final_answer")];
    await prepare();
    await client.item(
      collabItem("sendInput", [target], { id: "input", status: "inProgress" }),
      "parent-turn",
      "parent-thread",
      "started",
    );
    await client.startTurn(next.id, { threadId: target });
    history.push(assertCodexTurnStartResponse({ turn: next }).turn);
    await client.completeTurn({
      threadId: target,
      turnId: next.id,
      status: "completed",
      items: next.items,
    });
    await client.item(collabItem("sendInput", [target], { id: "input" }));
    const acknowledge = () =>
      parent.observeSubmissionAcknowledgement(
        {
          parentTurnId: "parent-turn",
          childThreadId: target,
          callId: "input",
          submissionId: next.id,
        },
        () => {},
      );
    if (scenario !== "before acknowledgement") {
      await acknowledge();
    }
    const peer = "00000000-0000-4000-8000-000000000043";
    const peerStatus =
      scenario === "missing peer"
        ? "notFound"
        : scenario === "errored peer"
          ? "errored"
          : undefined;
    const receivers = peerStatus ? [target, peer] : [target];
    await client.item(
      collabItem("wait", receivers, { id: "wait", status: "inProgress" }),
      "parent-turn",
      "parent-thread",
      "started",
    );
    if (scenario === "before acknowledgement") {
      await acknowledge();
    } else if (scenario === "new owner") {
      parent.bindTurn("new-parent-turn");
    } else if (scenario === "new turn") {
      await client.startTurn("later", { threadId: target });
    }
    await client.item(
      collabItem("wait", scenario === "timeout" ? [] : receivers, {
        id: scenario === "different wait" ? "other" : "wait",
        status: peerStatus ? "failed" : "completed",
        agentsStates:
          scenario === "timeout"
            ? {}
            : {
                [target]: { status: "completed", message },
                ...(peerStatus ? { [peer]: { status: peerStatus } } : {}),
              },
      }),
      scenario === "new owner" ? "new-parent-turn" : "parent-turn",
    );
    await parent.unregister();
    await vi.advanceTimersByTimeAsync(10_000);
    const consumed = scenario === "fresh" || peerStatus !== undefined;
    expect(
      runtime.deliverAgentHarnessCompletion.mock.calls.map(([call]) => call.announceId),
    ).toEqual(
      consumed ? [] : [`codex-native:parent-thread:codex-thread:${target}:turn:next:succeeded`],
    );
    expect(held).toEqual(consumed ? [] : [true]);
    expect(custody.live()).toEqual([]);
  },
);

it("recovers overlapping sends in child turn order when their receipts arrive in reverse", async () => {
  const { client, parent, runtime, prepare, history, next } = await pagedChild();
  const last = {
    ...next,
    id: "last",
    completedAt: 400,
    items: [agentMessage("last", "Last result", "final_answer")],
  };
  await prepare();
  await prepare(true, "parent-turn", "second-input");
  history.push(...[next, last].map((turn) => assertCodexTurnStartResponse({ turn }).turn));
  await client.sendInputOutput({ callId: "second-input", submissionId: last.id });
  await client.sendInputOutput({ callId: "input", submissionId: next.id });
  await vi.advanceTimersByTimeAsync(10_000);
  await parent.unregister();
  expect(runtime.deliverAgentHarnessCompletion.mock.calls.map(([call]) => call.result)).toEqual([
    "New result",
    "Last result",
  ]);
});

const acknowledgedOrders: Array<{
  name: string;
  timeout?: boolean;
  missingFirstReceipt?: boolean;
  completionWithoutStart?: number;
}> = [
  { name: "missing first", missingFirstReceipt: true },
  { name: "three confirmed" },
  { name: "three confirmed after timeout", timeout: true },
  { name: "first completion without start", completionWithoutStart: 0 },
  {
    name: "first completion without start after timeout",
    completionWithoutStart: 0,
    timeout: true,
  },
  { name: "middle completion without start", completionWithoutStart: 1 },
  {
    name: "middle completion without start after timeout",
    completionWithoutStart: 1,
    timeout: true,
  },
];

it.each(acknowledgedOrders)(
  "recovers acknowledged turns in receiver history order ($name)",
  async ({ timeout, missingFirstReceipt, completionWithoutStart }) => {
    const { client, parent, runtime, prepare, history, next, custody, held } = await pagedChild();
    if (timeout) {
      client.setThreadTurns(
        target,
        new CodexAppServerLocalRequestCancellationError("thread/turns/list", "timed out", true),
      );
    }
    const turns = [
      next,
      { ...next, id: "second", items: [agentMessage("two", "Second", "final_answer")] },
      { ...next, id: "third", items: [agentMessage("three", "Third", "final_answer")] },
    ];
    for (const [index, turn] of turns.slice(0, missingFirstReceipt ? 2 : 3).entries()) {
      const callId = "send-" + turn.id;
      await prepare(true, "parent-turn", callId);
      await client.item(
        collabItem("sendInput", [target], { id: callId, status: "inProgress" }),
        "parent-turn",
        "parent-thread",
        "started",
      );
      if (completionWithoutStart !== undefined && index >= completionWithoutStart) {
        if (index > completionWithoutStart) {
          await client.startTurn(turn.id, { threadId: target });
        }
        await client.completeTurn({
          threadId: target,
          turnId: turn.id,
          status: "completed",
          items: turn.items,
        });
      }
      await client.item(collabItem("sendInput", [target], { id: callId }));
      if (missingFirstReceipt) {
        history.push(assertCodexTurnStartResponse({ turn }).turn);
        if (turn === next) {
          continue;
        }
      }
      await parent.observeSubmissionAcknowledgement(
        { parentTurnId: "parent-turn", childThreadId: target, callId, submissionId: turn.id },
        () => {},
      );
      if (completionWithoutStart !== undefined) {
        await vi.advanceTimersByTimeAsync(500);
      }
    }
    if (!missingFirstReceipt) {
      history.push(...turns.map((turn) => assertCodexTurnStartResponse({ turn }).turn));
      await vi.advanceTimersByTimeAsync(10_000);
    }
    await parent.unregister();
    await vi.advanceTimersByTimeAsync(10_000);
    const expected = missingFirstReceipt ? ["Second"] : ["New result", "Second", "Third"];
    expect(runtime.deliverAgentHarnessCompletion.mock.calls.map(([call]) => call.result)).toEqual(
      expected,
    );
    expect(held).toEqual(expected.map(() => true));
    expect(custody.live()).toHaveLength(0);
  },
);

it("delivers each acknowledged answer when a later history read returns first", async () => {
  const { client, parent, runtime, prepare, history, next, custody, metadata, held } =
    await pagedChild();
  const send = async (turn: typeof next) => {
    const callId = "send-" + turn.id;
    await prepare(true, "parent-turn", callId);
    await client.item(collabItem("sendInput", [target], { id: callId }));
    history.push(assertCodexTurnStartResponse({ turn }).turn);
    await parent.observeSubmissionAcknowledgement(
      { parentTurnId: "parent-turn", childThreadId: target, callId, submissionId: turn.id },
      () => {},
    );
  };
  await send(next);
  await vi.advanceTimersByTimeAsync(10_000);
  const gate = Promise.withResolvers<void>();
  const reads: string[] = [];
  client.setThreadReadFactory(target, async ({ includeTurns }) => {
    const turns = includeTurns ? [...history] : [];
    const last = turns.at(-1)?.id;
    if (last) {
      reads.push(last);
      if (last === "second") {
        await gate.promise;
      }
    }
    return { thread: { ...metadata.thread, turns } };
  });
  try {
    await send({ ...next, id: "second", items: [agentMessage("two", "Second", "final_answer")] });
    await send({ ...next, id: "third", items: [agentMessage("three", "Third", "final_answer")] });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(reads).toContain("second");
    expect(reads).toContain("third");
  } finally {
    gate.resolve();
  }
  await vi.advanceTimersByTimeAsync(10_000);
  await parent.unregister();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(runtime.deliverAgentHarnessCompletion.mock.calls.map(([call]) => call.result)).toEqual([
    "New result",
    "Second",
    "Third",
  ]);
  expect(held).toEqual([true, true, true]);
  expect(custody.live()).toHaveLength(0);
});
