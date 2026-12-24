import { expect, vi } from "vitest";
import * as sqliteAdmission from "../../infra/sqlite-database-admission.js";
import { resolveSessionEntryCandidateTarget } from "./session-accessor.entry.js";
import { resolveSessionEntry as resolveSessionEntrySelection } from "./session-accessor.sqlite-entry-admitted-read.js";
import { loadSessionEntry, upsertSessionEntryCore } from "./session-accessor.sqlite-entry.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { resolveSessionTranscriptReadTarget } from "./session-accessor.transcript-target.js";
import { listSessionChildEntriesReadOnly } from "./session-entry-children-read.js";
import { test } from "./session-entry-fixture.test-support.js";
import { historyLane } from "./session-transcript-worker-resources.js";

test("ignores unrelated corrupt blobs in focused reads", async ({ store }) => {
  const { database, scope, sessionKey } = store;
  const { storePath } = scope;
  const selected = { sessionId: "focused-session", model: "target" };
  await upsertSessionEntryCore(scope, { ...selected, updatedAt: 42 });
  for (const [childSessionKey, lineage] of [
    ["agent:main:focused-both-child", { spawnedBy: sessionKey }],
    ["agent:main:focused-parent-child", { parentSessionKey: sessionKey }],
    [
      "agent:main:focused-spawned-child",
      { parentSessionKey: "agent:main:other-parent", spawnedBy: sessionKey },
    ],
  ] as const) {
    await upsertSessionEntryCore(
      { ...scope, sessionKey: childSessionKey },
      { ...lineage, sessionId: childSessionKey, updatedAt: 43 },
    );
    recordSessionParticipant(
      { ...scope, sessionKey: childSessionKey },
      { identity: { type: "agent", id: childSessionKey }, promptedAt: 43 },
    );
  }
  expect(loadSessionEntry(scope)?.sessionId).toBe("focused-session");
  const unrelatedEntryJson = "{ unrelated, intentionally invalid JSON";
  database.db
    .prepare(
      "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run("agent:main:unrelated-session", "unrelated-session", unrelatedEntryJson, 1);

  expect(loadSessionEntry(scope)).toMatchObject(selected);
  const children = await listSessionChildEntriesReadOnly(scope);
  expect(children.map((child) => child.sessionKey)).toEqual([
    "agent:main:focused-both-child",
    "agent:main:focused-parent-child",
    "agent:main:focused-spawned-child",
  ]);
  for (const { sessionKey: childKey, entry } of children) {
    expect({
      participants: entry.participants,
      participantCount: entry.participantCount,
    }).toEqual({
      participants: [{ identity: { type: "agent", id: childKey } }],
      participantCount: 1,
    });
  }
  expect(resolveSessionEntrySelection(scope)).toMatchObject({
    existing: { sessionId: "focused-session" },
    legacyKeys: [],
    normalizedKey: sessionKey,
  });
  expect(
    resolveSessionEntryCandidateTarget({
      agentId: "main",
      candidateKeys: [sessionKey],
      cfg: { session: { store: storePath } },
    }),
  ).toMatchObject({ sessionKey, entry: { sessionId: "focused-session" }, persisted: true });
  const transcript = resolveSessionTranscriptReadTarget({
    ...scope,
    sessionId: "focused-session",
  });
  expect(transcript).toMatchObject({ agentId: "main", sessionId: "focused-session", sessionKey });
});

test("lists child sessions while transcript history reads occupy their workers", async ({
  store,
}) => {
  const { scope, sessionKey } = store;
  await upsertSessionEntryCore(scope, { sessionId: "parent-session", updatedAt: 42 });
  await upsertSessionEntryCore(
    { ...scope, sessionKey: "agent:main:busy-history-child" },
    { sessionId: "busy-history-child", spawnedBy: sessionKey, updatedAt: 43 },
  );
  expect(await listSessionChildEntriesReadOnly(scope)).toHaveLength(1);
  const admitted = vi
    .spyOn(sqliteAdmission, "hasSqliteDatabaseSchemaAdmissionForPath")
    .mockReturnValue(true);
  const busy = vi.spyOn(historyLane.pool, "run").mockReturnValue(new Promise(() => {}));
  try {
    let timer: NodeJS.Timeout | undefined;
    const children = await Promise.race([
      listSessionChildEntriesReadOnly(scope),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("child listing waited behind transcript history reads")),
          2_000,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    expect(children.map((child) => child.sessionKey)).toEqual(["agent:main:busy-history-child"]);
  } finally {
    busy.mockRestore();
    admitted.mockRestore();
  }
});
