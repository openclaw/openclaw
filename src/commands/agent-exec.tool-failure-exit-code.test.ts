import { expect, it } from "vitest";
import type { AgentExecRunResult } from "./agent-exec-result.js";
import { runAgentExecWithMock } from "./agent-exec.test-helpers.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

it("returns non-zero exit code when a tool failed and the failure was not cleared", async () => {
  const result = await runAgentExecWithMock(
    "Run the failing command",
    { json: true },
    createTestRuntime(),
    async (): Promise<AgentExecRunResult> => ({
      payloads: [{ text: "The exec tool failed; recovering requires a retry." }],
      meta: {
        durationMs: 12,
        stopReason: "stop",
        finalAssistantVisibleText: "The exec tool failed; recovering requires a retry.",
        toolSummary: {
          calls: 1,
          tools: ["exec"],
          failures: 1,
          unresolvedError: { toolName: "exec" },
        },
      },
    }),
  );

  expect(result.exitCode).not.toBe(0);
});

it("keeps exit code 0 for successful turns with no tool failures", async () => {
  const result = await runAgentExecWithMock(
    "Inspect this repo",
    { json: true },
    createTestRuntime(),
    async (): Promise<AgentExecRunResult> => ({
      payloads: [{ text: "All done." }],
      meta: {
        durationMs: 12,
        stopReason: "stop",
        finalAssistantVisibleText: "All done.",
        toolSummary: { calls: 1, tools: ["exec"], failures: 0 },
      },
    }),
  );

  expect(result.exitCode).toBe(0);
});

it("exits 0 when a tool failed once but was cleared by a later successful call", async () => {
  const result = await runAgentExecWithMock(
    "Run the command then retry",
    { json: true },
    createTestRuntime(),
    async (): Promise<AgentExecRunResult> => ({
      payloads: [{ text: "The retry succeeded." }],
      meta: {
        durationMs: 24,
        stopReason: "stop",
        finalAssistantVisibleText: "The retry succeeded.",
        // A failure was recorded (failures: 1) but a later successful call of the
        // same tool cleared it, so unresolvedError is absent.
        toolSummary: { calls: 2, tools: ["exec"], failures: 1 },
      },
    }),
  );

  expect(result.exitCode).toBe(0);
});
