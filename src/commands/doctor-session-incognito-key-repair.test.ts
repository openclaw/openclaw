import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { load as loadSqliteVec } from "sqlite-vec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { listSessionEntriesCore as listEntries } from "../config/sessions/session-accessor.js";
import { loadExactSessionEntryReadOnly as loadEntry } from "../config/sessions/session-accessor.sqlite-exact-read.js";
import { deriveSessionPredicateColumns } from "../config/sessions/session-predicate-columns.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import {
  closeOpenClawAgentDatabasesAsync as closeAgentDatabases,
  closeOpenClawAgentDatabasesForTest as closeAgentHandles,
  openOpenClawAgentDatabase as openAgentDatabase,
  resolveOpenClawAgentSqlitePath as resolveAgentPath,
} from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase as openStateDatabase } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { listSessionKeyColumns } from "./doctor-session-incognito-key-repair-state.js";
import { repairReservedIncognitoSessionKeys as repairKeys } from "./doctor-session-incognito-key-repair.js";
import { sessionSqlFixture } from "./doctor-session-sqlite.sql.test-support.js";

const tempDirs = createTempDirTracker();
function createState(label: string) {
  const stateDir = fs.realpathSync(tempDirs.make(label));
  return { stateDir, env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } };
}
function readEntry(sql: ReturnType<typeof sessionSqlFixture>, key: string): unknown {
  const row = sql`SELECT entry_json FROM session_nodes WHERE session_key = ${key}`.get() as {
    entry_json: string;
  };
  return JSON.parse(row.entry_json);
}
afterEach(async () => {
  await closeAgentDatabases();
  closeAgentHandles();
  await closeStateDatabaseForTest();
  tempDirs.cleanup();
});

const note = vi.hoisted(() => vi.fn());

vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
  note,
}));

