import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHarness } from "../harness/types.js";
import {
  resetSharedRunIntegrationHarnessMocks,
  useOpenAIPlatformAuthFixture,
} from "./run.overflow-compaction.harness.js";
import {
  createSharedRunIntegrationSession,
  loadSharedRunIntegrationHarness,
} from "./run.shared-integration-harness.test-support.js";

describe("harness prompt failure presentation", () => {
  let runEmbeddedAgent: Awaited<ReturnType<typeof loadSharedRunIntegrationHarness>>;
  let registerAgentHarness: typeof import("../harness/registry.js").registerAgentHarness;
  let AgentHarnessPreflightError: typeof import("../harness/errors.js").AgentHarnessPreflightError;
  let session: Awaited<ReturnType<typeof createSharedRunIntegrationSession>>;

  beforeAll(async () => {
    runEmbeddedAgent = await loadSharedRunIntegrationHarness();
    ({ registerAgentHarness } = await import("../harness/registry.js"));
    ({ AgentHarnessPreflightError } = await import("../harness/errors.js"));
  });

  beforeEach(async () => {
    resetSharedRunIntegrationHarnessMocks();
    useOpenAIPlatformAuthFixture();
    session = await createSharedRunIntegrationSession();
  });

  afterEach(async () => {
    await session?.cleanup();
  });

  it.each([
    { known: true, preflight: false, hadPotentialSideEffects: false, thrown: false },
    { known: false, preflight: false, hadPotentialSideEffects: true, thrown: false },
    { known: false, preflight: true, hadPotentialSideEffects: true, thrown: false },
    { known: false, preflight: true, hadPotentialSideEffects: false, thrown: true },
  ])(
    "surfaces a non-replayable harness prompt failure (known: $known, preflight: $preflight, effects: $hadPotentialSideEffects, thrown: $thrown)",
    async ({ known, preflight, hadPotentialSideEffects, thrown }) => {
      const userMessage =
        "Agents API currently requires the original API key to send input to this hosted session. Restore that key, then retry to continue the same session.";
      const error = preflight
        ? new AgentHarnessPreflightError(
            "403 hosted session input requires the API key that created its CCA thread",
            { userMessage, ...(thrown ? { summaryAsTitle: true } : {}) },
          )
        : new Error(
            known
              ? "The model `missing-model` does not exist or you do not have access to it."
              : "Opaque provider diagnostic: synthetic-private-detail",
          );
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () => {
        if (thrown) {
          throw error;
        }
        return session.makeAttemptResult({
          terminal: { kind: "failed", source: "prompt", error },
          assistantTexts: [],
          replayMetadata: { replaySafe: false, hadPotentialSideEffects },
        });
      });
      registerAgentHarness({
        id: "terminal-error-fixture",
        label: "Terminal error fixture",
        supports: () => ({ supported: true }),
        runAttempt,
      });

      const execution = runEmbeddedAgent({
        ...session.runParams,
        provider: "openai",
        model: "missing-model",
        agentHarnessId: "terminal-error-fixture",
        terminalReplyExpectation: "result-required",
      });

      if (thrown) {
        await expect(execution).rejects.toBe(error);
        expect(runAttempt).toHaveBeenCalledOnce();
        return;
      }
      const result = await execution;
      expect(runAttempt).toHaveBeenCalledOnce();
      expect(result.meta.error).toMatchObject({ message: error.message, fallbackSafe: false });
      expect(result.meta.error?.notice).toBe(preflight ? userMessage : undefined);
      if (!known && !preflight) {
        expect(result.payloads).toBeUndefined();
      } else {
        expect(result.payloads).toHaveLength(1);
        expect(result.payloads?.[0]?.isError).toBe(true);
        const text = result.payloads?.[0]?.text;
        expect(text).toContain(preflight ? userMessage : "This model was not found.");
        expect(text).not.toContain(error.message);
        if (known) {
          expect(text).toContain(
            "Choose another model in the OpenClaw app or run `openclaw configure`.",
          );
        }
        if (hadPotentialSideEffects) {
          expect(text).toContain("some tool actions may have already been executed");
          expect(text).toContain("verify before retrying");
        }
      }
    },
  );
});
