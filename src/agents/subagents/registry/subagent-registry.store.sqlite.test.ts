import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, constants, type SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../../infra/kysely-sync.js";
import { planOpenClawStateDatabaseDoctorRepair } from "../../../state/openclaw-state-db-doctor-repair-plan.js";
import type { DB as OpenClawStateKyselyDatabase } from "../../../state/openclaw-state-db.generated.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
  repairOpenClawStateDatabaseSchema,
  runOpenClawStateWriteTransaction,
} from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { requireNativeSqliteDatabase } from "../../../test-utils/native-sqlite.js";
import {
  observeQueries,
  explainQueryPlan,
} from "../../../test-utils/sqlite-query-plan.test-support.js";
import {
  hasOutstandingSubagentCompletion,
  isSubagentResultSettled,
} from "./subagent-delivery-state.js";
import {
  createSubagentStoreRunFixture as createRun,
  editStoredSubagentRun,
  loadSubagentRegistryFromSqlite,
  saveSubagentRegistryChangesToSqlite,
  saveSubagentRegistryToSqlite,
} from "./subagent-registry-state.fixture.test-support.js";
import { bindSubagentRunRecord } from "./subagent-registry.store.codec.js";
import { writeSubagentRunValuesInDatabase } from "./subagent-registry.store.kernel.js";
import { readAllSubagentRunsInWorker } from "./subagent-registry.store.read.js";
import {
  isReleasedSubagentRunRecord,
  releasedSubagentPayloadFilter,
} from "./subagent-registry.store.released-reader.test-support.js";
import {
  readSubagentRun,
  loadSubagentMaintenanceRunsInDatabase,
  loadSubagentRunsForChildSessionFromSqlite,
  loadSubagentSessionListRunsFromSqlite,
  loadSubagentRunsForSessionsInDatabase,
} from "./subagent-registry.store.sqlite.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { resolveSubagentDisplayStatus } from "./subagent-session-metrics.js";

type SubagentRegistryDatabase = Pick<OpenClawStateKyselyDatabase, "subagent_runs">;

function saveRuns(...runs: SubagentRunRecord[]) {
  saveSubagentRegistryToSqlite(new Map(runs.map((run) => [run.runId, run])));
}

function observeRunReads<T>(read: () => T) {
  const observed: Array<{ sql: string; params: SQLInputValue[] }> = [];
  using _ = observeQueries(/from\s+"?subagent_runs"?/i, (sql, params) => {
    observed.push({ sql, params });
  });
  return { result: read(), observed };
}

function readCompact(keys?: string[]) {
  return loadSubagentSessionListRunsFromSqlite(keys, openOpenClawStateDatabase());
}

function readPayload(runId: string) {
  return openOpenClawStateDatabase()
    .db.prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
    .get(runId);
}

function writePayload(runId: string, payload: string) {
  openOpenClawStateDatabase()
    .db.prepare("UPDATE subagent_runs SET payload_json = ? WHERE run_id = ?")
    .run(payload, runId);
}

function reopen() {
  closeOpenClawStateDatabaseForTest();
  return openOpenClawStateDatabase();
}

