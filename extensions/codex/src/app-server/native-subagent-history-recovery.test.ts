import { describe, expect, it, onTestFinished } from "vitest";
import { createFakeCodexAppServerClient } from "./codex-app-server.test-fixtures.js";
import {
  CodexNativeSubagentHistoryRecovery,
  readHistoryCompletion,
} from "./native-subagent-history-recovery.js";
import { CodexThreadHistory } from "./thread-history.js";

const childThreadId = "child";
const assignment = {
  childThreadId,
  nativeParentThreadId: "parent",
  nativeTurnId: "second",
  runId: "run",
};
const options = { resumeInterrupted: false, predecessorNativeTurnId: "first" };
const first = { id: "first", status: "completed", items: [] };
const second = { id: "second", status: "completed", items: [] };
const thread = { id: childThreadId, parentThreadId: "parent", status: { type: "idle" } };
function message(id: string, text: string, phase = "final_answer") {
  return { turnId: "second", item: { id, type: "agentMessage", phase, text } };
}

function recovery(read: Parameters<typeof createFakeCodexAppServerClient>[0]) {
  const { client, request, close } = createFakeCodexAppServerClient(read);
  onTestFinished(() => close());
  return {
    request,
    owner: new CodexNativeSubagentHistoryRecovery(client, new Map(), new Map(), () => false),
  };
}

