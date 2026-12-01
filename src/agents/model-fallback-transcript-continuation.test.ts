import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE } from "../../packages/agent-core/src/errors.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { runWithCliTurn } from "./cli-runner/turn-admission.js";
import { assertModelFallbackTranscriptContinuable } from "./model-fallback-transcript-continuation.js";

const runIds: string[] = [];
afterEach(() => {
  for (const runId of runIds.splice(0)) {
    clearAgentRunContext(runId);
  }
});

function registerRun(handedOff: boolean): string {
  const runId = `run-continuation-${randomUUID()}`;
  runIds.push(runId);
  registerAgentRunContext(runId, {});
  if (handedOff) {
    const context = getAgentRunContext(runId);
    if (!context) {
      throw new Error("run context missing");
    }
    context.transcriptContinuation = { unsettledTail: false };
  }
  return runId;
}

it("rejects a handed-off turn before dispatching its CLI fallback", async () => {
  const runId = registerRun(true);
  const dispatch = vi.fn();
  await expect(
    runWithCliTurn(
      {
        runId,
        sessionId: "",
        sessionFile: "/synthetic/handoff.jsonl",
        workspaceDir: "/synthetic",
        prompt: "synthetic input",
        provider: "fixture-cli",
        timeoutMs: 1_000,
      },
      dispatch,
    ),
  ).rejects.toMatchObject({
    code: TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE,
    message: expect.stringContaining("the CLI runtime cannot continue this turn"),
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  ["a turn no earlier candidate handed off", () => registerRun(false)],
  ["an unregistered run", () => `run-unregistered-${randomUUID()}`],
])("lets %s start normally", (_name, makeRunId) => {
  expect(() => assertModelFallbackTranscriptContinuable(makeRunId(), "CLI")).not.toThrow();
});
