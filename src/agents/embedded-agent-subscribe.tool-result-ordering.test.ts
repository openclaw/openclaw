import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  AgentActivityItemSchema,
  type AgentActivityItem,
} from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { projectAgentHistoryActivity } from "../infra/agent-activity-events.js";
import { onAgentEvent as subscribeToAgentEvents } from "../infra/agent-events.js";
import { summarizeAgentActivity } from "./agent-activity-presentation.js";
import { createSubscribedCodeModeHarness } from "./code-mode.bridge.lifecycle.test-support.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import {
  pluginToolWithExecute,
  resetCodeModeTestState,
  resultDetails,
  testing,
  waitUntilCompleted,
} from "./code-mode.test-support.js";
import { RUN_LIVENESS_JOIN_TIMEOUT_MS } from "./embedded-agent-runner/run/abortable.js";
import { buildEmbeddedRunPayloads } from "./embedded-agent-runner/run/payloads.js";
import { recordEmbeddedToolReceipt } from "./embedded-agent-runner/tool-send-receipts.js";
import {
  createSubscribedSessionHarness,
  emitAssistantTextDeltaAndEnd,
} from "./embedded-agent-subscribe.e2e-harness.js";
import { countActiveToolExecutions } from "./embedded-agent-subscribe.handlers.tools.start.js";
import {
  createOpenAiResponsesPartial,
  createOpenAiResponsesTextBlock,
} from "./embedded-agent-subscribe.openai-responses.test-helpers.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import {
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "./tool-search.js";
import { jsonResult } from "./tools/common.js";

type Params = SubscribeEmbeddedAgentSessionParams;
type Recorder = NonNullable<Params["trajectoryRecorder"]>["recordEvent"];
function harness(params: Omit<Params, "session" | "runId"> = {}) {
  const h = createSubscribedSessionHarness({ runId: "tool-ordering", ...params });
  onTestFinished(() => h.subscription.unsubscribe());
  return {
    ...h,
    start(
      toolName: string,
      toolCallId: string,
      args: Record<string, unknown> = {},
      parentToolCallId?: string,
    ) {
      h.emit({ type: "tool_execution_start", toolName, toolCallId, args, parentToolCallId });
    },
    end(toolName: string, toolCallId: string, result: unknown, isError = false) {
      h.emit({ type: "tool_execution_end", toolName, toolCallId, result, isError });
    },
    async finish(text: string) {
      emitAssistantTextDeltaAndEnd({ emit: h.emit, text });
      h.emit({ type: "agent_end", messages: [], willRetry: false });
      await h.subscription.waitForPendingEvents();
    },
  };
}

function deliveryHarness(params: Omit<Params, "session" | "runId"> = {}) {
  const observers = {
    onToolResult: vi.fn<NonNullable<Params["onToolResult"]>>(),
    onPartialReply: vi.fn<NonNullable<Params["onPartialReply"]>>(),
    onBlockReply: vi.fn<NonNullable<Params["onBlockReply"]>>(),
    onAgentEvent: vi.fn<NonNullable<Params["onAgentEvent"]>>(),
  };
  return { ...observers, ...harness({ ...observers, blockReplyBreak: "message_end", ...params }) };
}

