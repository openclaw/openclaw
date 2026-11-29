import { setTimeout as sleep } from "node:timers/promises";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

type CronJob = {
  enabled?: boolean;
  state: { consecutiveErrors?: number; lastError?: string; nextRunAtMs?: number };
};
type CronRun = { error?: string; errorReason?: string };
type SettledRun = { run?: CronRun; job: CronJob; evidence: string };

const DAY_MS = 86_400_000;

// Real Gateway: an isolated cron run held at the model, then interrupted by the session
// controller. Every cron cancellation stays status error / completion failed (today's
// contract); this pins its cause and that it is not a counted failure.
it(
  "names a session-controller interrupt of an isolated cron run, not a restart",
  { timeout: 180_000 },
  async ({ signal }) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("cron-operator-abort"), async () => {
      let jobId = "";
      let held = createDeferredCore();
      let release = createDeferredCore();
      let finished = createDeferredCore();
      const fixture = createChatFixture("cron-operator-abort", {
        configure: (config) => ({
          ...config,
          agents: { ...config.agents, entries: { main: {} } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", codeMode: false, toolSearch: false },
          cron: { enabled: false, triggers: { enabled: false } },
        }),
        onEvent: ({ event, payload }) => {
          const value = asOptionalRecord(payload);
          if (event === "cron" && value?.action === "finished" && value.jobId === jobId) {
            finished.resolve();
          }
        },
        respond: async (body, _sessionId, response) => {
          if (!body.includes("CRON_HOLD")) {
            return "ok";
          }
          held.resolve();
          // Like a real provider: the held stream ends when the Gateway drops the request.
          const dropped = createDeferredCore();
          response.once("close", () => dropped.resolve());
          await Promise.race([release.promise, dropped.promise]);
          return response.writableEnded || response.destroyed ? undefined : "late reply";
        },
      });
      // "force" uses cron.run force (schedule preserved). "every"/"at" become due at a near
      // anchor and run through cron.run due, which advances the schedule like the scheduler
      // does; the scheduler stays off, so no timer tick is awaited. The real Gateway compares
      // its wall clock with the anchor, so fake timers cannot make the job due.
      const startHeldRun = async (trigger: "force" | "every" | "at") => {
        held = createDeferredCore();
        release = createDeferredCore();
        finished = createDeferredCore();
        const anchorMs = Date.now() + 250;
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: `Interrupt proof ${trigger}`,
          agentId: "main",
          schedule:
            trigger === "at"
              ? { kind: "at", at: new Date(anchorMs).toISOString() }
              : trigger === "every"
                ? { kind: "every", everyMs: DAY_MS, anchorMs }
                : { kind: "every", everyMs: DAY_MS },
          sessionTarget: "isolated",
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: { kind: "agentTurn", message: "CRON_HOLD", toolsAllow: [] },
        });
        jobId = job.id;
        if (trigger !== "force") {
          await sleep(anchorMs + 50 - Date.now());
        }
        await fixture.client.request("cron.run", {
          id: jobId,
          mode: trigger === "force" ? "force" : "due",
        });
        await withinTest(held.promise, signal);
        return { anchorMs, key: `agent:main:cron:${jobId}` };
      };
      const settled = async () => {
        await withinTest(finished.promise, signal);
        release.resolve();
        const run = (
          await fixture.client.request<{ entries: CronRun[] }>("cron.runs", { id: jobId, limit: 1 })
        ).entries[0];
        const job = await fixture.client.request<CronJob>("cron.get", { id: jobId });
        return { run, job, evidence: JSON.stringify({ run, job }) };
      };
      const expectCancellation = ({ run, job, evidence }: SettledRun) => {
        expect(run?.error, evidence).toContain("OPENCLAW_DIRECT_ABORT");
        expect(run?.error, evidence).not.toMatch(/restart/i);
        expect(job.state.lastError, evidence).toBe(run?.error);
        // Not a timeout or other counted failure: no error reason, no auto-disable streak.
        expect(run?.errorReason, evidence).toBeUndefined();
        expect(job.state.consecutiveErrors ?? 0, evidence).toBe(0);
      };

      await runQaGatewayFixture(
        async () => {
          await fixture.start();

          // Operator Stop of a forced run.
          let target = await startHeldRun("force");
          await fixture.client.request("sessions.abort", { key: target.key });
          let outcome = await settled();
          expectCancellation(outcome);
          expect(outcome.job.state.nextRunAtMs! - Date.now(), outcome.evidence).toBeGreaterThan(
            DAY_MS - 60_000,
          );

          // Deleting the cron session interrupts its run the same way.
          target = await startHeldRun("force");
          await fixture.client.request("sessions.delete", { key: target.key });
          expectCancellation(await settled());

          // Operator Stop of a scheduled recurring run: the next slot, no error backoff.
          target = await startHeldRun("every");
          await fixture.client.request("sessions.abort", { key: target.key });
          outcome = await settled();
          expectCancellation(outcome);
          expect(
            Math.abs(outcome.job.state.nextRunAtMs! - (target.anchorMs + DAY_MS)),
            outcome.evidence,
          ).toBeLessThan(60_000);

          // Operator Stop of a one-shot run ends it: not retried, not a terminal failure.
          target = await startHeldRun("at");
          await fixture.client.request("sessions.abort", { key: target.key });
          outcome = await settled();
          expectCancellation(outcome);
          expect(outcome.job.state.nextRunAtMs, outcome.evidence).toBeUndefined();

          // Control: an in-process Gateway restart is still recorded as a restart. (A process
          // stop/start is retried by startup recovery; that path does not read this callback.)
          await startHeldRun("every");
          await fixture.restart();
          release.resolve();
          const restarted = (
            await fixture.client.request<{ entries: CronRun[] }>("cron.runs", {
              id: jobId,
              limit: 1,
            })
          ).entries[0];
          const restartedJob = await fixture.client.request<CronJob>("cron.get", { id: jobId });
          const evidence = JSON.stringify({ restarted, restartedJob });
          expect(restarted?.error, evidence).toContain("OPENCLAW_RESTART_ABORT");
          expect(restartedJob.state.lastError, evidence).toMatch(/restart/i);
          expect(restartedJob.state.consecutiveErrors ?? 0, evidence).toBe(0);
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
