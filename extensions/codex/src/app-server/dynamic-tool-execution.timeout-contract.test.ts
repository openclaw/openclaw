import { describe, expect, it } from "vitest";
import { createCronTool } from "../../../../src/agents/tools/cron-tool.js";
import { resolveDynamicToolCallTimeoutMs } from "./dynamic-tool-execution.js";

function callFor(toolName: string, args: Record<string, unknown>) {
  return { callId: "call-1", tool: toolName, arguments: args } as never;
}

describe("Codex dynamic tool timeout contract", () => {
  it("uses the automation run budget instead of the model timeout", () => {
    const reported = resolveDynamicToolCallTimeoutMs({
      call: callFor("automations", { action: "run", jobId: "job-1", timeoutMs: 10_000 }),
      config: {} as never,
      toolBridge: { availableTools: [createCronTool()] },
    });
    expect(reported).toBe(100_000);
  });

  it("falls back to the model timeout when the tool publishes no budget", () => {
    const reported = resolveDynamicToolCallTimeoutMs({
      call: callFor("other-tool", { timeoutMs: 10_000 }),
      config: {} as never,
      toolBridge: {
        availableTools: [{ name: "other-tool", execute: async () => ({}) } as never],
      },
    });
    // Without an owning budget the model timeout is used verbatim, so a 10s
    // automation request dies at exactly 10s even when the Gateway needs more.
    expect(reported).toBe(10_000);
  });
});
