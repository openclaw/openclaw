import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { createUpdateRun } from "../infra/update-run-ledger.js";
import { requireNativeSqliteDatabase } from "../test-utils/native-sqlite.js";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  STATE_SQLITE_LAYOUT_VERSION,
} from "./openclaw-schema-versions.js";
import {
  adoptPeerPublishedStateSchemaVersion,
  getStateSchemaVersionAdmission,
} from "./openclaw-state-db-admission.js";
import { assertCurrentStateRuntimeSchema } from "./openclaw-state-db-fast-path.js";
import {
  admitStateSchemaFacts,
  assertSupportedStateSchemaVersion,
} from "./openclaw-state-db-schema-version.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { withLeaseWriteTransaction } from "./openclaw-state-lease-storage.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

async function openDeferredState(options: { env: NodeJS.ProcessEnv }, version: number) {
  const { db } = openOpenClawStateDatabase(options);
  const run = createUpdateRun({ trigger: "cli", before: { version: "2026.9.2" } }, options);
  db.prepare(
    "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(state_key) DO UPDATE SET value_json=excluded.value_json",
  ).run("state.schema.contentVersion", String(version), Date.now());
  db.exec(`PRAGMA user_version = 15;
    UPDATE schema_meta SET schema_version = 15 WHERE meta_key = 'primary';`);
  await closeOpenClawStateDatabaseAsync();
  return { run, opened: openOpenClawStateDatabase(options) };
}

it.each([STATE_SQLITE_LAYOUT_VERSION, OPENCLAW_STATE_SCHEMA_VERSION])(
  "adopts a peer process publication at version %s on a retained connection",
  async (version) => {
    const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("state-peer-publication-") } };
    const { run, opened } = await openDeferredState(options, version);
    const retained = requireNativeSqliteDatabase(opened.db);
    expect(getStateSchemaVersionAdmission(opened.db)?.userVersion).toBe(15);
    const finishedAtMs = Date.now() - 10 * 60_000;
    opened.db
      .prepare(
        "UPDATE update_runs SET status = 'succeeded', phase = 'finished', finished_at_ms = ?, updated_at_ms = ? WHERE run_id = ?",
      )
      .run(finishedAtMs, finishedAtMs, run.runId);

    // The restarted Gateway's watcher publishes from another process once the grace expires.
    const peer = new DatabaseSync(opened.path);
    try {
      peer.exec(`PRAGMA user_version = ${version};
      UPDATE schema_meta SET schema_version = ${version} WHERE meta_key = 'primary';`);
    } finally {
      peer.close();
    }

    expect(() => assertCurrentStateRuntimeSchema(retained, opened.path)).not.toThrow();

    // The updater's other read connections admit the published header.
    const reader = openNodeSqliteDatabase(opened.path, { readOnly: true });
    try {
      admitStateSchemaFacts(reader, opened.path);
      expect(assertSupportedStateSchemaVersion(reader, opened.path)).toBe(version);
      assertCurrentStateRuntimeSchema(reader, opened.path);
    } finally {
      reader.close();
    }

    const borrowed = openOpenClawStateDatabase(options);
    const borrowedDatabase = requireNativeSqliteDatabase(borrowed.db);
    expect(borrowed).toBe(opened);
    expect(getStateSchemaVersionAdmission(borrowed.db)).toEqual({
      userVersion: version,
      contentVersion: version,
    });
    expect(() => assertCurrentStateRuntimeSchema(borrowedDatabase, opened.path)).not.toThrow();
  },
);

it.each([STATE_SQLITE_LAYOUT_VERSION, OPENCLAW_STATE_SCHEMA_VERSION])(
  "admits a peer process publication at version %s for existing-schema writes",
  async (version) => {
    const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("state-peer-existing-write-") } };
    const { opened } = await openDeferredState(options, version);
    // The Gateway's watcher publishes the deferred version while a plugin lease write waits to BEGIN.
    const peer = spawn(
      process.execPath,
      [
        "-e",
        `const {DatabaseSync}=require("node:sqlite");
       const db=new DatabaseSync(process.argv[1]);
       db.exec("BEGIN IMMEDIATE; PRAGMA user_version = ${version}; UPDATE schema_meta SET schema_version = ${version} WHERE meta_key = 'primary';");
       process.stdout.write("locked\\n");
       setTimeout(() => { db.exec("COMMIT"); db.close(); }, 500);`,
        opened.path,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    await once(peer.stdout, "data");
    const write = withLeaseWriteTransaction(
      { scope: "shared", options, schemaPolicy: "existing" },
      "peer-publication lease write",
      () => true,
      5_000,
    );
    expect(write).toBe(true);
    expect((await once(peer, "exit"))[0]).toBe(0);
  },
);

it("refuses to adopt an inconsistent peer content floor", async () => {
  const options = { env: { OPENCLAW_STATE_DIR: tempDirs.make("state-peer-floor-refusal-") } };
  const { opened } = await openDeferredState(options, STATE_SQLITE_LAYOUT_VERSION);
  const retained = requireNativeSqliteDatabase(opened.db);
  const before = getStateSchemaVersionAdmission(retained);
  const peer = new DatabaseSync(opened.path);
  try {
    peer.exec(`BEGIN IMMEDIATE; ALTER TABLE config_machine_state ADD COLUMN min_reader INTEGER;
      PRAGMA user_version = 42; UPDATE schema_meta SET schema_version = 42 WHERE meta_key = 'primary';
      UPDATE config_machine_state SET value_json = '44', min_reader = 44 WHERE state_key = 'state.schema.contentVersion'; COMMIT;`);
  } finally {
    peer.close();
  }
  expect(adoptPeerPublishedStateSchemaVersion(retained, { schema_version: 42 })).toBeUndefined();
  expect(getStateSchemaVersionAdmission(retained)).toEqual(before);
});
