import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveCronDeliveryPlan } from "./delivery-plan.js";
import { dispatchCronDelivery } from "./isolated-agent/delivery-dispatch.js";
import { makeBaseParams } from "./isolated-agent/delivery-dispatch.test-fixtures.js";
import { resolveDeliveryTarget } from "./isolated-agent/delivery-target.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import type { CronServiceDeps } from "./service/state.js";
import { loadCronJobsStore } from "./store.js";
import type { CronEvent } from "./types.js";

const FOUR_HOURS_MS = 4 * 60 * 60_000;
const text = "Fresh result from this invocation.";

it.each([
  ["force", undefined, FOUR_HOURS_MS, true, false, false],
  ["due", undefined, FOUR_HOURS_MS, false, false, false],
  ["due", "06:05", 5 * 60_000, true, false, true],
  ["due", "06:05", FOUR_HOURS_MS, true, false, false],
  ["due", "12:00", 5 * 60_000, true, false, false],
  ["due", "06:05", FOUR_HOURS_MS, true, true, false],
  ["due", "06:05", 5 * 60_000, true, false, false, "01:00"],
  ["due", "12:00", 5 * 60_000, true, false, false, "01:00"],
  ["due", "06:05", 5 * 60_000, true, false, false, undefined, true],
  ["due", "12:00", 5 * 60_000, true, false, false, undefined, true],
  ["due", "06:05", 5 * 60_000, true, false, false, "01:00", "before-due"],
  ["due", "12:00", 5 * 60_000, true, false, false, "01:00", "before-due"],
] as const)(
  "delivers %s after edit %s and delay %s (delivered: %s, new window: %s, reload: %s, replacement: %s, paused: %s)",
  (
    mode,
    clearTime,
    delayMs,
    delivered,
    newWindow,
    reloadLegacyState,
    replacementStart?: string,
    paused?: boolean | "before-due",
  ) =>
    withOpenClawTestState(
      { layout: "state-only", prefix: "openclaw-cron-manual-delivery-" },
      async (state) => {
        const registry = captureActivePluginRegistrySnapshot();
        const sendText = vi.fn(async () => ({ channel: "telegram", messageId: "fresh-result" }));
        const plugin = createOutboundTestPlugin({
          id: "telegram",
          outbound: { deliveryMode: "direct", sendText },
        });
        setActivePluginRegistry(
          createTestRegistry([{ pluginId: "telegram", source: "test", plugin }]),
        );
        let now = clearTime ? Date.parse("2026-03-18T02:00:00Z") : Date.now() - FOUR_HOURS_MS;
        let idle = !clearTime;
        const cfg: OpenClawConfig = {
          agents: { entries: { main: { workspace: state.workspaceDir } } },
        };
        await state.writeConfig(cfg);
        let finished = createDeferred<CronEvent>();
        const storePath = state.path("cron", "jobs.json");
        const deps: CronServiceDeps = {
          ...cronTestDeps({ storePath }),
          cronEnabled: false,
          defaultAgentId: "main",
          nowMs: () => now,
          isExecutionIdle: () => idle,
          onEvent: (event) => {
            if (event.action === "finished") {
              finished.resolve(event);
            }
          },
          runIsolatedAgentJob: async ({ job, abortSignal, deliveryAttemptFence }) => {
            const sessionKey = `agent:main:cron:${job.id}`;
            const deliveryPlan = resolveCronDeliveryPlan(job);
            const resolvedDelivery = await resolveDeliveryTarget(cfg, "main", {
              ...job,
              ...deliveryPlan,
            });
            const delivery = await dispatchCronDelivery({
              ...makeBaseParams({ synthesizedText: text, runStartedAt: now }),
              cfgWithAgentDefaults: cfg,
              job,
              deliveryAttemptFence,
              agentSessionKey: sessionKey,
              runSessionKey: sessionKey,
              resolvedDelivery,
              deliveryPlan,
              abortSignal,
              isAborted: () => abortSignal?.aborted === true,
            });
            const failure =
              delivery.disposition?.kind === "error" ? delivery.disposition : undefined;
            return {
              ...delivery,
              status: failure ? "error" : "ok",
              error: failure?.error,
              errorKind: failure?.errorKind,
            };
          },
        };
        let cron = new CronService(deps);
        try {
          await cron.start();
          const job = await cron.add({
            ...cronTestInput(),
            wakeMode: "now",
            delivery: { mode: "announce", channel: "telegram", to: "123" },
            ...(clearTime
              ? {
                  schedule: { kind: "at" as const, at: new Date(now + 1_000).toISOString() },
                  activeHours: { start: "08:00", end: "22:00", timezone: "UTC" },
                  idleOnly: true,
                  deleteAfterRun: false,
                }
              : {}),
          });
          const scheduledAt = job.state.nextRunAtMs;
          if (clearTime) {
            if (paused === "before-due") {
              await cron.update(job.id, { enabled: false });
              expect(cron.getJob(job.id)?.state.admissionDeferred).toBeUndefined();
            }
            now += 1_000;
            await cron.run(job.id, "due");
            if (paused !== "before-due") {
              expect(cron.getJob(job.id)?.state.admissionDeferred).toBeDefined();
            }
            expect(sendText).not.toHaveBeenCalled();
            if (reloadLegacyState) {
              cron.stop();
              await cron.waitForIdle();
              const stored = await loadCronJobsStore(storePath);
              const deferred = stored.jobs.find((storedJob) => storedJob.id === job.id)?.state
                .admissionDeferred;
              expect(deferred).toBeDefined();
              expect(deferred).not.toHaveProperty("activeHoursEligibleAtMs");
              cron = new CronService(deps);
              await cron.start();
            }
            if (paused === true) {
              now = Date.parse("2026-03-18T06:00:00Z");
              await cron.update(job.id, { enabled: false });
            }
            now = Date.parse(`2026-03-18T${clearTime}:00Z`);
            await cron.update(job.id, {
              ...(paused ? { enabled: true } : {}),
              activeHours: replacementStart
                ? { start: replacementStart, end: "22:00", timezone: "UTC" }
                : null,
            });
            if (paused === "before-due") {
              const stored = await loadCronJobsStore(storePath);
              expect(
                stored.jobs.find((storedJob) => storedJob.id === job.id)?.state.admissionDeferred,
              ).toBeUndefined();
              cron.stop();
              await cron.waitForIdle();
              cron = new CronService(deps);
              await cron.start();
              now += 60_000;
            }
            await cron.run(job.id, "due");
            expect(cron.getJob(job.id)?.state.admissionDeferred?.reason).toContain("busy");
            if (paused === "before-due") {
              expect(cron.getJob(job.id)?.state.admissionDeferred).toMatchObject({
                sinceMs: now,
                retryAtMs: now + 30_000,
              });
            }
            expect(cron.getJob(job.id)?.state.nextRunAtMs).toBe(scheduledAt);
            if (newWindow) {
              await cron.update(job.id, {
                activeHours: { start: "10:00", end: "22:00", timezone: "UTC" },
              });
            }
            idle = true;
          }
          now += delayMs;
          if (clearTime) {
            await cron.update(job.id, { name: "Renamed waiting reminder" });
          }
          finished = createDeferred<CronEvent>();
          if (mode === "force") {
            await expect(cron.enqueueRun(job.id, mode)).resolves.toMatchObject({
              ok: true,
              enqueued: true,
            });
            await finished.promise;
            await cron.status();
          } else {
            await expect(cron.run(job.id, mode)).resolves.toMatchObject({ ok: true, ran: true });
          }
          const completion = await finished.promise;
          if (delivered) {
            expect(cron.getJob(job.id)?.state.lastDeliveryError).toBeUndefined();
          } else {
            expect(cron.getJob(job.id)?.state.lastDeliveryError).toContain(
              "skipping stale delivery",
            );
          }
          expect(sendText).toHaveBeenCalledTimes(delivered ? 1 : 0);
          expect(completion).toMatchObject({
            jobId: job.id,
            status: "ok",
            completionStatus: delivered ? "succeeded" : "failed",
            deliveryStatus: delivered ? "delivered" : "not-delivered",
          });
          if (delivered) {
            expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ text }));
          }
          if (mode === "force") {
            expect(cron.getJob(job.id)?.state.nextRunAtMs).toBe(scheduledAt);
          }
        } finally {
          cron.stop();
          await cron.waitForIdle();
          restoreActivePluginRegistrySnapshot(registry);
        }
      },
    ),
);
