import assert from "node:assert/strict";
import fs from "node:fs/promises";
import nodePath from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { CodexNativeSubagentDeliveryReceipts } from "./native-subagent-delivery-receipts.js";
import {
  readCodexNativeSubagentNotification,
  type CodexNativeSubagentNotification,
} from "./native-subagent-notification.js";
import { openNativeWaitInputWindow } from "./native-wait-input.js";
import type { CodexServerNotification } from "./protocol.js";
import {
  createTerminalReleaseHarness,
  scope,
  terminalYieldResult,
} from "./run-attempt-lifecycle-controller.test-harness.js";

type Harness = ReturnType<typeof createTerminalReleaseHarness>;
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
function receiptFixture(h: Harness, initial = true) {
  const receipts = new CodexNativeSubagentDeliveryReceipts();
  const consume = vi.fn();
  if (initial) {
    receipts.record("first", ["worker"], "reading");
  }
  function observe(
    id: string,
    callId?: string,
    result = "reading",
    agentPath = "worker",
    canSettleEarly?: (id: string) => boolean,
  ) {
    observeParsed([{ id, agentPath, result }], callId, canSettleEarly);
  }
  function observeParsed(
    parsed: CodexNativeSubagentNotification["receipts"],
    callId?: string,
    canSettleEarly?: (id: string) => boolean,
  ) {
    const bind = h.stageReceipt(scope.threadId, scope.turnId, callId);
    const ids = receipts.observe(parsed, canSettleEarly, {
      explicitWait: callId !== undefined,
      group: bind?.(receipts, () => {
        for (const runId of receipts.refresh()) {
          consume(runId);
        }
      }),
    });
    for (const runId of ids) {
      consume(runId);
    }
  }
  return { receipts, consume, observe, observeParsed };
}
const output = (h: Harness, id: string) =>
  h.notifyRawItem({ type: "function_call_output", call_id: id, output: "reading" });

it.each(["before close", "after close"] as const)(
  "keeps an unsampled eager wait owed when its sibling yield ends the turn (%s)",
  async (order) => {
    await using h = createTerminalReleaseHarness({ yieldDetected: true });
    const { receipts, consume, observe } = receiptFixture(h);
    await h.notifyRawCall("w", "wait_agent");
    if (order === "before close") {
      observe("wait", "w");
    }
    await h.notifyRawCall("call-yield", "sessions_yield");
    await h.finishResponse();
    if (order === "after close") {
      observe("wait", "w");
    }
    await output(h, "w");
    observe("mailbox");
    expect(receipts.received("first")).toBe(false);
    h.controller.recordDynamicToolResult(terminalYieldResult(true));
    await tick();
    expect(h.state.completed).toBe(true);
    observe("late");
    expect(consume).not.toHaveBeenCalled();
    expect(receipts.received("first")).toBe(false);
  },
);

it("keeps an unpaired wait on its original path when a streaming response closes", async () => {
  await using h = createTerminalReleaseHarness();
  const { observe, consume } = receiptFixture(h);
  await h.notifyRawCall("w", "wait_agent");
  observe("wait", "w");
  expect(consume).not.toHaveBeenCalled();
  await h.finishResponse();
  expect(consume.mock.calls).toEqual([["first"]]);
});

it.each([
  "declined",
  "compact started",
  "compact completed",
  "wrong output",
  "interrupted",
  "explicit stop",
] as const)(
  "qualifies a paired wait only on an intact subsequent foreground step: %s",
  async (mode) => {
    await using h = createTerminalReleaseHarness();
    const { observe, consume } = receiptFixture(h);
    await h.notifyRawCall("w", "wait_agent");
    await h.notifyRawCall("call-yield", "sessions_yield");
    await h.finishResponse();
    observe("wait", "w");
    await output(h, mode === "wrong output" ? "other" : "w");
    const declined = terminalYieldResult(true);
    h.controller.recordDynamicToolResult({
      ...declined,
      response: { ...declined.response, terminate: false },
    });
    await tick();
    expect(h.state.completed).toBe(false);
    if (mode === "compact started" || mode === "compact completed") {
      await h.notify({
        method: mode === "compact started" ? "item/started" : "item/completed",
        params: { ...scope, item: { type: "contextCompaction", id: "compact" } },
      });
    }
    if (mode === "explicit stop") {
      h.runAbortController.abort(new DOMException("User stopped turn", "AbortError"));
    }
    if (mode === "interrupted") {
      h.runAbortController.abort(new Error("Transport interrupted"));
    }
    await h.notifyRawCall("next", "read");
    observe("late");
    expect(consume.mock.calls).toEqual(mode === "declined" ? [["first"]] : []);
  },
);

