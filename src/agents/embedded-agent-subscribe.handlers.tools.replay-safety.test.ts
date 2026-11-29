import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.wrapper.js";
import { buildAttemptReplayMetadata } from "./embedded-agent-runner/run/attempt-terminal-evidence.js";
import { handleToolExecutionStart } from "./embedded-agent-subscribe.handlers.tools.start.js";
import {
  createTestContext,
  endTool,
} from "./embedded-agent-subscribe.handlers.tools.test-support.js";
import { createToolReadOnlyScope, reportReadOnlyToolCall } from "./tool-read-only-scope.js";

describe("unknown-tool fallback replay safety", () => {
  it.each([false, true, undefined])(
    "records replay safety with executionStarted=%s",
    async (executionStarted) => {
      const { ctx } = createTestContext();
      const call = { toolName: "malformed_tool_call", toolCallId: "unknown-tool" };
      await handleToolExecutionStart(ctx, {
        type: "tool_execution_start",
        ...call,
        args: {},
      });
      await endTool(ctx, {
        ...call,
        isError: true,
        executionStarted,
        result: { content: [{ type: "text", text: "Tool not found" }] },
      });

      expect(ctx.state.toolMetas).toEqual([
        expect.objectContaining({
          toolName: "malformed_tool_call",
          replaySafe: executionStarted === false,
        }),
      ]);
    },
  );
});

function pluginTool(
  execute: () => Promise<boolean | void>,
  replaySafeReads = true,
  name = "browser",
) {
  const tool = {
    name,
    label: "browser",
    description: "browser",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      await execute();
      return { content: [{ type: "text" as const, text: "page" }], details: {} };
    },
  };
  setPluginToolMeta(tool, { pluginId: "browser", optional: false, replaySafeReads });
  return wrapToolWithBeforeToolCallHook(tool, { runId: "run-test" });
}

/** Runs one call through the wrapper and the completion handler that records replay safety. */
async function replaySafeAfter(
  ctx: ReturnType<typeof createTestContext>["ctx"],
  tool: ReturnType<typeof pluginTool>,
  action: string,
) {
  const call = { toolName: "browser", toolCallId: "call-1" };
  await handleToolExecutionStart(ctx, { type: "tool_execution_start", ...call, args: { action } });
  const outcome = await tool.execute!(call.toolCallId, { action }).then(
    (result) => ({ result, isError: false }),
    () => ({ result: { content: [], details: { status: "error" } }, isError: true }),
  );
  await endTool(ctx, { ...call, ...outcome });
  return buildAttemptReplayMetadata({
    toolMetas: ctx.state.toolMetas.slice(-1),
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    successfulCronAdds: 0,
  }).replaySafe;
}

describe("per-call read receipts", () => {
  const read = async () => reportReadOnlyToolCall();

  it.each([
    {
      name: "a reported read from an opted-in tool",
      action: "snapshot",
      tool: () => pluginTool(read),
      safe: true,
    },
    {
      name: "a read the core action list does not know",
      action: "text",
      tool: () => pluginTool(read),
      safe: true,
    },
    {
      name: "an unreported snapshot",
      action: "snapshot",
      tool: () => pluginTool(async () => {}),
      safe: false,
    },
    {
      name: "a tool without the manifest opt-in",
      action: "snapshot",
      tool: () => pluginTool(read, false),
      safe: false,
    },
    {
      name: "an opted-in tool whose name OpenClaw has not audited",
      action: "snapshot",
      tool: () => pluginTool(read, true, "other_browser"),
      safe: false,
    },
    {
      name: "a call that reports and then fails",
      action: "snapshot",
      tool: () =>
        pluginTool(async () => {
          reportReadOnlyToolCall();
          throw new Error("page closed");
        }),
      safe: false,
    },
  ])("marks $name replay safe: $safe", async ({ action, tool, safe }) => {
    const { ctx } = createTestContext();
    expect(await replaySafeAfter(ctx, tool(), action)).toBe(safe);
  });

  it("ignores a receipt when the result reaches completion as an error", async () => {
    const { ctx } = createTestContext();
    // Result middleware can fail a call after its tool succeeded.
    await pluginTool(read).execute!("call-1", {});
    await endTool(ctx, {
      toolName: "browser",
      toolCallId: "call-1",
      isError: true,
      result: { content: [] },
    });
    expect(ctx.state.toolMetas.at(-1)?.replaySafe).toBe(false);
  });

  it("does not let an earlier receipt cover a later call that reuses its id", async () => {
    const { ctx } = createTestContext();
    // The first call earns a receipt that no completion consumes.
    await pluginTool(read).execute!("call-1", {});
    const blocked = pluginTool(async () => {});
    await blocked.execute!("call-1", {});
    await endTool(ctx, { toolName: "browser", toolCallId: "call-1", result: { content: [] } });
    expect(ctx.state.toolMetas.at(-1)?.replaySafe).toBe(false);
  });

  it("refuses reports from nested tools and from work that outlives the call", async () => {
    let nested: boolean | undefined;
    let late: (() => boolean) | undefined;
    const inner = pluginTool(async () => {
      nested = reportReadOnlyToolCall();
    }, false);
    const outer = pluginTool(async () => {
      await inner.execute!("call-inner", {});
    });
    const { ctx } = createTestContext();
    expect(await replaySafeAfter(ctx, outer, "snapshot")).toBe(false);
    expect(nested).toBe(false);

    const scope = createToolReadOnlyScope(true);
    scope.run(() => {
      late = AsyncLocalStorage.bind(() => reportReadOnlyToolCall());
    });
    scope.close();
    expect(late?.()).toBe(false);
  });
});
