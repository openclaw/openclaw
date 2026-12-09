import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader, resetConfigRuntimeState } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadSessionEntry, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as hostMemory from "../infra/host-memory.js";
import * as workAdmission from "../process/gateway-work-admission.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { withMockedPlatform } from "../test-utils/vitest-spies.js";
import { clearCronJobActive, markCronJobActive, resetCronActiveJobs } from "./active-jobs.js";
import { startCronMaintenance, stopCronMaintenance } from "./maintenance.js";
import { saveCronStore } from "./store.js";
import { maintainCronRunHistory, recordCronRun } from "./store/run-history.js";
import { readCronRunRecordsInDatabase } from "./store/run-history.kernel.js";
import {
  claimCronRunReceiptForTest,
  finishCronRunReceiptAsync,
  makeCronReceiptJob,
} from "./store/run-receipt-store.test-support.js";

// Use the fixture's libuv readings, not the host's live cgroup controller.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) =>
      args[0] === "/proc/self/cgroup" ? "" : fs.readFileSync(...args),
  };
});

const DAY = 24 * 60 * 60_000;

function insertHistory(id: string, status = "running", at = 1, runtime = "cron") {
  runOpenClawStateWriteTransaction(({ db }) => {
    db.prepare(
      "INSERT INTO task_runs (task_id, runtime, source_id, owner_key, scope_kind, task, delivery_status, notify_policy, created_at, last_event_at, status) VALUES (?, ?, ?, '', 'system', 'legacy', 'not_applicable', 'silent', ?, ?, ?)",
    ).run(id, runtime, id, at, at, status);
  });
}

function readHistory() {
  return runOpenClawStateWriteTransaction(({ db }) => readCronRunRecordsInDatabase(db));
}