it.each(["reading", "different"])(
  "never promotes a provisional receipt onto a successor: %s",
  async (result) => {
    await using h = createTerminalReleaseHarness();
    const { observe, consume, receipts } = receiptFixture(h);
    await h.notifyRawCall("w", "wait_agent");
    await h.notifyRawCall("call-yield", "sessions_yield");
    await h.finishResponse();
    observe("wait", "w");
    await output(h, "w");
    receipts.dropInterrupted("first");
    receipts.record("second", ["worker"], result);
    await h.notifyRawCall("next", "read");
    observe("new-mailbox-id", undefined, "reading");
    expect(consume).not.toHaveBeenCalled();
    expect(receipts.received("second")).toBe(false);
    await h.finishResponse();
    await h.notifyRawItem({
      type: "function_call",
      call_id: "new",
      name: "wait_agent",
      arguments: JSON.stringify({ targets: ["worker"] }),
    });
    await h.finishResponse();
    observe("new-wait", "new", result);
    expect(consume.mock.calls).toEqual([["second"]]);
  },
);

it("does not reopen a worker that was already acknowledged by the original turn", async () => {
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const { receipts, observe, consume } = receiptFixture(h);
  observe("sampled");
  await h.notifyRawCall("w", "wait_agent");
  await h.notifyRawCall("call-yield", "sessions_yield");
  await h.finishResponse();
  observe("wait", "w");
  await output(h, "w");
  h.controller.recordDynamicToolResult(terminalYieldResult(true));
  await tick();
  expect(receipts.received("first")).toBe(true);
  expect(consume.mock.calls).toEqual([["first"]]);
});

