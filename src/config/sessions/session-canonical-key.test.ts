import path from "node:path";
import { DatabaseSync, StatementSync, type SQLInputValue } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import type { SqlConnection } from "../../infra/sql-connection.js";
import { invalidateOpenClawAgentCanonicalValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  assignSessionOwner,
  listSessionEntriesReadOnly,
  loadSessionEntryReadOnly,
  replaceSessionEntrySync,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { scanDoctorSessionEntriesStrict } from "./session-accessor.sqlite-canonical-inventory.js";
import { readSessionEntryCache } from "./session-accessor.sqlite-entry-cache.js";
import { listSessionEntryRows } from "./session-accessor.sqlite-entry.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { ensureTranscriptSessionRoot } from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import {
  assertCanonicalSqliteSessionKeysCurrent,
  markCanonicalSessionValidationPending,
  setCanonicalSqliteSessionMainKey,
} from "./session-canonical-key.js";
import type { SessionEntry } from "./types.js";

const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cold-session-keys-");

function closeColdDatabases() {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
}

function createScope(entry?: Partial<SessionEntry>, sessionKey = "agent:main:cold-key") {
  const stateDir = sessionDirs.make();
  const scope = {
    agentId: "main",
    env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
    storePath: path.join(stateDir, "agents/main/agent/openclaw-agent.sqlite"),
    sessionKey,
  };
  if (entry) {
    seed(scope, entry);
  }
  return scope;
}

function seed(
  scope: ReturnType<typeof createScope>,
  entry: Partial<SessionEntry>,
  key = scope.sessionKey,
) {
  replaceSessionEntrySync(
    { ...scope, sessionKey: key },
    { sessionId: "cold-key", updatedAt: 1, ...entry },
  );
}

function doctor(scope: ReturnType<typeof createScope>, count: number) {
  const entries: SessionEntry[] = [];
  expect(scanDoctorSessionEntriesStrict(scope, ({ entry }) => entries.push(entry))).toBe(count);
  return entries;
}

function rootRows(db: SqlConnection) {
  return {
    root: db
      .prepare("SELECT session_key FROM session_windows WHERE session_id = ?")
      .get("new-root"),
    events: db.prepare("SELECT seq FROM transcript_events WHERE session_id = ?").all("new-root"),
  };
}

function open(scope: ReturnType<typeof createScope>) {
  return openOpenClawAgentDatabase({ ...scope, path: scope.storePath });
}

function list(scope: ReturnType<typeof createScope>, clone?: boolean) {
  return listSessionEntriesReadOnly({ ...scope, projection: "list", clone });
}

function updateRow(
  db: SqlConnection,
  key: string,
  assignments: string,
  ...values: SQLInputValue[]
) {
  db.prepare(`UPDATE session_nodes SET ${assignments} WHERE session_key = ?`).run(...values, key);
}

it("rejects malformed numeric metadata before Doctor inventory publishes typed entries", () => {
  const scope = createScope({ spawnDepth: 2 });
  const database = open(scope);
  updateRow(
    database.db,
    scope.sessionKey,
    "entry_json = ?, entry_valid = 1",
    JSON.stringify({
      sessionId: "cold-key",
      updatedAt: 1,
      delivery: { kind: "none" },
      spawnDepth: "2",
    }),
  );

  expect(() => doctor(scope, 1)).toThrow('Session field "spawnDepth" must be a finite number');
});

it("keeps timestamp-mismatched keys without strengthening Doctor validation", () => {
  const scope = createScope({});
  const database = open(scope);
  updateRow(database.db, scope.sessionKey, "updated_at = 2, entry_valid = 1");
  closeOpenClawAgentDatabasesForTest();
  const held = open(scope);
  expect(list(scope)).toEqual([]);
  const cached = readSessionEntryCache(held, { cache: true });
  expect(cached.keys).toEqual([scope.sessionKey]);
  expect(cached.entries.size).toBe(0);
  expect(doctor(scope, 1)[0]?.updatedAt).toBe(1);
});

