import path from "node:path";
import { expect, test, vi } from "vitest";
import { CronService } from "../cron/service.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { writeSessionStore } from "./test-helpers.js";
import {
  directSessionReq,
  sessionStoreEntry,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();

const key = "agent:main:dashboard:nightly";
const sessionId = "nightly-chat";

async function withLinkedJobs(
  run: (fixture: {
    cron: CronService;
    on: string;
    off: string;
    patch: (archived: boolean, expectedSessionId?: string) => ReturnType<typeof directSessionReq>;
  }) => Promise<void>,
) {
  const { dir } = await createSessionStoreDir();
  await writeSessionStore({ entries: { [key]: sessionStoreEntry(sessionId) } });
  const cron = new CronService({
    storePath: path.join(dir, "cron", "jobs.json"),
    scheduler: createTestGatewayScheduler(),
    cronEnabled: true,
    defaultAgentId: "main",
    log: { debug() {}, info() {}, warn() {}, error() {} },
    enqueueSystemEvent() {},
    runIsolatedAgentJob: async () => ({ status: "ok" }),
    runCommandJob: async () => ({ status: "ok" as const }),
  });
  try {
    const add = (name: string, enabled: boolean) =>
      cron.add(
        {
          name,
          enabled,
          schedule: { kind: "every", everyMs: 60_000 },
          sessionTarget: "isolated",
          wakeMode: "now",
          payload: { kind: "command", argv: ["echo", "synthetic"] },
        },
        { sourceConversation: { sessionKey: key, sessionId } },
      );
    const on = await add("Nightly backup", true);
    const off = await add("Paused by a person", false);
    await run({
      cron,
      on: on.id,
      off: off.id,
      patch: (archived, expectedSessionId = sessionId) =>
        directSessionReq(
          "sessions.patch",
          { key, archived, expectedSessionId },
          { context: { cron } },
        ),
    });
  } finally {
    cron.stop();
    await cron.waitForIdle();
  }
}

test("archiving pauses a job that was edited while the archive was settling", () =>
  withLinkedJobs(async ({ cron, on, patch }) => {
    const update = cron.updateWithPrecondition.bind(cron);
    vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
      await cron.update(on, { name: "Nightly backup v2" });
      return update(...args);
    });
    expect((await patch(true)).payload).toHaveProperty("automationPause", {
      status: "completed",
      paused: 1,
    });
    expect(cron.getJob(on)).toMatchObject({ name: "Nightly backup v2", enabled: false });
  }));

test("archiving pauses its jobs when the first automation read fails", () =>
  withLinkedJobs(async ({ cron, on, patch }) => {
    vi.spyOn(cron, "list").mockRejectedValueOnce(new Error("busy"));
    expect((await patch(true)).payload).toHaveProperty("automationPause", {
      status: "completed",
      paused: 1,
    });
    expect(cron.getJob(on)?.enabled).toBe(false);
  }));

test("a lost pause answer is settled without a second write", () =>
  withLinkedJobs(async ({ cron, on, patch }) => {
    const update = cron.updateWithPrecondition.bind(cron);
    const spy = vi.spyOn(cron, "updateWithPrecondition").mockImplementationOnce(async (...args) => {
      await update(...args);
      throw new Error("lost answer");
    });
    expect((await patch(true)).payload).toHaveProperty("automationPause", {
      status: "completed",
      paused: 1,
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(cron.getJob(on)?.enabled).toBe(false);
  }));

test("restoring leaves every job off, including one a person paused earlier", () =>
  withLinkedJobs(async ({ cron, on, off, patch }) => {
    expect((await patch(true)).ok).toBe(true);
    expect((await patch(false)).ok).toBe(true);
    expect([cron.getJob(on)?.enabled, cron.getJob(off)?.enabled]).toEqual([false, false]);
  }));

test("a refused archive pauses nothing", () =>
  withLinkedJobs(async ({ cron, on, patch }) => {
    expect((await patch(true, "another-chat")).ok).toBe(false);
    expect(cron.getJob(on)?.enabled).toBe(true);
  }));