async function pair(h: Harness) {
  await h.notifyRawItem({
    type: "function_call",
    call_id: "w",
    name: "wait_agent",
    arguments: JSON.stringify({ targets: ["worker"] }),
  });
  await h.notifyRawCall("call-yield", "sessions_yield");
  await h.finishResponse();
}
it.each(["record", "addAlias", "reserve", "teardown"] as const)(
  "keeps the original decision when a receipt resolves on %s",
  async (mode) => {
    await using h = createTerminalReleaseHarness({ yieldDetected: true });
    const f = receiptFixture(h, false);
    const row = { runId: "first", childThreadId: "worker" };
    if (mode === "addAlias" || mode === "reserve") {
      f.receipts.record("first", ["worker"], "reading");
    } else {
      f.receipts.reserve([row]);
    }
    await pair(h);
    const alias = mode === "addAlias" || mode === "reserve";
    f.observe("eager", "w", "reading", alias ? "/root/worker" : "worker", () => false);
    const tracker = mode === "teardown" ? f.receipts.retainUnresolved() : f.receipts;
    if (mode === "addAlias") {
      tracker.addAlias("worker", "/root/worker");
    } else if (mode === "reserve") {
      tracker.reserve([{ ...row, agentPaths: new Set(["/root/worker"]) }]);
    } else {
      tracker.record("first", ["worker"], "reading");
    }
    expect(tracker.received("first")).toBe(false);
    if (mode !== "teardown") {
      await output(h, "w");
      h.controller.recordDynamicToolResult(terminalYieldResult(true));
      await tick();
      expect(tracker.received("first")).toBe(false);
    }
  },
);
it("releases unrelated mailbox receipts once a native wait resolves its receiver list", async () => {
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const f = receiptFixture(h);
  f.receipts.record("other", ["b"], "reading");
  await h.notifyRawCall("w", "wait_agent");
  f.observe("mail", undefined, "reading", "b");
  expect(f.receipts.received("other")).toBe(false);
  await h.notifyRawCall("call-yield", "sessions_yield");
  await h.finishResponse();
  await h.notify({
    method: "item/started",
    params: {
      ...scope,
      item: {
        id: "w",
        type: "collabAgentToolCall",
        tool: "wait",
        senderThreadId: scope.threadId,
        receiverThreadIds: ["worker"],
      },
    },
  });
  expect(f.receipts.received("other")).toBe(true);
});
it("stages mailbox-first evidence for the target, not another child", async () => {
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const f = receiptFixture(h);
  f.receipts.record("unrelated", ["other"], "reading");
  await pair(h);
  f.observe("unrelated-mail", undefined, "reading", "other");
  f.observe("first-mail");
  expect(f.receipts.received("unrelated")).toBe(true);
  expect(f.receipts.received("first")).toBe(false);
  f.observe("eager", "w");
  h.controller.recordDynamicToolResult(terminalYieldResult(true));
  await tick();
  expect(f.receipts.received("first")).toBe(false);
});
it("does not confirm held output on reasoning while accepted yield drains", async () => {
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const f = receiptFixture(h);
  await pair(h);
  f.observe("eager", "w");
  await output(h, "w");
  h.activeTurnItemIds.add("draining");
  h.controller.recordDynamicToolResult(terminalYieldResult(true));
  await tick();
  expect(h.state.completed).toBe(false);
  await h.notifyRawItem({ type: "reasoning", id: "reason", summary: [] });
  await h.notifyRawCall("extra", "read");
  expect(f.receipts.received("first")).toBe(false);
  h.activeTurnItemIds.delete("draining");
  await h.finishResponse();
  h.controller.scheduleTerminalDynamicToolReleaseCheck();
  await tick();
  expect(h.state.completed).toBe(true);
  expect(f.receipts.received("first")).toBe(false);
});

it("does not promote an unmatched wait after its controller is disposed", async () => {
  await using h = createTerminalReleaseHarness();
  const f = receiptFixture(h, false);
  f.receipts.reserve([{ runId: "first", childThreadId: "worker" }]);
  await pair(h);
  f.observe("pending", "w", "reading", "worker", () => false);
  h.controller[Symbol.dispose]();
  expect(f.receipts.record("first", ["worker"], "reading")).toEqual([]);
  expect(f.receipts.received("first")).toBe(false);
});

it("allows a different successor answer through its own mailbox", async () => {
  await using h = createTerminalReleaseHarness();
  const f = receiptFixture(h);
  await pair(h);
  f.observe("first wait", "w");
  await output(h, "w");
  f.receipts.dropInterrupted("first");
  f.receipts.record("next", ["worker"], "later");
  await h.notifyRawCall("advance", "read");
  f.observe("old mailbox", undefined, "reading");
  expect(f.receipts.received("next")).toBe(false);
  f.observe("new mailbox", undefined, "later");
  expect(f.receipts.received("next")).toBe(false);
  await h.finishResponse();
  expect(f.receipts.received("next")).toBe(true);
});

it("keeps a late predecessor notice off a successor even when the original result never bound", async () => {
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const f = receiptFixture(h, false);
  f.receipts.reserve([{ runId: "first", childThreadId: "worker" }]);
  await pair(h);
  f.observe("original wait", "w", "reading", "worker", () => false);
  h.controller.recordDynamicToolResult(terminalYieldResult(true));
  await tick();
  f.receipts.dropInterrupted("first");
  f.receipts.record("second", ["worker"], "reading");
  f.observe("late predecessor", undefined, "reading");
  expect(f.receipts.received("second")).toBe(false);
});

