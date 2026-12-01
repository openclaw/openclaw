import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { formatErrorMessageForCaller } from "openclaw/plugin-sdk/error-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLobsterTool } from "./lobster-tool.js";

const QUESTIONS = JSON.stringify({ route: { type: "boolean" } });
const PIPELINE = `decision.evaluate --questions-json '${QUESTIONS}' --state-json '{}' --min-probability 0.9`;
const REJECTION = "decision.evaluate rejected the decision: decision layer unavailable: transport";
const EXPECTED = `tool execution failed\n${REJECTION}`;

let cwd = "";
let tool: ReturnType<typeof createLobsterTool>;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), "lobster-rejection-"));
  vi.stubEnv("LOBSTER_STATE_DIR", cwd);
  // A real workflow file. On this path the engine reports the halted stage as a failed envelope
  // and drops the halted item, so the reason can only reach the caller through the bridge's
  // per-run rejection record — that is exactly the path the ear uses.
  writeFileSync(
    path.join(cwd, "decide.lobster"),
    JSON.stringify({ name: "rejection", steps: [{ id: "decide", pipeline: PIPELINE }] }),
  );
  tool = createTool();
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(cwd, { recursive: true, force: true });
});

/**
 * The production tool bound to a host whose decision layer fails closed. The tool is built by the
 * real `createLobsterTool` — not by re-creating its runner registry here — because the file path
 * depends on the tool's own per-run `onRejection` wiring: deleting that one argument in
 * `lobster-tool.ts` leaves every other test green while the file path silently falls back to the
 * generic message again.
 */
function createTool() {
  const api = createTestPluginApi({
    runtime: {
      decisions: { evaluate: async () => ({ status: "unavailable", reason: "transport" }) },
    } as unknown as OpenClawPluginApi["runtime"],
  });
  return createLobsterTool(api, { agentId: "main" });
}

async function runRejection(pipeline: string): Promise<Error> {
  try {
    await tool.execute("run", {
      action: "run",
      pipeline,
      timeoutMs: 20_000,
      maxStdoutBytes: 65_536,
    });
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the run to reject");
}

describe("lobster decision rejection reaches the caller", () => {
  it("carries the rejection reason out of the workflow-file path", async () => {
    const error = await runRejection(path.join(cwd, "decide.lobster"));

    // Asserted on the raw error message on purpose: inside an agent turn the model reads
    // `err.message`, and this is the assertion that fails on the base sources for a behavioural
    // reason (the reason is simply absent there), rather than with the missing-export `TypeError`
    // that the SDK import above raises against the base's plugin-sdk surface.
    expect(error.message).toContain(REJECTION);
    // The gateway renders exactly this: its generic message plus the owner's caller-visible
    // diagnostic. Before the fix the file path produced the generic message alone.
    expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe(EXPECTED);
  });

  it("carries the rejection reason out of the inline-pipeline path", async () => {
    const error = await runRejection(PIPELINE);

    expect(error.message).toContain(REJECTION);
    expect(formatErrorMessageForCaller(error, "tool execution failed")).toBe(EXPECTED);
  });
});
