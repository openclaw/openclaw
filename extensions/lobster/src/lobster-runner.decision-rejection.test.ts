import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatErrorMessageForCaller } from "openclaw/plugin-sdk/error-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLobsterRegistry } from "./decision-bridge.js";
import { createEmbeddedLobsterRunner, loadedLobsterCore } from "./lobster-runner.js";

const QUESTIONS = JSON.stringify({ route: { type: "boolean" } });
const PIPELINE = `decision.evaluate --questions-json '${QUESTIONS}' --state-json '{}' --min-probability 0.9`;
const EXPECTED =
  "tool execution failed\ndecision.evaluate rejected the decision: " +
  "decision layer unavailable: transport";

let cwd = "";

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "lobster-rejection-"));
  // A real workflow file. On this path the engine reports the halted stage as a failed envelope
  // and drops the halted item, so the reason can only reach the caller through the bridge's
  // per-run rejection record — that is exactly the path the ear uses.
  writeFileSync(
    path.join(cwd, "decide.lobster"),
    JSON.stringify({ name: "rejection", steps: [{ id: "decide", pipeline: PIPELINE }] }),
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

// The real runner, the real engine, and the real bridge. Only the host evaluator is unavailable,
// which is the fail-closed case the production workflow hit.
function createRealRunner() {
  return createEmbeddedLobsterRunner({
    createRegistry: (onRejection) => {
      const core = loadedLobsterCore();
      if (typeof core.createDefaultRegistry !== "function") {
        throw new Error("lobster core runtime is missing createDefaultRegistry");
      }
      return createLobsterRegistry(core.createDefaultRegistry(), {
        evaluate: async () => ({ status: "unavailable", reason: "transport" }),
        agentId: "main",
        purpose: "lobster.decision_bridge",
        onRejection,
      });
    },
  });
}

async function runRejection(pipeline: string) {
  try {
    await createRealRunner().run({
      action: "run",
      pipeline,
      cwd,
      timeoutMs: 20_000,
      maxStdoutBytes: 65_536,
    });
  } catch (error) {
    return error;
  }
  throw new Error("expected the run to reject");
}

describe("lobster decision rejection reaches the caller", () => {
  it("carries the rejection reason out of the workflow-file path", async () => {
    const error = await runRejection("decide.lobster");

    // The gateway renders exactly this: a generic message plus the owner's caller-visible
    // diagnostic. Before the fix the file path produced the generic message alone.
    expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe(EXPECTED);
  });

  it("carries the rejection reason out of the inline-pipeline path", async () => {
    const error = await runRejection(PIPELINE);

    expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe(EXPECTED);
  });
});