it.each([
  "yield then wait",
  "reasoning then pair",
  "tool then pair",
  "yield only",
  "tool only",
] as const)("classifies early mail against all sibling calls: %s", async (order) => {
  const paired = order !== "yield only" && order !== "tool only";
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const f = receiptFixture(h);
  f.receipts.record("other", ["other-worker"], "reading");
  if (order === "reasoning then pair") {
    await h.notifyRawItem({ type: "reasoning", id: "reasoning", summary: [] });
  } else if (order === "tool then pair" || order === "tool only") {
    await h.notifyRawCall("read", "read");
  } else {
    await h.notifyRawCall("call-yield", "sessions_yield");
  }
  f.observe("between calls");
  f.observe("other mail", undefined, "reading", "other-worker");
  expect(f.consume).not.toHaveBeenCalled();
  if (order === "reasoning then pair" || order === "tool then pair") {
    await h.notifyRawCall("call-yield", "sessions_yield");
  }
  if (paired) {
    await h.notifyRawItem({
      type: "function_call",
      call_id: "w",
      name: "wait_agent",
      arguments: JSON.stringify({ targets: ["worker"] }),
    });
  }
  await h.finishResponse();
  expect(f.receipts.received("other")).toBe(true);
  expect(f.receipts.received("first")).toBe(!paired);
  if (order !== "tool only") {
    h.controller.recordDynamicToolResult(terminalYieldResult(true));
    await tick();
    expect(h.state.completed).toBe(true);
  }
  expect(f.receipts.received("first")).toBe(!paired);
});

it.each([false, true])(
  "keeps a parsed shutdown notice on its original assignment (prior=%s)",
  async (prior) => {
    await using h = createTerminalReleaseHarness({ yieldDetected: true });
    const f = receiptFixture(h, false);
    if (prior) {
      f.receipts.record("prior", ["worker"], "earlier reply");
    }
    f.receipts.record("first", ["worker"], "(no output)");
    f.receipts.record("other", ["other"], "(no output)");
    await pair(h);
    const w: CodexServerNotification = {
      method: "item/completed",
      params: {
        ...scope,
        item: {
          type: "collabAgentToolCall",
          id: "w",
          tool: "wait",
          status: "completed",
          senderThreadId: scope.threadId,
          receiverThreadIds: ["worker"],
          agentsStates: { worker: { status: "shutdown" } },
        },
      },
    };
    await h.notify(w);
    const waited = readCodexNativeSubagentNotification(w).receipts;
    expect(waited).toHaveLength(1);
    expect(waited[0]?.result).toBeUndefined();
    f.observeParsed(waited, "w");
    const notice = (path: string, id: string) =>
      readCodexNativeSubagentNotification({
        method: "rawResponseItem/completed",
        params: {
          ...scope,
          item: {
            type: "message",
            role: "user",
            id,
            internal_chat_message_metadata_passthrough: {
              content_item_kinds: ["multi_agent.subagent_notification"],
            },
            content: [
              {
                type: "input_text",
                text:
                  "<subagent_notification>" +
                  JSON.stringify({ agent_path: path, status: "shutdown" }) +
                  "</subagent_notification>",
              },
            ],
          },
        },
      }).receipts;
    const mail = notice("worker", "shutdown-mail");
    expect(mail[0]?.result).toBe("(no output)");
    f.observeParsed(mail);
    f.observeParsed(notice("other", "other-shutdown"));
    expect(f.receipts.received("other")).toBe(true);
    expect(f.receipts.received("first")).toBe(false);
    h.controller.recordDynamicToolResult(terminalYieldResult(true));
    await tick();
    expect(f.receipts.received("first")).toBe(false);
    f.receipts.dropInterrupted("first");
    f.receipts.record("identical", ["worker"], "(no output)");
    f.observeParsed(notice("worker", "same-text-predecessor"));
    expect(f.receipts.received("identical")).toBe(false);
    f.receipts.dropInterrupted("identical");
    f.receipts.record("next", ["worker"], "fresh");
    f.observeParsed([{ id: "late-status-wait", agentPath: waited[0]!.agentPath }], "w");
    f.observeParsed(notice("worker", "late-predecessor"));
    expect(f.receipts.received("next")).toBe(false);
    f.observe("fresh-mail", undefined, "fresh");
    expect(f.receipts.received("next")).toBe(true);
  },
);

