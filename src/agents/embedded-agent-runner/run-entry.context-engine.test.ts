import { beforeEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { buildGenericCliContextEngineHostSupport } from "../../context-engine/host-compat.js";
import { registerContextEngineForOwner } from "../../context-engine/registry.js";
import { captureContextEngineRegistryStateForTests } from "../../context-engine/registry.test-support.js";
import { createClaudeCliBackends, testing as cliBackends } from "../cli-backends.test-support.js";
import { FailoverError } from "../failover-error.js";
import { createContextEngineRequiringAssembly } from "../harness/context-engine-lifecycle.test-support.js";
import { listRegisteredAgentHarnesses, registerAgentHarness } from "../harness/registry.js";
import { restoreRegisteredAgentHarnesses } from "../harness/registry.test-support.js";
import { resetStickySessionFallbacksForTest } from "../model-fallback-sticky.test-support.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import { runEmbeddedAgentEntry } from "./run-entry.js";
import { createDirectHarness, makeResult } from "./run-entry.test-support.js";

const cfg = { plugins: { slots: { contextEngine: "lossless-claw" } } };

beforeEach(async ({ onTestFinished }) => {
  onTestFinished(resetStickySessionFallbacksForTest);
  onTestFinished(captureContextEngineRegistryStateForTests());
  const engine = createContextEngineRequiringAssembly();
  await registerContextEngineForOwner(engine.info.id, () => engine, "test:assembly");
  setRuntimeConfigSnapshot(cfg);
  onTestFinished(clearRuntimeConfigSnapshot);
  cliBackends.setDepsForTest({ resolveRuntimeCliBackends: createClaudeCliBackends });
  onTestFinished(cliBackends.resetDepsForTest);
});

it.for(["session owner", "runtime override"])(
  "checks the capabilities of the %s rather than the outer provider's default",
  async (kind, { onTestFinished }) => {
    const previous = listRegisteredAgentHarnesses();
    onTestFinished(() => restoreRegisteredAgentHarnesses(previous));
    const pinned = kind === "session owner";
    const id = "native-test";
    registerAgentHarness({
      id,
      label: "Native test",
      supports: () => (pinned ? { supported: false } : { supported: true, priority: 10 }),
      autoSelection: { providerIds: ["native-test"] },
      contextEngineHostCapabilities: [],
      runAttempt: async () => {
        throw new Error("the entry callback owns dispatch");
      },
    });
    const turn = await runEmbeddedAgentEntry({
      selection: {
        cfg,
        provider: "fixture",
        model: "primary",
        pinnedHarnessId: pinned ? id : undefined,
      },
      identity: { agentId: "main", sessionId: "owner", runId: "owner" },
      harness: createDirectHarness(undefined, id),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => false },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, { contextEngineLogicalTurnLease: lease }) => {
        // Runtime-side admission (admitEmbeddedContextEngine) selects for the candidate's
        // own harness host during dispatch.
        lease.selectForHost({
          host: {
            id: "agent-harness:native-test",
            label: 'agent harness "native-test"',
            capabilities: [],
          },
          operation: "agent-run",
          requiresDurableCommit: false,
        });
        expect(lease.effectiveEngineId).toBe("legacy");
        expect(lease.degradedReason).toContain("agent-harness:native-test");
        return makeResult({ provider, model, text: "continued" });
      },
    });
    expect(turn.result.payloads).toEqual([{ text: "continued" }]);
  },
);

it.for([
  ["success", ["primary:lossless-claw"]],
  ["before start", ["primary:lossless-claw", "cli:legacy"]],
  ["after start", ["primary:lossless-claw", "backup:lossless-claw"]],
  ["without compatible backup", ["primary:lossless-claw"]],
  ["preserved refusal", ["primary:lossless-claw"]],
  ["after effect", ["primary:lossless-claw"]],
] as const)(
  "selects the context engine only for dispatched candidates: %s",
  async ([failure, expected]) => {
    const dispatched: string[] = [];
    const error = new FailoverError("primary unavailable", { reason: "rate_limit" });
    let committed = false;
    const run = runEmbeddedAgentEntry({
      selection: {
        cfg,
        provider: "fixture",
        model: "primary",
        fallbacksOverride:
          failure === "without compatible backup" || failure === "preserved refusal"
            ? ["claude-cli/cli"]
            : ["claude-cli/cli", "fixture/backup"],
      },
      identity: { agentId: "main", sessionId: "engine-selection", runId: "engine-selection" },
      harness: createDirectHarness(),
      behavior: { kind: "command-rpc", hasCommittedSideEffect: () => committed },
      sessionOverride: { kind: "preserve" },
      runCandidate: async (provider, model, { contextEngineLogicalTurnLease: lease }) => {
        // Runtime-side admission (embedded run-loop / CLI turn admission) selects for the
        // candidate's own host during dispatch; the entry no longer admits pre-dispatch.
        lease.selectForHost({
          host:
            provider === "claude-cli"
              ? buildGenericCliContextEngineHostSupport({ backendId: "cli" })
              : {
                  id: "agent-harness:openclaw",
                  label: 'agent harness "openclaw"',
                  capabilities: ["assemble-before-prompt"],
                },
          operation: "agent-run",
          requiresDurableCommit: false,
        });
        dispatched.push(`${model}:${lease.effectiveEngineId}`);
        if (model === "primary" && failure === "before start") {
          throw error;
        }
        lease.begin();
        if (model === "primary" && failure === "preserved refusal") {
          const result = makeResult({ provider, model });
          result.payloads = [{ text: "original refusal", isError: true }];
          result.meta.agentMeta = {
            sessionId: "engine-selection",
            provider,
            model,
            agentHarnessId: "openclaw",
            providerRefusal: { provider, category: "bio" },
          };
          return result;
        }
        if (model === "primary" && failure !== "success") {
          committed = failure === "after effect";
          throw error;
        }
        return makeResult({ provider, model });
      },
    });
    if (failure === "after effect") {
      await expect(run).rejects.toBe(error);
    } else if (failure === "preserved refusal") {
      await expect(run).resolves.toMatchObject({
        outcome: "exhausted",
        provider: "fixture",
        model: "primary",
        result: { payloads: [{ text: "original refusal", isError: true }] },
        attempts: [
          { model: "primary" },
          {
            provider: "claude-cli",
            reason: "route_unavailable",
            code: MODEL_FALLBACK_SKIPPED_CODE,
          },
        ],
      });
    } else if (failure === "without compatible backup") {
      await expect(run).rejects.toThrow(
        /All models failed \(2\): .*cannot change to incompatible CLI backend.*assemble-before-prompt.*\(route_unavailable\)/,
      );
    } else {
      expect((await run).outcome).toBe("completed");
    }
    expect(dispatched).toEqual(expected);
  },
);
