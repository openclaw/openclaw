import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE } from "../../packages/agent-core/src/errors.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { runWithCliTurn } from "./cli-runner/turn-admission.js";
import { FailoverError } from "./failover-error.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import { assertModelFallbackTranscriptContinuable } from "./model-fallback-transcript-continuation.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  PROVIDER_REFUSAL_FAILOVER_CODE,
} from "./model-fallback.types.js";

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

function runCliFallback(runId: string, dispatch: Parameters<typeof runWithCliTurn>[1]) {
  return runWithCliTurn(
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
  );
}

it("rejects a handed-off turn before dispatching its CLI fallback", async () => {
  const dispatch = vi.fn();
  await expect(runCliFallback(registerRun(true), dispatch)).rejects.toMatchObject({
    code: TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE,
    message: expect.stringContaining("CLI runtime cannot continue this turn"),
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  { name: "completes", laterError: undefined },
  {
    name: "exhausts its fallback candidates",
    laterError: new FailoverError("overloaded", { reason: "overloaded" }),
  },
])("skips a CLI candidate before a continuable route $name", async ({ laterError }) => {
  const runId = registerRun(true);
  const dispatch = vi.fn();
  const run = vi.fn(async (provider: string) => {
    if (provider === "openai") {
      throw new FailoverError("rate limited", { reason: "rate_limit" });
    }
    if (provider === "anthropic") {
      await runCliFallback(runId, dispatch);
      throw new Error("CLI should have rejected before dispatch");
    }
    if (laterError) {
      throw laterError;
    }
    return "continued";
  });

  const result = runWithModelFallback({
    cfg: undefined,
    provider: "openai",
    model: "primary",
    fallbacksOverride: ["anthropic/cli-backup", "google/api-backup"],
    manifestPlugins: [],
    skipAuthProfileRuntime: true,
    run,
  });

  if (laterError) {
    await expect(result).rejects.toMatchObject({
      name: "TranscriptContinuationUnsupportedError",
      code: TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE,
      cause: expect.objectContaining({ reason: "rate_limit" }),
    });
  } else {
    await expect(result).resolves.toMatchObject({
      outcome: "completed",
      provider: "google",
      model: "api-backup",
      result: "continued",
      attempts: [
        { provider: "openai", reason: "rate_limit" },
        {
          provider: "anthropic",
          model: "cli-backup",
          reason: "route_unavailable",
          code: MODEL_FALLBACK_SKIPPED_CODE,
          error: expect.stringContaining("CLI runtime cannot continue this turn"),
        },
      ],
    });
  }
  expect(run.mock.calls.map(([provider]) => provider)).toEqual(["openai", "anthropic", "google"]);
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps the provider refusal when no backup can continue the transcript", async () => {
  const runId = registerRun(true);
  const dispatch = vi.fn();
  await expect(
    runWithModelFallback({
      cfg: undefined,
      provider: "openai",
      model: "primary",
      fallbacksOverride: ["anthropic/cli-backup"],
      manifestPlugins: [],
      skipAuthProfileRuntime: true,
      run: async (provider: string) => {
        if (provider === "anthropic") {
          await runCliFallback(runId, dispatch);
        }
        return "refused";
      },
      classifyResult: () => ({
        message: "refused by the provider safety filter",
        reason: "unknown",
        code: PROVIDER_REFUSAL_FAILOVER_CODE,
        preserveResultOnExhaustion: true,
        preserveResultPriority: 100,
      }),
    }),
  ).resolves.toMatchObject({ outcome: "exhausted", provider: "openai", result: "refused" });
  expect(dispatch).not.toHaveBeenCalled();
});

it.each([
  ["a turn no earlier candidate handed off", () => registerRun(false)],
  ["an unregistered run", () => `run-unregistered-${randomUUID()}`],
])("lets %s start normally", (_name, makeRunId) => {
  expect(() => assertModelFallbackTranscriptContinuable(makeRunId(), "CLI")).not.toThrow();
});
