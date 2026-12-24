import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCronRegressionState,
  createDueIsolatedJob,
  noopLogger,
  setupCronRegressionFixtures,
} from "../../../test/helpers/cron/service-regression-fixtures.js";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import * as definitionHash from "../definition-hash.js";
import { readCronRunHistoryPageForTests } from "../run-history.test-support.js";
import { CronService } from "../service.js";
import {
  loadCronJobsStoreWithConfigJobs,
  loadCronStore,
  noteCronJobsStoreCommit,
  saveCronStore,
} from "../store.js";
import { cronStoreKey } from "../store/key.js";
import { readCronRunReceiptCurrentFactsInDatabase } from "../store/run-receipt-read.js";
import {
  claimCronRunReceiptInDatabaseForTest,
  finishCronRunReceiptAsync,
  prepareCronRunReceiptClaim,
} from "../store/run-receipt-store.test-support.js";
import { mutateCronRuntimeRowsInDatabase } from "../store/runtime-rows.kernel.js";
import type { CronStoredJob } from "../types.js";
import { remove, update } from "./ops-mutations.js";
import {
  applyCronRuntimeRowsToState,
  publishDurableNextRunChanges,
} from "./runtime-publication.js";
import { ensureLoaded } from "./store.js";

const runtimeStoreFixtures = setupCronRegressionFixtures({ prefix: "cron-runtime-store-" });

function trackCronRowReads() {
  return trackSqliteStatementExecutions(
    requireNativeSqliteDatabase(openOpenClawStateDatabase().db),
    ["jobs", "authorities"] as const,
    (sql) => {
      if (sql.includes('from "cron_jobs"')) {
        return "jobs";
      }
      return sql.includes('from "cron_job_runtime_authorities"') ? "authorities" : null;
    },
  );
}

