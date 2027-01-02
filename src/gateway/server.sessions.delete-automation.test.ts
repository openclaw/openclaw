import path from "node:path";
import { expect, test, vi } from "vitest";
import { CronService } from "../cron/service.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { admitGatewayCronOccurrence } from "./server-cron-event-dispatch.js";
import {
  createSessionAutomationSource,
  registerSessionAutomationSource,
  sessionHasAutomation,
  unregisterSessionAutomationSource,
} from "./session-automation-index.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import { writeSessionStore } from "./test-helpers.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  sessionStoreEntry,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();

test("deletion retires temporary creators but leaves an unmarked command running", async () => {
  const { dir } = await createSessionStoreDir();
  const key = "agent:main:dashboard:command-owner";
  const sessionId = "command-owner";
  await writeSessionStore({ entries: { [key]: sessionStoreEntry(sessionId) } });
  const cfg = (await getGatewayConfigModule()).getRuntimeConfig();
  const command = vi.fn(async () => ({ status: "ok" as const }));
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
    runCommandJob: command,
    admitScheduledOccurrence: ({ job }) =>
      admitGatewayCronOccurrence(job, () => ({ cfg, agentId: "main" })),
  });
  const source = createSessionAutomationSource(cron, true);
  try {
    const commandJob = {
      schedule: { kind: "every" as const, everyMs: 60_000 },
      sessionTarget: "isolated" as const,
      wakeMode: "now" as const,
      payload: { kind: "command" as const, argv: ["echo", "synthetic"] },
    };
    const owner = { sourceConversation: { sessionKey: key, sessionId } };
    const job = await cron.add({ ...commandJob, name: "Nightly backup", enabled: true }, owner);
    const check = await cron.add(
      { ...commandJob, name: "Paused check", enabled: false, lifetime: "temporary" },
      owner,
    );
    registerSessionAutomationSource(source);
    expect(sessionHasAutomation(key, cfg, "main")).toBe(true);
    const deleted = await directSessionReq("sessions.delete", { key }, { context: { cron } });
    expect(deleted).toMatchObject({ ok: true, payload: { deleted: true } });
    expect(deleted.payload).toHaveProperty("automationPause", {
      status: "completed",
      paused: 0,
      retired: 1,
    });
    expect(cron.getJob(check.id)).toMatchObject({
      enabled: false,
      state: { retiredAtMs: expect.any(Number) },
    });
    expect((await loadSessionEntryAsync(key)).entry).toBeUndefined();
    expect(cron.getJob(job.id)?.enabled).toBe(true);

    await cron.run(job.id, "force");
    expect(command).toHaveBeenCalledOnce();
    expect(cron.getJob(job.id)).toMatchObject({ enabled: true, state: { lastRunStatus: "ok" } });
  } finally {
    unregisterSessionAutomationSource(source);
    cron.stop();
    await cron.waitForIdle();
  }
});
