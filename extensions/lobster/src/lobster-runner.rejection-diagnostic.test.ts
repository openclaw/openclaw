import { formatErrorMessageForCaller } from "openclaw/plugin-sdk/error-runtime";
import { describe, expect, it } from "vitest";
import { DECISION_REJECTION_MARKER } from "./decision-bridge.js";
import { createEmbeddedLobsterRunner } from "./lobster-runner.js";

const success = { ok: true, status: "ok" as const, output: [], requiresApproval: null };

type RuntimeLoader = NonNullable<
  NonNullable<Parameters<typeof createEmbeddedLobsterRunner>[0]>["loadRuntime"]
>;
type Runtime = Awaited<ReturnType<RuntimeLoader>>;

function createRunner(output: unknown[]) {
  const runtime = {
    runToolRequest: async () => ({ ...success, output }),
    resumeToolRequest: async () => success,
  } as unknown as Runtime;
  return createEmbeddedLobsterRunner({ loadRuntime: async () => runtime });
}

const runParams = (overrides: Record<string, unknown> = {}) => ({
  action: "run" as const,
  pipeline: "decision.evaluate --questions-json '{}'",
  cwd: process.cwd(),
  timeoutMs: 2000,
  maxStdoutBytes: 4096,
  ...overrides,
});

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the run to reject");
}

describe("lobster decision rejection diagnostic", () => {
  it("carries the rejection reason as a caller-visible diagnostic", async () => {
    const item: Record<string | symbol, unknown> = { status: "rejected", reason: "transport" };
    item[DECISION_REJECTION_MARKER] = true;
    const runner = createRunner([item]);

    const error = await captureRejection(runner.run(runParams()));

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("decision.evaluate rejected the decision: transport");
    // The gateway replaces a thrown tool error with a generic message, so the caller-visible
    // diagnostic is the caller's only channel for the stage and the reason of a rejected decision.
    expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe(
      "tool execution failed\ndecision.evaluate rejected the decision: transport",
    );
  });

  it("names the stage even when the bridge reports no reason", async () => {
    const item: Record<string | symbol, unknown> = { status: "rejected" };
    item[DECISION_REJECTION_MARKER] = true;
    const runner = createRunner([item]);

    const error = await captureRejection(runner.run(runParams()));

    expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe(
      "tool execution failed\ndecision.evaluate rejected the decision: no reason provided",
    );
  });
});