it("collects later wait targets without holding unrelated receivers after close", async () => {
  await using h = createTerminalReleaseHarness({ yieldDetected: true });
  const f = receiptFixture(h);
  f.receipts.record("second", ["b"], "reading");
  f.receipts.record("third", ["c"], "reading");
  await h.notifyRawCall("call-yield", "sessions_yield");
  const waitFor = (id: string, target: string) =>
    h.notifyRawItem({
      type: "function_call",
      call_id: id,
      name: "wait_agent",
      arguments: JSON.stringify({ targets: [target] }),
    });
  await waitFor("a-wait", "worker");
  f.observe("b-mail", undefined, "reading", "b");
  f.observe("c-mail", undefined, "reading", "c");
  await waitFor("b-wait", "b");
  await h.finishResponse();
  expect(f.receipts.received("second")).toBe(false);
  expect(f.receipts.received("third")).toBe(true);
  h.controller.recordDynamicToolResult(terminalYieldResult(true));
  await tick();
  expect(f.receipts.received("second")).toBe(false);
});

it.each([true, false])(
  "releases mail omitted by a wait that returns after yield (targets known=%s)",
  async (known) => {
    await using h = createTerminalReleaseHarness({ yieldDetected: true });
    const f = receiptFixture(h);
    f.receipts.record("other", ["other"], "reading");
    await h.notifyRawItem({
      type: "function_call",
      call_id: "w",
      name: "wait_agent",
      arguments: JSON.stringify(known ? { targets: ["worker", "other"] } : {}),
    });
    await h.notifyRawCall("call-yield", "sessions_yield");
    await h.finishResponse();
    f.observe("returned mailbox");
    f.observe("omitted mailbox", undefined, "reading", "other");
    h.activeTurnItemIds.add("w");
    h.controller.recordDynamicToolResult(terminalYieldResult(true));
    expect(f.consume).not.toHaveBeenCalled();
    await h.notify({
      method: "item/completed",
      params: {
        ...scope,
        item: {
          type: "collabAgentToolCall",
          id: "w",
          tool: "wait",
          status: "completed",
          senderThreadId: scope.threadId,
          receiverThreadIds: ["worker"],
          agentsStates: { worker: { status: "completed", message: "reading" } },
        },
      },
    });
    expect(f.consume.mock.calls).toEqual([["other"]]);
    expect(f.receipts.received("first")).toBe(false);
  },
);

it.each([
  "sibling yield",
  "yield first",
  "ordinary",
  "declined",
  "later yield",
  "compaction",
  "interrupt",
  "successor",
] as const)("qualifies the current resumed wait without raw response events: %s", async (mode) => {
  await using h = createTerminalReleaseHarness({ resumed: true, yieldDetected: true });
  const f = receiptFixture(h);
  const item = (type: string, id: string, extra = {}) =>
    h.notify({
      method: "item/started",
      params: { ...scope, item: { type, id, ...extra } },
    });
  const usage = (tokens: number, turnId = scope.turnId) =>
    h.notify({
      method: "thread/tokenUsage/updated",
      params: {
        ...scope,
        turnId,
        tokenUsage: {
          last: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          total: { inputTokens: tokens * 5, outputTokens: tokens, totalTokens: tokens * 6 },
        },
      },
    });
  const wait = (id: string) => {
    const notification = {
      method: "item/completed",
      params: {
        ...scope,
        item: {
          type: "collabAgentToolCall",
          id,
          tool: "wait",
          status: "completed",
          senderThreadId: scope.threadId,
          receiverThreadIds: ["worker"],
          agentsStates: { worker: { status: "completed", message: "reading" } },
        },
      },
    };
    f.observeParsed(readCodexNativeSubagentNotification(notification).receipts, id);
  };
  const yieldItem = () => item("dynamicToolCall", "call-yield", { tool: "sessions_yield" });
  await usage(2);
  if (mode === "yield first") {
    await yieldItem();
  }
  wait("w");
  expect(f.receipts.received("first")).toBe(false);
  await usage(2);
  await usage(9, "other-turn");
  await item("dynamicToolCall", "sibling", { tool: "read" });
  expect(f.consume).not.toHaveBeenCalled();
  if (mode === "successor") {
    f.receipts.dropInterrupted("first");
    f.receipts.record("second", ["worker"], "reading");
  }
  if (mode === "interrupt") {
    h.runAbortController.abort(new Error("interrupted"));
  }
  if (mode === "compaction") {
    await item("contextCompaction", "rewrite");
  }
  if (mode === "sibling yield" || mode === "yield first" || mode === "declined") {
    if (mode !== "yield first") {
      await yieldItem();
    }
    const result = terminalYieldResult(true);
    h.controller.recordDynamicToolResult(
      mode === "declined"
        ? {
            ...result,
            response: { ...result.response, terminate: false },
          }
        : result,
    );
  }
  await usage(4);
  expect(f.consume).not.toHaveBeenCalled();
  if (mode === "later yield") {
    await yieldItem();
    h.controller.recordDynamicToolResult(terminalYieldResult(true));
  } else {
    await item("agentMessage", "next");
  }
  expect(f.consume.mock.calls).toEqual(
    ["ordinary", "declined", "later yield"].includes(mode) ? [["first"]] : [],
  );
  if (mode === "successor") {
    wait("current-wait");
    await usage(6);
    await item("agentMessage", "current-reply");
    expect(f.consume.mock.calls).toEqual([["second"]]);
  }
});

