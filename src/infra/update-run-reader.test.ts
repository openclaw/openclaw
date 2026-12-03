import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { withOpenClawStateDatabaseReadSnapshot } from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  observeMainThreadReads,
  observeMainThreadSql,
} from "../test-utils/main-thread-sql-spies.test-support.js";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
import { assertSqliteSchemaContains } from "./sqlite-schema-contract.test-support.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";
import { prepareUpdateRunAdmissionRead } from "./update-run-admission.read.js";
import {
  createUpdateRun,
  findActiveUpdateRun,
  finishUpdateRun,
  getUpdateRun,
  getUpdateRunAsync,
  getUpdateRunStatusAsync,
  listUpdateRuns,
  listUpdateRunsAsync,
  recordUpdateRunPhase,
  recordUpdateRunStep,
  recordUpdateRunVerification,
} from "./update-run-ledger.js";

const tempDirs = useStateDatabaseTempDirs();

function isolatedOptions() {
  return { env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-update-ledger-") } };
}

function snapshotDatabaseFiles(filename: string) {
  const metadata = (pathname: string) => {
    const stat = fs.lstatSync(pathname, { bigint: true });
    return {
      dev: stat.dev,
      ino: stat.ino,
      mode: stat.mode,
      uid: stat.uid,
      gid: stat.gid,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  };
  const directory = path.dirname(filename);
  return {
    directory: metadata(directory),
    entries: fs.readdirSync(directory).toSorted(),
    files: ["", "-wal", "-shm", "-journal"].map((suffix) => {
      const pathname = `${filename}${suffix}`;
      return fs.existsSync(pathname)
        ? {
            suffix,
            metadata: metadata(pathname),
            sha256: createHash("sha256").update(fs.readFileSync(pathname)).digest("hex"),
          }
        : { suffix, absent: true };
    }),
  };
}

describe("update run history reads", () => {
  it("pages pending acknowledgements past delivered, skipped and unacknowledged history", async () => {
    const options = isolatedOptions();
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const pending = Array.from({ length: 3 }, () =>
      createUpdateRun({ trigger: "cli" }, options),
    ).toSorted((left, right) => right.runId.localeCompare(left.runId));
    for (const run of pending) {
      recordUpdateRunStep(run.runId, { step: "notice:ack", status: "completed" }, options);
      if (run === pending[0]) {
        recordUpdateRunStep(run.runId, { step: "notice:activating", status: "skipped" }, options);
      }
      finishUpdateRun(run.runId, { status: "failed", reason: "interrupted" }, options);
    }
    expect(getUpdateRun(pending[0]!.runId, options)?.steps).toContainEqual(
      expect.objectContaining({ step: "notice:activating", status: "skipped" }),
    );
    for (const noticeDelivered of [true, false]) {
      const run = createUpdateRun({ trigger: "cli" }, options);
      recordUpdateRunStep(run.runId, { step: "notice:ack", status: "completed" }, options);
      recordUpdateRunVerification(run.runId, { noticeDelivered }, options);
      if (!noticeDelivered) {
        recordUpdateRunStep(run.runId, { step: "notice:finished", status: "skipped" }, options);
      }
      finishUpdateRun(run.runId, { status: "succeeded" }, options);
    }
    // Older writers did not distinguish final from intermediate non-delivery.
    for (const intermediate of [false, true]) {
      const legacy = createUpdateRun({ trigger: "cli" }, options);
      recordUpdateRunStep(legacy.runId, { step: "notice:ack", status: "completed" }, options);
      recordUpdateRunVerification(legacy.runId, { noticeDelivered: false }, options);
      if (intermediate) {
        recordUpdateRunStep(legacy.runId, { step: "notice:verifying", status: "skipped" }, options);
      }
      finishUpdateRun(legacy.runId, { status: "succeeded" }, options);
    }
    const unacknowledged = createUpdateRun({ trigger: "cli" }, options);
    finishUpdateRun(unacknowledged.runId, { status: "succeeded" }, options);
    const selection = { pendingNotice: true, completedStep: "notice:ack", limit: 2 };
    expect(listUpdateRuns(selection, options).map((run) => run.runId)).toEqual(
      pending.slice(0, 2).map((run) => run.runId),
    );
    expect(
      (
        await listUpdateRunsAsync(
          {
            ...selection,
            before: { createdAtMs: 1_000, runId: pending[1]!.runId },
          },
          options,
        )
      ).map((run) => run.runId),
    ).toEqual([pending[2]!.runId]);
    expect(listUpdateRuns(selection, options).map((run) => run.runId)).toEqual(
      pending.slice(0, 2).map((run) => run.runId),
    );
  });

  it("keeps reads non-creating and adds the table on first write without changing the older schema", async () => {
    const options = isolatedOptions();
    const runId = randomUUID();
    const filename = resolveOpenClawStateSqlitePath(options.env);
    expect(getUpdateRun(runId, options)).toBeUndefined();
    expect(listUpdateRuns({}, options)).toEqual([]);
    expect(findActiveUpdateRun(options)).toBeUndefined();
    expect(await getUpdateRunAsync(runId, options)).toBeUndefined();
    expect(await listUpdateRunsAsync({}, options)).toEqual([]);
    expect(await getUpdateRunStatusAsync(options)).toEqual({});
    expect(fs.existsSync(filename)).toBe(false);
    expect(fs.readdirSync(options.env.OPENCLAW_STATE_DIR)).toEqual([]);

    openOpenClawStateDatabase(options);
    closeOpenClawStateDatabaseForTest();
    const before = snapshotDatabaseFiles(filename);
    expect(getUpdateRun(runId, options)).toBeUndefined();
    expect(listUpdateRuns({}, options)).toEqual([]);
    expect(findActiveUpdateRun(options)).toBeUndefined();
    expect(await getUpdateRunAsync(runId, options)).toBeUndefined();
    expect(await listUpdateRunsAsync({}, options)).toEqual([]);
    expect(snapshotDatabaseFiles(filename)).toEqual(before);

    const initial = openOpenClawStateDatabase(options);
    const hasLedger = () =>
      initial.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'update_runs'").get();
    expect(hasLedger()).toBeUndefined();
    const version = initial.db.prepare("PRAGMA user_version").get();
    const metadata = initial.db.prepare("SELECT * FROM schema_meta").all();
    const previousSchema = initial.db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid",
      )
      .all()
      .map((row) => row.sql)
      .join(";\n");
    expect(listUpdateRuns({}, options)).toEqual([]);
    expect(hasLedger()).toBeUndefined();
    expect(() => recordUpdateRunPhase(runId, "staging", {}, options)).toThrow(
      "missing table update_runs",
    );
    expect(hasLedger()).toBeUndefined();

    const created = createUpdateRun({ runId, trigger: "cli" }, options);
    expect(created).toMatchObject({ runId, phase: "requested", status: "running" });
    const transactions = vi.spyOn(initial.db, "exec");
    const readCandidates = await prepareUpdateRunAdmissionRead({
      type: "updateRuns.reconciliationCandidates",
      input: { excludeRunId: runId },
    });
    expect(readCandidates(initial.db)).toEqual({
      type: "updateRuns.reconciliationCandidates",
      candidates: [],
    });
    expect(transactions).not.toHaveBeenCalled();
    closeOpenClawStateDatabaseForTest();
    const olderReader = new DatabaseSync(filename);
    try {
      assertSqliteSchemaContains(olderReader, filename, previousSchema);
      olderReader.prepare("UPDATE schema_meta SET updated_at = updated_at").run();
      expect(olderReader.prepare("PRAGMA user_version").get()).toEqual(version);
      expect(olderReader.prepare("SELECT * FROM schema_meta").all()).toEqual(metadata);
    } finally {
      olderReader.close();
    }
    expect(getUpdateRun(runId, options)).toEqual(created);
    expect(createUpdateRun({ runId, trigger: "api" }, options)).toEqual(created);
    expect(listUpdateRuns({}, options)).toEqual([created]);
  });

  it("probes one status outside the snapshot and reads current records inside it", async () => {
    const options = isolatedOptions();
    const { runId } = createUpdateRun({ trigger: "cli" }, options);
    const other = createUpdateRun({ trigger: "api" }, options);
    const { db } = openOpenClawStateDatabase(options);
    const selected = await prepareUpdateRunAdmissionRead({
      type: "updateRuns.reconciliationCandidates",
      input: { runIds: [other.runId, runId], excludeRunId: other.runId },
    });
    const all = await prepareUpdateRunAdmissionRead({
      type: "updateRuns.reconciliationCandidates",
      input: {},
    });
    const reads: [pinned: boolean, sql: string, bindings: readonly unknown[]][] = [];
    const observer = observeMainThreadReads((sql, bindings) => {
      if (sql.includes('from "update_runs"')) {
        reads.push([db.isTransaction, sql, bindings]);
      }
    });
    const exec = db.exec.bind(db);
    const begin = vi.spyOn(db, "exec").mockImplementationOnce((sql) => {
      expect(sql).toBe("BEGIN");
      db.prepare("UPDATE update_runs SET phase = 'staging' WHERE run_id = ?").run(runId);
      exec(sql);
    });
    try {
      expect(selected(db)).toMatchObject({ candidates: [{ record: { runId, phase: "staging" } }] });
      const running = 'from "update_runs" where "status" = ?';
      const targeted = `${running} and "run_id" in (?, ?) and "run_id" != ?`;
      const ids = ["running", other.runId, runId, other.runId];
      const fullRead = `select * ${running} order by "run_id"`;
      expect(reads.splice(0)).toEqual([
        [false, `select "status" ${targeted} order by "run_id" limit ?`, [...ids, 1]],
        [true, `select * ${targeted} order by "run_id"`, ids],
      ]);
      all(db);
      expect(reads.splice(0)).toEqual([
        [false, `select "status" ${running} limit ?`, ["running", 1]],
        [true, fullRead, ["running"]],
      ]);
      runSqliteReadSnapshotSync(db, () => all(db));
      expect(reads).toEqual([[true, fullRead, ["running"]]]);
      begin.mockImplementationOnce((sql) => {
        expect(sql).toBe("BEGIN");
        exec("DROP TABLE update_runs");
        exec(sql);
      });
      expect(all(db)).toMatchObject({ candidates: [] });
    } finally {
      begin.mockRestore();
      observer.restore();
    }
  });

  it.each([
    ...(["get", "list", "active", "get-async", "list-async", "status"] as const).map((reader) => ({
      reader,
      retainedWal: true,
    })),
    { reader: "get", retainedWal: false },
    { reader: "get-async", retainedWal: false },
  ])(
    "keeps cold $reader reads artifact-preserving with retained WAL=$retainedWal",
    async ({ reader, retainedWal }) => {
      const sourceOptions = isolatedOptions();
      const created = createUpdateRun({ trigger: "cli" }, sourceOptions);
      const sourcePath = resolveOpenClawStateSqlitePath(sourceOptions.env);
      let options = sourceOptions;
      let expected = created;
      if (retainedWal) {
        const { db } = openOpenClawStateDatabase(sourceOptions);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        expected = recordUpdateRunPhase(created.runId, "staging", {}, sourceOptions);
        options = isolatedOptions();
        const filename = resolveOpenClawStateSqlitePath(options.env);
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        // Capture committed WAL bytes while the only producer is idle, then close
        // it before observing the copy. Omitting WAL must not return stale history.
        fs.copyFileSync(sourcePath, filename);
        fs.copyFileSync(`${sourcePath}-wal`, `${filename}-wal`);
        const mainOnly = path.join(tempDirs.make("openclaw-update-main-only-"), "main.sqlite");
        fs.copyFileSync(sourcePath, mainOnly);
        const control = new DatabaseSync(mainOnly, { readOnly: true });
        try {
          expect(
            control.prepare("SELECT phase FROM update_runs WHERE run_id = ?").get(created.runId),
          ).toEqual({ phase: "requested" });
        } finally {
          control.close();
        }
      }
      closeOpenClawStateDatabaseForTest();
      const filename = resolveOpenClawStateSqlitePath(options.env);
      expect(fs.existsSync(`${filename}-shm`)).toBe(false);
      expect(fs.existsSync(`${filename}-wal`)).toBe(retainedWal);
      const before = snapshotDatabaseFiles(filename);
      const nativeCalls =
        reader.endsWith("-async") || reader === "status" ? observeMainThreadSql() : undefined;
      const result =
        reader === "get"
          ? getUpdateRun(created.runId, options)
          : reader === "list"
            ? listUpdateRuns({}, options)
            : reader === "get-async"
              ? await getUpdateRunAsync(created.runId, options)
              : reader === "list-async"
                ? await listUpdateRunsAsync({}, options)
                : reader === "status"
                  ? await withArtifactPreservingStateReads(() => getUpdateRunStatusAsync(options))
                  : findActiveUpdateRun(options);
      expect(result).toEqual(
        reader === "status"
          ? { activeRun: expected, lastRun: expected }
          : reader === "list" || reader === "list-async"
            ? [expected]
            : expected,
      );
      expect(nativeCalls?.count() ?? 0).toBe(0);
      vi.restoreAllMocks();
      expect(snapshotDatabaseFiles(filename)).toEqual(before);
    },
  );

  it("reads rows persisted with the retired inferenceProbe verification fact", () => {
    const options = isolatedOptions();
    const run = createUpdateRun({ trigger: "cli" }, options);
    recordUpdateRunVerification(run.runId, { serviceRunning: true }, options);
    // Rows written before verification stopped recording inference keep the key;
    // the non-strict record schema drops it instead of rejecting the run.
    openOpenClawStateDatabase(options)
      .db.prepare("UPDATE update_runs SET verification_json = ? WHERE run_id = ?")
      .run(JSON.stringify({ serviceRunning: true, inferenceProbe: "passed" }), run.runId);

    expect(getUpdateRun(run.runId, options)?.verification).toEqual({ serviceRunning: true });
  });

  it("keeps the idle cached writer usable after history reads", () => {
    const options = isolatedOptions();
    const created = createUpdateRun({ trigger: "cli" }, options);
    const { db } = openOpenClawStateDatabase(options);
    const filename = resolveOpenClawStateSqlitePath(options.env);
    const before = snapshotDatabaseFiles(filename);
    expect(getUpdateRun(created.runId, options)).toEqual(created);
    expect(listUpdateRuns({}, options)).toEqual([created]);
    expect(findActiveUpdateRun(options)).toEqual(created);
    expect(snapshotDatabaseFiles(filename)).toEqual(before);
    expect(db.isOpen).toBe(true);
    expect(recordUpdateRunPhase(created.runId, "staging", {}, options).phase).toBe("staging");
  });

  it("keeps asynchronous history reads on the inherited snapshot", async () => {
    const options = isolatedOptions();
    const created = createUpdateRun({ trigger: "cli" }, options);
    await withOpenClawStateDatabaseReadSnapshot(async () => {
      recordUpdateRunPhase(created.runId, "staging", {}, options);
      expect(await getUpdateRunAsync(created.runId, options)).toEqual(created);
      expect(await listUpdateRunsAsync({}, options)).toEqual([created]);
      expect(await getUpdateRunStatusAsync(options)).toEqual({
        activeRun: created,
        lastRun: created,
      });
    }, options);
    expect((await getUpdateRunAsync(created.runId, options))?.phase).toBe("staging");
  });

  it("keeps committed native reads separate and refuses asynchronous borrowing during a transaction", async () => {
    const options = isolatedOptions();
    const created = createUpdateRun({ trigger: "cli" }, options);
    const { db } = openOpenClawStateDatabase(options);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE update_runs SET phase = 'staging' WHERE run_id = ?").run(created.runId);
      expect(getUpdateRun(created.runId, options)).toEqual(created);
      expect(listUpdateRuns({}, options)).toEqual([created]);
      expect(findActiveUpdateRun(options)).toEqual(created);
      expect(await getUpdateRunStatusAsync(options)).toEqual({
        activeRun: created,
        lastRun: created,
      });
      for (const read of [
        () => getUpdateRunAsync(created.runId, options),
        () => listUpdateRunsAsync({}, options),
        () => withArtifactPreservingStateReads(() => getUpdateRunStatusAsync(options)),
      ]) {
        await expect(read()).rejects.toThrow(
          "Asynchronous shared-state reads cannot run inside a native transaction",
        );
      }
      expect(db.isTransaction).toBe(true);
      expect(
        db.prepare("SELECT phase FROM update_runs WHERE run_id = ?").get(created.runId),
      ).toEqual({
        phase: "staging",
      });
      db.exec("COMMIT");
    } finally {
      if (db.isTransaction) {
        db.exec("ROLLBACK");
      }
    }
    expect(getUpdateRun(created.runId, options)?.phase).toBe("staging");
    expect(await getUpdateRunStatusAsync(options)).toMatchObject({
      activeRun: { runId: created.runId, phase: "staging" },
      lastRun: { runId: created.runId, phase: "staging" },
    });
  });

  it("lists newest runs deterministically and excludes terminal runs from active discovery", async () => {
    const options = isolatedOptions();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const oldest = createUpdateRun({ trigger: "cli" }, options);
    clock.mockReturnValue(2_000);
    const tied = [
      createUpdateRun({ trigger: "api" }, options),
      createUpdateRun({ trigger: "campaign" }, options),
    ].toSorted((left, right) => right.runId.localeCompare(left.runId));
    expect(listUpdateRuns({ limit: 2 }, options).map((run) => run.runId)).toEqual(
      tied.map((run) => run.runId),
    );
    expect((await listUpdateRunsAsync({ limit: 2 }, options)).map((run) => run.runId)).toEqual(
      tied.map((run) => run.runId),
    );
    const selection = { active: true, limit: 1, excludeRunIds: tied.map((run) => run.runId) };
    expect(listUpdateRuns(selection, options)).toEqual([oldest]);
    expect(await listUpdateRunsAsync(selection, options)).toEqual([oldest]);
    expect(findActiveUpdateRun(options)).toEqual(tied[0]);
    for (const run of tied) {
      finishUpdateRun(run.runId, { status: "skipped", reason: "dry-run" }, options);
    }
    expect(listUpdateRuns({ active: true }, options)).toEqual([oldest]);
    expect(await listUpdateRunsAsync({ active: true }, options)).toEqual([oldest]);
    expect(
      (
        await listUpdateRunsAsync(
          { reason: "dry-run", limit: 1, includeRunId: oldest.runId },
          options,
        )
      ).map((run) => run.runId),
    ).toEqual([tied[0]?.runId, oldest.runId]);
    finishUpdateRun(oldest.runId, { status: "succeeded" }, options);
    expect(findActiveUpdateRun(options)).toBeUndefined();
    expect(listUpdateRuns({}, options)).toHaveLength(3);
  });
});