it.each(["none", "process", ...(process.versions.bun ? [] : ["host"])])(
  "runs Gateway retention after memory pressure clears (pressure=%s)",
  async (cause) => {
    const pressure = cause !== "none";
    await withOpenClawTestState(
      { layout: "state-only", prefix: "cron-maintenance-disabled-" },
      async (state) => {
        resetConfigRuntimeState();
        resetGatewayWorkAdmission();
        resetCronActiveJobs();
        const now = Date.parse("2026-09-20T12:00:00Z");
        const clock = createGatewaySchedulerClock(now);
        const wallClock = vi.spyOn(Date, "now").mockImplementation(clock.clock.now);
        const gatewayScheduler = createTestGatewayScheduler(clock.clock);
        // Simulate Linux only for the pressure check so SQLite uses the native namespace.
        const readMemoryPressure = hostMemory.isMemoryPressureHigh;
        const memoryPressure = vi
          .spyOn(hostMemory, "isMemoryPressureHigh")
          .mockImplementation(() => withMockedPlatform("linux", readMemoryPressure));
        const limit = vi
          .spyOn(process, "constrainedMemory")
          .mockReturnValue(cause === "host" ? 0 : 1024 ** 3);
        const available = vi
          .spyOn(process, "availableMemory")
          .mockReturnValue(pressure ? 128 * 1024 ** 2 : 1024 ** 3);
        const free = vi
          .spyOn(os, "freemem")
          .mockReturnValue(cause === "host" ? 128 * 1024 ** 2 : 1024 ** 3);
        const total = vi.spyOn(os, "totalmem").mockReturnValue(1024 ** 3);
        const delay = pressure ? 120_000 : 0;
        const admission = vi.spyOn(workAdmission, "runWithGatewayIndependentRootWorkAdmission");
        try {
          const config: OpenClawConfig = {
            cron: { enabled: false },
            agents: { ownership: "explicit", entries: { main: {} } },
          };
          await state.writeConfig(config);
          setRuntimeConfigSnapshot(config);
          const storePath = state.statePath("cron/jobs.json");
          const job = makeCronReceiptJob("receipt-owned", "main");
          await saveCronStore(storePath, { version: 1, jobs: [job] });
          const receipt = claimCronRunReceiptForTest(storePath, job, now - 10 * DAY);
          for (const [id, status] of [
            ["orphan", "running"],
            ["queued", "queued"],
            ["terminal", "succeeded"],
            ["receipt-owned", "running"],
            ["local-owned", "running"],
          ]) {
            insertHistory(id!, status!);
          }
          insertHistory("young", "running", now + delay - 5 * 60_000 + 5_001);
          insertHistory("retired-task", "running", 1, "subagent");
          const local = markCronJobActive("local-owned");
          const sessionStore = path.join(state.sessionsDir("main"), "sessions.json");
          const sessionKey = "agent:main:cron:terminal:run:old";
          await replaceSessionEntry(
            { sessionKey, storePath: sessionStore },
            { sessionId: "old", updatedAt: now - 8 * DAY },
          );
          startCronMaintenance(gatewayScheduler, () => storePath);
          await clock.advanceBy(4_999);
          expect(readHistory().find((row) => row.id === "terminal")).toBeDefined();
          await clock.advanceBy(1);
          if (pressure) {
            expect(
              admission.mock.calls.filter(([, label]) => label === "cron:maintenance"),
            ).toHaveLength(0);
            expect(readHistory().find((row) => row.id === "terminal")).toBeDefined();
            expect(loadSessionEntry({ sessionKey, storePath: sessionStore })).toBeDefined();
            await clock.advanceBy(60_000);
            expect(readHistory().find((row) => row.id === "terminal")).toBeDefined();
            expect(
              admission.mock.calls.filter(([, label]) => label === "cron:maintenance"),
            ).toHaveLength(0);
            available.mockReturnValue(1024 ** 3);
            free.mockReturnValue(1024 ** 3);
            await clock.advanceBy(60_000);
          }
          await stopCronMaintenance();
          expect(readHistory().find((row) => row.id === "terminal")).toBeUndefined();
          expect(loadSessionEntry({ sessionKey, storePath: sessionStore })).toBeUndefined();
          for (const id of ["orphan", "queued"]) {
            expect(readHistory().find((row) => row.id === id)).toMatchObject({
              status: "lost",
              endedAt: now + 5_000 + delay,
              cleanupAfter: now + 5_000 + delay + DAY,
              error: "backing session missing",
            });
          }
          for (const id of ["receipt-owned", "local-owned", "young"]) {
            expect(readHistory().find((row) => row.id === id)?.status).toBe("running");
          }
          expect(
            runOpenClawStateWriteTransaction(({ db }) =>
              db.prepare("SELECT status FROM task_runs WHERE task_id = 'retired-task'").get(),
            ),
          ).toEqual({ status: "running" });
          clearCronJobActive("local-owned", local);
          await finishCronRunReceiptAsync({
            handle: receipt,
            status: "interrupted",
            finishedAtMs: now + 5_000,
          });
          await maintainCronRunHistory(captureOpenClawStateWorkerContext(), () => {});
          expect(readHistory().find((row) => row.id === "receipt-owned")?.status).toBe("lost");
          expect(readHistory().find((row) => row.id === "local-owned")?.status).toBe("lost");
        } finally {
          await stopCronMaintenance();
          await gatewayScheduler.stop();
          resetCronActiveJobs();
          resetGatewayWorkAdmission();
          admission.mockRestore();
          total.mockRestore();
          free.mockRestore();
          available.mockRestore();
          limit.mockRestore();
          memoryPressure.mockRestore();
          wallClock.mockRestore();
          resetConfigRuntimeState();
        }
      },
    );
  },
);

it("does not reconcile or prune history when caller authority is retired before dispatch", async () => {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "cron-maintenance-retired-" },
    async () => {
      insertHistory("orphan");
      insertHistory("expired", "succeeded");
      const before = readHistory();
      await expect(
        maintainCronRunHistory(captureOpenClawStateWorkerContext(), () => {
          throw new Error("sweep retired");
        }),
      ).rejects.toThrow("sweep retired");
      expect(readHistory()).toEqual(before);
    },
  );
});