it.each([
  ["ordinary", "none"],
  ["declined", "none"],
  ["accepted", "none"],
  ["yield first", "none"],
  ["interrupted", "none"],
  ["compacted", "before"],
  ["unfinished", "none"],
  ["commentary", "none"],
  ["stopped", "none"],
  ["ordinary", "started"],
  ["ordinary", "completed"],
  ["ordinary", "both"],
  ["failed", "both"],
  ["interrupted", "both"],
  ["stopped", "both"],
  ["accepted", "both"],
  ["new wait", "both"],
  ["commentary", "both"],
] as const)(
  "requires a natural foreground finish for an answered wait without usage: %s / compaction %s",
  async (mode, rewrite) => {
    await using h = createTerminalReleaseHarness({ resumed: true, yieldDetected: true });
    const f = receiptFixture(h);
    const yieldResult = terminalYieldResult(true);
    if (mode === "yield first") {
      h.controller.recordDynamicToolResult(yieldResult);
    }
    f.observe("typed-wait", "w");
    if (mode === "accepted" || mode === "declined") {
      h.controller.recordDynamicToolResult(
        mode === "declined"
          ? { ...yieldResult, response: { ...yieldResult.response, terminate: false } }
          : yieldResult,
      );
    }
    const item = (
      type: string,
      id: string,
      text?: string,
      method: "item/completed" | "item/started" = "item/completed",
    ) =>
      h.notify({
        method,
        params: {
          ...scope,
          item: {
            type,
            id,
            ...(text ? { text, ...(mode === "commentary" ? { phase: "commentary" } : {}) } : {}),
          },
        },
      });
    if (rewrite === "before") {
      await item("contextCompaction", "rewrite");
    }
    await item("agentMessage", "reply", "The reading is complete.");
    expect(f.consume).not.toHaveBeenCalled();
    for (const stage of ["started", "completed"] as const) {
      if (rewrite === "both" || stage === rewrite) {
        await item(
          "contextCompaction",
          "rewrite",
          undefined,
          stage === "started" ? "item/started" : "item/completed",
        );
        expect(f.consume).not.toHaveBeenCalled();
      }
    }
    if (mode === "new wait") {
      f.receipts.record("second", ["second-worker"], "other");
      f.observe("next-wait", "w2", "other", "second-worker");
    }
    if (mode === "unfinished") {
      return;
    }
    if (mode === "stopped") {
      h.runAbortController.abort(new DOMException("Stopped", "AbortError"));
    }
    h.controller.recordModelResponseNotification({
      method: "turn/completed",
      params: {
        threadId: scope.threadId,
        turn: {
          id: scope.turnId,
          status: mode === "interrupted" || mode === "failed" ? mode : "completed",
          items: [],
        },
      },
    });
    expect(f.consume.mock.calls).toEqual(
      mode === "ordinary" || mode === "declined" ? [["first"]] : [],
    );
  },
);