describe("cron runtime row publication", () => {
  afterEach(() => vi.useRealTimers());

  it("reloads unchanged definitions without main-thread hashing and publishes edits and removals once", async () => {
    const { storePath } = runtimeStoreFixtures.makeStorePath();
    const now = Date.now();
    const jobs = Array.from({ length: 200 }, (_, index) =>
      createDueIsolatedJob({ id: `definition-${index}`, nowMs: now, nextRunAtMs: now + 60_000 }),
    );
    await saveCronStore(storePath, { version: 1, jobs });
    const onDefinitionChange = vi.fn();
    const state = createCronRegressionState({
      storePath,
      runIsolatedAgentJob: vi.fn(),
      onDefinitionChange,
    });
    await ensureLoaded(state);
    const revision = vi.spyOn(definitionHash, "hashCronJobDefinition");
    await ensureLoaded(state, { forceReload: true });
    expect(onDefinitionChange).not.toHaveBeenCalled();
    expect(revision.mock.calls.length).toBe(0);

    const changed = { ...jobs[0]!, name: "edited definition" };
    await saveCronStore(storePath, { version: 1, jobs: [changed, ...jobs.slice(2)] });
    await ensureLoaded(state, { forceReload: true });
    await ensureLoaded(state, { forceReload: true });

    const current = state.store!.jobs[0]!;
    const publishedJobs = state.store!.jobs;
    const publishedRevisions = state.jobConfigRevisions;
    applyCronRuntimeRowsToState(state, []);
    expect(state.store!.jobs).toBe(publishedJobs);
    expect(state.jobConfigRevisions).toBe(publishedRevisions);
    const untouched = state.store!.jobs[1]!;
    const untouchedId = untouched.id;
    const readUntouchedId = vi.fn(() => untouchedId);
    Object.defineProperty(untouched, "id", { get: readUntouchedId, configurable: true });
    applyCronRuntimeRowsToState(state, [{ ...current, state: { lastRunAtMs: now } }], [], {
      publish: false,
    });
    expect(readUntouchedId).toHaveBeenCalledTimes(1);
    Object.defineProperty(untouched, "id", { value: untouchedId, configurable: true });
    expect(onDefinitionChange).toHaveBeenCalledTimes(2);
    applyCronRuntimeRowsToState(state, [{ ...current, enabled: false }]);
    await ensureLoaded(state, { forceReload: true });
    await update(state, current.id, { name: "CRUD edit" });
    await remove(state, current.id);
    expect(onDefinitionChange.mock.calls).toMatchObject([
      [{ id: current.id }, { name: "edited definition", enabled: true }],
      [{ id: "definition-1" }, undefined],
      [{ id: current.id }, { name: "edited definition", enabled: false }],
      [{ id: current.id }, { name: "edited definition", enabled: true }],
      [{ id: current.id }, { name: "CRUD edit", enabled: true }],
      [{ id: current.id }, undefined],
    ]);
  });

  it("publishes committed wake transitions once while tracking topology and suppressed slots", () => {
    const now = Date.now();
    const job = createDueIsolatedJob({ id: "published-wake", nowMs: now, nextRunAtMs: now });
    const onEvent = vi.fn();
    const state = createCronRegressionState({
      storePath: "/tmp/cron-published-wake.json",
      runIsolatedAgentJob: vi.fn(),
      onEvent,
    });
    onEvent.mockImplementation(() => publishDurableNextRunChanges({ state, storeJobs: [job] }));
    publishDurableNextRunChanges({ state, storeJobs: [job] });
    expect(onEvent).not.toHaveBeenCalled();
    expect(state.durableNextRunAtMsByJobId.get(job.id)).toBe(now);

    job.state.nextRunAtMs = now + 60_000;
    publishDurableNextRunChanges({ state, storeJobs: [job], suppressScheduledJobId: job.id });
    expect(onEvent).not.toHaveBeenCalled();
    expect(state.durableNextRunAtMsByJobId.get(job.id)).toBe(now + 60_000);

    job.state.nextRunAtMs = now + 120_000;
    publishDurableNextRunChanges({ state, storeJobs: [job] });
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ action: "scheduled", jobId: job.id, nextRunAtMs: now + 120_000 }),
    );
    publishDurableNextRunChanges({ state, storeJobs: [job] });
    expect(onEvent).toHaveBeenCalledOnce();

    job.state.nextRunAtMs = undefined;
    publishDurableNextRunChanges({ state, storeJobs: [job] });
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "scheduled", jobId: job.id, nextRunAtMs: undefined }),
    );
    expect(state.durableNextRunAtMsByJobId.has(job.id)).toBe(true);

    publishDurableNextRunChanges({ state, storeJobs: [] });
    expect(state.durableNextRunAtMsByJobId.size).toBe(0);
    job.state.nextRunAtMs = now + 180_000;
    publishDurableNextRunChanges({ state, storeJobs: [job] });
    expect(state.durableNextRunAtMsByJobId.get(job.id)).toBe(now + 180_000);
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it("materializes only selected jobs and authority while preserving ordered, exact targets", async () => {
    const { storePath } = runtimeStoreFixtures.makeStorePath();
    const now = Date.now();
    const jobs: CronStoredJob[] = Array.from({ length: 128 }, (_, index) => ({
      ...createDueIsolatedJob({ id: `row-${index}`, nowMs: now, nextRunAtMs: now }),
      description: "d".repeat(512),
      runtimeAuthority: {
        version: 1,
        runtimeId: "synthetic",
        namespace: "synthetic.apps",
        payload: { synthetic: true },
      },
    }));
    jobs.push({ ...jobs[0]!, id: "replacement-\ufffd" });
    await saveCronStore(storePath, { version: 1, jobs });
    const database = openOpenClawStateDatabase().db;
    const storeKey = cronStoreKey(storePath);
    database
      .prepare(
        "UPDATE cron_jobs SET state_json = 'invalid' WHERE store_key = ? AND job_id IN (?, ?)",
      )
      .run(storeKey, "row-0", "row-4");
    database
      .prepare(
        "UPDATE cron_job_runtime_authorities SET authority_json = '{}' WHERE store_key = ? AND job_id IN (?, ?)",
      )
      .run(storeKey, "row-1", "row-8");
    database
      .prepare(
        "UPDATE cron_jobs SET agent_id = 'research', job_json = json_set(job_json, '$.authoredNote', 'preserve me') WHERE store_key = ? AND job_id IN (?, ?)",
      )
      .run(storeKey, "row-2", "row-9");
    database
      .prepare(
        "UPDATE cron_jobs SET job_json = json_remove(job_json, '$.enabled') WHERE store_key = ? AND job_id = ?",
      )
      .run(storeKey, "row-9");
    const before = database
      .prepare("SELECT * FROM cron_jobs WHERE store_key = ? ORDER BY sort_order")
      .all(storeKey);
    const materializedIds = ["row-2", "row-4", "row-8", "row-9", "replacement-\ufffd"];
    const materializedRows = before.filter(
      (row) => typeof row.job_id === "string" && materializedIds.includes(row.job_id),
    );
    expect(materializedRows.map((row) => row.job_id)).toEqual(materializedIds);
    let payloadBytes = 0;
    for (const row of materializedRows) {
      if (typeof row.job_json !== "string" || typeof row.state_json !== "string") {
        throw new Error("Expected persisted cron JSON TEXT in the fixture.");
      }
      payloadBytes += Buffer.byteLength(row.job_json) + Buffer.byteLength(row.state_json);
    }
    const textBudget = payloadBytes + 256 * materializedRows.length;
    const targets = [
      "row-9",
      "row-4",
      "row-2",
      "row-8",
      "row-9",
      "replacement-\ud800",
      ...Array.from({ length: 33_000 }, (_, index) => `missing-${index}`),
    ];
    const reads = trackCronRowReads();
    let committed: string[];
    try {
      const result = runOpenClawStateWriteTransaction(({ db }) =>
        mutateCronRuntimeRowsInDatabase({
          database: db,
          storeKey,
          jobIds: new Set(targets),
          mutate: ({ jobs: current }) => {
            expect(current.get("row-8")?.runtimeAuthorityRecoveryRequired).toBe(true);
            expect(current.get("row-2")?.runtimeAuthority).toEqual(jobs[2]!.runtimeAuthority);
            for (const job of current.values()) {
              job.state.lastError = "selected-row-marker";
              if (job.id === "row-9") {
                job.enabled = false;
              }
            }
            return { value: [...current.keys()], upsertJobIds: current.keys() };
          },
        }),
      );
      committed = result.value;
      if (result.changed) {
        noteCronJobsStoreCommit(storeKey);
      }
      expect(committed).toEqual(["row-2", "row-8", "row-9"]);
      expect(reads.rowCounts.jobs).toBeLessThanOrEqual(5);
      expect(reads.rowCounts.authorities).toBeLessThanOrEqual(4);
      expect(reads.textBytes.jobs).toBeLessThanOrEqual(textBudget);
    } finally {
      reads.restore();
    }
    const after = database
      .prepare("SELECT * FROM cron_jobs WHERE store_key = ? ORDER BY sort_order")
      .all(storeKey);
    const grantDefinitionProjection = (row: Record<string, unknown>) => ({
      revision: row.grant_definition_revision,
      generation: row.grant_definition_generation,
      updatedAt: row.grant_definition_updated_at,
    });
    expect(after.map(grantDefinitionProjection)).toEqual(before.map(grantDefinitionProjection));
    for (const jobId of ["row-2", "row-9"]) {
      const beforeRow = expectDefined(
        before.find((row) => row.job_id === jobId),
        "before row",
      );
      const afterRow = expectDefined(
        after.find((row) => row.job_id === jobId),
        "after row",
      );
      expect(afterRow.agent_id).toBe("research");
      if (typeof beforeRow.job_json !== "string" || typeof afterRow.job_json !== "string") {
        throw new Error("Expected persisted cron definitions.");
      }
      expect(afterRow.job_json).toBe(
        jobId === "row-9"
          ? JSON.stringify({ ...JSON.parse(beforeRow.job_json), enabled: false })
          : beforeRow.job_json,
      );
      expect(afterRow.enabled).toBe(jobId === "row-9" ? 0 : 1);
    }
    expect(after.filter((row) => !committed.includes(row.job_id as string))).toEqual(
      before.filter((row) => !committed.includes(row.job_id as string)),
    );
    expect(
      database
        .prepare(
          "SELECT job_id, recovery_required FROM cron_job_runtime_authorities WHERE store_key = ? AND job_id IN (?, ?) ORDER BY job_id",
        )
        .all(storeKey, "row-1", "row-8"),
    ).toEqual([
      { job_id: "row-1", recovery_required: 0 },
      { job_id: "row-8", recovery_required: 1 },
    ]);
    const loaded = await loadCronJobsStoreWithConfigJobs(storePath);
    expect(loaded.invalidConfigRows.map((row) => row.sourceIndex)).toEqual([0, 4]);
    expect(
      loaded.store.jobs
        .filter((job) => job.state.lastError === "selected-row-marker")
        .map((job) => job.id),
    ).toEqual(committed);

    const emptyReads = trackCronRowReads();
    try {
      expect(
        runOpenClawStateWriteTransaction(({ db }) =>
          mutateCronRuntimeRowsInDatabase({
            database: db,
            storeKey,
            jobIds: new Set(),
            mutate: ({ jobs: current }) => ({ value: current.size }),
          }),
        ).value,
      ).toBe(0);
      expect(emptyReads.rowCounts).toEqual({ jobs: 0, authorities: 0 });
    } finally {
      emptyReads.restore();
    }
  });

  it("bounds receipt reads to the exact job and omits a malformed target", async () => {
    const { storePath } = runtimeStoreFixtures.makeStorePath();
    const now = Date.now();
    const jobs = Array.from({ length: 128 }, (_, index) =>
      createDueIsolatedJob({ id: `receipt-row-${index}`, nowMs: now, nextRunAtMs: now }),
    );
    await saveCronStore(storePath, { version: 1, jobs });
    const job = jobs[64]!;
    const prepared = prepareCronRunReceiptClaim({
      storePath,
      job,
      agentId: "main",
      startedAtMs: now,
    });
    const reads = trackCronRowReads();
    const handle = runOpenClawStateWriteTransaction(({ db }) =>
      claimCronRunReceiptInDatabaseForTest({
        database: db,
        prepared,
      }),
    );
    try {
      const readFacts = () =>
        readCronRunReceiptCurrentFactsInDatabase(openOpenClawStateDatabase().db, {
          type: "cron.currentReceipt",
          handle,
          includeJob: true,
          includeAvailability: true,
        });
      expect(readFacts().receipt?.receiptId).toBe(handle.receiptId);
      expect(reads.rowCounts.jobs).toBeLessThanOrEqual(2);
      openOpenClawStateDatabase()
        .db.prepare("UPDATE cron_jobs SET job_json = '{}' WHERE store_key = ? AND job_id = ?")
        .run(handle.storeKey, job.id);
      expect(readFacts().job).toBeUndefined();
      expect(reads.rowCounts.jobs).toBeLessThanOrEqual(3);
    } finally {
      reads.restore();
      await finishCronRunReceiptAsync({ handle, status: "superseded", finishedAtMs: now + 1 });
    }
  });

  it("hands persisted authority to the runner and records its revocation failure", async () => {
    const store = runtimeStoreFixtures.makeStorePath();
    const dueAt = Date.parse("2026-02-06T10:05:03.000Z");
    const job: CronStoredJob = createDueIsolatedJob({
      id: "manual-run-runtime-authority",
      nowMs: dueAt,
      nextRunAtMs: dueAt,
    });
    job.schedule = { kind: "every", everyMs: 60_000, anchorMs: dueAt };
    const runtimeAuthority = {
      version: 1 as const,
      runtimeId: "codex",
      namespace: "codex.apps",
      payload: { auth: { managedRequirementsFingerprint: "f".repeat(64) } },
    };
    job.runtimeAuthority = runtimeAuthority;
    await saveCronStore(store.storePath, { version: 1, jobs: [job] });

    const error = "Scheduled runtime authority was revoked. Reauthorize this automation.";
    const runIsolatedAgentJob = vi.fn().mockRejectedValue(new AgentHarnessPreflightError(error));
    const onEvent = vi.fn();
    const cron = new CronService({
      scheduler: createTestGatewayScheduler(),
      cronEnabled: true,
      storePath: store.storePath,
      log: noopLogger,
      nowMs: () => dueAt,
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob,
      onEvent,
    });

    try {
      await expect(cron.run(job.id, "force")).resolves.toEqual({ ok: true, ran: true });
      expect(runIsolatedAgentJob).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          job: expect.objectContaining({ id: job.id, runtimeAuthority }),
        }),
      );
      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: "finished", jobId: job.id, status: "error", error }),
      );
      expect(
        readCronRunHistoryPageForTests({
          storeKey: cronStoreKey(store.storePath),
          jobId: job.id,
          limit: 1,
        }).entries,
      ).toMatchObject([{ jobId: job.id, status: "error", error }]);
      expect((await loadCronStore(store.storePath)).jobs).toMatchObject([
        {
          id: job.id,
          enabled: true,
          runtimeAuthority,
          state: { lastRunStatus: "error", lastError: error },
        },
      ]);
    } finally {
      cron.stop();
    }
  });

  it("publishes a sibling-imported row and its durable deadline", () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-08-13T18:00:00.000Z");
    vi.setSystemTime(now);
    const resident = createDueIsolatedJob({
      id: "resident-job",
      nowMs: now,
      nextRunAtMs: now + 120_000,
    });
    resident.enabled = false;
    const imported = createDueIsolatedJob({
      id: "sibling-imported-job",
      nowMs: now,
      nextRunAtMs: now + 60_000,
    });
    const onDefinitionChange = vi.fn();
    const state = createCronRegressionState({
      onDefinitionChange,
      storePath: "/tmp/runtime-store-import.json",
      nowMs: () => now,
      runIsolatedAgentJob: vi.fn(),
    });
    state.store = { version: 1, jobs: [resident] };

    applyCronRuntimeRowsToState(state, [imported]);

    expect(state.store.jobs.map((job) => job.id)).toEqual([resident.id, imported.id]);
    expect(state.durableNextRunAtMsByJobId.get(imported.id)).toBe(now + 60_000);
    expect(onDefinitionChange).toHaveBeenCalledExactlyOnceWith(undefined, imported);
    applyCronRuntimeRowsToState(state, [], [imported.id]);
    expect(state.store.jobs).toEqual([resident]);
    expect(onDefinitionChange).toHaveBeenCalledTimes(2);
    expect(onDefinitionChange).toHaveBeenLastCalledWith(imported, undefined);
  });

  it("invalidates the inventory when a review lands, not on ordinary runtime updates", () => {
    const now = Date.parse("2026-08-13T18:00:00.000Z");
    const job = createDueIsolatedJob({ id: "reviewed-job", nowMs: now, nextRunAtMs: now });
    const onDefinitionChange = vi.fn();
    const state = createCronRegressionState({
      onDefinitionChange,
      storePath: "/tmp/runtime-store-review.json",
      nowMs: () => now,
      runIsolatedAgentJob: vi.fn(),
    });
    state.store = { version: 1, jobs: [job] };
    applyCronRuntimeRowsToState(state, [{ ...job }]);
    onDefinitionChange.mockClear();
    const review = {
      reviewedAtMs: now,
      configRevision: "reviewed",
      offer: { kind: "prompt" as const, message: "Check once.", reason: "Fewer reads." },
    };
    applyCronRuntimeRowsToState(state, [{ ...job, state: { ...job.state, review } }]);
    expect(onDefinitionChange).toHaveBeenCalledExactlyOnceWith(undefined, undefined);
    applyCronRuntimeRowsToState(state, [
      { ...job, state: { ...job.state, review: { ...review }, lastRunAtMs: now + 1 } },
    ]);
    expect(onDefinitionChange).toHaveBeenCalledTimes(1);
  });
});