describe("native child history", () => {
  it.each(["legacy", "paginated"])(
    "does not read a fork's inherited %s history to guess an unbound first turn",
    async (historyMode) => {
      const { owner, request } = recovery(async () => ({
        thread: { ...thread, historyMode, forkedFromId: "parent" },
      }));
      await expect(
        owner.read(
          { ...assignment, nativeTurnId: undefined },
          { resumeInterrupted: true, initialAssignment: true },
        ),
      ).resolves.toMatchObject({
        parentThreadId: "parent",
        awaitingTurn: "fork",
        resumable: false,
      });
      expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
        ["thread/read", { threadId: childThreadId, includeTurns: false }],
      ]);
    },
  );

  it.each([true, false])(
    "identifies the first named turn only at the start of paginated history (start=%s)",
    async (start) => {
      const { owner, request } = recovery(async (method, params) => {
        if (method === "thread/read") {
          return { thread: { ...thread, historyMode: "paginated" } };
        }
        if (method === "thread/turns/list" && !(params as { cursor?: string }).cursor) {
          return { data: [second], ...(start ? {} : { nextCursor: "older" }) };
        }
        if (method === "thread/items/list") {
          return { data: [message("final", "Answer")] };
        }
        if (method === "thread/turns/list" && (params as { cursor?: string }).cursor === "older") {
          throw new Error("Prior interruptions unavailable");
        }
        throw new Error("Unexpected history read");
      });
      const result = await owner.read(assignment, {
        resumeInterrupted: true,
        restoreParentThreadId: "parent",
      });
      expect(result.initialTurnId).toBe(start ? "second" : undefined);
      expect(result.completion?.result).toBe("Answer");
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "thread/read",
        "thread/turns/list",
        "thread/items/list",
        ...(start ? [] : ["thread/turns/list"]),
      ]);
    },
  );

  it.each(["first", undefined])(
    "reads the page for an older saved assignment (%s)",
    async (older) => {
      const { owner, request } = recovery(async (method, params) => {
        if (method === "thread/read") {
          return { thread: { ...thread, historyMode: "paginated" } };
        }
        if (method === "thread/turns/list") {
          return (params as { cursor?: string }).cursor
            ? { data: [first] }
            : { data: [second], nextCursor: "prev" };
        }
        if (method === "thread/items/list") {
          expect(params).toMatchObject({ turnId: "second" });
          return { data: [message("final", "Answer")] };
        }
        throw new Error("Unknown read");
      });
      const result = await owner.read(assignment, {
        resumeInterrupted: true,
        restoreParentThreadId: "parent",
        savedAssignments: [
          { runId: assignment.runId, nativeTurnId: "second" },
          { runId: "older", nativeTurnId: older },
        ],
      });
      expect(result.initialTurnId).toBe("first");
      expect(result.observedPendingTurns.map(({ turnId }) => turnId)).toEqual(
        older ? ["first", "second"] : ["second"],
      );
      expect(result.completion?.result).toBe("Answer");
      expect(request.mock.calls.map(([method]) => method)).toEqual([
        "thread/read",
        "thread/turns/list",
        "thread/turns/list",
        "thread/items/list",
      ]);
    },
  );

  it.each(["final", "legacy", "none"])(
    "keeps tool output out of paginated replay (%s reply)",
    async (kind) => {
      const unphased = (id: string) => ({
        turnId: "second",
        item: { type: "agentMessage", id, text: id },
      });
      const output = (id: string) => ({
        turnId: "second",
        item: { id, type: "commandExecution", aggregatedOutput: "x".repeat(65_536) },
      });
      const { client, close } = createFakeCodexAppServerClient(async (method, params) => {
        if (method !== "thread/items/list") {
          throw new Error(method);
        }
        return (params as { cursor?: string }).cursor
          ? {
              data: [
                output("tool-2"),
                ...(kind === "final"
                  ? [message("final", "final")]
                  : kind === "legacy"
                    ? [unphased("older")]
                    : []),
              ],
            }
          : {
              data: [
                output("tool-1"),
                message("note", "nearly there", "commentary"),
                ...(kind === "none" ? [] : [unphased("legacy")]),
              ],
              nextCursor: "older",
            };
      });
      onTestFinished(() => close());
      const result = await readHistoryCompletion(
        new CodexThreadHistory(client, childThreadId),
        { id: childThreadId, projectId: null, historyMode: "paginated" },
        second,
        { retryMissingItems: false },
      );
      expect(result.turn.items.map((item) => item.id)).toEqual(kind === "none" ? [] : [kind]);
      expect(result.completion?.result).toBe(
        kind === "none" ? "Subagent completed without a final assistant message." : kind,
      );
    },
  );

  it("matches a successor across pages and reads only that turn's final answer", async () => {
    const { owner, request } = recovery(async (method, params) => {
      const cursor = (params as { cursor?: string }).cursor;
      if (method === "thread/read") {
        return { thread: { ...thread, historyMode: "paginated" } };
      }
      if (method === "thread/turns/list") {
        return cursor
          ? { data: [first], nextCursor: "older" }
          : {
              data: [{ id: "third", status: "inProgress", items: [] }, second],
              nextCursor: "previous",
            };
      }
      if (method === "thread/items/list") {
        if (cursor === "unavailable") {
          throw new Error("Older item page unavailable");
        }
        return cursor
          ? { data: [message("b", "answer"), message("a", "stale")], nextCursor: "unavailable" }
          : {
              data: [
                message("f", " ", "final_answer"),
                message("e", "note", "commentary"),
                message("d", "partial", "partial_answer"),
                { turnId: "second", item: { type: "agentMessage", id: "c", text: "legacy" } },
              ],
              nextCursor: "items",
            };
      }
      throw new Error(method);
    });
    await expect(owner.read(assignment, options)).resolves.toMatchObject({
      parentThreadId: "parent",
      nativeTurnId: "second",
      nativeTurnState: "completed",
      completion: { status: "succeeded", result: "answer" },
    });
    const turns = {
      threadId: childThreadId,
      itemsView: "notLoaded",
      sortDirection: "desc",
      limit: expect.any(Number),
    };
    const items = {
      threadId: childThreadId,
      turnId: "second",
      sortDirection: "desc",
      limit: expect.any(Number),
    };
    expect(request.mock.calls.map(([method, params]) => [method, params])).toEqual([
      ["thread/read", { threadId: childThreadId, includeTurns: false }],
      ["thread/turns/list", turns],
      ["thread/turns/list", { ...turns, cursor: "previous" }],
      ["thread/items/list", items],
      ["thread/items/list", { ...items, cursor: "items" }],
    ]);
  });

  it.each([
    { error: { message: "first", codexErrorInfo: { message: "second" } }, result: "first" },
    { error: { message: " ", codexErrorInfo: { message: "second" } }, result: "second" },
    { error: { message: " " }, result: "from history" },
  ])("reads only the evidence needed for a failed turn ($result)", async ({ error, result }) => {
    const { owner, request } = recovery(async (method) => {
      if (method === "thread/read") {
        return { thread: { ...thread, historyMode: "paginated" } };
      }
      if (method === "thread/turns/list") {
        return { data: [{ ...second, status: "failed", error }, first] };
      }
      if (result === "from history" && method === "thread/items/list") {
        return { data: [message("m", result)] };
      }
      throw new Error("items unavailable");
    });
    await expect(owner.read(assignment, options)).resolves.toMatchObject({
      nativeTurnId: "second",
      completion: { status: "failed", result },
    });
    expect(request).toHaveBeenCalledTimes(result === "from history" ? 3 : 2);
  });

  it("uses the latest legacy turn after an inline read timeout", async () => {
    const { owner, request } = recovery(async (method, params) => {
      if (method === "thread/read") {
        if ((params as { includeTurns: boolean }).includeTurns) {
          throw new Error("timeout");
        }
        return { thread: { ...thread, status: { type: "systemError" } } };
      }
      if (method === "thread/turns/list") {
        return { data: [{ ...second, status: "failed", error: { message: "current failure" } }] };
      }
      throw new Error(method);
    });
    await expect(owner.read(assignment, { resumeInterrupted: true })).resolves.toMatchObject({
      completion: { status: "failed", result: "current failure" },
    });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each(["inProgress", "interrupted"])(
    "resumes an %s successor without loading items",
    async (status) => {
      const { owner, request } = recovery(async (method) =>
        method === "thread/read"
          ? { thread: { ...thread, historyMode: "paginated" } }
          : { data: [{ ...second, status }, first] },
      );
      await expect(owner.read(assignment, options)).resolves.toMatchObject({
        nativeTurnId: "second",
        nativeTurnState: status === "inProgress" ? "active" : "interrupted",
        resumable: status === "interrupted",
      });
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["repeated cursor", "wrong turn", "second page failure"])(
    "does not deliver partial history on %s",
    async (failure) => {
      const { owner } = recovery(async (method, params) => {
        if (method === "thread/read") {
          return { thread: { ...thread, historyMode: "paginated" } };
        }
        if (method === "thread/turns/list") {
          return { data: [second, first] };
        }
        if (failure === "wrong turn") {
          return { data: [{ ...message("m", "wrong"), turnId: "first" }] };
        }
        if (failure === "second page failure" && (params as { cursor?: string }).cursor) {
          throw new Error("unavailable");
        }
        return { data: [message("a", "unverified", "commentary")], nextCursor: "same" };
      });
      await expect(owner.read(assignment, options)).rejects.toThrow();
    },
  );

  it.each(["legacy", "paginated"])(
    "recovers an unanchored recorded result from %s metadata",
    async (historyMode) => {
      const { owner, request } = recovery(async (method, params) => {
        if (method !== "thread/read" || (params as { includeTurns: boolean }).includeTurns) {
          throw new Error("unrelated history");
        }
        return {
          thread: {
            ...thread,
            historyMode,
            source: { subAgent: { thread_spawn: { agent_path: "/child" } } },
          },
        };
      });
      const recordedCompletion = {
        childThreadId,
        status: "succeeded" as const,
        statusLabel: "recorded_task_result",
        result: "recorded",
      };
      const result = await owner.read(
        { ...assignment, nativeTurnId: undefined },
        { resumeInterrupted: false, initialAssignment: true, recordedCompletion },
      );
      expect(result).toMatchObject({
        parentThreadId: "parent",
        agentPath: "/child",
        completion: recordedCompletion,
        threadState: "other",
        resumable: false,
        observedPendingTurns: [],
      });
      expect(result.nativeTurnId).toBeUndefined();
      expect(result.nativeTurnState).toBeUndefined();
      expect(result.fallbackCompletion).toBeUndefined();
      expect(request).toHaveBeenCalledOnce();
    },
  );

  it.each(["completed", "failed"] as const)(
    "keeps a saved answer when a %s turn has no final message",
    async (status) => {
      const data: ReturnType<typeof message>[] = [];
      const { owner } = recovery(async (method) => {
        if (method === "thread/read") {
          return { thread: { ...thread, historyMode: "paginated" } };
        }
        if (method === "thread/turns/list") {
          return { data: [{ ...second, status }, first] };
        }
        return { data };
      });
      const recordedCompletion = {
        childThreadId,
        status: status === "completed" ? ("succeeded" as const) : ("failed" as const),
        statusLabel: "recorded_task_result",
        result: "saved",
        completedAt: 1_779_000_000_000,
      };
      const read = () =>
        owner.read(assignment, { ...options, restoreParentThreadId: "parent", recordedCompletion });
      for (const note of [undefined, message("note", "partial", "commentary")]) {
        if (note) {
          data.push(note);
        }
        const result = await read();
        expect(result.completion).toEqual(recordedCompletion);
        expect(result.fallbackCompletion).toBeUndefined();
      }
      data.unshift(message("final", "authoritative"));
      expect((await read()).completion?.result).toBe("authoritative");
    },
  );

  it.each(["verified", "missing", "other parent", "unreadable", "reversed"])(
    "checks succession before using saved results when history is %s",
    async (scenario) => {
      const { owner, request } = recovery(async (method, params) => {
        if (method === "thread/read") {
          return {
            thread: {
              ...thread,
              parentThreadId: scenario === "other parent" ? "other" : "parent",
              historyMode: "paginated",
            },
          };
        }
        if (method === "thread/turns/list") {
          if (scenario === "unreadable") {
            throw new Error("missing headers");
          }
          if (scenario === "reversed") {
            return (params as { cursor?: string }).cursor === "earlier"
              ? { data: [second] }
              : { data: [first], nextCursor: "earlier" };
          }
          return { data: scenario === "missing" ? [first] : [second, first] };
        }
        if ((params as { cursor?: string }).cursor) {
          throw new Error("missing items");
        }
        return { data: [message("part", "unverified", "partial_answer")], nextCursor: "tail" };
      });
      const recordedCompletion = {
        childThreadId,
        status: "succeeded" as const,
        statusLabel: "recorded_task_result",
        result: "saved",
      };
      const reading = owner.read(assignment, {
        ...options,
        restoreParentThreadId: "parent",
        recordedCompletion,
      });
      if (scenario === "verified") {
        await expect(reading).resolves.toMatchObject({
          parentThreadId: "parent",
          nativeTurnId: "second",
          nativeTurnState: "completed",
          completion: recordedCompletion,
        });
      } else if (scenario === "missing") {
        expect((await reading).completion).toEqual(recordedCompletion);
      } else if (scenario === "reversed") {
        await expect(reading).resolves.toEqual({
          threadState: "unavailable",
          resumable: false,
          observedPendingTurns: [],
        });
        expect(request.mock.calls.map(([method]) => method)).toEqual([
          "thread/read",
          "thread/turns/list",
          "thread/turns/list",
        ]);
      } else {
        await expect(reading).rejects.toThrow(
          scenario === "unreadable" ? "missing headers" : "missing items",
        );
      }
    },
  );

  it("stops at the predecessor when the requested successor has not appeared", async () => {
    const { owner, request } = recovery(async (method, params) => {
      if (method === "thread/read") {
        return { thread: { ...thread, historyMode: "paginated" } };
      }
      if ((params as { cursor?: string }).cursor) {
        throw new Error("older than predecessor");
      }
      return { data: [{ ...second, id: "unrelated" }, first], nextCursor: "older" };
    });
    await expect(owner.read(assignment, options)).resolves.toEqual({
      parentThreadId: "parent",
      awaitingTurn: "submission",
      resumable: false,
      threadState: "unavailable",
      observedPendingTurns: [],
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rejects a different legacy child even when the metadata matched the saved parent", async () => {
    const { owner } = recovery(async (_method, params) => ({
      thread: (params as { includeTurns: boolean }).includeTurns
        ? { ...thread, id: "foreign" }
        : thread,
    }));
    await expect(
      owner.read(assignment, { resumeInterrupted: false, restoreParentThreadId: "parent" }),
    ).rejects.toThrow("different thread");
  });

  it("requires a verified successor even when the child reports a system error", async () => {
    const { owner } = recovery(async (method) => {
      if (method === "thread/read") {
        return { thread: { ...thread, historyMode: "paginated", status: { type: "systemError" } } };
      }
      throw new Error("Turns unavailable");
    });
    await expect(
      owner.read(assignment, { ...options, restoreParentThreadId: "parent" }),
    ).rejects.toThrow("Turns unavailable");
  });

  it("uses the legacy read for a peer without a history mode", async () => {
    const { owner, request } = recovery(async (_method, params) => ({
      thread: (params as { includeTurns: boolean }).includeTurns
        ? { ...thread, turns: [first, { ...second, items: [message("a", "legacy").item] }] }
        : thread,
    }));
    await expect(owner.read(assignment, options)).resolves.toMatchObject({
      completion: { result: "legacy" },
    });
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { threadId: childThreadId, includeTurns: false },
      { threadId: childThreadId, includeTurns: true },
    ]);
  });
});