it("opens the wait input window through a symlinked home", async () => {
  const home = await fs.realpath(tempDirs.make("codex-wait-home-"));
  const alias = nodePath.join(tempDirs.make("codex-wait-link-"), "alias");
  await fs.symlink(home, alias, "junction");
  const threadId = "native-thread";
  const rolloutPath = nodePath.join(home, "sessions", `rollout-${threadId}.jsonl`);
  await fs.mkdir(nodePath.dirname(rolloutPath));
  await fs.writeFile(rolloutPath, "");
  const readInput = await openNativeWaitInputWindow({
    appServer: {
      start: { transport: "stdio", command: "codex", args: [], headers: {}, codexHome: alias },
    },
    agentDir: undefined,
    actualHome: home,
    threadId,
    rolloutPath,
  });
  expect(readInput).toBeTypeOf("function");
});

it.each([
  ["sessions_yield", "sessions_yield", undefined],
  ["message", "message", "openclaw_direct"],
  ["message", "openclaw_message", undefined],
] as const)(
  "matches live wait inputs for %s on the wire as %s",
  async (tool, wireName, namespace) => {
    const row = (type: string, id: string, sequence: number, sampled: number, turn = "t") => ({
      type: "response_item",
      payload: {
        type,
        name: type === "function_call" ? wireName : undefined,
        namespace: type === "function_call" ? namespace : undefined,
        call_id: id,
        internal_chat_message_metadata_passthrough: { turn_id: turn },
      },
      metadata: { history_sequence: sequence, sampled_through_sequence: sampled },
    });
    const a = row("function_call_output", "wait-a", 10, 7);
    const b = row("function_call_output", "wait-b", 14, 11);
    const answer = row("message", "text", 12, 11);
    const later = row("function_call", "yield", 13, 11);
    const home = tempDirs.make("codex-wait-input-");
    const threadId = "native-thread";
    const rolloutPath = nodePath.join(home, "sessions", `rollout-${threadId}.jsonl`);
    await fs.mkdir(nodePath.dirname(rolloutPath));
    await fs.writeFile(rolloutPath, "");
    const read = async (...rows: object[]) => {
      const readInput = await openNativeWaitInputWindow({
        appServer: {
          start: { transport: "stdio", command: "codex", args: [], headers: {}, codexHome: home },
        },
        agentDir: undefined,
        actualHome: home,
        threadId,
        rolloutPath,
      });
      assert(readInput);
      await fs.appendFile(rolloutPath, rows.map((r) => JSON.stringify(r) + "\n").join(""));
      return readInput(
        { turnId: "t", callId: "yield", tool, namespace },
        new Set(["wait-a", "wait-b"]),
      );
    };
    expect(await read(a, answer, later, b)).toEqual(["wait-a"]);
    expect(await read(a, b, answer, later)).toEqual(["wait-a"]);
    expect(
      await read(a, { ...later, payload: { ...later.payload, namespace: "foreign" } }),
    ).toEqual([]);
    expect(
      await read(a, { ...later, payload: { ...later.payload, name: tool + "_other" } }),
    ).toEqual([]);
    expect(await read(a, later, later)).toEqual([]);
    expect(
      await read(a, later, { ...later, payload: { ...later.payload, name: "other" } }),
    ).toEqual([]);
    expect(await read(b, answer, later)).toEqual([]);
    expect(await read(a, a, later)).toEqual([]);
    expect(await read(a, { type: "compacted" }, later)).toEqual([]);
    expect(
      await read(a, { type: "event_msg", payload: { type: "thread_rolled_back" } }, later),
    ).toEqual([]);
    expect(await read(a, row("function_call", "yield", 13, 11, "other"))).toEqual([]);
    expect(await read(a, row("function_call", "different", 13, 11))).toEqual([]);
  },
);
