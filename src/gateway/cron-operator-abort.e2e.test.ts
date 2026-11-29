import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type CronJobState = {
  consecutiveErrors?: number;
  lastError?: string;
  nextRunAtMs?: number;
};

// Real Gateway, isolated cron run held at the model, then the operator's Stop or a restart.
// Every cron cancellation stays status error / completion failed; only its cause is under test.
it(
  "names an operator abort of an isolated cron run, not a restart",
  { timeout: 120_000 },
  async ({ signal }) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-operator-abort"), async () => {
      let jobId = "";
      let held = createDeferredCore();
      let release = createDeferredCore();
      let finished = createDeferredCore<Record<string, unknown>>();
      const fixture = createChatFixture("cron-operator-abort", {
        configure: (config) => ({
          ...config,
          agents: { ...config.agents, ownership: "explicit", entries: { main: {} } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", codeMode: false, toolSearch: false },
          cron: { enabled: false, triggers: { enabled: false } },
        }),
        onEvent: ({ event, payload }) => {
          const value = asOptionalRecord(payload);
          if (event === "cron" && value?.action === "finished" && value.jobId === jobId) {
            finished.resolve(value);
          }
        },
        respond: async (body) => {
          if (!body.includes("CRON_HOLD")) {
            return "ok";
          }
          held.resolve();
          await release.promise;
          return "late reply";
        },
      });
      const startHeldRun = async () => {
        held = createDeferredCore();
        release = createDeferredCore();
        finished = createDeferredCore<Record<string, unknown>>();
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: "Operator abort proof",
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: { kind: "agentTurn", message: "CRON_HOLD", toolsAllow: [] },
        });
        jobId = job.id;
        await fixture.client.request("cron.run", { id: jobId, mode: "force" });
        await withinTest(held.promise, signal);
      };
      await runQaGatewayFixture(
        async () => {
          await fixture.start();

          await startHeldRun();
          const abort = await fixture.client.request<{ status: string }>("sessions.abort", {
            key: `agent:main:cron:${jobId}`,
          });
          expect(abort.status).toBe("aborted");
          await withinTest(finished.promise, signal);
          release.resolve();
          const aborted = (
            await fixture.client.request<{ entries: Array<Record<string, unknown>> }>("cron.runs", {
              id: jobId,
              limit: 1,
            })
          ).entries[0];
          const abortedState = (
            await fixture.client.request<{ state: CronJobState }>("cron.get", { id: jobId })
          ).state;
          const evidence = JSON.stringify({ aborted, abortedState });
          // The run and the job carry the operator's Stop, not a restart.
          expect(aborted?.error, evidence).toContain("OPENCLAW_DIRECT_ABORT");
          expect(aborted?.error, evidence).not.toMatch(/restart/i);
          expect(abortedState.lastError, evidence).toBe(aborted?.error);
          // Still a cancellation, never a timeout or other counted failure.
          expect(aborted?.errorReason, evidence).toBeUndefined();
          expect(abortedState.consecutiveErrors ?? 0, evidence).toBe(0);
          expect(abortedState.nextRunAtMs! - Date.now(), evidence).toBeGreaterThan(3_600_000);

          // Control: a real Gateway restart still records its run as a restart interruption.
          await startHeldRun();
          await fixture.restart();
          release.resolve();
          const restarted = (
            await fixture.client.request<{ entries: Array<Record<string, unknown>> }>("cron.runs", {
              id: jobId,
              limit: 1,
            })
          ).entries[0];
          expect(restarted?.error, JSON.stringify(restarted)).toMatch(/restart/i);
          expect(fixture.errors).toEqual([]);
        },
        () => {
          release.resolve();
          return fixture.close();
        },
      );
    });
  },
);