describe("doctor reserved incognito session key repair", () => {
  it("renames durable collisions and every key-bearing linkage idempotently", async () => {
    const { stateDir, env } = createState("openclaw-doctor-incognito-key-");
    const database = openAgentDatabase({ agentId: "main", env });
    const sql = sessionSqlFixture(database.db);
    const secondaryDatabase = openAgentDatabase({ agentId: "work", env });
    const secondarySql = sessionSqlFixture(secondaryDatabase.db);
    const workKey = "agent:work:dashboard:regular";
    const stateDatabase = openStateDatabase({ env });
    const stateSql = sessionSqlFixture(stateDatabase.db);
    const oldKey = "agent:main:dashboard:incognito-collision";
    const baseLegacyKey = "agent:main:dashboard:legacy-incognito-collision";
    const coldOccupiedKey = `${baseLegacyKey}-1`;
    const newKey = `${baseLegacyKey}-2`;
    const skillsSnapshot = { prompt: "Retained skill prompt", skills: [{ name: "demo" }] };
    const entryJson = JSON.stringify({
      sessionId: "session-old",
      updatedAt: 1,
      parentSessionKey: oldKey,
      spawnedBy: oldKey,
      completionOwnerSessionKey: oldKey,
      forkSource: { sessionKey: oldKey, sessionId: "source" },
      compactionCheckpoints: [{ checkpointId: "checkpoint", sessionKey: oldKey }],
      systemPromptReport: { source: "run", generatedAt: 1, sessionKey: oldKey },
      pluginExtensions: { test: { label: oldKey } },
    });
    const predicates = deriveSessionPredicateColumns(entryJson);
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, parent_session_key, spawned_by, fork_source_session_key, session_started_at, has_optional_references) VALUES (${oldKey}, ${"session-old"}, ${entryJson}, 1, ${oldKey}, ${oldKey}, ${oldKey}, ${predicates.session_started_at}, ${predicates.has_optional_references})`.run();
    sql`INSERT INTO session_entry_snapshots (session_key, field, value_json) VALUES (${oldKey}, 'skillsSnapshot', ${JSON.stringify(skillsSnapshot)})`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at, parent_session_key, spawned_by) VALUES (${"session-old"}, ${oldKey}, 'conversation', 1, 1, ${oldKey}, ${oldKey})`.run();
    sql`INSERT INTO conversations (conversation_id, channel, account_id, kind, peer_id, delivery_target, metadata_json, created_at, updated_at) VALUES ('conversation-1', 'webchat', 'default', 'direct', 'peer', 'peer', '{}', 1, 1)`.run();
    sql`INSERT INTO conversation_deliveries (operation_id, operation_kind, conversation_id, source_session_key, message_hash, status, created_at, updated_at) VALUES ('operation-1', 'turn', 'conversation-1', ${oldKey}, 'hash', 'sent', 1, 1)`.run();
    stateSql`INSERT INTO session_state_heads (session_key, agent_id, last_sequence, updated_at) VALUES (${oldKey}, 'main', 1, 1)`.run();
    stateSql`INSERT INTO operator_approvals (cursor_id, approval_id, resolution_ref, kind, status, presentation_json, reviewer_device_ids_json, source_session_key, audience_session_keys_json, runtime_epoch, created_at_ms, expires_at_ms, updated_at_ms) VALUES (1, 'approval-1', ${"a".repeat(43)}, 'exec', 'pending', '{}', '[]', ${oldKey}, ${JSON.stringify([baseLegacyKey])}, 'epoch', 1, 2, 1)`.run();
    secondarySql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, parent_session_key, spawned_by) VALUES (${workKey}, 'session-work', ${JSON.stringify(
      {
        sessionId: "session-work",
        updatedAt: 1,
        parentSessionKey: oldKey,
        spawnedBy: oldKey,
        completionOwnerSessionKey: oldKey,
      },
    )}, 1, ${oldKey}, ${oldKey})`.run();
    sql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${oldKey}`.run();
    secondarySql`INSERT INTO session_entry_snapshots (session_key, field, value_json) VALUES (${workKey}, 'systemPromptReport', ${JSON.stringify({ source: "run", generatedAt: 1, sessionKey: coldOccupiedKey })})`.run();
    secondarySql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${workKey}`.run();
    secondarySql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at, parent_session_key, spawned_by) VALUES ('session-work', ${workKey}, 'conversation', 1, 1, ${oldKey}, ${oldKey})`.run();
    stateSql`INSERT INTO session_watch_cursors (watcher_session_key, target_session_key, updated_at) VALUES (${oldKey}, ${oldKey}, 1)`.run();
    writeConfigMachineState("tui.lastSession.main", oldKey, { env });
    writeConfigMachineState("unrelated.sessionReference", oldKey, { env });
    sql`INSERT INTO heartbeat_outcomes (session_key, run_session_key, outcome, summary, occurred_at, updated_at) VALUES (${oldKey}, ${oldKey}, 'done', 'done', 1, 1)`.run();
    sql`INSERT INTO board_tabs (session_key, tab_id, title, position, created_by, revision) VALUES (${oldKey}, 'tab-1', 'Tab', 0, 'user', 0)`.run();
    sql`INSERT INTO board_widgets (session_key, name, tab_id, content_kind, html, sha256, view_generation, revision, size_w, size_h, position, created_by, created_at, updated_at) VALUES (${oldKey}, 'widget-1', 'tab-1', 'html', X'00', 'sha', 'view-1', 1, 1, 1, 0, 'user', 1, 1)`.run();
    sql`INSERT INTO session_members (session_key, identity_id, added_by, added_at, access) VALUES (${oldKey}, 'member-1', 'owner-1', 1, 'read')`.run();
    sql`INSERT INTO session_participants (session_key, identity_namespace, actor_id, contribution_count) VALUES (${oldKey}, '{"type":"profile"}', 'actor-1', 1)`.run();
    sql`INSERT INTO session_suggestions (id, session_key, author_id, text, created_at, state) VALUES ('suggestion-1', ${oldKey}, 'author-1', 'Hi', 1, 'pending')`.run();
    sql`INSERT INTO session_reactions (session_key, session_id, message_id, emoji, identity_id, created_at) VALUES (${oldKey}, 'session-1', 'message-1', '+1', 'identity-1', 1)`.run();
    sql`INSERT INTO session_progress_cards (session_key, revision, created_at, updated_at) VALUES (${oldKey}, 1, 1, 1)`.run();
    for (const agentId of ["main", "work"]) {
      listEntries({ agentId, clone: false, env });
    }
    expect(await repairKeys({ apply: false, cfg: {}, env })).toEqual({ found: 1, repaired: 0 });
    const people = () => [
      sql`SELECT identity_id, added_by, added_at, access FROM session_members`.all(),
      sql`SELECT identity_namespace, actor_id, contribution_count FROM session_participants`.all(),
    ];
    const peopleBefore = people();
    expect(await repairKeys({ apply: true, cfg: {}, env })).toEqual({ found: 1, repaired: 1 });
    expect(people()).toEqual(peopleBefore);
    expect(listEntries({ agentId: "main", clone: false, env })[0]?.sessionKey).toBe(newKey);
    expect(listEntries({ agentId: "work", clone: false, env })[0]?.entry).toMatchObject({
      parentSessionKey: newKey,
      spawnedBy: newKey,
      updatedAt: 1,
    });

    for (const [owner, table, columns] of [
      [
        database,
        "session_nodes",
        "session_key, parent_session_key, spawned_by, fork_source_session_key",
      ],
      [database, "session_windows", "session_key, parent_session_key, spawned_by"],
      [database, "conversation_deliveries", "source_session_key"],
      [database, "heartbeat_outcomes", "session_key, run_session_key"],
      [database, "board_tabs", "session_key"],
      [database, "board_widgets", "session_key"],
      [database, "session_members", "session_key"],
      [database, "session_participants", "session_key"],
      [database, "session_suggestions", "session_key"],
      [database, "session_reactions", "session_key"],
      [database, "session_progress_cards", "session_key"],
      [stateDatabase, "session_state_heads", "session_key"],
      [stateDatabase, "session_watch_cursors", "watcher_session_key, target_session_key"],
      [secondaryDatabase, "session_windows", "parent_session_key, spawned_by"],
    ] as const) {
      expect(owner.db.prepare(`SELECT ${columns} FROM ${table}`).get()).toEqual(
        Object.fromEntries(columns.split(", ").map((column) => [column, newKey])),
      );
    }
    expect(readConfigMachineState<string>("tui.lastSession.main", { env })).toBe(newKey);
    expect(readConfigMachineState<string>("unrelated.sessionReference", { env })).toBe(oldKey);
    expect(
      stateSql`SELECT source_session_key, audience_session_keys_json FROM operator_approvals`.get(),
    ).toEqual({
      source_session_key: newKey,
      audience_session_keys_json: JSON.stringify([baseLegacyKey]),
    });

    expect(readEntry(secondarySql, workKey)).toMatchObject({
      completionOwnerSessionKey: newKey,
    });
    expect(loadEntry({ agentId: "main", env, sessionKey: newKey })?.entry).toMatchObject({
      parentSessionKey: newKey,
      completionOwnerSessionKey: newKey,
      forkSource: { sessionKey: newKey },
      compactionCheckpoints: [{ sessionKey: newKey }],
      systemPromptReport: { sessionKey: newKey },
      skillsSnapshot,
      pluginExtensions: { test: { label: oldKey } },
    });
    const entry = readEntry(sql, newKey);
    expect(entry).not.toHaveProperty("systemPromptReport");
    expect(entry).not.toHaveProperty("skillsSnapshot");
    expect(loadEntry({ agentId: "work", env, sessionKey: workKey })?.entry).toMatchObject({
      systemPromptReport: { sessionKey: coldOccupiedKey },
    });
    expect(sql`SELECT entry_valid FROM session_nodes WHERE session_key = ${newKey}`.get()).toEqual({
      entry_valid: 1,
    });
    expect(
      secondarySql`SELECT entry_valid FROM session_nodes WHERE session_key = ${workKey}`.get(),
    ).toEqual({ entry_valid: 1 });
    await closeAgentDatabases(stateDir);
    closeAgentHandles(stateDir);
    expect(listEntries({ agentId: "main", env })).toMatchObject([
      { sessionKey: newKey, entry: { sessionId: "session-old", updatedAt: 1 } },
    ]);
    expect(listEntries({ agentId: "work", env })).toMatchObject([
      {
        sessionKey: workKey,
        entry: { sessionId: "session-work", updatedAt: 1 },
      },
    ]);
    expect(await repairKeys({ apply: true, cfg: {}, env })).toEqual({ found: 0, repaired: 0 });
    expect(
      stateSql`SELECT scope FROM state_leases WHERE owner = 'openclaw-doctor'`.get(),
    ).toBeUndefined();
  });

  it("leaves archives and leftover operation rows under their own keys", async () => {
    const { env } = createState("openclaw-doctor-incognito-archive-");
    const sql = sessionSqlFixture(openAgentDatabase({ agentId: "main", env }).db);
    const oldKey = "agent:main:dashboard:incognito-archive";
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${oldKey}, 'current', ${JSON.stringify({ sessionId: "current", updatedAt: 1 })}, 1)`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('current', ${oldKey}, 'conversation', 1, 1)`.run();
    sql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${oldKey}`.run();
    for (const [id, key] of [
      ["current", oldKey],
      ["unrelated", "agent:main:dashboard:incognito-unrelated"],
    ] as const) {
      sql`INSERT INTO session_transcript_archives (session_id, generation, session_key, reason, encoding, archive_blob, archive_sha256, archive_name, created_at) VALUES (${id}, '1', ${key}, 'reset', 'identity', X'00', ${"a".repeat(64)}, ${id}, 1)`.run();
    }
    const newKey = "agent:main:dashboard:legacy-incognito-archive";
    for (const key of [oldKey, newKey]) {
      sql`INSERT INTO session_goal_operations (session_key, operation_id, session_id, request_fingerprint, result_json, expires_at) VALUES (${key}, 'operation-1', 'current', 'fingerprint', '{}', 1)`.run();
      sql`INSERT OR IGNORE INTO session_canonical_validation_pending (session_key) VALUES (${key})`.run();
    }
    const unrenamed = () => [
      sql`SELECT session_id, session_key FROM session_transcript_archives ORDER BY session_id`.all(),
      sql`SELECT session_key, operation_id FROM session_goal_operations ORDER BY session_key`.all(),
    ];
    const before = unrenamed();

    expect(await repairKeys({ apply: true, cfg: {}, env })).toEqual({ found: 1, repaired: 1 });
    expect(sql`SELECT session_key FROM session_nodes`.all()).toEqual([{ session_key: newKey }]);
    expect(unrenamed()).toEqual(before);
  });

  it("covers every foreign key to a session key in the agent schema", () => {
    const { env } = createState("openclaw-doctor-incognito-foreign-keys-");
    const { db } = openAgentDatabase({ agentId: "main", env });
    const foreignKeys = sessionSqlFixture(db)`
      SELECT tables.name || '.' || keys."from" AS name
      FROM sqlite_schema AS tables, pragma_foreign_key_list(tables.name) AS keys
      WHERE tables.type = 'table' AND keys."to" = 'session_key'`.all() as Array<{ name: string }>;
    const covered = listSessionKeyColumns(db).map(({ table, column }) => `${table}.${column}`);

    expect(foreignKeys.length).toBeGreaterThan(0);
    expect(covered).toEqual(expect.arrayContaining(foreignKeys.map(({ name }) => name)));
  });

  it("settles readers before returning a repair of a previously closed database", async () => {
    const { stateDir, env } = createState("openclaw-doctor-incognito-closed-");
    const database = openAgentDatabase({ agentId: "main", env });
    const sql = sessionSqlFixture(database.db);
    const oldKey = "agent:main:dashboard:incognito-closed";
    const newKey = "agent:main:dashboard:legacy-incognito-closed";
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${oldKey}, 'closed-session', ${JSON.stringify({ sessionId: "closed-session", updatedAt: 1 })}, 1)`.run();
    sql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${oldKey}`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('closed-session', ${oldKey}, 'conversation', 1, 1)`.run();
    await closeAgentDatabases(stateDir);
    closeAgentHandles(stateDir);

    expect(await repairKeys({ apply: true, cfg: {}, env })).toEqual({ found: 1, repaired: 1 });
    expect(listEntries({ agentId: "main", env })).toMatchObject([
      { sessionKey: newKey, entry: { sessionId: "closed-session", updatedAt: 1 } },
    ]);
  });

  it.each([false, true])(
    "resumes an interrupted repair from its journal (shared owner: %s)",
    async (shared) => {
      const { stateDir, env } = createState("openclaw-doctor-incognito-resume-");
      const sqlitePath = shared
        ? path.join(stateDir, "shared.sqlite")
        : resolveAgentPath({ agentId: "main", env });
      const cfg: OpenClawConfig = shared
        ? { agents: { entries: { beta: {} } }, session: { store: sqlitePath } }
        : {};
      const database = openAgentDatabase({
        agentId: shared ? "alpha" : "main",
        env,
        path: sqlitePath,
      });
      const sql = sessionSqlFixture(database.db);
      const stateDatabase = openStateDatabase({ env });
      const stateSql = sessionSqlFixture(stateDatabase.db);
      const oldKey = "agent:main:dashboard:incognito-interrupted";
      const newCollisionKey = "agent:main:dashboard:incognito-new";
      const resumedKey = "agent:main:dashboard:legacy-incognito-interrupted-resumed";
      sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${oldKey}, 'session-old', ${JSON.stringify({ sessionId: "session-old" })}, 1)`.run();
      sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('session-old', ${oldKey}, 'conversation', 1, 1)`.run();
      sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${newCollisionKey}, 'session-new', ${JSON.stringify({ sessionId: "session-new" })}, 1)`.run();
      sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('session-new', ${newCollisionKey}, 'conversation', 1, 1)`.run();
      stateSql`INSERT INTO state_leases (scope, lease_key, owner, payload_json, created_at, updated_at) VALUES ('doctor-session-key-migration', 'reserved-incognito-v1', 'openclaw-doctor', ${JSON.stringify(
        {
          version: 1,
          renames: [{ from: oldKey, to: resumedKey }],
        },
      )}, 1, 1)`.run();
      stateSql`INSERT INTO session_state_heads (session_key, agent_id, last_sequence, updated_at) VALUES (${resumedKey}, 'main', 1, 1)`.run();

      expect(await repairKeys({ apply: false, cfg, env })).toEqual({ found: 2, repaired: 0 });
      expect(await repairKeys({ apply: true, cfg, env })).toEqual({ found: 2, repaired: 2 });
      expect(
        sql`SELECT session_key FROM session_nodes ORDER BY session_key`
          .all()
          .map((row) => (row as { session_key: string }).session_key),
      ).toEqual([resumedKey, "agent:main:dashboard:legacy-incognito-new"].toSorted());
      expect(
        stateSql`SELECT scope FROM state_leases WHERE owner = 'openclaw-doctor'`.get(),
      ).toBeUndefined();
    },
  );

  it("renames keys and references across a former database during an update", async () => {
    const { stateDir, env } = createState("openclaw-doctor-incognito-former-");
    const former = path.join(stateDir, "agents", "former", "agent", "openclaw-agent.sqlite");
    const sql = sessionSqlFixture(openAgentDatabase({ agentId: "scribe", env, path: former }).db);
    const oldKey = "agent:scribe:dashboard:incognito-former";
    const newKey = "agent:scribe:dashboard:legacy-incognito-former";
    const childKey = "agent:main:dashboard:child";
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${oldKey}, 'former-session', ${JSON.stringify({ sessionId: "former-session", updatedAt: 1 })}, 1)`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('former-session', ${oldKey}, 'conversation', 1, 1)`.run();
    const current = sessionSqlFixture(openAgentDatabase({ agentId: "main", env }).db);
    current`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, parent_session_key) VALUES (${childKey}, 'child', ${JSON.stringify({ sessionId: "child" })}, 1, ${oldKey})`.run();
    await closeAgentDatabases(stateDir);
    closeAgentHandles(stateDir);
    const cfg = { agents: { entries: { main: {}, scribe: {} } } };

    await repairKeys({ apply: true, cfg, env: { ...env, OPENCLAW_UPDATE_IN_PROGRESS: "1" } });

    expect(
      sessionSqlFixture(
        openAgentDatabase({ agentId: "main", env }).db,
      )`SELECT parent_session_key FROM session_nodes WHERE session_key = ${childKey}`.get(),
    ).toEqual({ parent_session_key: newKey });
    const reopened = openAgentDatabase({ agentId: "scribe", env, path: former });
    expect(sessionSqlFixture(reopened.db)`SELECT session_key FROM session_nodes`.all()).toEqual([
      { session_key: newKey },
    ]);
    expect(
      sessionSqlFixture(
        openStateDatabase({ env }).db,
      )`SELECT scope FROM state_leases WHERE owner = 'openclaw-doctor'`.get(),
    ).toBeUndefined();
  });

  it("keeps a saved rename when a restored former database holds both keys", async () => {
    const { stateDir, env } = createState("openclaw-doctor-incognito-restored-");
    const former = path.join(stateDir, "agents", "former", "agent", "openclaw-agent.sqlite");
    const database = openAgentDatabase({ agentId: "scribe", env, path: former });
    const sql = sessionSqlFixture(database.db);
    const from = "agent:scribe:dashboard:incognito-restored";
    const to = "agent:scribe:dashboard:legacy-incognito-restored";
    for (const [key, id] of [
      [from, "old"],
      [to, "new"],
    ] as const) {
      sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${key}, ${id}, ${JSON.stringify({ sessionId: id })}, 1)`.run();
      sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES (${id}, ${key}, 'conversation', 1, 1)`.run();
    }
    const stateSql = sessionSqlFixture(openStateDatabase({ env }).db);
    stateSql`INSERT INTO state_leases (scope, lease_key, owner, payload_json, created_at, updated_at) VALUES ('doctor-session-key-migration', 'reserved-incognito-v1', 'openclaw-doctor', ${JSON.stringify({ version: 1, renames: [{ from, to }] })}, 1, 1)`.run();
    await closeAgentDatabases(stateDir);
    closeAgentHandles(stateDir);
    const cfg = { agents: { entries: { main: {}, scribe: {} } } };
    const childKey = "agent:main:dashboard:child";
    sessionSqlFixture(
      openAgentDatabase({ agentId: "main", env }).db,
    )`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, parent_session_key) VALUES (${childKey}, 'child', ${JSON.stringify({ sessionId: "child" })}, 1, ${from})`.run();

    await repairKeys({ apply: true, cfg, env });

    expect(
      sessionSqlFixture(
        openAgentDatabase({ agentId: "main", env }).db,
      )`SELECT parent_session_key FROM session_nodes WHERE session_key = ${childKey}`.get(),
    ).toEqual({ parent_session_key: from });

    expect(
      sessionSqlFixture(
        openStateDatabase({ env }).db,
      )`SELECT scope FROM state_leases WHERE owner = 'openclaw-doctor'`.get(),
    ).toBeDefined();
    const reopened = openAgentDatabase({ agentId: "scribe", env, path: former });
    expect(
      sessionSqlFixture(reopened.db)`SELECT session_key FROM session_nodes`.all(),
    ).toHaveLength(2);
  });

  it("keeps a saved rename while an unregistered former database holds its key", async () => {
    const { stateDir, env } = createState("openclaw-doctor-incognito-unregistered-");
    const former = path.join(stateDir, "agents", "former", "agent", "openclaw-agent.sqlite");
    const sql = sessionSqlFixture(openAgentDatabase({ agentId: "scribe", env, path: former }).db);
    const from = "agent:scribe:dashboard:incognito-unregistered";
    const to = "agent:scribe:dashboard:legacy-incognito-unregistered";
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${from}, 'old', ${JSON.stringify({ sessionId: "old" })}, 1)`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('old', ${from}, 'conversation', 1, 1)`.run();
    const state = openStateDatabase({ env }).db;
    sessionSqlFixture(
      state,
    )`INSERT INTO state_leases (scope, lease_key, owner, payload_json, created_at, updated_at) VALUES ('doctor-session-key-migration', 'reserved-incognito-v1', 'openclaw-doctor', ${JSON.stringify({ version: 1, renames: [{ from, to }] })}, 1, 1)`.run();
    state.exec("DELETE FROM agent_databases");
    await closeAgentDatabases(stateDir);
    closeAgentHandles(stateDir);

    await repairKeys({ apply: true, cfg: { agents: { entries: { scribe: {} } } }, env });

    expect(
      sessionSqlFixture(
        openStateDatabase({ env }).db,
      )`SELECT scope FROM state_leases WHERE owner = 'openclaw-doctor'`.get(),
    ).toBeDefined();
  });

  it("replays a saved rename whose row moved before its references", async () => {
    const { env } = createState("openclaw-doctor-incognito-half-");
    const sql = sessionSqlFixture(openAgentDatabase({ agentId: "main", env }).db);
    const from = "agent:main:dashboard:incognito-half";
    const to = "agent:main:dashboard:legacy-incognito-half";
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${to}, 'half', ${JSON.stringify({ sessionId: "half", updatedAt: 1, parentSessionKey: from })}, 1)`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('half', ${to}, 'conversation', 1, 1)`.run();
    sql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${to}`.run();
    const stateSql = sessionSqlFixture(openStateDatabase({ env }).db);
    stateSql`INSERT INTO state_leases (scope, lease_key, owner, payload_json, created_at, updated_at) VALUES ('doctor-session-key-migration', 'reserved-incognito-v1', 'openclaw-doctor', ${JSON.stringify({ version: 1, renames: [{ from, to }] })}, 1, 1)`.run();

    expect(await repairKeys({ apply: true, cfg: {}, env })).toEqual({ found: 1, repaired: 1 });
    expect(
      sessionSqlFixture(
        openStateDatabase({ env }).db,
      )`SELECT scope FROM state_leases WHERE owner = 'openclaw-doctor'`.get(),
    ).toBeUndefined();
  });

  it("rewrites dense incognito references in bounded batches without changing payloads", async () => {
    const { env } = createState("openclaw-doctor-incognito-density-");
    const database = openAgentDatabase({ agentId: "main", env });
    const sql = sessionSqlFixture(database.db);
    const oldKey = "agent:main:dashboard:incognito-density";
    const newKey = "agent:main:dashboard:legacy-incognito-density";
    const payload = "incognito-payload-".repeat(128);
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, entry_valid, updated_at) VALUES (${oldKey}, 'incognito-density-owner', ${JSON.stringify({ sessionId: "incognito-density-owner", updatedAt: 1 })}, 1, 1)`.run();
    sql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${oldKey}`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('incognito-density-owner', ${oldKey}, 'conversation', 1, 1)`.run();
    const insertNode = sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, entry_valid, updated_at, parent_session_key) VALUES (?, ?, ?, 1, ?, ?)`;
    const insertWindow = sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at, parent_session_key) VALUES (?, ?, 'conversation', ?, ?, ?)`;
    for (let index = 0; index < 130; index += 1) {
      const sessionKey = `agent:main:incognito-density-${String(index).padStart(3, "0")}`;
      const sessionId = `incognito-density-session-${index}`;
      insertNode.run(
        sessionKey,
        sessionId,
        JSON.stringify({
          parentSessionKey: oldKey,
          payload,
          sessionId,
          updatedAt: index + 2,
        }),
        index + 2,
        oldKey,
      );
      insertWindow.run(sessionId, sessionKey, index + 2, index + 2, oldKey);
    }
    const originalExec = database.db.exec.bind(database.db);
    let writeTransactions = 0;
    vi.spyOn(database.db, "exec").mockImplementation((query) => {
      if (query === "BEGIN IMMEDIATE") {
        writeTransactions += 1;
      }
      return originalExec(query);
    });

    expect(await repairKeys({ apply: true, cfg: {}, env })).toEqual({ found: 1, repaired: 1 });
    expect(writeTransactions).toBeGreaterThanOrEqual(4);
    expect(sql`SELECT count(*) AS count FROM session_nodes WHERE entry_valid <> 1`.get()).toEqual({
      count: 0,
    });
    expect(sql`SELECT session_key FROM session_nodes WHERE session_key = ${newKey}`.get()).toEqual({
      session_key: newKey,
    });
    for (const index of [0, 65, 129]) {
      const sessionKey = `agent:main:incognito-density-${String(index).padStart(3, "0")}`;
      expect(readEntry(sql, sessionKey)).toMatchObject({ parentSessionKey: newKey, payload });
    }
  });

  it("skips virtual tables such as vec0 when scanning session key columns without extensions loaded", async () => {
    const { stateDir, env } = createState("openclaw-doctor-incognito-vec0-");
    const database = openAgentDatabase({ agentId: "main", env });
    const sql = sessionSqlFixture(database.db);
    const oldKey = "agent:main:dashboard:incognito-vec0";
    const newKey = "agent:main:dashboard:legacy-incognito-vec0";
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${oldKey}, 'vec0-session', ${JSON.stringify({ sessionId: "vec0-session", updatedAt: 1 })}, 1)`.run();
    sql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${oldKey}`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('vec0-session', ${oldKey}, 'conversation', 1, 1)`.run();
    await closeAgentDatabases(stateDir);
    closeAgentHandles(stateDir);

    const agentPath = resolveAgentPath({ agentId: "main", env });
    {
      using vecDb = new DatabaseSync(agentPath, { allowExtension: true });
      loadSqliteVec(vecDb);
      vecDb.exec(
        "CREATE VIRTUAL TABLE memory_index_chunks_vec USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[3]);",
      );
    }

    const reopened = openAgentDatabase({ agentId: "main", env });
    const tables = new Set(listSessionKeyColumns(reopened.db).map(({ table }) => table));
    expect(tables.has("memory_index_chunks_vec")).toBe(false);
    expect(tables.has("session_nodes")).toBe(true);
    await closeAgentDatabases(stateDir);
    closeAgentHandles(stateDir);

    expect(await repairKeys({ apply: true, cfg: {}, env })).toEqual({ found: 1, repaired: 1 });
    expect(listEntries({ agentId: "main", env })).toMatchObject([
      { sessionKey: newKey, entry: { sessionId: "vec0-session", updatedAt: 1 } },
    ]);
  });

  it("skips a malformed saved TUI session value and still repairs valid keys", async () => {
    const { env } = createState("openclaw-doctor-incognito-malformed-tui-");
    const database = openAgentDatabase({ agentId: "main", env });
    const sql = sessionSqlFixture(database.db);
    const stateDatabase = openStateDatabase({ env });
    const stateSql = sessionSqlFixture(stateDatabase.db);
    const oldKey = "agent:main:dashboard:incognito-malformed-tui";
    const newKey = "agent:main:dashboard:legacy-incognito-malformed-tui";
    sql`INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (${oldKey}, 'malformed-tui-session', ${JSON.stringify({ sessionId: "malformed-tui-session", updatedAt: 1 })}, 1)`.run();
    sql`UPDATE session_nodes SET entry_valid = 1 WHERE session_key = ${oldKey}`.run();
    sql`INSERT INTO session_windows (session_id, session_key, session_scope, created_at, updated_at) VALUES ('malformed-tui-session', ${oldKey}, 'conversation', 1, 1)`.run();
    stateSql`INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES ('tui.lastSession.main', 'not json', 1)`.run();
    writeConfigMachineState("tui.lastSession.work", oldKey, { env });

    for (const [apply, repaired] of [
      [false, 0],
      [true, 1],
    ] as const) {
      note.mockClear();
      expect(await repairKeys({ apply, cfg: {}, env })).toEqual({ found: 1, repaired });
      expect(note.mock.calls).toEqual([
        [
          "- 1 saved chat reference is damaged and was left unchanged: tui.lastSession.main.",
          "Session SQLite",
        ],
      ]);
    }
    expect(listEntries({ agentId: "main", env, clone: false })[0]?.sessionKey).toBe(newKey);
    expect(readConfigMachineState<string>("tui.lastSession.work", { env })).toBe(newKey);
    expect(
      stateSql`SELECT value_json FROM config_machine_state WHERE state_key = 'tui.lastSession.main'`.get(),
    ).toEqual({ value_json: "not json" });
  });
});
