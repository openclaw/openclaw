import "../../test-utils/prepare-compiled-subprocesses.js";
import "./backup-worker.test-support.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { decodeWorkStateJson } from "../../auto-reply/continuation/work-flow-state.js";
import {
  MAX_PLUGIN_BLOB_BYTES_PER_ENTRY,
  pluginBlobRegisterInDatabase,
} from "../../plugin-state/plugin-blob-store.sqlite.js";
import {
  capturePostgresBackup,
  preparePostgresRestore,
  readBackupEngine,
} from "../../snapshot/database-backup.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../../state/openclaw-state-db-contract.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { admitDatabasePortDescriptor } from "./port-descriptor.js";
import { sqliteDatabasePortProvider } from "./port-provider.js";
import { inspectDatabasePort, materializeDatabasePort } from "./port.worker.js";
import { statePortProvider } from "./state-port.js";

// karmaterminal/openclaw#1271: continue_work state with and without its recipient-authority field.
const oldWorkState = {
  kind: "continuation_work",
  sessionKey: "agent:main:ported",
  hop: 1,
  delayMs: 60_000,
  electedAt: 1,
  dueAt: 60_001,
  maxChainLength: 8,
};
const boundWorkState = {
  ...oldWorkState,
  recipientAuthority: { state: "bound", epoch: "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f" },
};

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const tempDirs = useAutoCleanupTempDirTracker(afterAll);

