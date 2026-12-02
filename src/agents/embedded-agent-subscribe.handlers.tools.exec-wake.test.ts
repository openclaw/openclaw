import { describe, expect, it } from "vitest";
import {
  createTestContext,
  endTool,
} from "./embedded-agent-subscribe.handlers.tools.test-support.js";

describe("handleToolExecutionEnd exec background wake evidence", () => {
  it("marks only an armed exec background wake, never the async-task lane", async () => {
    const { ctx } = createTestContext();

    await endTool(ctx, {
      toolName: "exec",
      toolCallId: "tool-exec-wake-armed",
      result: {
        content: [
          {
            type: "text",
            text: "Command still running (session s-armed, pid 42). Its exit wakes this conversation.",
          },
        ],
        details: { status: "running", sessionId: "s-armed", exitWakeArmed: true },
      },
    });
    await endTool(ctx, {
      toolName: "exec",
      toolCallId: "tool-exec-wake-unarmed",
      result: { details: { status: "running", sessionId: "s-unarmed" } },
    });
    await endTool(ctx, {
      toolName: "exec",
      toolCallId: "tool-exec-synchronous",
      result: { details: { status: "completed", aggregated: "done", exitCode: 0, durationMs: 5 } },
    });
    await endTool(ctx, {
      toolName: "exec",
      toolCallId: "tool-exec-failed-handle",
      isError: true,
      result: {
        error: "spawn failed",
        details: { status: "running", sessionId: "s-failed", exitWakeArmed: true },
      },
    });
    await endTool(ctx, {
      toolName: "process",
      toolCallId: "tool-process-observer",
      result: { details: { status: "running", sessionId: "s-armed", exitWakeArmed: true } },
    });

    expect(ctx.state.toolMetas.map((entry) => entry.execWakeArmed)).toEqual([
      true,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    // Exec handles stay off the async-task lane; media/replay consumers must not
    // interpret a process session id as an async task identity.
    expect(ctx.state.toolMetas.map((entry) => entry.asyncStarted)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});
