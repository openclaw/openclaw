import { expect, it } from "vitest";
import type { EmbeddedAgentRunMeta } from "../agents/embedded-agent.js";
import type { AgentExecRunResult } from "./agent-exec-result.js";
import { runAgentExecWithMock } from "./agent-exec.test-helpers.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

type RunOverrides = {
  text?: string;
  toolSummary?: EmbeddedAgentRunMeta["toolSummary"];
  stopReason?: EmbeddedAgentRunMeta["stopReason"];
};

function buildRun(overrides: RunOverrides = {}): AgentExecRunResult {
  const text = overrides.text ?? "Done.";
  return {
    payloads: [{ text }],
    meta: {
      durationMs: 12,
      stopReason: overrides.stopReason ?? "stop",
      finalAssistantVisibleText: text,
      ...(overrides.toolSummary ? { toolSummary: overrides.toolSummary } : {}),
    },
  };
}

const unresolvedFailure = {
  calls: 1,
  tools: ["read"],
  failures: 1,
  unresolvedError: { toolName: "read" },
};

it("keeps exit code 0 by default when a tool failure stayed unresolved", async () => {
  const result = await runAgentExecWithMock(
    "Probe a file that may not exist",
    { json: true },
    createTestRuntime(),
    async () =>
      buildRun({
        text: "missing.txt does not exist.",
        toolSummary: unresolvedFailure,
      }),
  );

  expect(result.envelope.status).toBe("ok");
  expect(result.exitCode).toBe(0);
});

it("exits non-zero with --fail-on-tool-error when a tool failure stayed unresolved", async () => {
  const result = await runAgentExecWithMock(
    "Probe a file that may not exist",
    { json: true, failOnToolError: true },
    createTestRuntime(),
    async () =>
      buildRun({
        text: "missing.txt does not exist.",
        toolSummary: unresolvedFailure,
      }),
  );

  // The envelope keeps reporting the completed turn; only the exit code changes.
  expect(result.envelope.status).toBe("ok");
  expect(result.envelope.ok).toBe(true);
  expect(result.exitCode).not.toBe(0);
});

it("exits 0 with --fail-on-tool-error when a later successful call cleared the failure", async () => {
  const result = await runAgentExecWithMock(
    "Run the command then retry",
    { json: true, failOnToolError: true },
    createTestRuntime(),
    async () =>
      buildRun({
        text: "The retry succeeded.",
        // A failure was recorded (failures: 1) but a later successful call of the
        // same tool cleared it, so unresolvedError is absent.
        toolSummary: { calls: 2, tools: ["exec"], failures: 1 },
      }),
  );

  expect(result.exitCode).toBe(0);
});

it("keeps exit code 0 for successful turns with no tool failures", async () => {
  const result = await runAgentExecWithMock(
    "Inspect this repo",
    { json: true },
    createTestRuntime(),
    async () =>
      buildRun({ text: "All done.", toolSummary: { calls: 1, tools: ["exec"], failures: 0 } }),
  );

  expect(result.exitCode).toBe(0);
});

it("keeps exit code 2 for a timeout even with --fail-on-tool-error", async () => {
  const result = await runAgentExecWithMock(
    "Run the long task",
    { json: true, failOnToolError: true },
    createTestRuntime(),
    async () =>
      buildRun({
        text: "",
        stopReason: "timeout",
        toolSummary: unresolvedFailure,
      }),
  );

  expect(result.envelope.status).toBe("timeout");
  expect(result.exitCode).toBe(2);
});

it("keeps exit code 1 for a failed turn with --fail-on-tool-error", async () => {
  const result = await runAgentExecWithMock(
    "Run the failing task",
    { json: true, failOnToolError: true },
    createTestRuntime(),
    async () =>
      buildRun({
        text: "",
        stopReason: "error",
        toolSummary: unresolvedFailure,
      }),
  );

  expect(result.envelope.status).toBe("error");
  expect(result.exitCode).toBe(1);
});