describe.skipIf(!connection)("shared-state database port", () => {
  const client = new Client({ connectionString: connection });
  const namespaces = new Set<string>();
  const rows = async (sql: string, values?: unknown[]) => (await client.query(sql, values)).rows;
  beforeAll(() => client.connect());
  afterAll(async () => {
    for (const namespace of namespaces) {
      await client.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
    }
    await client.end();
  });

  it("round-trips the complete inventory and restores exact and sanitized backups", async () => {
    const descriptor = await statePortProvider.loadDescriptor();
    const directory = tempDirs.make("state-port-");
    const sourcePath = path.join(directory, "state.sqlite");
    const anchorPath = path.join(directory, "anchor.sqlite");
    const storeId = randomUUID();
    const namespace = `state_port_${storeId.replaceAll("-", "")}`;
    namespaces.add(namespace);
    using source = openNodeSqliteDatabase(sourcePath);
    source.exec(descriptor.sqlite);
    for (const fragment of descriptor.fragments ?? []) {
      source.exec(fragment.sqlite);
    }
    const principalJson = JSON.stringify({
      kind: "owner",
      peerKey: `iroh:${"c".repeat(64)}`,
      authority: { v: 2, clawId: "fixture", generation: "one", grantId: "test-grant" },
    });
    source.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};
      INSERT INTO schema_meta VALUES ('primary', 'global', ${OPENCLAW_STATE_SCHEMA_VERSION}, NULL, NULL, 1, 1);
      INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '${OPENCLAW_STATE_SCHEMA_VERSION - 1}', 1);
      INSERT INTO skill_workshop_activity (agent_id, skill_name, changed_at_ms) VALUES
        ('alpha', 'deploy', 1794000000123), ('beta', 'deploy', 1794000000456);
      INSERT INTO session_inbox (target_agent_id, target_session_key, kind, idempotency_key, payload_json, state, created_at, updated_at)
        VALUES ('main', 'agent:main:main', 'subagent_completion', 'subagent:run-1:1', '{"text":"Café 🦞"}', 'pending', 1794000000123, 1794000000123);
      INSERT INTO web_push_subscriptions
        (endpoint_hash, subscription_id, endpoint, p256dh, auth, created_at_ms, updated_at_ms)
        VALUES ('endpoint', 'subscription', 'https://push.example.test', 'synthetic-key', 'synthetic-auth', 1, 1);
      INSERT INTO worker_guest_tickets
        (operation_id, principal_id, chat_digest, intent_digest, expires_at_ms, granted_at_ms, held_seconds, stop_requested)
        VALUES ('1000:held', 'guest', '${"a".repeat(64)}', '${"b".repeat(64)}', 1801000, 2000, 1800, 1);
      INSERT INTO state_leases VALUES ('test', 'lease', 'synthetic', 2, 1, NULL, 1, 1);
      INSERT INTO secret_store_entries VALUES ('team', '', 'synthetic', 'retained', 'secret', 1, 1, NULL, NULL, NULL);
      INSERT INTO plugin_blob_entries VALUES ('test', 'test', 'ttl', '{}', X'00ff80', 1, 2);
      INSERT INTO plugin_blob_entries VALUES ('test', 'test', 'durable', '{}', X'00ff80', 1, NULL);
      INSERT INTO user_profiles VALUES ('profile', 'Café 🦞', NULL, X'00ff80', NULL, NULL, NULL, NULL, 1, 1);
      INSERT INTO user_profile_emails VALUES ('profile@example.invalid', 'profile', NULL, 1);
      INSERT INTO audit_events (sequence, event_id, source_id, source_sequence, occurred_at, kind, action, status, actor_type, actor_id)
      VALUES (9007199254740993, 'retained', 'retained', 1, 1, 'test', 'test', 'ok', 'test', 'test');
      INSERT INTO audit_events (sequence, event_id, source_id, source_sequence, occurred_at, kind, action, status, actor_type, actor_id)
      VALUES (9007199254740999, 'deleted', 'deleted', 2, 1, 'test', 'test', 'ok', 'test', 'test');
      DELETE FROM audit_events WHERE event_id = 'deleted';
      INSERT INTO device_pairing_join_codes VALUES (NULL, NULL, NULL, NULL), ('same', '{}', 1, 2), ('same', '{}', 1, 2);`);
    source
      .prepare(
        "INSERT INTO web_push_subscription_openclaw_id_grants (subscription_id, principal_json) VALUES (?, ?)",
      )
      .run("subscription", principalJson);
    for (const key of ["newline\n", 'quote"', "slash\\"]) {
      source.prepare("INSERT INTO user_preferences VALUES ('profile', ?, '{}', 1)").run(key);
    }
    for (const [id, state] of Object.entries({ bound: boundWorkState, old: oldWorkState })) {
      source
        .prepare(
          "INSERT INTO continuation_records (record_id, kind, owner_session_key, revision, status, created_at, updated_at, due_at, state_json) VALUES (?, 'work', 'agent:main:ported', 0, 'queued', 1, 1, 60001, ?)",
        )
        .run(id, JSON.stringify(state));
    }
    const decodeWork = (records: unknown[]) =>
      (records as Array<{ state_json: string }>).map((row) =>
        decodeWorkStateJson(JSON.parse(row.state_json)),
      );
    const blob = Buffer.alloc(MAX_PLUGIN_BLOB_BYTES_PER_ENTRY, 0xab);
    pluginBlobRegisterInDatabase(source, {
      pluginId: "test",
      namespace: "test",
      key: "durable",
      bytes: blob,
      metadataJson: JSON.stringify("m".repeat(65_534)),
      maxEntries: 2,
      maxBytesPerNamespace: MAX_PLUGIN_BLOB_BYTES_PER_ENTRY + 3,
      overflowPolicy: "reject-new",
    });
    const blobMd5 = createHash("md5").update(blob).digest("hex");
    expect(descriptor.inspectSqliteSource!(source)).toEqual({
      version: OPENCLAW_STATE_SCHEMA_VERSION,
      migrationRequired: false,
      pendingColumns: {},
    });
    const sourceBytes = fs.readFileSync(sourcePath);
    expect(sqliteDatabasePortProvider(source).id).toBe("state");
    const before = await inspectDatabasePort({ engine: "sqlite", db: source }, descriptor);
    const staged = await materializeDatabasePort({
      source: { engine: "sqlite", db: source },
      destination: { engine: "postgres", db: client, namespace },
      descriptor,
      storeId,
      assertCurrent() {},
    });
    const { catalog: _catalog, ...sourceVerification } = before;
    expect(staged).toEqual(sourceVerification);
    const plannerRows = (schema: string) =>
      rows(
        `SELECT c.reltuples FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = $1 AND c.relname = 'user_profiles'`,
        [schema],
      );
    expect(await plannerRows(namespace)).toEqual([{ reltuples: 1 }]);
    expect(await rows(`SELECT sequence FROM "${namespace}".audit_events`)).toEqual([
      { sequence: "9007199254740993" },
    ]);
    // Continuation (karmaterminal): the first-use continuation_records custody table, its fold-cohort
    // tables and the lineage tables of the continuation state step port too (141 -> 151).
    expect(Object.keys(staged.tables)).toHaveLength(151);
    expect(Object.keys(staged.tables)).toContain("continuation_records");
    expect(
      decodeWork(
        await rows(`SELECT state_json FROM "${namespace}".continuation_records ORDER BY record_id`),
      ),
    ).toEqual([boundWorkState, oldWorkState]);
    const grantQuery = (schema?: string) =>
      `SELECT subscription_id, principal_json FROM ${schema ? `"${schema}".` : ""}web_push_subscription_openclaw_id_grants`;
    const expectedGrants = [{ subscription_id: "subscription", principal_json: principalJson }];
    expect(await rows(grantQuery(namespace))).toEqual(expectedGrants);
    const guestHoldQuery = (schema?: string) =>
      `SELECT operation_id, CAST(granted_at_ms AS TEXT) AS granted_at_ms,
              CAST(held_seconds AS TEXT) AS held_seconds, CAST(stop_requested AS TEXT) AS stop_requested,
              settled_at_ms, receipt_id FROM ${schema ? `"${schema}".` : ""}worker_guest_tickets`;
    const guestHold = [
      {
        operation_id: "1000:held",
        granted_at_ms: "2000",
        held_seconds: "1800",
        stop_requested: "1",
        settled_at_ms: null,
        receipt_id: null,
      },
    ];
    expect(await rows(guestHoldQuery(namespace))).toEqual(guestHold);
    const inboxQuery = (schema?: string) =>
      `SELECT CAST(id AS TEXT) AS id, idempotency_key, payload_json, state
         FROM ${schema ? `"${schema}".` : ""}session_inbox`;
    const expectedInbox = [
      {
        id: "1",
        idempotency_key: "subagent:run-1:1",
        payload_json: '{"text":"Café 🦞"}',
        state: "pending",
      },
    ];
    expect(await rows(inboxQuery(namespace))).toEqual(expectedInbox);
    const activityQuery = (schema?: string) =>
      `SELECT agent_id, skill_name, CAST(changed_at_ms AS TEXT) AS changed_at_ms
         FROM ${schema ? `"${schema}".` : ""}skill_workshop_activity ORDER BY agent_id`;
    const expectedActivity = [
      { agent_id: "alpha", skill_name: "deploy", changed_at_ms: "1794000000123" },
      { agent_id: "beta", skill_name: "deploy", changed_at_ms: "1794000000456" },
    ];
    expect(await rows(activityQuery(namespace))).toEqual(expectedActivity);
    expect(await rows(`SELECT display_name, avatar FROM "${namespace}".user_profiles`)).toEqual([
      { display_name: "Café 🦞", avatar: Buffer.from([0, 255, 128]) },
    ]);
    expect(await rows(`SELECT value FROM "${namespace}".secret_store_entries`)).toEqual([
      { value: "retained" },
    ]);
    expect((await rows(`SELECT count(*) AS count FROM "${namespace}".state_leases`))[0].count).toBe(
      "1",
    );
    {
      using destination = openNodeSqliteDatabase(path.join(directory, "roundtrip.sqlite"));
      expect(
        await materializeDatabasePort({
          source: { engine: "postgres", db: client, namespace },
          destination: { engine: "sqlite", db: destination },
          descriptor,
          storeId,
          assertCurrent() {},
        }),
      ).toEqual(staged);
      expect(destination.prepare(activityQuery()).all()).toEqual(expectedActivity);
      expect(destination.prepare(inboxQuery()).all()).toEqual(expectedInbox);
      expect(destination.prepare(guestHoldQuery()).all()).toEqual(guestHold);
      expect(destination.prepare(grantQuery()).all()).toEqual(expectedGrants);
      expect(destination.prepare("SELECT display_name, avatar FROM user_profiles").get()).toEqual({
        display_name: "Café 🦞",
        avatar: Uint8Array.from([0, 255, 128]),
      });
      expect(
        decodeWork(
          destination
            .prepare("SELECT state_json FROM continuation_records ORDER BY record_id")
            .all(),
        ),
      ).toEqual([boundWorkState, oldWorkState]);
      const next = destination.prepare(
        "INSERT INTO audit_events (event_id, source_id, source_sequence, occurred_at, kind, action, status, actor_type, actor_id) VALUES ('next', 'next', 3, 1, 'test', 'test', 'ok', 'test', 'test') RETURNING sequence",
      );
      next.setReadBigInts(true);
      expect(next.get()).toEqual({ sequence: 9007199254741000n });
    }
    {
      using anchor = openNodeSqliteDatabase(anchorPath);
      anchor.exec(
        "CREATE TABLE openclaw_engine_anchor (store_id TEXT NOT NULL, engine TEXT NOT NULL, schema TEXT NOT NULL)",
      );
      anchor
        .prepare("INSERT INTO openclaw_engine_anchor VALUES (?, 'postgres', ?)")
        .run(storeId, namespace);
    }
    await descriptor.admit!(anchorPath, { connection: connection!, schemaPrefix: "test" });
    const config = { database: { engine: "postgres" as const, postgres: { connection } } };
    const anchorBytes = fs.readFileSync(anchorPath);
    for (const profile of ["exact", "user-backup"] as const) {
      const backupDirectory = path.join(directory, profile);
      const manifest = await capturePostgresBackup({
        sourcePath: anchorPath,
        directory: backupDirectory,
        profile,
        config,
        assertCurrent() {},
      });
      expect(manifest.activeFragments).toHaveLength(descriptor.fragments!.length);
      expect(manifest.sanitizedDifferences).toEqual(profile === "exact" ? [] : ["transient-state"]);
      if (profile === "exact") {
        expect(manifest.verification).toEqual(staged);
      }
      const restoredPath = path.join(directory, `${profile}-restored.sqlite`);
      const restored = await preparePostgresRestore({
        directory: backupDirectory,
        anchorPath: restoredPath,
        config,
        profile,
        assertCurrent() {},
      });
      namespaces.add(restored.namespace);
      expect(await plannerRows(restored.namespace)).toEqual([{ reltuples: 1 }]);
      expect(await rows(activityQuery(restored.namespace))).toEqual(expectedActivity);
      expect(await rows(guestHoldQuery(restored.namespace))).toEqual(guestHold);
      expect(await rows(grantQuery(restored.namespace))).toEqual(expectedGrants);
      expect(readBackupEngine(restoredPath)).toEqual({
        engine: "postgres",
        storeId,
        namespace: restored.namespace,
      });
      expect(restored.sha256).toBe(
        createHash("sha256").update(fs.readFileSync(restoredPath)).digest("hex"),
      );
      expect(
        await rows(`SELECT display_name, avatar FROM "${restored.namespace}".user_profiles`),
      ).toEqual([{ display_name: "Café 🦞", avatar: Buffer.from([0, 255, 128]) }]);
      expect(await rows(`SELECT value FROM "${restored.namespace}".secret_store_entries`)).toEqual([
        { value: "retained" },
      ]);
      expect(
        await rows(`SELECT count(*) AS count FROM "${restored.namespace}".state_leases`),
      ).toEqual([{ count: profile === "exact" ? "1" : "0" }]);
      expect(
        await rows(
          `SELECT entry_key FROM "${restored.namespace}".plugin_blob_entries ORDER BY entry_key`,
        ),
      ).toEqual(
        profile === "exact"
          ? [{ entry_key: "durable" }, { entry_key: "ttl" }]
          : [{ entry_key: "durable" }],
      );
      expect(
        await rows(
          `SELECT octet_length(blob) AS bytes, md5(blob) AS md5 FROM "${restored.namespace}".plugin_blob_entries WHERE entry_key = 'durable'`,
        ),
      ).toEqual([{ bytes: MAX_PLUGIN_BLOB_BYTES_PER_ENTRY, md5: blobMd5 }]);
      expect(fs.readFileSync(anchorPath)).toEqual(anchorBytes);
    }
    expect(
      await rows(
        `INSERT INTO "${namespace}".audit_events (event_id, source_id, source_sequence, occurred_at, kind, action, status, actor_type, actor_id) VALUES ('next', 'next', 3, 1, 'test', 'test', 'ok', 'test', 'test') RETURNING sequence`,
      ),
    ).toEqual([{ sequence: "9007199254741000" }]);
    for (const marker of ["{", String(OPENCLAW_STATE_SCHEMA_VERSION + 1)]) {
      await client.query(
        `UPDATE "${namespace}".config_machine_state SET value_json = $1 WHERE state_key = 'state.schema.contentVersion'`,
        [marker],
      );
      await expect(
        descriptor.admit!(anchorPath, { connection: connection!, schemaPrefix: "test" }),
      ).rejects.toThrow("PostgreSQL state metadata mismatch");
    }
    await client.query(
      `UPDATE "${namespace}".config_machine_state SET value_json = $1 WHERE state_key = 'state.schema.contentVersion'`,
      [String(OPENCLAW_STATE_SCHEMA_VERSION - 1)],
    );
    await client.query(`DROP INDEX "${namespace}".idx_state_leases_owner`);
    await expect(
      descriptor.admit!(anchorPath, { connection: connection!, schemaPrefix: "test" }),
    ).rejects.toThrow(/schema drift/);
    expect(fs.readFileSync(sourcePath).equals(sourceBytes)).toBe(true);
  });

  it("retains absence of optional fragments and Doctor-owned history", async () => {
    const descriptor = await statePortProvider.loadDescriptor();
    using source = openNodeSqliteDatabase(":memory:");
    source.exec(descriptor.sqlite);
    const admitted = await admitDatabasePortDescriptor(
      { engine: "sqlite", db: source },
      descriptor,
    );
    expect(admitted.activeFragments).toEqual([]);
    const namespace = `state_port_${randomUUID().replaceAll("-", "")}`;
    const storeId = randomUUID();
    namespaces.add(namespace);
    await materializeDatabasePort({
      source: { engine: "sqlite", db: source },
      destination: { engine: "postgres", db: client, namespace },
      descriptor,
      storeId,
      assertCurrent() {},
    });
    expect(
      await rows(
        "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename IN ('agent_deletion_journal', 'user_profiles', 'skill_workshop_activity')",
        [namespace],
      ),
    ).toEqual([]);
    using destination = openNodeSqliteDatabase(":memory:");
    await materializeDatabasePort({
      source: { engine: "postgres", db: client, namespace },
      destination: { engine: "sqlite", db: destination },
      descriptor,
      storeId,
      assertCurrent() {},
    });
    expect(
      destination
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('agent_deletion_journal', 'user_profiles', 'skill_workshop_activity')",
        )
        .all(),
    ).toEqual([]);
  });
});
