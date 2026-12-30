import fs from "node:fs/promises";
import path from "node:path";
import type { SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import {
  pruneSessionStateEventsInDatabase,
  recordSessionStateEventsInDatabase,
  upsertSeedCursor,
} from "../sessions/session-state-events.kernel.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import { ensureOpenClawAgentSchema } from "../state/openclaw-agent-db-schema.js";
import { getOpenClawStatePredecessorSchema } from "../state/openclaw-state-schema-runtime.js";
import { dumpGitBackupDatabase, restoreGitBackupDirectory } from "./git-backup-codec.js";
import { expectDatabaseRows } from "./git-backup.test-support.js";
import { createGlobalDatabase } from "./local-repository.schema.test-support.js";
import { withDatabase } from "./local-repository.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let root: string, sourcePath: string, outputPath: string, targetPath: string;
beforeEach(() => {
  root = tempDirs.make("git-backup-codec-");
  sourcePath = path.join(root, "source.sqlite");
  outputPath = path.join(root, "dump");
  targetPath = path.join(root, "restored.sqlite");
});
const dump = (identity: Parameters<typeof dumpGitBackupDatabase>[0]["identity"]) =>
  dumpGitBackupDatabase({ snapshotPath: sourcePath, outputPath, identity });
const restore = (
  expectedIdentity: Parameters<typeof restoreGitBackupDirectory>[0]["expectedIdentity"],
  target = targetPath,
) => restoreGitBackupDirectory({ sourcePath: outputPath, targetPath: target, expectedIdentity });

it("keeps new events visible to a restored watcher after retention prunes all events", async () => {
  const event = {
    sessionKey: "agent:main:subagent:child",
    agentId: "main",
    kind: "goal_changed",
    actorType: "human",
    summary: "goal updated",
  } as const;
  const now = 31 * 24 * 60 * 60_000;
  createGlobalDatabase(sourcePath);
  const cursor = withDatabase(sourcePath, (db) => {
    const { rows } = recordSessionStateEventsInDatabase(db, [{ event, now: 1 }]);
    const sequence = rows[0]!.sequence;
    pruneSessionStateEventsInDatabase(db, now);
    upsertSeedCursor({
      db,
      watcherSessionKey: "agent:main:main",
      targetSessionKey: event.sessionKey,
      sequence,
      now,
    });
    return sequence;
  });
  await dump({ role: "global" });
  await restore({ role: "global" });
  const { rows, notices } = withDatabase(targetPath, (db) =>
    recordSessionStateEventsInDatabase(db, [{ event, now: now + 1 }]),
  );
  expect(notices[0]?.lastSeenSequence).toBe(cursor);
  expect(rows[0]?.sequence).toBeGreaterThan(cursor);
});

it("restores only the generic store schema even when table names overlap the agent schema", async () => {
  withDatabase(sourcePath, (source) => {
    source.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE conversations(id INTEGER PRIMARY KEY, subject TEXT NOT NULL);
      INSERT INTO conversations VALUES (7, 'Renewal');
    `);
  });
  const identity = { role: "generic", id: "crm" } as const;
  await dump(identity);
  await restore(identity);
  expectDatabaseRows(targetPath, {
    "SELECT type, name FROM sqlite_master": [{ type: "table", name: "conversations" }],
    "SELECT * FROM conversations": [{ id: 7, subject: "Renewal" }],
    "PRAGMA user_version": [{ user_version: 1 }],
  });
});

it("restores historical agent data without migration and rejects incompatible version manifests", async () => {
  const version = 24;
  withDatabase(sourcePath, (source) => {
    ensureOpenClawAgentSchema(source, "main", sourcePath, version);
    source.exec(`
        DROP INDEX idx_agent_trajectory_runtime_run;
        CREATE INDEX idx_agent_trajectory_runtime_run
          ON trajectory_runtime_events(session_id, run_id, seq)
          WHERE run_id IS NOT NULL;
        UPDATE schema_meta SET app_version = 'historical-app';
      `);
  });
  const identity = { role: "agent", agentId: "main" } as const;
  const manifest = await dump(identity);
  await restore(identity);
  expectDatabaseRows(targetPath, {
    "PRAGMA user_version": [{ user_version: version }],
    "SELECT app_version FROM schema_meta": [{ app_version: "historical-app" }],
    "PRAGMA integrity_check": [{ integrity_check: "ok" }],
  });

  for (const invalidVersion of [OPENCLAW_AGENT_SCHEMA_VERSION, OPENCLAW_AGENT_SCHEMA_VERSION + 1]) {
    await fs.writeFile(
      path.join(outputPath, "manifest.json"),
      JSON.stringify({ ...manifest, userVersion: invalidVersion }),
    );
    const refusedTarget = path.join(root, `invalid-${invalidVersion}.sqlite`);
    await expect(restore(identity, refusedTarget)).rejects.toThrow();
    await expect(fs.stat(refusedTarget)).rejects.toMatchObject({ code: "ENOENT" });
  }
});

it("preserves TEXT, storage classes, key order, quoted DDL, and CASE triggers", async () => {
  const rows = [
    ["\0leading", "text\0suffix", "text\0suffix"],
    ["\nline", "", ""],
    [" space", null, null],
    ["line\u2028separator", "paragraph\u2029separator", "paragraph\u2029separator"],
    ["shared\0left", 9_223_372_036_854_775_806n, { $int: "9223372036854775806" }],
    ["shared\0right", Buffer.from([0, 1, 2, 255]), { $hex: "000102ff" }],
    ["雪🦀\0尾", 1.25, 1.25],
  ] satisfies [string, SQLInputValue, unknown][];
  const byteQuery =
    'SELECT hex("key") AS key, typeof(value) AS type, hex(value) AS bytes FROM text_values ORDER BY "key"';
  createGlobalDatabase(sourcePath);
  const expectedBytes = withDatabase(sourcePath, (source) => {
    source.exec(`
      CREATE TABLE text_values ("key" TEXT PRIMARY KEY, value ANY) STRICT;
      CREATE TABLE quoted_ddl (
        "double;quote" TEXT PRIMARY KEY DEFAULT 'semi;''colon',
        [bracket;quote] TEXT /* ; not a statement boundary */ DEFAULT 'bracket',
        \`backtick;quote\` TEXT -- ; not a statement boundary
          DEFAULT 'backtick'
      ) STRICT;
      INSERT INTO quoted_ddl DEFAULT VALUES;
      CREATE TABLE trigger_values (value INTEGER NOT NULL) STRICT;
      CREATE TRIGGER zz_case_trigger AFTER INSERT ON trigger_values BEGIN
        UPDATE trigger_values SET value = CASE WHEN value = 1 THEN 2 ELSE value END;
        /* The trigger has its own END after the CASE expression. */
      END;
      INSERT INTO trigger_values VALUES (1);
    `);
    const insert = source.prepare('INSERT INTO text_values ("key", value) VALUES (?, ?)');
    rows.toReversed().forEach(([key, value]) => insert.run(key, value));
    return source.prepare(byteQuery).all();
  });

  await dump({ role: "global" });
  const content = await fs.readFile(path.join(outputPath, "tables/text_values.jsonl"), "utf8");
  const records = content
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records).toEqual(rows.map(([key, , value]) => ({ key, value })));
  await restore({ role: "global" });
  withDatabase(targetPath, (database) => database.exec("INSERT INTO trigger_values VALUES (1)"));
  expectDatabaseRows(targetPath, {
    [byteQuery]: expectedBytes,
    "SELECT * FROM quoted_ddl": [
      {
        "double;quote": "semi;'colon",
        "bracket;quote": "bracket",
        "backtick;quote": "backtick",
      },
    ],
    "SELECT value FROM trigger_values ORDER BY rowid": [{ value: 2 }, { value: 2 }],
  });
  const schemaPath = path.join(outputPath, "schema.sql");
  const schema = await fs.readFile(schemaPath, "utf8");
  const incompleteTrigger = schema.replace(
    /CREATE TRIGGER zz_case_trigger[\s\S]*?\n\s*END;/u,
    (trigger) => trigger.replace(/\n\s*END;$/u, ""),
  );
  await fs.writeFile(schemaPath, incompleteTrigger);
  const refusedTarget = path.join(root, "incomplete-trigger.sqlite");
  await expect(
    restoreGitBackupDirectory({ sourcePath: outputPath, targetPath: refusedTarget }),
  ).rejects.toThrow(/incomplete input/iu);
  await expect(fs.stat(refusedTarget)).rejects.toMatchObject({ code: "ENOENT" });
});