it("recovers the first durable duplicate only within its existing Cron partition", async () => {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "cron-maintenance-duplicates-" },
    async () => {
      const now = Date.now();
      const endedAt = now - 2 * DAY;
      runOpenClawStateWriteTransaction(({ db }) => {
        const insert = db.prepare(
          "INSERT INTO task_runs (task_id, runtime, source_id, run_id, owner_key, scope_kind, task, delivery_status, notify_policy, created_at, ended_at, last_event_at, status, error, terminal_summary, detail_json) VALUES (?, 'cron', ?, ?, '', 'system', 'legacy', 'not_applicable', 'silent', ?, ?, ?, ?, ?, ?, ?)",
        );
        const row = (
          id: string,
          job: string,
          createdAt: number,
          status: string,
          partition?: string,
          error?: string,
        ) => {
          const terminal = status === "succeeded";
          insert.run(
            id,
            job,
            `run:${job}`,
            createdAt,
            terminal ? endedAt : null,
            terminal ? endedAt : now - 60_000,
            status,
            error ?? null,
            terminal ? "durable outcome" : null,
            JSON.stringify({
              ...(partition === undefined ? {} : { storeKey: partition }),
              ...(terminal ? { kind: "cron-run", status: "ok" } : {}),
            }),
          );
        };
        row("same-terminal", "same", 1, "succeeded", "store-a");
        row("same-queued", "same", 2, "queued", "store-a");
        row("same-lost", "same", 3, "lost", "store-a", " Backing session missing ");
        row("other-error", "same", 4, "lost", "store-a", "unrelated failure");
        row("foreign-active", "same", 5, "running", "store-b");
        row("unscoped-active", "same", 6, "running");
        row("unscoped-terminal", "legacy", 1, "succeeded");
        row("unscoped-queued", "legacy", 2, "queued");
        row("first-active", "ordered", 1, "running", "store-a");
        row("later-terminal", "ordered", 2, "succeeded", "store-a");
        row("live-terminal", "live", 1, "succeeded", "store-a");
        row("live-active", "live", 2, "running", "store-a");
      });
      const marker = markCronJobActive("live");
      try {
        await maintainCronRunHistory(captureOpenClawStateWorkerContext(), () => {});
        const records = readHistory();
        for (const id of ["same-queued", "same-lost", "unscoped-queued"]) {
          expect(records.find((entry) => entry.id === id)).toMatchObject({
            status: "succeeded",
            endedAt,
            summary: "durable outcome",
            error: undefined,
            cleanupAfter: endedAt + 7 * DAY,
            lastEventAt: now - 60_000,
          });
        }
        for (const id of ["foreign-active", "unscoped-active", "first-active", "live-active"]) {
          expect(records.find((entry) => entry.id === id)?.status).toBe("running");
        }
        expect(records.find((entry) => entry.id === "other-error")).toMatchObject({
          status: "lost",
          error: "unrelated failure",
        });
        expect(records.find((entry) => entry.id === "unscoped-queued")?.detail).not.toHaveProperty(
          "storeKey",
        );
      } finally {
        clearCronJobActive("live", marker);
      }
    },
  );
});

it("rearms parked retention from a committed worker history write", async () => {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "cron-maintenance-receipt-" },
    async (state) => {
      resetGatewayWorkAdmission();
      const now = Date.now();
      const clock = createGatewaySchedulerClock(now);
      const scheduler = createTestGatewayScheduler(clock.clock);
      const lowMemory = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
      try {
        // Keep-warm retains its own deadlines across maintenance lifecycles.
        await state.writeConfig({ agents: { defaults: { promptCacheKeepWarm: false } } });
        await captureRuntimeConfigAsyncReader()();
        startCronMaintenance(scheduler, () => "/synthetic/cron/jobs.json");
        await clock.advanceBy(5_000);
        expect(scheduler.nextWakeAtMs).toBeNull();
        await recordCronRun({
          storeKey: "/synthetic/cron/jobs.json",
          jobId: "expired",
          runId: "expired-run",
          startedAt: now - 8 * DAY,
          endedAt: now - 8 * DAY,
          status: "succeeded",
          detail: {},
        });
        await expect.poll(() => scheduler.nextWakeAtMs).toBe(now + 65_000);
        expect(readHistory()).toHaveLength(1);
        await clock.advanceBy(60_000);
        await stopCronMaintenance();
        expect(readHistory()).toEqual([]);
      } finally {
        await stopCronMaintenance();
        await scheduler.stop();
        lowMemory.mockRestore();
        resetGatewayWorkAdmission();
      }
    },
  );
});