describe("tool result ordering", () => {
  it("retires accepted dispatcher wrappers before the provider turn ends", async () => {
    const h = createSubscribedCodeModeHarness({ name: "spawn-progress" });
    const items: AgentActivityItem[] = [];
    const stop = subscribeToAgentEvents((event) => {
      if (
        event.runId === h.runId &&
        event.stream === "item" &&
        Value.Check(AgentActivityItemSchema, event.data)
      ) {
        items.push(event.data);
      }
    });
    const receipt = jsonResult({
      status: "accepted",
      runId: "00000000-0000-4000-8000-000000002633",
      childSessionKey: "agent:main:subagent:00000000-0000-4000-8000-000000002633",
      expectsCompletionMessage: true,
    });
    registerHeadlessToolSearchCatalog({
      catalogRef: h.catalogRef,
      tools: [{ ...createStubTool("sessions_spawn"), execute: async () => receipt }],
    });
    const dispatcher = expectDefined(
      createToolSearchTools(h).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatcher",
    );
    const args = { id: "sessions_spawn", args: { label: "Verify fixture" } };
    try {
      const result = await h.subscription.runToolLifecycle({
        toolName: dispatcher.name,
        toolCallId: "outer-spawn",
        args,
        execute: async (started) => {
          started();
          return dispatcher.execute("outer-spawn", args);
        },
      });
      expect(result.details).toMatchObject({ tool: { name: "sessions_spawn" }, result: receipt });
      expect(items).toContainEqual(
        expect.objectContaining({
          name: "sessions_spawn",
          phase: "end",
          status: "completed",
          meta: "Verify fixture …2633",
        }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          itemId: "tool:outer-spawn",
          phase: "end",
          hideFromChannelProgress: true,
        }),
      );
      expect(h.subscription.getItemLifecycle()).toEqual({
        startedCount: 2,
        completedCount: 2,
        activeCount: 0,
      });
    } finally {
      stop();
      h.dispose();
    }
  });

  it.each(["discarded", "rejected"] as const)(
    "settles nested lifecycle accounting when terminal presentation is %s",
    async (outcome) => {
      const onAgentEvent = vi.fn<NonNullable<Params["onAgentEvent"]>>();
      const h = harness({ onAgentEvent });
      let lifecycleAtTerminal: ReturnType<typeof h.subscription.getItemLifecycle> | undefined;
      const failure = new Error("terminal acceptance failed");
      const execution = h.subscription.runToolLifecycle({
        toolName: "read",
        toolCallId: "discarded-terminal",
        args: {},
        execute: async (started) => {
          started();
          return jsonResult({ done: true });
        },
        onTerminal: () => {
          lifecycleAtTerminal = h.subscription.getItemLifecycle();
          if (outcome === "rejected") {
            throw failure;
          }
          return false;
        },
      });
      await expect(execution).resolves.toEqual(jsonResult({ done: true }));
      expect(lifecycleAtTerminal).toEqual({ startedCount: 1, completedCount: 1, activeCount: 0 });
      expect(h.subscription.getItemLifecycle()).toEqual(lifecycleAtTerminal);
      expect(
        onAgentEvent.mock.calls.some(
          ([event]) => event.stream === "item" && event.data.phase === "end",
        ),
      ).toBe(outcome === "rejected");
    },
  );

  it("settles subscribed nested dispatch exactly once across repeated exec and wait turns", async () => {
    const blockReplyFlush = createDeferred();
    const onBlockReplyFlush = vi.fn(() => blockReplyFlush.promise);
    const h = createSubscribedCodeModeHarness({ name: "repeated-lifecycle", onBlockReplyFlush });
    const target = pluginToolWithExecute("finish_stage", "Finish one suspended stage", async () => {
      blockReplyFlush.resolve();
      return jsonResult({ finished: true });
    });
    applyCodeModeCatalog({ ...h, tools: [...h.tools, target] });
    const liveItems: AgentActivityItem[] = [];
    const stopEvents = subscribeToAgentEvents((event) => {
      if (
        event.runId === h.runId &&
        event.stream === "item" &&
        Value.Check(AgentActivityItemSchema, event.data)
      ) {
        liveItems.push(event.data);
      }
    });
    try {
      for (let stage = 0; stage < 2; stage += 1) {
        const toolCallId = `code-call-stage-${stage}`;
        const args = { code: 'await yield_control("pause"); return await finish_stage({});' };
        h.sessionManager.appendMessage(
          makeAgentAssistantMessage({
            content: [{ type: "toolCall", id: toolCallId, name: "exec", arguments: args }],
            stopReason: "toolUse",
          }),
        );
        const result = await h.subscription.runToolLifecycle({
          toolName: "exec",
          toolCallId,
          args,
          execute: async (started) => {
            started();
            return expectDefined(h.tools[0], "Code Mode exec test invariant").execute(
              toolCallId,
              args,
            );
          },
        });
        h.sessionManager.appendMessage({
          role: "toolResult",
          toolCallId,
          toolName: "exec",
          isError: false,
          content: result.content,
          details: result.details,
          timestamp: 0,
        });
        const suspended = resultDetails(result);
        expect(suspended).toMatchObject({ status: "waiting", reason: "yield" });
        const completed = await waitUntilCompleted({
          details: suspended,
          waitTool: expectDefined(h.tools[1], "Code Mode wait test invariant"),
        });
        expect(completed).toMatchObject({ status: "completed", value: { finished: true } });
        expect(countActiveToolExecutions(h.runId)).toBe(0);
      }
      expect(target.execute).toHaveBeenCalledTimes(2);
      expect(onBlockReplyFlush).not.toHaveBeenCalled();
      expect(h.subscription.getItemLifecycle()).toMatchObject({
        startedCount: 4,
        completedCount: 4,
        activeCount: 0,
      });
      expect(summarizeAgentActivity(liveItems).total).toBe(2);
      emitAssistantTextDeltaAndEnd({ emit: h.emit, text: "Both stages finished." });
      h.emit({ type: "agent_end", messages: [], willRetry: false });
      await h.subscription.waitForPendingEvents();
      const retractions = liveItems.filter(
        (item) => item.hideFromChannelProgress && /^tool:code-call-stage-\d$/.test(item.itemId),
      );
      expect(retractions.map((item) => item.itemId)).toEqual([
        "tool:code-call-stage-0",
        "tool:code-call-stage-1",
      ]);
      expect(summarizeAgentActivity(liveItems).total).toBe(2);
      expect(h.subscription.getItemLifecycle()).toEqual({
        startedCount: 4,
        completedCount: 4,
        activeCount: 0,
      });
      const history = projectAgentHistoryActivity(
        h.sessionManager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "message" ? [{ messageId: entry.id, message: entry.message }] : [],
          ),
      );
      expect(summarizeAgentActivity(history.flatMap((entry) => entry.items))).toEqual(
        summarizeAgentActivity(liveItems),
      );
      expect(testing.activeRuns.size).toBe(0);
    } finally {
      stopEvents();
      blockReplyFlush.resolve();
      try {
        h.dispose();
      } finally {
        await resetCodeModeTestState();
      }
    }
  });

  it.each(["execution-failed", "overlapping", "reused-active", "routine-child", "active-child"])(
    "preserves the %s wrapper outcome",
    async (outcome) => {
      const onAgentEvent = vi.fn<NonNullable<Params["onAgentEvent"]>>();
      const h = harness({ onAgentEvent });
      const routine = outcome === "routine-child";
      const active = outcome === "active-child";
      h.start("exec", "outer");
      if (outcome === "overlapping") {
        h.start("exec", "outer");
      }
      if (routine) {
        h.start("progress_card", "child", { plan: [] }, "outer");
        h.end("progress_card", "child", { content: [{ type: "text", text: "Updated" }] });
      } else {
        h.start("read", "child", { path: "missing.txt" }, "outer");
        if (!active) {
          h.end("read", "child", { content: [{ type: "text", text: "Missing file" }] }, true);
        }
      }
      h.end("exec", "outer", {
        content: [{ type: "text", text: "Finished" }],
        ...(outcome === "execution-failed" ? { details: { status: "failed" } } : {}),
      });
      if (outcome === "reused-active") {
        h.start("exec", "outer");
      }
      await h.subscription.waitForPendingEvents();
      const counters = h.subscription.getItemLifecycle();
      await h.finish("Observed the child outcome.");
      const events = onAgentEvent.mock.calls.map(([event]) => event);
      const outer = events.findLast(
        (event) => event.stream === "item" && event.data.toolCallId === "outer",
      );
      expect(outer?.data.hideFromChannelProgress === true).toBe(false);
      if (outcome === "execution-failed") {
        expect(outer?.data.status).toBe("failed");
      }
      expect(
        events.findLast((event) => event.stream === "item" && event.data.toolCallId === "child")
          ?.data,
      ).toMatchObject(
        routine
          ? { status: "completed", hideFromChannelProgress: true }
          : { status: active ? "running" : "failed" },
      );
      expect(h.subscription.getItemLifecycle()).toEqual(counters);
    },
  );

  it("finishes a nested tool without revisiting unrelated completed activities", async () => {
    const h = harness();
    h.start("read", "unrelated", { path: "fixture.txt" });
    h.end("read", "unrelated", jsonResult({ done: true }));
    await h.subscription.waitForPendingEvents();
    const unrelated = h.subscription.toolMetas[0]!;
    const activity = unrelated.activity;
    let reads = 0;
    Object.defineProperty(unrelated, "activity", {
      configurable: true,
      get: () => {
        reads += 1;
        return activity;
      },
    });
    h.start("exec", "outer");
    for (let index = 0; index < 100; index += 1) {
      h.start("read", `child-${index}`, { path: "fixture.txt" }, "outer");
      h.end("read", `child-${index}`, jsonResult({ done: true }));
    }
    h.end("exec", "outer", jsonResult({ done: true }));
    await h.subscription.waitForPendingEvents();
    expect(reads).toBe(0);
  });

  it.each(["completed", "failed", "cancelled", "routine", "parallel"])(
    "preserves nested presentation snapshots for %s tools",
    async (outcome) => {
      const events: AgentActivityItem[] = [];
      const h = harness({
        onAgentEvent: (event) => {
          if (event.stream === "item" && Value.Check(AgentActivityItemSchema, event.data)) {
            events.push(event.data);
          }
        },
      });
      const name = outcome === "routine" ? "progress_card" : "read";
      h.start("exec", "outer");
      h.start("exec", "inner", {}, "outer");
      if (outcome !== "cancelled") {
        h.start(name, "leaf", { path: "fixture.txt" }, "inner");
      }
      if (outcome === "parallel") {
        h.start("read", "sibling", { path: "fixture.txt" }, "inner");
      }
      h.end("exec", "outer", jsonResult({ done: true }));
      h.end("exec", "inner", jsonResult({ done: true }));
      await h.subscription.waitForPendingEvents();
      const before = events.map((event) => ({ ...event }));
      if (outcome === "cancelled") {
        await expect(
          h.subscription.runToolLifecycle({
            toolName: name,
            toolCallId: "leaf",
            parentToolCallId: "inner",
            args: { path: "fixture.txt" },
            execute: async (started) => {
              started();
              throw new DOMException("Cancelled", "AbortError");
            },
          }),
        ).rejects.toThrow("Cancelled");
      } else {
        h.end(name, "leaf", jsonResult({ done: true }), outcome === "failed");
      }
      if (outcome === "parallel") {
        h.end("read", "sibling", jsonResult({ done: true }));
      }
      await h.subscription.waitForPendingEvents();
      expect(events.slice(0, before.length)).toEqual(before);
      const latest = new Map(events.map((event) => [event.toolCallId, event]));
      expect(
        [...latest].map(([id, item]) => [id, item.status, Boolean(item.hideFromChannelProgress)]),
      ).toEqual([
        ["outer", "completed", true],
        ["inner", "completed", outcome !== "routine"],
        [
          "leaf",
          outcome === "failed" || outcome === "cancelled" ? "failed" : "completed",
          outcome === "routine",
        ],
        ...(outcome === "parallel" ? [["sibling", "completed", false]] : []),
      ]);
      const retractions = events.filter(
        (item) => item.hideFromChannelProgress && item.name === "exec",
      );
      expect(retractions.map((item) => item.toolCallId)).toEqual(
        outcome === "routine" ? ["outer"] : ["outer", "inner"],
      );
    },
  );

  it("captures faithful trajectory pairs while tool-start delivery remains blocked", async () => {
    const entered = createDeferred();
    const pending = createDeferred();
    const onBlockReplyFlush = vi.fn(() => {
      entered.resolve();
      return pending.promise;
    });
    const recordEvent = vi.fn<Recorder>();
    const h = harness({
      trajectoryRecorder: { recordEvent, flush: async () => {} },
      onBlockReplyFlush,
    });
    const apiKey = "sk-1234567890abcdefXYZ";
    try {
      h.start("exec", "first-call", { command: "printf fixture", apiKey });
      expect(recordEvent).toHaveBeenCalledExactlyOnceWith("tool.call", {
        toolCallId: "first-call",
        name: "exec",
        args: { command: "printf fixture", apiKey },
      });
      await entered.promise;
      h.end("exec", "first-call", {
        content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
        details: { status: "completed", aggregated: "x".repeat(9_000) },
      });
      h.start("read", "second-call", { path: "/tmp/missing-trajectory-fixture" });
      h.end("read", "second-call", {
        details: { status: "error", error: "Fixture does not exist" },
      });
      expect(onBlockReplyFlush).toHaveBeenCalledOnce();
      expect(recordEvent.mock.calls).toEqual([
        ["tool.call", expect.objectContaining({ toolCallId: "first-call", name: "exec" })],
        [
          "tool.result",
          {
            toolCallId: "first-call",
            name: "exec",
            success: true,
            result: {
              content: [{ type: "image", mimeType: "image/png", bytes: 5, omitted: true }],
              details: {
                status: "completed",
                aggregated: `${"x".repeat(8_000)}\n...(live output truncated)...`,
              },
            },
          },
        ],
        [
          "tool.call",
          {
            toolCallId: "second-call",
            name: "read",
            args: { path: "/tmp/missing-trajectory-fixture" },
          },
        ],
        [
          "tool.result",
          {
            toolCallId: "second-call",
            name: "read",
            success: false,
            result: { details: { status: "error", error: "Fixture does not exist" } },
          },
        ],
      ]);
      pending.resolve();
      await h.subscription.waitForPendingEvents();
      expect(recordEvent).toHaveBeenCalledTimes(4);
    } finally {
      pending.resolve();
      await h.subscription.waitForPendingEvents();
    }
  });

  it("preserves nested failure and capture order when the recorder also throws", async () => {
    const order: string[] = [];
    const recordEvent = vi.fn<Recorder>((type) => {
      order.push(type);
      throw new Error("Trajectory storage failed");
    });
    const onAgentEvent = vi.fn<NonNullable<Params["onAgentEvent"]>>();
    const h = harness({
      trajectoryRecorder: { recordEvent, flush: async () => {} },
      onAgentEvent,
    });
    const toolError = new Error("Nested fixture failed");
    const execution = h.subscription.runToolLifecycle({
      toolName: "read",
      toolCallId: "nested-call",
      args: { path: "/tmp/nested-trajectory-fixture", parentToolCallId: "argument-value" },
      execute: async (started) => {
        started();
        order.push("execute");
        h.emit({
          type: "tool_execution_update",
          toolName: "read",
          toolCallId: "nested-call",
          args: {},
          partialResult: { content: [{ type: "text", text: "Reading fixture" }] },
        });
        await h.subscription.waitForPendingEvents();
        throw toolError;
      },
    });
    await expect(execution).rejects.toBe(toolError);
    expect(order).toEqual(["tool.call", "execute", "tool.result"]);
    expect(
      onAgentEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.stream === "tool")
        .map(({ data }) => ({
          phase: data.phase,
          toolCallId: data.toolCallId,
          parentToolCallId: data.parentToolCallId,
        })),
    ).toEqual(
      ["start", "update", "result"].map((phase) => ({
        phase,
        toolCallId: "nested-call",
        parentToolCallId: undefined,
      })),
    );
    expect(recordEvent.mock.calls).toEqual([
      [
        "tool.call",
        {
          toolCallId: "nested-call",
          name: "read",
          args: { path: "/tmp/nested-trajectory-fixture", parentToolCallId: "argument-value" },
        },
      ],
      [
        "tool.result",
        expect.objectContaining({ toolCallId: "nested-call", name: "read", success: false }),
      ],
    ]);
  });

  it.each([
    { delivery: "resolve", flush: false },
    { delivery: "reject", flush: true },
  ] as const)(
    "preserves recovery behind an unavailable notice ($delivery, block flush: $flush)",
    async ({ delivery, flush }) => {
      const entered = createDeferred();
      const notice = createDeferred();
      const order: string[] = [];
      const answer = "I recovered the answer using another tool.";
      const onBlockReplyFlush = vi.fn(async () => {});
      const h = deliveryHarness({
        onBlockReplyFlush: flush ? onBlockReplyFlush : undefined,
        onAssistantMessageStart: () => {
          order.push("assistant start");
        },
      });
      const { onToolResult, onPartialReply, onBlockReply, onAgentEvent } = h;
      onToolResult.mockImplementation(async () => {
        order.push("notice entered");
        entered.resolve();
        try {
          await notice.promise;
        } finally {
          order.push("notice settled");
        }
      });
      onPartialReply.mockImplementation(() => {
        order.push("partial");
      });
      onBlockReply.mockImplementation(() => {
        order.push("block");
      });
      onAgentEvent.mockImplementation(({ stream, data }) => {
        if (stream === "lifecycle" && data.phase === "end") {
          order.push("terminal");
        }
      });
      try {
        h.start("exec", "notice");
        h.end("exec", "notice", {
          details: { status: "approval-unavailable", reason: "no-approval-route" },
        });
        await entered.promise;
        expect(onToolResult).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            channelData: { execApprovalUnavailable: { reason: "no-approval-route" } },
          }),
        );
        onBlockReplyFlush.mockClear();
        h.emit({ type: "message_start", message: { role: "assistant", content: [] } });
        emitAssistantTextDeltaAndEnd({ emit: h.emit, text: answer });
        expect(h.subscription.getCurrentAttemptAssistant()).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: answer }],
        });
        h.emit({ type: "agent_end", messages: [], willRetry: false });
        const drain = h.subscription.waitForPendingEvents().then(() => {
          order.push("drained");
        });
        await setImmediate();
        expect([...order]).toEqual(["notice entered"]);
        expect(h.subscription.assistantTexts).toEqual([]);
        expect(onAgentEvent.mock.calls.filter(([event]) => event.stream === "assistant")).toEqual(
          [],
        );
        expect(onBlockReplyFlush).not.toHaveBeenCalled();
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
        if (delivery === "reject") {
          notice.reject(new Error("notice transport failed"));
        } else {
          notice.resolve();
        }
        await drain;
        expect(order).toEqual([
          "notice entered",
          "notice settled",
          "assistant start",
          "partial",
          "block",
          "terminal",
          "drained",
        ]);
        expect(onPartialReply).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: answer, delta: answer }),
        );
        expect(onBlockReply).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: answer }),
          { assistantMessageIndex: 1 },
        );
        expect(onBlockReplyFlush.mock.calls).toEqual(
          flush ? [[{ reason: "message_end" }], [{ reason: "terminal" }]] : [],
        );
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
        expect(h.subscription.getLastToolError()).toEqual(
          delivery === "reject"
            ? expect.objectContaining({
                error: "Approval prompt delivery failed: notice transport failed",
              })
            : undefined,
        );
        expect(
          buildEmbeddedRunPayloads({
            assistantTexts: h.subscription.assistantTexts,
            lastAssistant: h.subscription.getCurrentAttemptAssistant(),
            lastToolError: h.subscription.getLastToolError(),
            sessionKey: "agent:main:ordering",
            didSendDeterministicApprovalPrompt: h.subscription.didSendDeterministicApprovalPrompt(),
          }),
        ).toEqual([expect.objectContaining({ text: answer })]);
      } finally {
        notice.resolve();
        await h.subscription.waitForPendingEvents();
      }
    },
  );

  const pendingApproval = {
    status: "approval-pending",
    approvalId: "12345678-1234-4234-a234-123456789012",
    approvalSlug: "12345678",
    host: "gateway",
    command: "echo fixture",
  };
  const unavailableApproval = { status: "approval-unavailable", reason: "no-approval-route" };

  it("does not publish an approval request when a nested terminal resumes after unsubscribe", async () => {
    const h = deliveryHarness();
    const entered = createDeferred();
    const terminal = createDeferred();
    const result = { content: [], details: pendingApproval };
    const nested = h.subscription.runToolLifecycle({
      toolName: "exec",
      toolCallId: "nested-approval",
      parentToolCallId: "outer",
      args: {},
      execute: async () => result,
      onTerminal: () => {
        entered.resolve();
        return terminal.promise;
      },
    });
    await entered.promise;
    h.subscription.unsubscribe();
    const before = h.onAgentEvent.mock.calls.length;
    terminal.resolve();
    expect(await nested).toEqual(result);
    expect(h.subscription.toolMetas).toContainEqual(
      expect.objectContaining({ toolCallId: "nested-approval" }),
    );
    expect(h.onToolResult).not.toHaveBeenCalled();
    expect(h.onAgentEvent.mock.calls.filter(([event]) => event.stream === "approval")).toEqual([]);
    expect(h.onAgentEvent).toHaveBeenCalledTimes(before);
  });

  function holdApproval(params: Omit<Params, "session" | "runId"> = {}) {
    const onToolStreamBoundary = vi.fn();
    const h = deliveryHarness({ onToolStreamBoundary, ...params });
    const entered = createDeferred();
    const notice = createDeferred();
    h.onToolResult.mockImplementationOnce(() => {
      entered.resolve();
      return notice.promise;
    });
    return { h, entered, notice, onToolStreamBoundary };
  }

  it.each([
    { details: pendingApproval, queuedInput: false, pending: true },
    { details: unavailableApproval, queuedInput: false, pending: false },
    { details: pendingApproval, queuedInput: true, pending: false },
  ])(
    "keeps continuation separate from delivery for $details.status (queued input: $queuedInput)",
    async ({ details, queuedInput, pending }) => {
      const decide = vi.fn();
      const { h, entered, notice } = holdApproval({ onBeforeTerminalDelivery: decide });
      if (queuedInput) {
        const message = makeAgentAssistantMessage({
          content: [{ type: "toolCall", id: "approval", name: "exec", arguments: {} }],
          stopReason: "toolUse",
        });
        h.emit({ type: "message_end", message });
      }
      h.start("exec", "approval");
      h.end("exec", "approval", { details });
      await entered.promise;
      if (queuedInput) {
        const message = { role: "user", content: "New question", timestamp: 1 };
        h.emit({ type: "message_start", message });
        h.emit({ type: "message_end", message });
      }
      const done = h.finish("Answer from a different tool.");
      void h.subscription.interruptApprovalDelivery?.();
      notice.resolve();
      await done;
      expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
      if (queuedInput) {
        expect(h.subscription.answerSegments).toMatchObject([
          { approvalDeliveryUnconfirmed: true },
        ]);
        expect(h.subscription.getLastToolError()).toBeUndefined();
      } else {
        expect(h.subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
      }
      expect(decide).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          hasAssistantVisibleText: true,
          hasPendingContinuation: pending,
        }),
      );
    },
  );

  it.each(["live", "stopped", "confirmed first input"])(
    "scopes the approval cutoff to queued input on a %s run",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { h, entered, notice } = holdApproval();
      const next = createDeferred();
      const confirmed = mode === "confirmed first input";
      if (confirmed) {
        h.onToolResult.mockImplementationOnce(() => next.promise);
      }
      try {
        const previous = makeAgentAssistantMessage({
          content: [{ type: "toolCall", id: "first", name: "exec", arguments: {} }],
          stopReason: "toolUse",
        });
        h.emit({ type: "message_end", message: previous });
        h.start("exec", "first");
        h.end("exec", "first", { details: pendingApproval });
        await entered.promise;
        const message = { role: "user", content: "New question", timestamp: 2 };
        h.emit({ type: "message_start", message });
        h.emit({ type: "message_end", message });
        h.start("exec", "second");
        h.end("exec", "second", {
          details: {
            ...pendingApproval,
            approvalId: "abcdef12-1234-4234-a234-123456789012",
            approvalSlug: "abcdef12",
          },
        });
        const done = h.finish("Second input");
        if (confirmed) {
          await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS - 1_000);
          notice.resolve();
          await vi.advanceTimersByTimeAsync(0);
          expect(h.onToolResult).toHaveBeenCalledTimes(2);
          await vi.advanceTimersByTimeAsync(2_000);
          expect.soft(h.subscription.getLastToolError()).toBeUndefined();
          next.resolve();
        } else if (mode === "live") {
          await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS);
        } else {
          void h.subscription.interruptApprovalDelivery?.();
        }
        await done;
        expect(h.onToolResult).toHaveBeenCalledTimes(mode === "stopped" ? 1 : 2);
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(mode !== "stopped");
        h.subscription.unsubscribe();
        const lastToolError = h.subscription.getLastToolError();
        expect.soft(lastToolError).toBeUndefined();
        const statuses = buildEmbeddedRunPayloads({
          assistantTexts: h.subscription.assistantTexts,
          answerSegments: h.subscription.answerSegments,
          lastAssistant: h.subscription.getCurrentAttemptAssistant(),
          sessionKey: "agent:main:ordering",
          lastToolError,
          didSendDeterministicApprovalPrompt: h.subscription.didSendDeterministicApprovalPrompt(),
        }).filter((payload) => payload.text?.includes("delivery is unconfirmed"));
        expect(
          statuses.map((payload) => getReplyPayloadMetadata(payload)?.precedingInputAnswer),
        ).toEqual(confirmed ? [] : [true]);
      } finally {
        notice.resolve();
        next.resolve();
        vi.useRealTimers();
        await h.subscription.waitForPendingEvents();
      }
    },
  );

  it("keeps the validation diagnostic beside the approval warning on abort", async () => {
    const { h, entered, notice } = holdApproval({ isTerminalAborted: () => true });
    h.start("exec", "approval");
    h.start("write", "invalid");
    h.emit({
      type: "tool_execution_end",
      toolName: "write",
      toolCallId: "invalid",
      isError: true,
      executionStarted: false,
      errorKind: "argument-validation",
      result: { error: "invalid arguments" },
    });
    h.end("exec", "approval", { details: pendingApproval });
    await entered.promise;
    const done = h.finish("A recovered answer.");
    void h.subscription.interruptApprovalDelivery?.();
    notice.resolve();
    await done;
    const event = h.onAgentEvent.mock.calls.find(
      ([e]) => e.stream === "lifecycle" && e.data.phase === "end",
    )?.[0];
    expect(h.subscription.getLastToolError()?.validationErrorSummary).toBe(
      "write tool validation failed: invalid arguments",
    );
    expect(event?.data.toolErrorSummary).toContain(
      "write tool validation failed: invalid arguments",
    );
    expect(event?.data.toolErrorSummary).toContain("delivery is unconfirmed");
  });

  it("accepts new prompts after a live continuation outlives an unavailable notice", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { h, entered, notice } = holdApproval({
      onBeforeTerminalDelivery: vi.fn().mockResolvedValueOnce({ continueCurrentTurn: true }),
    });
    try {
      h.start("exec", "unavailable");
      h.end("exec", "unavailable", { details: unavailableApproval });
      await entered.promise;
      const done = h.finish("Partial answer.");
      await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS);
      await done;
      expect(h.subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
      h.emit({ type: "agent_start" });
      expect.soft(h.subscription.getLastToolError()).toBeUndefined();
      h.start("exec", "next");
      h.end("exec", "next", { details: pendingApproval });
      await h.subscription.waitForPendingEvents();
      expect(h.onToolResult).toHaveBeenCalledTimes(2);
      notice.reject(new Error("previous notice rejected"));
      await setImmediate();
      expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(true);
      expect(h.subscription.getLastToolError()).toBeUndefined();
      await h.finish("Finished.");
      const ends = h.onAgentEvent.mock.calls.flatMap(([event]) =>
        event.stream === "lifecycle" && event.data.phase === "end" ? [event.data] : [],
      );
      expect(ends).toEqual([
        expect.objectContaining({
          toolErrorSummary: expect.stringContaining("delivery is unconfirmed"),
        }),
      ]);
      h.subscription.unsubscribe();
      expect(h.subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
    } finally {
      notice.resolve();
      vi.useRealTimers();
      await h.subscription.waitForPendingEvents();
    }
  });

  it.each(["answer", "write failure"])(
    "keeps a reported approval notice with its earlier input before a later %s",
    async (later) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { h, entered, notice } = holdApproval();
      try {
        h.start("exec", "previous");
        h.end("exec", "previous", { details: unavailableApproval });
        await entered.promise;
        const first = h.finish("First answer.");
        await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS);
        await first;
        h.emit({ type: "agent_start" });
        const message = { role: "user", content: "Next question", timestamp: 2 };
        h.emit({ type: "message_start", message });
        h.emit({ type: "message_end", message });
        if (later === "write failure") {
          h.start("write", "second", { path: "note.txt", content: "update" });
          h.end("write", "second", { error: "disk full" }, true);
        }
        await h.finish(later === "answer" ? "Next answer." : "");
        h.subscription.unsubscribe();
        const lastToolError = h.subscription.getLastToolError();
        expect.soft(lastToolError?.approvalDeliveryUnconfirmed).toBeUndefined();
        expect.soft(lastToolError?.toolName).toBe(later === "answer" ? undefined : "write");
        const payloads = buildEmbeddedRunPayloads({
          assistantTexts: h.subscription.assistantTexts,
          answerSegments: h.subscription.answerSegments,
          lastAssistant: h.subscription.getCurrentAttemptAssistant(),
          sessionKey: "agent:main:ordering",
          lastToolError,
        });
        expect(payloads.map((payload) => payload.text)).toEqual([
          "First answer.",
          "⚠️ Approval message delivery is unconfirmed. The message may still arrive.",
          later === "answer" ? "Next answer." : "⚠️ Write failed",
        ]);
        expect(
          getReplyPayloadMetadata(expectDefined(payloads[1], "approval status")),
        ).toMatchObject({
          hostNotice: true,
          precedingInputAnswer: true,
        });
      } finally {
        notice.resolve();
        vi.useRealTimers();
        await h.subscription.waitForPendingEvents();
      }
    },
  );

  it.each(["confirmed", "stalled"])(
    "starts the live approval deadline at handoff after a slow ordinary boundary (%s)",
    async (outcome) => {
      const boundary = createEnteredGate();
      const { h, notice, entered } = holdApproval({ onToolStreamBoundary: boundary.hold });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        h.start("read", "first");
        h.end("read", "first", { content: [] });
        await boundary.entered;
        h.start("exec", "next");
        h.end("exec", "next", { details: pendingApproval });
        h.emit({ type: "agent_end", messages: [], willRetry: false });
        await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS);
        expect(h.onToolResult).not.toHaveBeenCalled();
        boundary.release();
        await awaitGateBeforeSettlement(
          entered.promise,
          h.subscription.waitForPendingEvents(),
          "Approval skipped while the session was live",
        );
        expect(h.onToolResult).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS - 1);
        expect(h.subscription.getLastToolError()).toBeUndefined();
        if (outcome === "stalled") {
          await vi.advanceTimersByTimeAsync(1);
          expect(h.subscription.getLastToolError()?.errorCode).toBe(
            "approval_delivery_unconfirmed",
          );
        }
        notice.resolve();
        await h.subscription.waitForPendingEvents();
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(outcome === "confirmed");
      } finally {
        boundary.release();
        notice.resolve();
        vi.useRealTimers();
        await h.subscription.waitForPendingEvents();
      }
    },
  );

  it.each(["queued approval", "queued notice", "settled receipt"])(
    "handles a %s when the runner stops waiting behind a held stream boundary",
    async (kind) => {
      const boundary = createEnteredGate();
      const onAgentToolResult = vi.fn();
      const decide = vi.fn();
      const h = deliveryHarness({
        onToolStreamBoundary: boundary.hold,
        onAgentToolResult,
        onBeforeTerminalDelivery: decide,
      });
      const receipt = kind === "settled receipt";
      const name = receipt ? "message" : "exec";
      try {
        h.start("read", "first");
        h.start(name, "second", receipt ? { action: "send", message: "settled", final: true } : {});
        h.end("read", "first", { content: [] });
        await boundary.entered;
        if (receipt) {
          const messageDelivery = {
            status: "settled",
            sourceReplyDelivered: true,
            partialDelivery: false,
            createdThreadIds: [],
          };
          recordEmbeddedToolReceipt(h.session.sessionManager, "second", { messageDelivery }, true);
        }
        const details = kind === "queued approval" ? pendingApproval : unavailableApproval;
        h.end(name, "second", receipt ? { content: [] } : { details });
        const before = h.onAgentEvent.mock.calls.length;
        if (receipt) {
          h.subscription.unsubscribe();
        } else {
          emitAssistantTextDeltaAndEnd({ emit: h.emit, text: "Answer from another tool." });
          h.emit({ type: "agent_end", messages: [], willRetry: false });
          void h.subscription.interruptApprovalDelivery?.();
        }
        boundary.release();
        await h.subscription.waitForPendingEvents();
        expect(h.onAgentEvent.mock.calls.filter(([event]) => event.stream === "approval")).toEqual(
          [],
        );
        if (receipt) {
          expect(h.subscription.getSourceReplyDelivered()).toBe(true);
          expect(onAgentToolResult).toHaveBeenCalledTimes(2);
          expect(h.onAgentEvent).toHaveBeenCalledTimes(before);
        } else {
          expect(decide).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              hasAssistantVisibleText: true,
              hasPendingContinuation: kind === "queued approval",
            }),
          );
        }
        expect(h.onToolResult).not.toHaveBeenCalled();
        expect(h.subscription.getLastToolError()).toBeUndefined();
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
      } finally {
        boundary.release();
      }
    },
  );

  it.each([false, true])(
    "preserves nested completion receipts after unsubscribe (held approval: %s)",
    async (held) => {
      const { h, notice, entered } = holdApproval();
      const work = createEnteredGate();
      const onTerminal = vi.fn();
      const nested = h.subscription.runToolLifecycle({
        toolName: "read",
        toolCallId: "nested-read",
        parentToolCallId: "outer",
        replaySafe: true,
        args: { path: "notes.txt" },
        execute: async (started) => {
          started();
          await work.hold();
          return { content: [] };
        },
        onTerminal,
      });
      await work.entered;
      if (held) {
        h.start("exec", "approval");
        h.end("exec", "approval", { details: pendingApproval });
        await entered.promise;
      }
      h.subscription.unsubscribe();
      const events = h.onAgentEvent.mock.calls.length;
      notice.resolve();
      await h.subscription.waitForPendingEvents();
      work.release();
      await nested;
      expect(onTerminal).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          executedArguments: { path: "notes.txt" },
          effectReceipt: { state: "read_completed" },
        }),
      );
      expect(h.onAgentEvent).toHaveBeenCalledTimes(events);
    },
  );

  it.each(["queued", "started"])(
    "preserves %s message progress facts when unsubscribe precedes completion bookkeeping",
    async (phase) => {
      const ordinary = createEnteredGate();
      const h = deliveryHarness({ onToolStreamBoundary: ordinary.hold, messageChannel: "slack" });
      const start = () => {
        h.start("message", "progress", {
          action: "send",
          final: false,
          target: "channel:source",
          message: "Working.",
        });
        h.start("exec", "schedule", {
          command: "openclaw cron add --at +1h --message 'follow up'",
        });
      };
      h.start("read", "first", { path: "notes.txt" });
      if (phase === "started") {
        start();
      }
      h.end("read", "first", { content: [] });
      await ordinary.entered;
      if (phase === "queued") {
        start();
      }
      recordEmbeddedToolReceipt(
        h.session.sessionManager,
        "progress",
        {
          messageDelivery: {
            status: "settled",
            sourceReplyDelivered: true,
            partialDelivery: false,
            createdThreadIds: [],
          },
        },
        true,
      );
      h.end("message", "progress", { content: [] });
      h.end("exec", "schedule", { details: { status: "completed", exitCode: 0 } });
      const events = h.onAgentEvent.mock.calls.length;
      h.subscription.unsubscribe();
      ordinary.release();
      await h.subscription.waitForPendingEvents();
      expect(h.subscription.getSourceReplyDelivered()).toBe(true);
      expect.soft(h.subscription.getSourceReplyDeliveryState()).toBe("missing");
      expect.soft(h.subscription.getMessagingToolSentTexts()).toEqual(["Working."]);
      expect(h.subscription.getSuccessfulCronAdds()).toBe(1);
      expect(h.onAgentEvent).toHaveBeenCalledTimes(events);
      expect(countActiveToolExecutions("tool-ordering")).toBe(0);
    },
  );

  it.each(["held", "confirmed"])(
    "shares the terminal approval deadline when the first notice is %s",
    async (first) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { h, notice, entered } = holdApproval();
      const second = createDeferred();
      h.onToolResult.mockImplementationOnce(() => second.promise);
      try {
        for (const id of ["first", "second"]) {
          h.start("exec", id);
          h.end("exec", id, { details: unavailableApproval });
        }
        await entered.promise;
        h.emit({ type: "agent_end", messages: [], willRetry: false });
        const drained = vi.fn();
        void h.subscription.waitForPendingEvents().then(drained);
        await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS - 1);
        expect(drained).not.toHaveBeenCalled();
        if (first === "confirmed") {
          notice.resolve();
          await setImmediate();
        }
        await vi.advanceTimersByTimeAsync(1);
        expect.soft(drained).toHaveBeenCalledOnce();
        expect.soft(h.onToolResult).toHaveBeenCalledTimes(first === "confirmed" ? 2 : 1);
        expect(h.subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
      } finally {
        notice.resolve();
        second.resolve();
        vi.useRealTimers();
        await h.subscription.waitForPendingEvents();
      }
    },
  );

  it("keeps an unresolved write failure alongside unconfirmed approval delivery", async () => {
    const { h, entered, notice } = holdApproval();
    h.start("write", "write-1", { path: "note.txt", content: "update" });
    h.end("write", "write-1", { error: "disk full" }, true);
    h.start("exec", "approval");
    h.end("exec", "approval", { details: pendingApproval });
    try {
      await entered.promise;
      expect(h.subscription.getLastToolError()).toMatchObject({
        toolName: "write",
        mutatingAction: true,
      });
      h.subscription.unsubscribe();
      const lastToolError = h.subscription.getLastToolError();
      expect(lastToolError).toMatchObject({
        toolName: "write",
        mutatingAction: true,
        approvalDeliveryUnconfirmed: true,
      });
      const payloads = buildEmbeddedRunPayloads({
        assistantTexts: [],
        lastAssistant: undefined,
        sessionKey: "agent:main:ordering",
        lastToolError,
      });
      expect(payloads[0]?.text).toMatch(/Write failed.*delivery is unconfirmed/s);
      const silent = buildEmbeddedRunPayloads({
        assistantTexts: ["NO_REPLY"],
        lastAssistant: makeAgentAssistantMessage({ content: [{ type: "text", text: "NO_REPLY" }] }),
        sessionKey: "agent:main:ordering",
        lastToolError,
      });
      expect(silent.map((payload) => payload.text)).toEqual([
        "⚠️ Approval message delivery is unconfirmed. The message may still arrive.",
      ]);
      const pending = buildEmbeddedRunPayloads({
        assistantTexts: ["Do not take over this reply."],
        lastAssistant: undefined,
        sessionKey: "agent:main:ordering",
        lastToolError,
        sourceReplyDeliveryState: "pending",
      });
      expect(pending).toEqual(silent);
    } finally {
      notice.resolve();
      await h.subscription.waitForPendingEvents();
    }
  });

  it("does not claim an in-flight delivery or start one for an unprocessed notice", async () => {
    const h = deliveryHarness();
    h.start("exec", "queued");
    h.end("exec", "queued", { details: pendingApproval });
    h.subscription.unsubscribe();
    await h.subscription.waitForPendingEvents();
    expect(h.onToolResult).not.toHaveBeenCalled();
    expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
    expect(h.subscription.getLastToolError()).toBeUndefined();
  });

  it("opens a later nested prompt after a live nested notice expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { h, entered, notice, onToolStreamBoundary } = holdApproval();
    const nested = (details: typeof pendingApproval | typeof unavailableApproval) =>
      h.subscription.runToolLifecycle({
        toolName: "exec",
        toolCallId: details.status,
        parentToolCallId: "outer",
        args: {},
        execute: async () => ({ content: [], details }),
      });
    const held = nested(unavailableApproval);
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(RUN_LIVENESS_JOIN_TIMEOUT_MS);
      await held;
      expect(h.subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
      await nested(pendingApproval);
      expect(h.onToolResult).toHaveBeenCalledTimes(2);
      expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(true);
      expect(onToolStreamBoundary).toHaveBeenCalledOnce();
    } finally {
      notice.resolve();
      vi.useRealTimers();
      await held;
    }
  });

  it("keeps a confirmed nested prompt when another notice outlives the subscription", async () => {
    const { h, entered, notice } = holdApproval();
    const nested = (details: typeof pendingApproval | typeof unavailableApproval) =>
      h.subscription.runToolLifecycle({
        toolName: "exec",
        toolCallId: details.status,
        parentToolCallId: "outer",
        args: {},
        execute: async () => ({ content: [], details }),
      });
    const held = nested(unavailableApproval);
    try {
      await entered.promise;
      await nested(pendingApproval);
      expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(true);
      h.subscription.unsubscribe();
      notice.reject(new Error("late rejection"));
      await held;
      expect(h.subscription.getLastToolError()?.errorCode).toBe("approval_delivery_unconfirmed");
      expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(true);
    } finally {
      notice.resolve();
      await held;
    }
  });

  it.each(["resolve", "reject"])(
    "closes a held notice and its queued events on unsubscribe (%s)",
    async (outcome) => {
      const { h, entered, notice, onToolStreamBoundary } = holdApproval();
      const details = outcome === "resolve" ? pendingApproval : unavailableApproval;
      h.start("exec", "held");
      h.end("exec", "held", { details });
      await entered.promise;
      h.start("exec", "queued");
      h.end("exec", "queued", { details });
      const drained = vi.fn();
      const drain = h.finish("queued text").then(drained);
      const events = h.onAgentEvent.mock.calls.length;
      h.subscription.unsubscribe();
      const atClose = h.subscription.getLastToolError();
      try {
        await setImmediate();
        expect.soft(drained).toHaveBeenCalledOnce();
        expect.soft(atClose?.errorCode).toBe("approval_delivery_unconfirmed");
      } finally {
        if (outcome === "resolve") {
          notice.resolve();
        } else {
          notice.reject(new Error("late rejection"));
        }
        await drain;
      }
      expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
      expect(h.subscription.getLastToolError()).toEqual(atClose);
      expect(h.onToolResult).toHaveBeenCalledOnce();
      expect(h.onAgentEvent).toHaveBeenCalledTimes(events);
      expect(onToolStreamBoundary).not.toHaveBeenCalled();
      expect(h.subscription.assistantTexts).toEqual([]);
      expect(h.onBlockReply).not.toHaveBeenCalled();
    },
  );

  it("suppresses live and terminal-only assistant blocks after an approval prompt", async () => {
    const h = deliveryHarness();
    const { onToolResult, onBlockReply, onPartialReply, onAgentEvent } = h;
    const approvalId = "12345678-1234-1234-1234-123456789012";
    const first = createOpenAiResponsesPartial({
      text: "Approval is needed.",
      id: "approval-first",
      signaturePhase: "final_answer",
    });
    const final = {
      ...first,
      content: [
        ...first.content,
        createOpenAiResponsesTextBlock({
          text: "Please approve the command.",
          id: "approval-second",
          phase: "final_answer",
        }),
      ],
    };
    h.start("exec", "approval");
    h.end("exec", "approval", {
      details: {
        status: "approval-pending",
        approvalId,
        approvalSlug: "12345678",
        host: "gateway",
        command: "echo pending",
        expiresAtMs: Date.now() + 60_000,
      },
    });
    await h.subscription.waitForPendingEvents();
    expect(onToolResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channelData: expect.objectContaining({
          execApproval: expect.objectContaining({ approvalId }),
        }),
      }),
    );
    expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(true);
    h.emit({ type: "message_start", message: first });
    h.emit({
      type: "message_update",
      message: first,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "Approval is needed.",
        partial: first,
      },
    });
    await h.subscription.waitForPendingEvents();
    expect(onBlockReply).not.toHaveBeenCalled();
    h.emit({ type: "message_end", message: final });
    h.emit({ type: "agent_end", messages: [final] });
    await h.subscription.waitForPendingEvents();
    expect(onBlockReply).not.toHaveBeenCalled();
    expect(onPartialReply).not.toHaveBeenCalled();
    expect(onAgentEvent.mock.calls.filter(([event]) => event.stream === "assistant")).toEqual([]);
  });
});