it.each([false, true])(
  "discards metadata straddling a sibling commit before caching participants (pending rewrite: %s)",
  (certifiedReopen) => {
    const entry = { sessionId: "cold-key", updatedAt: 1, label: "before" };
    const scope = createScope(entry);
    recordSessionParticipant(scope, { identity: { type: "profile", id: "before" }, promptedAt: 1 });
    const pending = open(scope);
    if (certifiedReopen) {
      pending.db.exec(
        "UPDATE session_nodes SET entry_json = entry_json || ' '; UPDATE session_nodes SET entry_valid = 1",
      );
      markCanonicalSessionValidationPending(pending, [scope.sessionKey]);
      closeOpenClawAgentDatabaseByPath(scope.storePath);
    } else {
      invalidateOpenClawAgentCanonicalValidation(pending);
      closeOpenClawAgentDatabasesForTest();
    }
    open(scope);
    using writer = openNodeSqliteDatabase(scope.storePath);
    const originalParse = JSON.parse;
    let committed = false;
    using parse = vi.spyOn(JSON, "parse");
    parse.mockImplementation((text, reviver) => {
      const value = originalParse(text, reviver);
      if (!committed && value?.sessionId === entry.sessionId && value?.label === "before") {
        committed = true;
        writer.exec("BEGIN IMMEDIATE");
        updateRow(
          writer,
          scope.sessionKey,
          "entry_json = ?, label = 'after', entry_valid = 1",
          JSON.stringify({ ...entry, label: "after" }),
        );
        markCanonicalSessionValidationPending({ agentId: scope.agentId, db: writer }, [
          scope.sessionKey,
        ]);
        writer.prepare("UPDATE session_participants SET actor_id = 'after'").run();
        writer.exec("COMMIT");
      }
      return value;
    });
    const first = list(scope)[0]?.entry;
    expect(first).toMatchObject({
      label: "after",
      participants: [{ identity: { type: "profile", id: "after" } }],
    });
    expect(list(scope)[0]?.entry).toEqual(first);
  },
);

it("does not publish a partial snapshot after a later malformed row", () => {
  const scope = createScope({ label: "before" });
  const otherKey = "agent:main:z-later";
  seed(scope, { sessionId: "later" }, otherKey);
  const database = open(scope);
  markCanonicalSessionValidationPending(database, [otherKey]);
  updateRow(database.db, otherKey, "entry_json = '{'");
  closeOpenClawAgentDatabasesForTest();
  const held = open(scope);
  // The healthy row lists without publishing the malformed sibling into the cache.
  expect(list(scope).map(({ entry }) => entry.label)).toEqual(["before"]);
  expect(list(scope).map(({ entry }) => entry.label)).toEqual(["before"]);
  expect(readSessionEntryCache(held, { cache: false }).entries.has(otherKey)).toBe(false);
  for (const [key, id] of [
    [scope.sessionKey, "cold-key"],
    [otherKey, "later"],
  ] as const) {
    updateRow(
      held.db,
      key,
      "entry_json = ?, entry_valid = 1",
      JSON.stringify({ sessionId: id, updatedAt: 1, label: "repaired" }),
    );
  }
  expect(list(scope).map(({ entry }) => entry.label)).toEqual(["repaired", "repaired"]);
});

it("reads parseable uncertified rows while keeping canonical readiness pending", () => {
  const scope = createScope({ label: "uncertified" });
  const database = open(scope);
  markCanonicalSessionValidationPending(database, [scope.sessionKey]);
  updateRow(database.db, scope.sessionKey, "entry_valid = 0");
  // Stable persisted shape: parseable bytes with entry_valid = 0 stay readable after
  // upgrade, but write admission still requires Doctor certification.
  expect(() => assertCanonicalSqliteSessionKeysCurrent(database)).toThrow(
    /invalid persisted session row requires repair/,
  );
  closeOpenClawAgentDatabasesForTest();

  expect(list(scope).map(({ sessionKey }) => sessionKey)).toEqual([scope.sessionKey]);
  expect(loadSessionEntryReadOnly(scope)).toMatchObject({
    sessionId: "cold-key",
    label: "uncertified",
  });
});

it("reuses one listing admission for quarantine diagnostics", () => {
  const scope = createScope({ label: "uncertified" });
  const database = open(scope);
  markCanonicalSessionValidationPending(database, [scope.sessionKey]);
  updateRow(database.db, scope.sessionKey, "entry_valid = 0");
  closeOpenClawAgentDatabasesForTest();

  const scans: string[] = [];
  const observation = observeSqliteReadSql(StatementSync.prototype, (sql) => {
    if (/from "session_nodes"/i.test(sql) && /retained_window/i.test(sql)) {
      scans.push(sql);
    }
  });
  try {
    const captured: string[][] = [];
    expect(
      listSessionEntriesReadOnly({
        ...scope,
        projection: "list",
        captureInvalidSessionKeys: (keys) => captured.push([...keys]),
      }).map(({ sessionKey }) => sessionKey),
    ).toEqual([scope.sessionKey]);
    // The callback reports from the listing admission rather than triggering its own scan.
    expect(captured).toEqual([[]]);
    expect(scans).toHaveLength(1);
  } finally {
    observation.restore();
  }
});

it("preserves a literal main key after the main alias changes with a warm reader", () => {
  const scope = createScope({ sessionId: "main-alias" }, "agent:main:main");
  const read = () => listSessionEntryRows(scope);
  expect(read()).toHaveLength(1);
  const database = open(scope);
  setCanonicalSqliteSessionMainKey(database, "custom");
  expect(
    read().map(({ sessionKey, entry }) => ({ sessionKey, sessionId: entry.sessionId })),
  ).toEqual([{ sessionKey: "agent:main:main", sessionId: "main-alias" }]);
});

