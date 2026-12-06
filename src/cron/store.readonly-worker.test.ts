import fs from "node:fs/promises";
import { StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { collectLegacyCronStoreHealthFindings } from "../commands/doctor/cron/index.js";
import { getTrackedWorkerLifecycleSnapshot } from "../infra/worker-cpu.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { resolveCronJobsStorePath, saveCronQuarantinedJobs } from "./store.js";
import { withCronStore } from "./store.worker.test-support.js";
import { loadCronJobsStoreWithConfigJobsReadOnlyByKey } from "./store/read-only.js";
import type { CronStoreFile } from "./types.js";

it("leaves absent cron state absent without synchronous filesystem probes", () =>
  withCronStore("cron-readonly-absent", async (state) => {
    using observation = observeMainThreadFs();
    const loaded = await loadCronJobsStoreWithConfigJobsReadOnlyByKey("absent", state.env);
    expect(loaded.store.jobs).toEqual([]);
    expect(observation.calls()).toEqual({});
  }));

it.each([false, true])(
  "reports persisted quarantine through Doctor without caller-thread queries (cold=%s)",
  async (cold) => {
    await withCronStore("cron-quarantine-doctor", async (state) => {
      await saveCronQuarantinedJobs({
        storePath: resolveCronJobsStorePath(),
        entries: [{ sourceIndex: 0, reason: "missing-schedule", job: { id: "quarantined-job" } }],
        nowMs: 123,
      });
      if (cold) {
        await state.close();
      }
      const observation = observeSqliteReadSql(StatementSync.prototype);
      try {
        const findings = await collectLegacyCronStoreHealthFindings({ cfg: {} });
        expect(
          findings.find((finding) => finding.requirement === "quarantined-cron-rows"),
        ).toMatchObject({ message: expect.stringContaining("1 quarantined cron job row") });
        expect(observation.queries.some((sql) => sql.includes('"diagnostic_events"'))).toBe(false);
      } finally {
        observation.restore();
      }
    });
  },
);

it.each([false, true])(
  "loads cold readonly cron state off the host with artifact preservation=%s",
  async (preserveArtifacts) => {
    await withCronStore("cron-readonly-worker", async (state) => {
      const job = makeCronJob({
        name: "scheduled café 🦞",
        sessionTarget: "main",
        payload: { kind: "systemEvent", text: "persisted event" },
        state: { nextRunAtMs: 60_001 },
      });
      const store: CronStoreFile = { version: 1, jobs: [job] };
      await state.save(store);
      await state.close();
      const before = await state.bytes();
      const sql = observeMainThreadSql({ includeClose: true });
      try {
        const loaded = await state.read(preserveArtifacts);
        expect(loaded.store).toEqual(store);
        sql.expectIdle();
        expect(await state.bytes()).toEqual(before);
      } finally {
        sql.restore();
      }
    });
  },
);

it("keeps legacy reads immutable across reader reuse, idle expiry and canonical close", () =>
  withCronStore("cron-readonly-legacy", async (state) => {
    const empty = await state.read();
    expect(empty.store).toEqual({ version: 1, jobs: [] });
    await expect(fs.stat(state.databasePath)).rejects.toMatchObject({ code: "ENOENT" });
    await state.createDatabase("CREATE TABLE legacy_marker(value TEXT); PRAGMA user_version = 1;");
    const before = await state.bytes();
    // Doctor's inventory reads in place and shares the retained reader with keyed loads.
    const starts = () =>
      getTrackedWorkerLifecycleSnapshot()
        .workerLifecycle.filter(({ script }) => script.includes("read-only.worker"))
        .reduce((total, worker) => total + worker.started, 0);
    const initial = starts();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await state.read(true)).toEqual(empty);
      for (const [index, idle] of [0, 120_001, 300_001, undefined].entries()) {
        await (idle === undefined ? state.close() : vi.advanceTimersByTimeAsync(idle));
        for (let read = 0; read < 3; read++) {
          expect(await state.read()).toEqual(empty);
        }
        expect(starts() - initial).toBe(index + 1);
        expect(await state.bytes()).toEqual(before);
      }
    } finally {
      vi.useRealTimers();
    }
  }));

it("preserves native diagnostic errors without repairing an incompatible cron table", async () => {
  await withCronStore("cron-readonly-diagnostic", async (state) => {
    await state.createDatabase("CREATE TABLE cron_jobs(legacy_column TEXT)");
    const before = await state.bytes();
    await expect(state.read()).rejects.toMatchObject({
      code: "ERR_SQLITE_ERROR",
      message: expect.stringContaining("no such column"),
    });
    expect(await state.bytes()).toEqual(before);
  });
});
