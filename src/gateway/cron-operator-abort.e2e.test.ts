import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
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
it(
  "records an operator abort of an isolated cron run as cancelled, not a restart",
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
          expect(aborted?.error, evidence).not.toMatch(/restart/i);
          expect(abortedState.lastError, evidence).not.toBe(STARTUP_INTERRUPTED_ERROR);
          expect(abortedState.consecutiveErrors ?? 0, evidence).toBe(0);
          // A restart-interrupted run is retried soon; a stopped daily job waits for its next day.
          expect(abortedState.nextRunAtMs! - Date.now(), evidence).toBeGreaterThan(3_600_000);

          // Control: a real Gateway restart still records the restart interruption.
          await startHeldRun();
          await fixture.restart();
          release.resolve();
          const restartedState = (
            await fixture.client.request<{ state: CronJobState }>("cron.get", { id: jobId })
          ).state;
          expect(restartedState.lastError, JSON.stringify(restartedState)).toBe(
            STARTUP_INTERRUPTED_ERROR,
          );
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
