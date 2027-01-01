import { expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { registerContextEngineForOwner } from "../../context-engine/registry.js";
import { captureContextEngineRegistryStateForTests } from "../../context-engine/registry.test-support.js";
import { createClaudeCliBackends, testing as cliBackends } from "../cli-backends.test-support.js";
import { FailoverError } from "../failover-error.js";
import { createContextEngineRequiringAssembly } from "../harness/context-engine-lifecycle.test-support.js";
import { resetStickySessionFallbacksForTest } from "../model-fallback-sticky.test-support.js";
import { runEmbeddedAgentEntry } from "./run-entry.js";
import { createDirectHarness, makeResult } from "./run-entry.test-support.js";

it.for([
  ["success", ["primary:lossless-claw"]],
  ["before start", ["primary:lossless-claw", "cli:legacy"]],
  ["after start", ["primary:lossless-claw", "backup:lossless-claw"]],
  ["without compatible backup", ["primary:lossless-claw"]],
  ["after effect", ["primary:lossless-claw"]],
] as const)(
  "selects the context engine only for dispatched candidates: %s",
  async ([failure, expected], { onTestFinished }) => {
    onTestFinished(resetStickySessionFallbacksForTest);
    onTestFinished(captureContextEngineRegistryStateForTests());
    const engine = createContextEngineRequiringAssembly();
    await registerContextEngineForOwner(engine.info.id, () => engine, "test:assembly");
    const cfg = { plugins: { slots: { contextEngine: engine.info.id } } };
    setRuntimeConfigSnapshot(cfg);
    onTestFinished(clearRuntimeConfigSnapshot);
    cliBackends.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
    onTestFinished(cliBackends.resetDepsForTest);
    const dispatched: string[] = [];
    const error = new FailoverError("primary unavailable", { reason: "rate_limit" });
    let committed = false;
    const run = runEmbeddedAgentEntry({
      selection: {
        cfg,
        provider: "fixture",
        model: "primary",
        fallbacksOverride:
          failure === "without compatible backup"
            ? ["claude-cli/cli"]
            : ["claude-cli/cli", "fixture/backup"],
      },
      identity: { agentId: "main", sessionId: "engine-selection", runId: "engine-selection" },
      harness: createDirectHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => committed },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, { contextEngineLogicalTurnLease: lease }) => {
        dispatched.push(`${model}:${lease.effectiveEngineId}`);
        if (model === "primary" && failure === "before start") {
          throw error;
        }
        lease.begin();
        if (model === "primary" && failure !== "success") {
          committed = failure === "after effect";
          throw error;
        }
        return makeResult({ provider, model });
      },
    });
    if (failure === "after effect") {
      await expect(run).rejects.toBe(error);
    } else if (failure === "without compatible backup") {
      await expect(run).rejects.toThrow(
        /cannot change to incompatible CLI backend.*assemble-before-prompt/,
      );
    } else {
      expect((await run).outcome).toBe("completed");
    }
    expect(dispatched).toEqual(expected);
  },
);