describe("subagent registry sqlite store", () => {
  let tempStateDir: string | null = null;

  beforeEach(async () => {
    tempStateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-subagent-sqlite-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", tempStateDir);
  });

  afterEach(async () => {
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
    if (tempStateDir) {
      await fs.rm(tempStateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      tempStateDir = null;
    }
  });

  it("drops settled payloads during resident reads and keeps pending delivery and full reads intact", async () => {
    const settled = createRun({
      task: "kept task ".repeat(64),
      cleanupCompletedAt: 290,
      delivery: { status: "delivered" },
    });
    const pending = createRun({
      runId: "pending",
      childSessionKey: "agent:main:subagent:pending",
      createdAt: 200,
      delivery: { status: "pending" },
    });
    saveRuns(pending, settled);
    const context = captureOpenClawStateWorkerContext();
    const resident = await readAllSubagentRunsInWorker(context, "resident");
    expect([...resident.keys()]).toEqual([settled.runId, pending.runId]);
    expect(resident.get(settled.runId)?.task).toBe(settled.task.slice(0, 160));
    expect(resident.get(settled.runId)?.completion?.resultText).toBeUndefined();
    expect(resident.get(pending.runId)).toMatchObject(pending);
    const full = await readAllSubagentRunsInWorker(context);
    expect(full.get(settled.runId)).toMatchObject(settled);
    expect(full.get(pending.runId)).toMatchObject(pending);
  });

  it("commits terminal removal facts with deletion and rolls both back on failure", () => {
    const runs = (
      [
        { status: "delivered", deliveredAt: 300 },
        { status: "not_required", discardedAt: 300 },
        { status: "pending" },
      ] as const
    ).map((delivery) =>
      createRun({ runId: `removal-${delivery.status}`, requesterAgentId: "main", delivery }),
    );
    const extras = Array.from({ length: 32 }, (_, i) => createRun({ runId: `extra-${i}` }));
    saveRuns(...runs, ...extras);
    const ids = [...runs, ...extras].map((run) => run.runId);
    const readFacts = () =>
      openOpenClawStateDatabase()
        .db.prepare(
          "SELECT run_id, payload_json FROM session_state_events WHERE kind = 'child_delivery_removed' ORDER BY run_id",
        )
        .all();
    expect(() =>
      runOpenClawStateWriteTransaction((database) => {
        writeSubagentRunValuesInDatabase(database, [], ids);
        throw new Error("rollback removal");
      }),
    ).toThrow("rollback removal");
    expect(readFacts()).toEqual([]);
    expect(loadSubagentRegistryFromSqlite().size).toBe(35);
    runOpenClawStateWriteTransaction((database) =>
      writeSubagentRunValuesInDatabase(database, [], ids),
    );
    reopen();
    expect(loadSubagentRegistryFromSqlite().size).toBe(0);
    expect(readFacts()).toHaveLength(35);
    expect(
      readFacts()
        .filter((row) => String(row.run_id).startsWith("removal-"))
        .map((row) => Object.assign({ runId: row.run_id }, JSON.parse(String(row.payload_json)))),
    ).toEqual(
      [
        { runId: "removal-delivered", outcome: "delivered", deliveredAt: 300 },
        { runId: "removal-not_required", outcome: "discarded", previousStatus: "not_required" },
        { runId: "removal-pending", outcome: "discarded", previousStatus: "pending" },
      ].map((fact) => expect.objectContaining(fact)),
    );
  });

  it("reads unbound old-schema rows and rolls back first-use parent-store columns with registration", async () => {
    const legacy = createRun();
    saveRuns(legacy);
    const original = openOpenClawStateDatabase();
    closeOpenClawStateDatabaseForTest();
    await fs.rename(original.path, `${original.path}.template`);
    await fs.copyFile(`${original.path}.template`, original.path, fs.constants.COPYFILE_EXCL);
    const old = new DatabaseSync(original.path);
    try {
      for (const column of ["requester_store_path", "controller_store_path"]) {
        if (
          old
            .prepare("PRAGMA table_info(subagent_runs)")
            .all()
            .some((row) => row.name === column)
        ) {
          old.exec(`ALTER TABLE subagent_runs DROP COLUMN ${column}`);
        }
      }
    } finally {
      old.close();
    }
    const legacyPath = `${original.path}.legacy`;
    await fs.copyFile(original.path, legacyPath);
    await fs.rename(legacyPath, original.path);
    const current = openOpenClawStateDatabase();
    const version = current.db.prepare("PRAGMA user_version").get();
    const schema = current.db.prepare("PRAGMA schema_version").get();
    expect(loadSubagentRegistryFromSqlite().get(legacy.runId)?.requesterStorePath).toBeUndefined();
    expect(readCompact().get(legacy.runId)?.requesterStorePath).toBeUndefined();
    expect(current.db.prepare("PRAGMA schema_version").get()).toEqual(schema);

    const bound = createRun({
      runId: "bound-registration",
      requesterStorePath: path.join(tempStateDir!, "requester.sqlite"),
      controllerStorePath: path.join(tempStateDir!, "controller.sqlite"),
    });
    expect(() =>
      runOpenClawStateWriteTransaction((database) => {
        writeSubagentRunValuesInDatabase(database, [bindSubagentRunRecord(bound)], []);
        throw new Error("registration rolled back");
      }),
    ).toThrow("registration rolled back");
    expect(current.db.prepare("PRAGMA schema_version").get()).toEqual(schema);
    expect(loadSubagentRegistryFromSqlite().has(bound.runId)).toBe(false);

    saveSubagentRegistryChangesToSqlite(new Map([[bound.runId, bound]]), [bound.runId]);
    const stores = {
      requesterStorePath: bound.requesterStorePath,
      controllerStorePath: bound.controllerStorePath,
    };
    expect(loadSubagentRegistryFromSqlite().get(bound.runId)).toMatchObject(stores);
    expect(readCompact().get(bound.runId)).toMatchObject(stores);
    expect(loadSubagentRegistryFromSqlite().get(legacy.runId)?.requesterStorePath).toBeUndefined();
    const columns = current.db.prepare("PRAGMA table_info(subagent_runs)").all();
    for (const name of ["requester_store_path", "controller_store_path"]) {
      expect(columns.find((column) => column.name === name)).toMatchObject({
        type: "TEXT",
        notnull: 0,
        dflt_value: null,
        pk: 0,
      });
    }
    expect(current.db.prepare("PRAGMA user_version").get()).toEqual(version);
    const olderReader = new DatabaseSync(current.path, { readOnly: true });
    try {
      const row = olderReader
        .prepare(
          "SELECT run_id, child_session_key, controller_session_key, requester_session_key, created_at, payload_json FROM subagent_runs WHERE run_id = ?",
        )
        .get(bound.runId);
      expect(row?.run_id).toBe(bound.runId);
      expect(isReleasedSubagentRunRecord(JSON.parse(String(row?.payload_json)))).toBe(true);
      expect(olderReader.prepare("PRAGMA user_version").get()).toEqual(version);
    } finally {
      olderReader.close();
    }
  });

  it("keeps full identity selection and records in one snapshot across an external move", async () => {
    const run = createRun({ model: "original-model" });
    saveRuns(run);
    const database = openOpenClawStateDatabase();
    const { path: databasePath } = database;
    const db = requireNativeSqliteDatabase(database.db);
    const read = (keys: readonly string[]) =>
      loadSubagentRunsForSessionsInDatabase(database, keys, []);
    const writer = new DatabaseSync(databasePath);
    let moved = false;
    db.setAuthorizer((action, table, column) => {
      if (
        !moved &&
        action === constants.SQLITE_READ &&
        table === "subagent_runs" &&
        column === "payload_json"
      ) {
        moved = true;
        writer
          .prepare(
            "UPDATE subagent_runs SET requester_session_key = ?, payload_json = ? WHERE run_id = ?",
          )
          .run(
            "agent:main:other",
            JSON.stringify({ ...run, model: "replacement-model" }),
            run.runId,
          );
      }
      return constants.SQLITE_OK;
    });
    try {
      const before = read([run.requesterSessionKey]);
      expect(moved).toBe(true);
      expect(before.runs.get(run.runId)).toMatchObject({
        requesterSessionKey: run.requesterSessionKey,
        model: "original-model",
      });
      db.setAuthorizer(null);
      expect(read([run.requesterSessionKey]).runs.size).toBe(0);
      expect(read(["agent:main:other"]).runs.get(run.runId)?.model).toBe("replacement-model");
    } finally {
      db.setAuthorizer(null);
      writer.close();
    }
  });

  it("preserves private handoffs across every current reader and restart", async () => {
    const run = createRun({
      completionTarget: "parent",
      completionRequesterSessionId: "original-parent",
      controllerSessionKey: "agent:main:controller",
      requesterTurnRunId: "paused-parent",
      requesterTurnYielded: true,
      completion: {
        required: true,
        resultText: "private marker",
        fallbackResultText: "private fallback",
        terminalReply: {
          disposition: "visible",
          text: "private marker\nMEDIA:https://example.com/private.png",
        },
      },
    });
    run.execution.outcome = { status: "ok", error: "private outcome" };
    const publicRun = createRun({
      runId: "public-run",
      childSessionKey: "agent:main:subagent:public",
    });
    saveRuns(run, publicRun);
    const original = loadSubagentRegistryFromSqlite().get(run.runId)!;
    expect(original).toMatchObject({
      requesterTurnRunId: "paused-parent",
      requesterTurnYielded: true,
    });
    const stored = readPayload(run.runId) as { payload_json: string };
    expect(JSON.parse(stored.payload_json)).toEqual({ parentCompletion: original });
    expect(isReleasedSubagentRunRecord(JSON.parse(stored.payload_json))).toBe(false);
    const database = reopen();
    expect(loadSubagentRegistryFromSqlite().get(run.runId)).toEqual(original);
    expect(readSubagentRun(database, run.runId)).toEqual(original);
    expect(loadSubagentRunsForChildSessionFromSqlite(run.childSessionKey, database)).toEqual([
      original,
    ]);
    expect(readCompact().get(run.runId)).toMatchObject({
      runId: run.runId,
      execution: {
        status: "terminal",
        startedAt: 110,
        endedAt: 250,
        outcome: { status: "ok" },
      },
      delivery: { status: "pending" },
    });
    expect(readCompact().get(run.runId)?.execution.outcome).not.toHaveProperty("error");
    expect(readCompact().get(run.runId)).not.toHaveProperty("task");
    expect(readCompact().get(run.runId)).not.toHaveProperty("completion");
    expect([...readCompact(["agent:main:controller"]).values()]).toMatchObject([
      { runId: run.runId, delivery: { status: "pending" } },
    ]);
    const stateDb = getNodeSqliteKysely<SubagentRegistryDatabase>(database.db);
    const releasedRows = executeSqliteQuerySync(
      database.db,
      stateDb.selectFrom("subagent_runs").selectAll().where(releasedSubagentPayloadFilter()),
    ).rows;
    expect(releasedRows.map((row) => row.run_id)).toEqual([publicRun.runId]);
    const releasedRuns = new Map(
      releasedRows.flatMap((row) => {
        const payload: unknown = JSON.parse(row.payload_json);
        return isReleasedSubagentRunRecord(payload) ? [[row.run_id, payload] as const] : [];
      }),
    );
    expect(JSON.stringify([...releasedRuns.values()])).not.toContain("private marker");
    saveSubagentRegistryToSqlite(releasedRuns);
    expect(loadSubagentRegistryFromSqlite().has(run.runId)).toBe(false);
    expect(loadSubagentRegistryFromSqlite().get(publicRun.runId)?.completion).toEqual(
      publicRun.completion,
    );
  });

  it("rejects malformed private envelopes identically in full and projected readers", async () => {
    const run = createRun();
    saveRuns(run);
    for (const parentCompletion of [
      run,
      { ...run, completionTarget: "parent", delivery: { status: "invalid" } },
    ]) {
      writePayload(run.runId, JSON.stringify({ parentCompletion }));
      expect(loadSubagentRegistryFromSqlite().size).toBe(0);
      expect(readCompact().size).toBe(0);
    }
  });

  it("keeps only the Gateway stop reason in the compact outcome after a restart", () => {
    const failed = (runId: string, error: string) => {
      const run = createRun({ runId, childSessionKey: `agent:main:subagent:${runId}` });
      return createRun({
        ...run,
        execution: { ...run.execution, outcome: { status: "error", error } },
      });
    };
    saveRuns(failed("stopped", "Gateway stopped"), failed("broken", "Model unavailable"));
    reopen();
    const compact = readCompact();
    expect(compact.get("stopped")?.execution.outcome).toEqual({
      status: "error",
      error: "Gateway stopped",
    });
    expect(compact.get("broken")?.execution.outcome).toEqual({ status: "error" });
  });

  it("trims compact identities without changing stored identities", () => {
    const run = createRun();
    saveRuns(run);
    const database = openOpenClawStateDatabase();
    database.db
      .prepare(
        "UPDATE subagent_runs SET run_id = ?, child_session_key = ?, requester_session_key = ? WHERE run_id = ?",
      )
      .run(` ${run.runId} `, ` ${run.childSessionKey} `, ` ${run.requesterSessionKey} `, run.runId);
    const storedBefore = database.db.prepare("SELECT * FROM subagent_runs").get();
    const compact = loadSubagentSessionListRunsFromSqlite(undefined, database);
    expect([...compact.keys()]).toEqual([run.runId]);
    expect(compact.get(run.runId)).toMatchObject({
      runId: run.runId,
      childSessionKey: run.childSessionKey,
      requesterSessionKey: run.requesterSessionKey,
      delivery: run.delivery,
    });
    expect(database.db.prepare("SELECT * FROM subagent_runs").get()).toEqual(storedBefore);
  });

  it.each([
    { disposition: "visible", text: "restart-visible", modelRouteChange: "route changed" },
    { disposition: "empty" },
  ] as const)(
    "restores $disposition terminal reply of a pending result after restart",
    (terminalReply) => {
      const resultText = terminalReply.disposition === "visible" ? terminalReply.text : null;
      const base = createRun();
      const run = createRun({
        completion: { ...base.completion!, resultText, terminalReply },
      });

      saveRuns(run);
      reopen();
      const restored = loadSubagentRegistryFromSqlite().get(run.runId);
      expect(restored?.completion).toMatchObject({ terminalReply, resultText });
      expect(restored?.delivery).toMatchObject({ status: "pending" });
    },
  );

  it("preserves legacy retained results until Doctor promotes canonical completion state", async () => {
    const canonical = {
      required: true,
      resultText: "NO_REPLY",
      fallbackResultText: "legacy retained result",
    };
    const run = createRun({ completion: { required: true, resultText: "NO_REPLY" } });
    saveRuns(run);
    editStoredSubagentRun(run.runId, (payload) => {
      payload.delivery = {
        status: "suspended",
        suspendedAt: 300,
        suspendedReason: "permanent_failure",
        payload: {
          requesterSessionKey: run.requesterSessionKey,
          requesterDisplayKey: run.requesterDisplayKey,
          childSessionKey: run.childSessionKey,
          childRunId: run.runId,
          task: run.task,
          frozenResultText: "NO_REPLY",
          fallbackFrozenResultText: "legacy retained result",
        },
      };
    });
    const before = readPayload(run.runId);
    openOpenClawStateDatabase()
      .db.prepare("UPDATE schema_meta SET app_version = ? WHERE meta_key = 'primary'")
      .run("2026.7.0");
    closeOpenClawStateDatabaseForTest();

    expect(readPayload(run.runId)).toEqual(before);
    closeOpenClawStateDatabaseForTest();
    expect(repairOpenClawStateDatabaseSchema().warnings).toEqual([]);

    expect(loadSubagentRegistryFromSqlite().get(run.runId)?.completion).toMatchObject(canonical);
    const stored = readPayload(run.runId) as { payload_json: string };
    expect(JSON.parse(stored.payload_json).completion).toMatchObject(canonical);
    expect(stored.payload_json).not.toMatch(/frozenResultText/i);
    closeOpenClawStateDatabaseForTest();
    expect(loadSubagentRegistryFromSqlite().get(run.runId)?.completion).toMatchObject(canonical);
  });

  it.each(["expired", "task-missing"] as const)(
    "restores v2026.12.16 discarded results without reviving stale waits (%s)",
    (discardReason) => {
      const legacy = `{
        "runId":"old", "childSessionKey":"agent:main:subagent:old", "requesterSessionKey":"agent:main:main",
        "requesterDisplayKey":"main", "task":"saved work", "cleanup":"keep", "createdAt":100,
        "expectsCompletionMessage":true, "execution":{"status":"terminal","endedAt":250},
        "completion":{"required":true,"resultText":"saved result"},
        "delivery":{"status":"discarded","discardReason":"${discardReason}","discardedAt":300},
        "pauseReason":"sessions_yield", "waitForMessage":true, "requesterSettleWake":{"status":"pending","attemptCount":0}
      }`;
      saveRuns(createRun({ runId: "old", childSessionKey: "agent:main:subagent:old" }));
      writePayload("old", legacy);
      const runs = loadSubagentRegistryFromSqlite(reopen());
      const { requesterSettleWake: _, ...kept } = JSON.parse(legacy);
      expect(runs.get("old")).not.toHaveProperty("requesterSettleWake");
      expect(runs.get("old")).toMatchObject({
        ...kept,
        pauseReason: undefined,
        waitForMessage: undefined,
        delivery: { status: "not_required", discardedAt: 300 },
        suppressCompletionDelivery: true,
      });
      saveSubagentRegistryToSqlite(runs);
      expect(loadSubagentRegistryFromSqlite(reopen())).toEqual(runs);
    },
  );

  it.each([
    ["suspended", { status: "suspended", suspendedAt: 300 }, { status: "pending" }],
    ["queued", { status: "in_progress", queueId: "queue-1" }, { status: "pending" }],
    ["failed but unfinished", { status: "failed", lastError: "offline" }, { status: "pending" }],
    [
      "announced",
      { status: "pending", announcedAt: 300 },
      { status: "delivered", deliveredAt: 300 },
    ],
    [
      "consumed",
      { status: "pending", requesterDelivery: { state: "consumed", runId: "parent", at: 300 } },
      { status: "delivered" },
    ],
  ])("reads an old %s result", (_name, oldDelivery, delivery) => {
    const run = createRun();
    saveRuns(run);
    editStoredSubagentRun(run.runId, (payload) => {
      payload.delivery = oldDelivery;
    });

    const runs = loadSubagentRegistryFromSqlite(reopen());
    expect(runs.get(run.runId)).toMatchObject({ delivery, completion: run.completion });
    saveSubagentRegistryToSqlite(runs);
    expect(loadSubagentRegistryFromSqlite(reopen())).toEqual(runs);
  });

  it("keeps the paused parent of an old result", () => {
    const run = createRun();
    saveRuns(run);
    editStoredSubagentRun(run.runId, (payload) => {
      payload.requesterSettleWake = {
        status: "pending",
        attemptCount: 0,
        requesterYieldBatch: true,
        requesterRunId: "paused-parent",
      };
    });

    const restored = loadSubagentRegistryFromSqlite(reopen()).get(run.runId);
    expect(restored).toMatchObject({
      requesterTurnRunId: "paused-parent",
      requesterTurnYielded: true,
      delivery: { status: "pending" },
    });
    expect(restored).not.toHaveProperty("requesterSettleWake");
  });

  it("upgrades v2026.11.10 retire intent from either location to the row fact", () => {
    const fromWake = createRun({ runId: "run-wake-retire" });
    const fromTurn = createRun({
      runId: "run-turn-retire",
      childSessionKey: "agent:main:subagent:two",
      requesterTurnRunId: "requester-turn",
    });
    saveRuns(fromWake, fromTurn);
    editStoredSubagentRun(fromWake.runId, (payload) => {
      payload.requesterSettleWake = { status: "pending", attemptCount: 0, retireAfterSettle: true };
    });
    editStoredSubagentRun(fromTurn.runId, (payload) => {
      payload.retireAfterRequesterTurn = true;
    });
    reopen();

    const restored = loadSubagentRegistryFromSqlite();
    const wakeRow = restored.get(fromWake.runId)!;
    const turnRow = restored.get(fromTurn.runId)!;
    expect(wakeRow.retireAfterSettle).toBe(true);
    expect(wakeRow).not.toHaveProperty("requesterSettleWake");
    expect(wakeRow.delivery).toMatchObject({ status: "pending" });
    expect(turnRow.retireAfterSettle).toBe(true);
    expect(turnRow).not.toHaveProperty("retireAfterRequesterTurn");
    expect(turnRow.delivery).toMatchObject({ status: "pending" });

    saveSubagentRegistryToSqlite(restored);
    reopen();
    for (const runId of [fromWake.runId, fromTurn.runId]) {
      const stored = JSON.parse((readPayload(runId) as { payload_json: string }).payload_json);
      expect(stored.retireAfterSettle).toBe(true);
      expect(stored).not.toHaveProperty("retireAfterRequesterTurn");
      expect(stored).not.toHaveProperty("requesterSettleWake");
    }
  });

  it("uses the last duplicate JSON key: terminal then invalid", () => {
    for (const completionTarget of [undefined, "parent"] as const) {
      const run = createRun({ completionTarget });
      saveRuns(run);
      const original = bindSubagentRunRecord(run).payload_json;
      const payload = original
        .replace('"execution":{', '"execution":{"status":"terminal"},"execution":{')
        .replace('"status":"terminal","startedAt"', '"status":"invalid","startedAt"');
      writePayload(run.runId, payload);
      expect(loadSubagentRegistryFromSqlite().has(run.runId), "canonical row eligibility").toBe(
        false,
      );
      expect(readCompact().has(run.runId), "compact row eligibility").toBe(false);
    }
  });

  it("omits retained bodies from every duplicate parent envelope", () => {
    const marker = "retained-duplicate-body:" + "x".repeat(2_048);
    const run = createRun({
      completionTarget: "parent",
      task: marker,
      execution: { status: "terminal", outcome: { status: "ok", error: marker } },
      completion: { required: true, resultText: marker },
      delivery: { status: "pending" },
    });
    saveRuns(run);
    const payload = bindSubagentRunRecord(run)
      .payload_json.replace('"execution":', '"execution":{"status":"invalid"},"execution":')
      .replace('"completion":', '"completion":{"required":false},"completion":')
      .replace(
        '"delivery":',
        `"delivery":{"status":"failed","lastError":${JSON.stringify(marker)}},"delivery":`,
      )
      .replace(
        '"parentCompletion":',
        '"parentCompletion":{"completionTarget":"parent"},"parentCompletion":',
      );
    writePayload(run.runId, payload);
    expect(loadSubagentRegistryFromSqlite().get(run.runId)).toMatchObject({
      execution: { status: "terminal" },
      delivery: { status: "pending" },
    });
    using parse = vi.spyOn(JSON, "parse");
    expect(readCompact().get(run.runId)).toMatchObject({
      execution: { status: "terminal" },
      delivery: { status: "pending" },
    });
    expect(parse.mock.calls.some(([text]) => text.includes("retained-duplicate-body:"))).toBe(
      false,
    );
    expect(readPayload(run.runId)?.payload_json).toBe(payload);
  });

  it("retains yielded pause reason in cold compact parent reads", () => {
    const run = createRun({ pauseReason: "sessions_yield", completionTarget: "parent" });
    saveRuns(run);
    closeOpenClawStateDatabaseForTest();

    const compact = readCompact().get(run.runId);
    expect(compact?.pauseReason).toBe("sessions_yield");
    expect(resolveSubagentDisplayStatus(compact!)).toBe("waiting for external continuation");
  });

  it("rejects writes outside the canonical nested state", async () => {
    const missingState = createRun({ execution: undefined });
    const retiredState = createRun();
    Object.assign(retiredState.delivery!, { handoffLeaseId: "lease-1" });
    const invalidStatus = createRun({
      execution: { status: "running\n" } as unknown as SubagentRunRecord["execution"],
    });

    for (const run of [missingState, retiredState, invalidStatus]) {
      expect(() =>
        saveSubagentRegistryChangesToSqlite(new Map([[run.runId, run]]), [run.runId]),
      ).toThrow("subagent run is missing canonical nested state");
    }
  });

  it("repairs a tainted delivered status when completion is not required", async () => {
    const run = createRun({
      expectsCompletionMessage: false,
      completion: { required: false },
      delivery: { status: "not_required" },
    });
    saveRuns(run);

    writePayload(
      run.runId,
      JSON.stringify({
        ...run,
        delivery: { status: "delivered", announcedAt: 300, deliveredAt: 300 },
      }),
    );

    const restoredRun = loadSubagentRegistryFromSqlite().get(run.runId)!;
    expect(isSubagentResultSettled(restoredRun)).toBe(true);
    expect(hasOutstandingSubagentCompletion(restoredRun)).toBe(false);
  });

  it("loads explicit controller rows and null-controller requester fallbacks", async () => {
    const controller = "agent:main:controller";
    const other = "agent:main:other";
    saveRuns(
      ...[
        ["explicit", controller, other],
        ["fallback", undefined, controller],
        ["empty-controller", "", controller],
        ["padded-controller", ` ${controller} `, other],
        ["other", "agent:main:other-controller", controller],
      ].map(([runId, controllerSessionKey, requesterSessionKey]) =>
        createRun({ runId, controllerSessionKey, requesterSessionKey }),
      ),
    );
    expect([...readCompact([` ${controller} `, " "]).keys()]).toEqual([
      "empty-controller",
      "explicit",
      "fallback",
      "padded-controller",
    ]);
    expect([...readCompact([controller, "agent:main:other-controller"]).keys()]).toEqual([
      "empty-controller",
      "explicit",
      "fallback",
      "other",
      "padded-controller",
    ]);
    expect(readCompact(["   "])).toEqual(new Map());
  });

  it("traverses multi-hop descendants, cycles, live bridges, and empty roots", () => {
    const edge = (
      runId: string,
      requesterSessionKey: string,
      childSessionKey: string,
      createdAt: number,
    ) => createRun({ runId, requesterSessionKey, childSessionKey, createdAt });
    saveRuns(
      edge("run-b", "agent:main:root", "agent:main:subagent:child-b", 100),
      edge("run-a", "agent:main:root", "agent:main:subagent:child-a", 200),
      edge("run-grand", "agent:main:subagent:child-a", "agent:main:subagent:grandchild", 300),
      edge("run-cycle-1", "agent:main:cycle-a", "agent:main:cycle-b", 400),
      edge("run-cycle-2", "agent:main:cycle-b", "agent:main:cycle-a", 500),
      edge("run-leaf", "agent:main:live-mid", "agent:main:persisted-leaf", 600),
      edge("run-other", "agent:main:other-root", "agent:main:other-child", 50),
    );
    const database = openOpenClawStateDatabase();

    const tree = loadSubagentRunsForSessionsInDatabase(database, [" agent:main:root ", " "], []);
    expect(tree.sessionKeys).toEqual(
      new Set([
        "agent:main:root",
        "agent:main:subagent:child-a",
        "agent:main:subagent:child-b",
        "agent:main:subagent:grandchild",
      ]),
    );
    expect(tree.runIds).toEqual(["run-a", "run-b", "run-grand"]);
    expect([...tree.runs.keys()]).toEqual(["run-b", "run-a", "run-grand"]);

    const cycle = loadSubagentRunsForSessionsInDatabase(database, ["agent:main:cycle-a"], []);
    expect(cycle.sessionKeys).toEqual(new Set(["agent:main:cycle-a", "agent:main:cycle-b"]));
    expect(cycle.runIds).toEqual(["run-cycle-1", "run-cycle-2"]);
    expect([...cycle.runs.keys()]).toEqual(["run-cycle-1", "run-cycle-2"]);

    const bridged = loadSubagentRunsForSessionsInDatabase(
      database,
      ["agent:main:bridge-root"],
      [
        {
          requesterSessionKey: "agent:main:bridge-root",
          childSessionKey: "agent:main:live-mid",
        },
      ],
    );
    expect(bridged.sessionKeys).toEqual(
      new Set(["agent:main:bridge-root", "agent:main:live-mid", "agent:main:persisted-leaf"]),
    );
    expect(bridged.runIds).toEqual(["run-leaf"]);
    expect([...bridged.runs.keys()]).toEqual(["run-leaf"]);

    const leaf = loadSubagentRunsForSessionsInDatabase(database, ["agent:main:lonely-root"], []);
    expect(leaf.sessionKeys).toEqual(new Set(["agent:main:lonely-root"]));
    expect(leaf.runIds).toEqual([]);
    expect(leaf.runs.size).toBe(0);

    const empty = loadSubagentRunsForSessionsInDatabase(database, ["   "], []);
    expect(empty.sessionKeys).toEqual(new Set());
    expect(empty.runIds).toEqual([]);
    expect(empty.runs.size).toBe(0);

    // Padded stored child_session_key discovered via requester BFS must still hydrate.
    database.db
      .prepare("UPDATE subagent_runs SET child_session_key = ? WHERE run_id = ?")
      .run(" agent:main:subagent:child-a ", "run-a");
    const padded = loadSubagentRunsForSessionsInDatabase(database, ["agent:main:root"], []);
    expect(padded.sessionKeys).toEqual(
      new Set([
        "agent:main:root",
        "agent:main:subagent:child-a",
        "agent:main:subagent:child-b",
        "agent:main:subagent:grandchild",
      ]),
    );
    expect(padded.runIds).toEqual(["run-a", "run-b", "run-grand"]);
    expect([...padded.runs.keys()]).toEqual(["run-b", "run-a", "run-grand"]);
    expect(padded.runs.get("run-a")?.childSessionKey).toBe(" agent:main:subagent:child-a ");
  });

  it("uses requester and child indexes without scanning subagent_runs for a leaf root", () => {
    saveRuns(
      ...Array.from({ length: 20 }, (_, i) =>
        createRun({
          runId: `unrelated-${i}`,
          requesterSessionKey: `agent:main:other-${i}`,
          childSessionKey: `agent:main:subagent:other-${i}`,
          createdAt: 100 + i,
        }),
      ),
    );
    const database = openOpenClawStateDatabase();
    const { result, observed } = observeRunReads(() =>
      loadSubagentRunsForSessionsInDatabase(database, ["agent:main:leaf-root"], []),
    );
    expect(result.sessionKeys).toEqual(new Set(["agent:main:leaf-root"]));
    expect(result.runIds).toEqual([]);
    expect(result.runs.size).toBe(0);
    expect(observed).toHaveLength(2);
    const plans = observed.map(({ sql, params }) => explainQueryPlan(database.db, sql, params));
    for (const plan of plans) {
      expect(plan).not.toContain("SCAN subagent_runs");
    }
    expect(
      plans.some((plan) =>
        plan.includes("SEARCH subagent_runs USING INDEX idx_subagent_runs_requester_session_key"),
      ),
    ).toBe(true);
    expect(
      plans.some((plan) =>
        plan.includes("SEARCH subagent_runs USING INDEX idx_subagent_runs_child_session_key"),
      ),
    ).toBe(true);
  });

  it("uses the maintenance_protected partial index while preserving legacy NULL rows", () => {
    const activeRun = createRun({
      runId: "active-run",
      createdAt: 100,
    });
    const completedRun = createRun({
      runId: "completed-run",
      createdAt: 110,
      cleanupCompletedAt: 160,
      execution: {
        status: "terminal",
        startedAt: 110,
        endedAt: 150,
        outcome: { status: "ok" },
      },
      delivery: { status: "delivered" },
    });
    const legacyNullRun = createRun({
      runId: "legacy-null-run",
      createdAt: 120,
    });
    saveRuns(activeRun, completedRun, legacyNullRun);

    const database = openOpenClawStateDatabase();
    const flags = database.db
      .prepare("SELECT run_id, maintenance_protected FROM subagent_runs ORDER BY run_id ASC")
      .all() as Array<{ run_id: string; maintenance_protected: number | null }>;
    expect(flags).toEqual([
      { run_id: "active-run", maintenance_protected: 1 },
      { run_id: "completed-run", maintenance_protected: 0 },
      { run_id: "legacy-null-run", maintenance_protected: 1 },
    ]);

    database.db
      .prepare("UPDATE subagent_runs SET maintenance_protected = NULL WHERE run_id = ?")
      .run("legacy-null-run");

    const { result: maintenanceRuns, observed } = observeRunReads(() =>
      loadSubagentMaintenanceRunsInDatabase(database),
    );

    expect([...maintenanceRuns.keys()]).toEqual(["active-run", "legacy-null-run"]);
    expect(observed).toHaveLength(1);
    const [query] = observed;
    if (!query) {
      throw new Error("Expected subagent maintenance query");
    }
    const plan = explainQueryPlan(database.db, query.sql, query.params);
    expect(plan).toContain("USING INDEX idx_subagent_runs_maintenance_protected");
    expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");

    const finishedActiveRun = {
      ...activeRun,
      cleanupCompletedAt: 200,
      execution: {
        status: "terminal" as const,
        startedAt: 100,
        endedAt: 190,
        outcome: { status: "ok" as const },
      },
      delivery: { status: "delivered" as const },
    };
    saveSubagentRegistryChangesToSqlite(new Map([[activeRun.runId, finishedActiveRun]]), [
      activeRun.runId,
    ]);
    expect(
      database.db
        .prepare("SELECT maintenance_protected FROM subagent_runs WHERE run_id = ?")
        .get("active-run"),
    ).toEqual({ maintenance_protected: 0 });
    expect([...loadSubagentMaintenanceRunsInDatabase(database).keys()]).toEqual([
      "legacy-null-run",
    ]);
  });

  it("admits pre-upgrade v42 databases across doctor repair and installs maintenance_protected on first write", async () => {
    const legacyRun = createRun({ runId: "pre-upgrade-run", createdAt: 100 });
    saveRuns(legacyRun);
    const dbPath = openOpenClawStateDatabase().path;
    closeOpenClawStateDatabaseForTest();

    await fs.rename(dbPath, `${dbPath}.template`);
    await fs.copyFile(`${dbPath}.template`, dbPath, fs.constants.COPYFILE_EXCL);
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec(`
        CREATE TABLE subagent_runs_legacy (
          run_id TEXT NOT NULL PRIMARY KEY,
          child_session_key TEXT NOT NULL,
          controller_session_key TEXT,
          controller_store_path TEXT,
          requester_session_key TEXT NOT NULL,
          requester_store_path TEXT,
          created_at INTEGER NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}'
        );
        INSERT INTO subagent_runs_legacy
          (run_id, child_session_key, controller_session_key, controller_store_path, requester_session_key, requester_store_path, created_at, payload_json)
          SELECT run_id, child_session_key, controller_session_key, controller_store_path, requester_session_key, requester_store_path, created_at, payload_json
          FROM subagent_runs;
        DROP TABLE subagent_runs;
        ALTER TABLE subagent_runs_legacy RENAME TO subagent_runs;
      `);
    } finally {
      raw.close();
    }
    const legacyPath = `${dbPath}.legacy`;
    await fs.copyFile(dbPath, legacyPath);
    await fs.rename(legacyPath, dbPath);

    const firstRepair = repairOpenClawStateDatabaseSchema();
    expect(firstRepair.warnings).toEqual([]);
    const secondRepair = repairOpenClawStateDatabaseSchema();
    expect(secondRepair).toEqual({ changes: [], warnings: [] });

    const upgraded = openOpenClawStateDatabase();
    const doctorPlan = await planOpenClawStateDatabaseDoctorRepair({
      env: { OPENCLAW_STATE_DIR: tempStateDir! },
    });
    expect(doctorPlan.decision).toBe("none");
    expect(
      upgraded.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_subagent_runs_child_session_key', 'idx_subagent_runs_maintenance_protected') ORDER BY name ASC",
        )
        .all(),
    ).toEqual([{ name: "idx_subagent_runs_child_session_key" }]);
    expect([...loadSubagentMaintenanceRunsInDatabase(upgraded).keys()]).toEqual([
      "pre-upgrade-run",
    ]);

    const nextRun = createRun({
      runId: "post-upgrade-completed",
      createdAt: 110,
      cleanupCompletedAt: 160,
      execution: {
        status: "terminal",
        startedAt: 110,
        endedAt: 150,
        outcome: { status: "ok" },
      },
      delivery: { status: "delivered" },
    });
    saveSubagentRegistryChangesToSqlite(new Map([[nextRun.runId, nextRun]]), [nextRun.runId]);

    expect(
      upgraded.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_subagent_runs_maintenance_protected'",
        )
        .get(),
    ).toEqual({ name: "idx_subagent_runs_maintenance_protected" });
    expect([...loadSubagentMaintenanceRunsInDatabase(upgraded).keys()]).toEqual([
      "pre-upgrade-run",
    ]);

    upgraded.db.exec("DROP INDEX idx_subagent_runs_maintenance_protected;");
    const driftedPlan = await planOpenClawStateDatabaseDoctorRepair({
      env: { OPENCLAW_STATE_DIR: tempStateDir! },
    });
    expect(driftedPlan.decision).toBe("work");
  });
});
