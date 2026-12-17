import { expect, it } from "vitest";
import { parseWorkerRuntimeResult } from "./worker-process-protocol.js";
import { projectWorkerToolFailureEvidence } from "./worker-tool-failure-evidence.js";

it("projects only the warning facts, bounded so the result still parses", () => {
  const evidence = projectWorkerToolFailureEvidence({
    toolName: "exec",
    executionStarted: true,
    meta: "",
    error: `Command exited with code 3\n${"x".repeat(5_000)}`,
    mutatingAction: true,
    terminalDiagnostic: { kind: "process", sessionId: "", reason: { kind: "exit", exitCode: 3 } },
  });

  expect(evidence).toStrictEqual({
    toolName: "exec",
    executionStarted: true,
    error: expect.stringMatching(/^Command exited with code 3/u),
  });
  expect(evidence?.error).toHaveLength(2_000);
  expect(
    parseWorkerRuntimeResult({
      status: "failed",
      reason: "turn-failed",
      transcriptLeafId: "leaf",
      transcriptNextSeq: 2,
      toolFailure: evidence,
    }),
  ).not.toBeNull();
});
