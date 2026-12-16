import { expect, it, vi } from "vitest";
import { CodexNativeSubagentHistoryRecovery } from "./native-subagent-history-recovery.js";
import {
  CodexNativeSubagentMonitor,
  createClient,
  createRuntime,
  notifyChildStarted,
  registerParent,
  threadRead,
  turnStartedNotification,
} from "./native-subagent-monitor.test-support.js";

function pagedTurn(result: string, turnId = "child-turn", status = "completed") {
  return {
    data: [
      {
        id: turnId,
        status,
        items: [{ id: "message-1", type: "agentMessage", text: result, phase: "final_answer" }],
        error: null,
        completedAt: 1_779_063_288,
      },
    ],
    nextCursor: null,
    backwardsCursor: null,
  };
}

function createHistoryGapFixture() {
  const client = createClient();
  const runtime = createRuntime();
  const releaseClient = vi.fn();
  const monitor = new CodexNativeSubagentMonitor(client.client, runtime, {
    retainClient: () => releaseClient,
  });
  const metadata = threadRead({ threadStatus: "idle" });
  metadata.thread.turns = [];
  client.setThreadRead("child-thread", metadata);
  return {
    client,
    runtime,
    releaseClient,
    monitor,
    metadata,
    register: async () => {
      const owner = await registerParent(monitor);
      await notifyChildStarted(client);
      await client.notify(turnStartedNotification("child-turn"));
      await owner.unregister();
    },
  };
}

it("recovers the assigned turn across pages without requesting the child's tool output", async () => {
  const client = createClient();
  const metadata = threadRead();
  metadata.thread.turns = [];
  // Even limit: 1 with full items can disconnect every turn on the shared
  // transport. A retry after that request is already too late for the parent.
  client.request
    .mockResolvedValueOnce(metadata)
    .mockResolvedValueOnce({
      ...pagedTurn("old result", "previous"),
      nextCursor: "next",
    })
    .mockResolvedValueOnce({
      data: [...pagedTurn("assigned answer").data, ...pagedTurn("later answer", "later").data],
      nextCursor: null,
    });
  const history = new CodexNativeSubagentHistoryRecovery(client.client, {
    getPendingTurnIds: () => ["previous"],
    getCurrentAssignmentState: () => undefined,
  });
  const recovered = await history.read(
    { childThreadId: "child-thread", nativeTurnId: "child-turn", runId: "run" },
    { resumeInterrupted: true, predecessorNativeTurnId: "previous" },
  );
  expect(recovered.completion?.result).toBe("assigned answer");
  expect(recovered.observedPendingTurns).toEqual([{ turnId: "previous", state: "completed" }]);
  expect(client.request.mock.calls.map(([method, params]) => [method, params])).toEqual([
    ["thread/read", { threadId: "child-thread", includeTurns: false }],
    ["thread/turns/list", expect.objectContaining({ itemsView: "summary", sortDirection: "asc" })],
    ["thread/turns/list", expect.objectContaining({ itemsView: "summary", cursor: "next" })],
  ]);
});

it.each(["persisted final", "NO_REPLY"])(
  "recovers an idle child's matching paged completion %s and releases its client once",
  async (result) => {
    vi.useFakeTimers();
    const { client, runtime, releaseClient, monitor, register } = createHistoryGapFixture();
    client.setThreadTurns("child-thread", pagedTurn(result));
    try {
      await register();
      // Use production backoff: the child must settle without a live-history
      // repair, a completion notification, or a synthetic terminal failure.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledWith(
        expect.objectContaining({ status: "succeeded", result }),
      );
      expect(releaseClient).toHaveBeenCalledOnce();

      await monitor.reconcileChildThread("child-thread");
      await vi.advanceTimersByTimeAsync(600_000);
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledOnce();
      expect(releaseClient).toHaveBeenCalledOnce();
    } finally {
      client.close();
      await monitor.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["active", "inProgress", "other-turn", "unavailable"] as const)(
  "does not settle a history gap from %s evidence",
  async (condition) => {
    vi.useFakeTimers();
    const { client, runtime, releaseClient, monitor, metadata, register } =
      createHistoryGapFixture();
    const completed = pagedTurn("matching final");
    const paged = pagedTurn(
      "must not deliver",
      condition === "other-turn" ? "other-turn" : "child-turn",
      condition === "inProgress" ? "inProgress" : "completed",
    );
    if (condition === "active") {
      metadata.thread.status = { type: "active" };
    }
    client.setThreadTurns(
      "child-thread",
      condition === "unavailable" ? new Error("history temporarily unavailable") : paged,
    );
    try {
      await register();
      await vi.advanceTimersByTimeAsync(600_000);
      expect(runtime.deliverAgentHarnessCompletion).not.toHaveBeenCalled();
      expect(releaseClient).not.toHaveBeenCalled();

      metadata.thread.status = { type: "idle" };
      client.setThreadTurns("child-thread", completed);
      await monitor.reconcileChildThread("child-thread");
      expect(runtime.deliverAgentHarnessCompletion).toHaveBeenCalledWith(
        expect.objectContaining({ status: "succeeded", result: "matching final" }),
      );
      expect(releaseClient).toHaveBeenCalledOnce();
    } finally {
      client.close();
      await monitor.dispose();
      vi.useRealTimers();
    }
  },
);
