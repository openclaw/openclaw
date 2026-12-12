import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { forceFullGc } from "../test-utils/retention.js";
import {
  createSubscribedSessionHarness,
  emitToolRun,
} from "./embedded-agent-subscribe.e2e-harness.js";
import { countActiveToolExecutions } from "./embedded-agent-subscribe.handlers.tools.start.js";
import { createToolTerminalObserver } from "./tool-terminal-outcome.js";

describe("subscribeEmbeddedAgentSession unsubscribe tool cleanup", () => {
  it("releases the settled session while terminal metadata remains writable", async () => {
    function completedSubscription() {
      const { session, subscription } = createSubscribedSessionHarness({ runId: "retention" });
      subscription.setTerminalLifecycleMeta({ replayInvalid: true });
      expect(subscription.getReplayState().replayInvalid).toBe(true);
      subscription.setTerminalLifecycleMeta({ replayInvalid: false });
      expect(subscription.getReplayState().replayInvalid).toBe(false);
      subscription.unsubscribe();
      return {
        session: new WeakRef(session),
        setTerminalLifecycleMeta: subscription.setTerminalLifecycleMeta,
      };
    }
    const completed = Array.from({ length: 20 }, completedSubscription);
    const control = new WeakRef({});
    await nextTurn();
    forceFullGc();
    expect(control.deref()).toBeUndefined();
    expect(completed.filter(({ session }) => session.deref())).toHaveLength(0);
    completed[0]!.setTerminalLifecycleMeta({ replayInvalid: true, livenessState: "blocked" });
  });

  it("removes only the unsubscribed run's unfinished tool starts", () => {
    const first = createSubscribedSessionHarness({ runId: "cleanup-first" });
    const second = createSubscribedSessionHarness({ runId: "cleanup-second" });

    first.emit({
      type: "tool_execution_start",
      toolName: "read",
      toolCallId: "first-tool",
      args: { path: "/tmp/first" },
    });
    second.emit({
      type: "tool_execution_start",
      toolName: "read",
      toolCallId: "second-tool",
      args: { path: "/tmp/second" },
    });

    expect(countActiveToolExecutions("cleanup-first")).toBe(1);
    expect(countActiveToolExecutions("cleanup-second")).toBe(1);

    first.subscription.unsubscribe();

    expect(countActiveToolExecutions("cleanup-first")).toBe(0);
    expect(countActiveToolExecutions("cleanup-second")).toBe(1);

    second.subscription.unsubscribe();
    expect(countActiveToolExecutions("cleanup-second")).toBe(0);
  });

  const approvalPendingResult = {
    details: {
      status: "approval-pending",
      approvalId: "12345678-1234-1234-1234-123456789012",
      approvalSlug: "12345678",
      host: "gateway",
      command: "echo pending",
    },
  };
  const approvalUnavailableResult = {
    details: {
      status: "approval-unavailable",
      reason: "no-approval-route",
      host: "gateway",
    },
  };

  it.each([
    { status: "approval-pending", result: approvalPendingResult, settlement: "resolve" },
    { status: "approval-pending", result: approvalPendingResult, settlement: "reject" },
    { status: "approval-unavailable", result: approvalUnavailableResult, settlement: "reject" },
  ] as const)(
    "ignores late $status delivery $settlement after unsubscribe",
    async ({ status, result, settlement }) => {
      const entered = createDeferred();
      const delivery = createDeferred();
      const runId = `approval-teardown-${status}-${settlement}`;
      const realObserver = createToolTerminalObserver(runId);
      let postTeardownObserverCalls = 0;
      let postTeardownStreamBoundaryCalls = 0;
      let postTeardownBlockReplyCalls = 0;
      let postTeardownBlockReplyFlushCalls = 0;
      let tornDown = false;
      const h = createSubscribedSessionHarness({
        runId,
        blockReplyBreak: "message_end",
        onToolResult: async () => {
          entered.resolve();
          await delivery.promise;
        },
        observeToolTerminal: (observation) => {
          if (tornDown) {
            postTeardownObserverCalls += 1;
          }
          return realObserver(observation);
        },
        onToolStreamBoundary: () => {
          if (tornDown) {
            postTeardownStreamBoundaryCalls += 1;
          }
        },
        onBlockReply: () => {
          if (tornDown) {
            postTeardownBlockReplyCalls += 1;
          }
        },
        onBlockReplyFlush: () => {
          if (tornDown) {
            postTeardownBlockReplyFlushCalls += 1;
          }
        },
      });

      try {
        emitToolRun({
          emit: h.emit,
          toolName: "exec",
          toolCallId: "exec-1",
          isError: false,
          result,
        });
        await entered.promise;

        h.emit({
          type: "tool_execution_start",
          toolName: "read",
          toolCallId: "read-queued",
          args: { path: "/tmp/queued" },
        });
        h.emit({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Please approve the command." }],
          },
        });
        h.emit({ type: "agent_end", messages: [] });
        tornDown = true;
        h.subscription.unsubscribe();
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
        expect(h.subscription.getLastToolError()).toBeUndefined();

        if (settlement === "reject") {
          delivery.reject(new Error("delivery transport failed"));
        } else {
          delivery.resolve();
        }
        await h.subscription.waitForPendingEvents();

        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
        expect(h.subscription.getLastToolError()).toBeUndefined();
        expect(postTeardownObserverCalls).toBe(0);
        expect(postTeardownStreamBoundaryCalls).toBe(0);
        expect(postTeardownBlockReplyCalls).toBe(0);
        expect(postTeardownBlockReplyFlushCalls).toBe(0);
        expect(h.subscription.getVisibleBlockReplyCount()).toBe(0);
        expect(h.subscription.assistantTexts).toContain("Please approve the command.");
      } finally {
        delivery.resolve();
      }
    },
  );

  it("skips approval prompt delivery when unsubscribed before delivery starts", async () => {
    let toolResultCalls = 0;
    let streamBoundaryCalls = 0;
    const h = createSubscribedSessionHarness({
      runId: "approval-teardown-pre-delivery",
      onToolResult: async () => {
        toolResultCalls += 1;
      },
      onToolStreamBoundary: () => {
        streamBoundaryCalls += 1;
      },
    });

    emitToolRun({
      emit: h.emit,
      toolName: "exec",
      toolCallId: "exec-pre",
      isError: false,
      result: approvalPendingResult,
    });
    h.subscription.unsubscribe();
    await h.subscription.waitForPendingEvents();

    expect(toolResultCalls).toBe(0);
    expect(streamBoundaryCalls).toBe(0);
    expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
    expect(h.subscription.getLastToolError()).toBeUndefined();
  });
});