it("revalidates a changed policy before writing a literal main transcript root", () => {
  const scope = createScope({});
  const otherKey = "agent:main:z-later";
  const otherEntry = { sessionId: "later", updatedAt: 1 };
  seed(scope, otherEntry, otherKey);
  const database = open(scope);
  runOpenClawAgentWriteTransaction(
    (writer) => ensureTranscriptSessionRoot(writer, { ...scope, sessionId: "cold-key" }, 1),
    { ...scope, path: scope.storePath },
  );
  const append = () =>
    runOpenClawAgentWriteTransaction(
      (writer) =>
        appendTranscriptEventInTransaction(
          writer,
          { ...scope, sessionKey: "agent:main:main", sessionId: "new-root" },
          { type: "message", id: "new-message", message: { role: "user", content: "new" } },
        ),
      { ...scope, path: scope.storePath },
    );
  using external = new DatabaseSync(scope.storePath);
  setCanonicalSqliteSessionMainKey(database, "custom");
  external.exec("BEGIN IMMEDIATE");
  updateRow(external, otherKey, "entry_json = '{'");
  markCanonicalSessionValidationPending({ agentId: scope.agentId, db: external }, [otherKey]);
  external.exec("COMMIT");
  expect(append).toThrow("invalid persisted session row requires repair for agent:main:z-later");
  expect(rootRows(database.db)).toEqual({ root: undefined, events: [] });
  updateRow(external, otherKey, "entry_json = ?, entry_valid = 1", JSON.stringify(otherEntry));
  expect(append()).toEqual(expect.any(String));
  expect(rootRows(database.db)).toEqual({
    root: { session_key: "agent:main:main" },
    events: [{ seq: 0 }],
  });
});

it("decodes cold list metadata once and preserves projected values with a retained handle", () => {
  const scope = createScope({
    owner: { actor: { type: "agent", id: "json-owner" } },
    skillsSnapshot: { prompt: "saved prompt".repeat(4096), skills: [] },
  });
  assignSessionOwner(scope, {
    owner: { type: "agent", id: "column-owner" },
    assignedBy: { type: "agent", id: "assigner" },
    assignedAt: 2,
  });
  recordSessionParticipant(scope, {
    identity: { type: "profile", id: "participant" },
    promptedAt: 3,
  });
  const placeholderKey = "agent:main:retained";
  runOpenClawAgentWriteTransaction((database) => {
    ensureTranscriptSessionRoot(
      database,
      { ...scope, sessionKey: placeholderKey, sessionId: "retained" },
      4,
    );
  }, scope);
  closeColdDatabases();
  const database = open(scope);
  {
    using parse = vi.spyOn(JSON, "parse");
    const rows = list(scope, false);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.entry).toMatchObject({
      sessionId: "cold-key",
      owner: {
        actor: { type: "agent", id: "column-owner" },
        assignedBy: { type: "agent", id: "assigner" },
        assignedAt: 2,
      },
      participants: [{ identity: { type: "profile", id: "participant" } }],
      participantCount: 1,
    });
    expect(rows[0]?.entry.skillsSnapshot).toBeUndefined();
    expect(
      parse.mock.calls.filter(([value]) => value.includes('"sessionId":"cold-key"')),
    ).toHaveLength(1);
    const cached = readSessionEntryCache(database, { cache: true });
    expect(cached.keys).toEqual([scope.sessionKey, placeholderKey]);
    expect(cached.entries.has(placeholderKey)).toBe(false);
    expect(cached.entries.get(scope.sessionKey)).toBe(rows[0]?.entry);
  }
  const [entry] = doctor(scope, 1);
  expect(entry?.owner).toBeUndefined();
  expect(entry?.skillsSnapshot?.prompt).toBe("saved prompt".repeat(4096));
});

it("omits saved prompts before decoding keys but retains them for Doctor", async () => {
  const scope = createScope();
  const prompt = "synthetic saved prompt ".repeat(8192);
  await upsertSessionEntryCore(scope, { sessionId: "cold-key", updatedAt: 1 });
  await upsertSessionEntryCore(
    { ...scope, sessionKey: "agent:main:unrelated" },
    { sessionId: "unrelated", updatedAt: 2, skillsSnapshot: { prompt, skills: [] } },
  );
  await closeOpenClawAgentDatabasesAsync();
  closeColdDatabases();

  {
    using parse = vi.spyOn(JSON, "parse");
    expect(loadSessionEntryReadOnly(scope)?.sessionId).toBe("cold-key");
    expect(parse.mock.calls.filter(([value]) => value.includes(prompt))).toHaveLength(0);
  }

  const entries = doctor(scope, 2);
  expect(entries.find((entry) => entry.sessionId === "unrelated")?.skillsSnapshot?.prompt).toBe(
    prompt,
  );
});