it("disables trusted schema on the staging connection before applying schema", async () => {
  createGlobalDatabase(sourcePath);
  await dump({ role: "global" });

  let trustedSchemaAtFirstTable: unknown;
  const openDatabase = nodeSqlite.openNodeSqliteDatabase;
  const open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation((...args) => {
    const database = openDatabase(...args);
    if (path.basename(path.dirname(args[0])).startsWith(".git-backup-restore-")) {
      const prepare = database.prepare.bind(database);
      vi.spyOn(database, "prepare").mockImplementation((sql) => {
        if (trustedSchemaAtFirstTable === undefined && /^CREATE\s+TABLE\b/iu.test(sql)) {
          trustedSchemaAtFirstTable = prepare("PRAGMA trusted_schema").get()?.trusted_schema;
        }
        return prepare(sql);
      });
    }
    return database;
  });
  try {
    await restore({ role: "global" });
    expect(trustedSchemaAtFirstTable).toBe(0);
  } finally {
    open.mockRestore();
  }
});

it("refuses schema entries that carry statements past the first", async () => {
  const bystanderPath = path.join(root, "bystander.sqlite");
  withDatabase(bystanderPath, (database) => database.exec("CREATE TABLE marks (value TEXT)"));
  createGlobalDatabase(sourcePath);
  await dump({ role: "global" });
  const schemaPath = path.join(outputPath, "schema.sql");
  const smuggled = [
    'CREATE TABLE probe AS SELECT $probe(") AS c;',
    `ATTACH DATABASE '${bystanderPath.replaceAll("'", "''")}' AS bystander;`,
    "INSERT INTO bystander.marks VALUES ('smuggled');",
    "DETACH DATABASE bystander;",
    "DROP TABLE probe;",
    '-- "',
    ";",
  ].join("\n");
  await fs.writeFile(schemaPath, `${smuggled}\n${await fs.readFile(schemaPath, "utf8")}`);

  await expect(restore({ role: "global" })).rejects.toThrow(/not a single SQL statement/u);
  await expect(fs.stat(targetPath)).rejects.toMatchObject({ code: "ENOENT" });
  expectDatabaseRows(bystanderPath, { "SELECT value FROM marks": [] });
});

it("restores a schema-41 global backup into the current state schema catalog", async () => {
  withDatabase(sourcePath, (source) =>
    source.exec(`${getOpenClawStatePredecessorSchema(41)}\nPRAGMA user_version = 41;
      INSERT INTO schema_meta(meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 41, 1, 1);`),
  );
  await dump({ role: "global" });
  await restore({ role: "global" });
  expectDatabaseRows(targetPath, {
    "PRAGMA user_version": [{ user_version: 41 }],
    "PRAGMA integrity_check": [{ integrity_check: "ok" }],
  });
});
