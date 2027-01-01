import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackSqliteStatementExecutions } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { cleanupTempDirs, makeTempDir } from "../../../test/helpers/temp-dir.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { requireNativeSqliteDatabase } from "../../test-utils/native-sqlite.js";
import {
  applySessionEntryReplacements,
  assignSessionOwner,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import * as entryReads from "./session-accessor.sqlite-entry-read.js";
import {
  readSessionEntrySelectionSnapshot,
  writeSessionEntry,
} from "./session-accessor.sqlite-entry-store.js";
import { recordSessionParticipant } from "./session-accessor.sqlite-participants.native.js";
import { prepareSessionEntryReplacementPublication } from "./session-accessor.sqlite-replacement-publication.js";
import { readSessionEntryReplacementState } from "./session-accessor.sqlite-replacement-read.js";
import { commitSessionEntryReplacementsInDatabase } from "./session-accessor.sqlite-replacement-state.js";
import type { SessionEntryWritePostimages } from "./session-entry-write-postimage.js";
import { promptReport } from "./system-prompt-report.test-support.js";

describe("session entry replacement compare-and-swap", () => {
  const tempDirs: string[] = [];
  let storePath: string;
  let scope: { sessionKey: string; storePath: string };

  beforeEach(async () => {
    storePath = `${makeTempDir(tempDirs, "replacement-cas")}/openclaw-agent.sqlite`;
    scope = { sessionKey: "agent:main:replacement-row", storePath };
    await upsertSessionEntryCore(scope, {
      model: "base",
      sessionId: "replacement-row",
      updatedAt: 10,
    });
  });

  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    cleanupTempDirs(tempDirs);
  });

  it("hydrates replacement candidates once while preserving detached snapshots", async () => {
    const prompt = "synthetic replacement payload ".repeat(8192);
    for (const suffix of ["a", "b"]) {
      await upsertSessionEntryCore(
        { storePath, sessionKey: `agent:main:payload-${suffix}` },
        {
          sessionId: `payload-${suffix}`,
          updatedAt: 10,
          skillsSnapshot: { prompt, skills: [] },
        },
      );
    }
    const database = openOpenClawAgentDatabase({ agentId: "main", path: storePath });
    const reads = trackSqliteStatementExecutions(
      requireNativeSqliteDatabase(database.db),
      ["entries"],
      (sql) => (/\bfrom\s+"session_nodes"/iu.test(sql) ? "entries" : null),
    );
    try {
      const snapshot = readSessionEntryReplacementState(database, {});
      const selected = snapshot.entries.filter(({ sessionKey }) => sessionKey.includes("payload-"));
      expect(selected).toHaveLength(2);
      for (const { entry } of selected) {
        expect(entry.skillsSnapshot?.prompt).toBe(prompt);
        if (entry.skillsSnapshot) {
          entry.skillsSnapshot.prompt = "detached mutation";
        }
      }
      expect(reads.textBytes.entries).toBeLessThan(prompt.length * 3);
    } finally {
      reads.restore();
    }
    expect(
      loadSessionEntry({ storePath, sessionKey: "agent:main:payload-a" })?.skillsSnapshot?.prompt,
    ).toBe(prompt);
  });

  it.each([true, false])("patches unread=%s without decoding saved snapshots", (unread) => {
    const { sessionKey } = scope;
    const sessionId = "replacement-row";
    const snapshots = {
      skillsSnapshot: { prompt: "saved instructions ".repeat(4096), skills: [] },
      systemPromptReport: promptReport(123, 42000, 41000),
      sessionDiffBaseline: { version: 1 as const, sessionId, root: "/synthetic", files: [] },
    };
    const fieldPatch = {
      fields: unread ? (["markedUnreadAt"] as const) : (["markedUnreadAt", "lastReadAt"] as const),
      guardFields: ["markedUnreadAt"] as const,
      conditionalAckKeys: unread ? undefined : new Set([sessionKey]),
      returnBaseline: true,
    };
    const cold = new Set(Object.values(snapshots).map((value) => JSON.stringify(value)));
    runOpenClawAgentWriteTransaction(
      (database) => {
        writeSessionEntry(database, sessionKey, {
          sessionId,
          updatedAt: 10,
          markedUnreadAt: 20,
          ...snapshots,
        });
        using parse = vi.spyOn(JSON, "parse");
        const { entries, expectedRows } = readSessionEntryReplacementState(database, {
          sessionKeys: [sessionKey],
          fieldPatch,
        });
        const entry = entries[0]!.entry;
        if (unread) {
          entry.markedUnreadAt = 30;
        } else {
          delete entry.markedUnreadAt;
          entry.lastReadAt = 30;
        }
        const postimages: SessionEntryWritePostimages = new Map();
        const result = commitSessionEntryReplacementsInDatabase(
          database,
          {
            expectedRows,
            fieldPatch,
            validationKeys: [sessionKey],
            labelOwnerKeys: [],
            replacements: [{ sessionKey, entry }],
          },
          () => {},
          undefined,
          undefined,
          postimages,
        );
        const publication = prepareSessionEntryReplacementPublication(result, database, {
          postimages,
        });
        expect(parse.mock.calls.filter(([text]) => cold.has(text))).toHaveLength(0);
        for (const field of Object.keys(snapshots)) {
          expect(entry).not.toHaveProperty(field);
          expect(result.current.get(sessionKey)).not.toHaveProperty(field);
        }
        expect(publication.patchDiffBaselines?.get(sessionKey)).toBe(
          JSON.stringify(snapshots.sessionDiffBaseline),
        );
        expect(publication.changedKeys).toEqual([sessionKey]);
      },
      { agentId: "main", path: storePath },
    );
    const persisted = loadSessionEntry({ ...scope, readConsistency: "latest" });
    expect(persisted).toMatchObject({ ...snapshots, updatedAt: 10 });
    expect(persisted?.markedUnreadAt).toBe(unread ? 30 : undefined);
    expect(persisted?.lastReadAt).toBe(unread ? undefined : 30);
  });

  it("skips node writes and publication when repeating a color and icon patch", () => {
    const { sessionKey } = scope;
    const fieldPatch = {
      fields: ["color", "icon"] as const,
      guardFields: [],
      returnBaseline: false,
    };
    runOpenClawAgentWriteTransaction(
      (database) => {
        const statements = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(database.db),
          ["nodes"],
          (sql) => (/\bupdate "session_nodes"/iu.test(sql) ? "nodes" : null),
        );
        try {
          for (const changed of [true, false]) {
            const { entries, expectedRows } = readSessionEntryReplacementState(database, {
              sessionKeys: [sessionKey],
              fieldPatch,
            });
            const entry = { ...entries[0]!.entry, color: "purple", icon: "⭐" };
            const postimages: SessionEntryWritePostimages = new Map();
            const result = commitSessionEntryReplacementsInDatabase(
              database,
              {
                expectedRows,
                fieldPatch,
                validationKeys: [sessionKey],
                labelOwnerKeys: [],
                replacements: [{ sessionKey, entry }],
              },
              () => {},
              undefined,
              undefined,
              postimages,
            );
            const publication = prepareSessionEntryReplacementPublication(result, database, {
              postimages,
            });
            expect(publication.changedKeys).toEqual(changed ? [sessionKey] : []);
            expect(statements.counts.nodes).toBe(changed ? 1 : 0);
            statements.counts.nodes = 0;
          }
        } finally {
          statements.restore();
        }
      },
      { agentId: "main", path: storePath },
    );
    expect(loadSessionEntry({ ...scope, readConsistency: "latest" })).toMatchObject({
      color: "purple",
      icon: "⭐",
    });
  });

  it("rejects a row deleted during its detached snapshot", async () => {
    await expect(
      applySessionEntryReplacements({
        sessionKeys: [scope.sessionKey],
        storePath,
        update: (entries) => {
          openOpenClawAgentDatabase({ agentId: "main", path: storePath })
            .db.prepare("DELETE FROM session_nodes WHERE session_key = ?")
            .run(scope.sessionKey);
          return {
            replacements: entries.map(({ entry, sessionKey }) => ({
              entry: { ...entry, model: "stale-replacement" },
              sessionKey,
            })),
            result: undefined,
          };
        },
      }),
    ).rejects.toThrow("changed before replacement");
    expect(loadSessionEntry({ ...scope, readConsistency: "latest" })).toBeUndefined();
  });

  it("copies saved snapshots only for persisted publication and detached output", () => {
    const options = { agentId: "main", path: storePath };
    const prompt = "synthetic saved context ".repeat(2048);
    runOpenClawAgentWriteTransaction((database) => {
      writeSessionEntry(database, scope.sessionKey, {
        sessionId: "replacement-row",
        updatedAt: 10,
        skillsSnapshot: { prompt, skills: [] },
        pluginExtensions: { synthetic: { value: "persisted" } },
      });
      const { expectedRows, entries } = readSessionEntryReplacementState(database, {
        sessionKeys: [scope.sessionKey],
      });
      const entry = { ...entries[0]!.entry, updatedAt: 20 };
      const original = structuredClone(entry);
      const statements = trackSqliteStatementExecutions(
        requireNativeSqliteDatabase(database.db),
        ["entries", "nodes", "windows"],
        (sql) =>
          /\bfrom\s+"session_nodes"/iu.test(sql)
            ? "entries"
            : /\binsert into "session_nodes"/iu.test(sql)
              ? "nodes"
              : /\binsert into "session_windows"/iu.test(sql)
                ? "windows"
                : null,
      );
      const clone = vi.spyOn(globalThis, "structuredClone");
      try {
        const result = commitSessionEntryReplacementsInDatabase(
          database,
          {
            expectedRows,
            validationKeys: [scope.sessionKey],
            labelOwnerKeys: [],
            replacements: [{ sessionKey: scope.sessionKey, entry }],
          },
          () => {},
        );
        expect(statements.counts).toEqual({ entries: 1, nodes: 1, windows: 1 });
        expect(statements.rowCounts.entries).toBe(1);
        const copiedPromptBytes = clone.mock.calls.reduce((bytes, [value]) => {
          const copied = value as { skillsSnapshot?: { prompt?: string } };
          return (
            bytes + (copied?.skillsSnapshot?.prompt === prompt ? Buffer.byteLength(prompt) : 0)
          );
        }, 0);
        expect(copiedPromptBytes).toBe(Buffer.byteLength(prompt) * 2);
        expect(entry).toEqual(original);
        expect(Object.isFrozen(entry.skillsSnapshot)).toBe(false);
        entry.skillsSnapshot!.prompt = "caller mutation after commit";
        expect(result.current.get(scope.sessionKey)?.skillsSnapshot?.prompt).toBe(prompt);
      } finally {
        clone.mockRestore();
        statements.restore();
      }
    }, options);
    expect(loadSessionEntry({ ...scope, readConsistency: "latest" })).toMatchObject({
      updatedAt: 20,
      skillsSnapshot: { prompt },
      pluginExtensions: { synthetic: { value: "persisted" } },
    });
  });

  it.each(["ordinary", "self-alias"] as const)(
    "reads one validation cohort without revisiting unrelated rows during %s replacements",
    (mode) => {
      const options = { agentId: "main", path: storePath };
      const unrelatedKeys = Array.from(
        { length: 4 },
        (_, index) => `agent:main:unrelated-${index}`,
      );
      let unrelatedReads = 0;
      runOpenClawAgentWriteTransaction((database) => {
        for (const [index, sessionKey] of unrelatedKeys.entries()) {
          writeSessionEntry(database, sessionKey, {
            sessionId: `unrelated-${index}`,
            updatedAt: 10,
          });
        }
        const validationKeys = [scope.sessionKey, ...unrelatedKeys, "agent:main:absent"];
        const { expectedRows } = readSessionEntryReplacementState(database, {
          sessionKeys: validationKeys,
        });
        const previous = expectedRows.get(scope.sessionKey)!.entry;
        const reads = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(database.db),
          ["entries"],
          (sql) => (/\bfrom\s+"session_nodes"/iu.test(sql) ? "entries" : null),
        );
        const prepare = entryReads.prepareExactSessionEntryRowReads;
        const observe = vi
          .spyOn(entryReads, "prepareExactSessionEntryRowReads")
          .mockImplementation((...args) => {
            const read = prepare(...args);
            return (sessionKey) => {
              const selected = read(sessionKey);
              if (selected && unrelatedKeys.includes(sessionKey)) {
                const entry = selected.entry;
                Object.defineProperty(selected, "entry", {
                  get() {
                    unrelatedReads++;
                    return entry;
                  },
                });
              }
              return selected;
            };
          });
        try {
          commitSessionEntryReplacementsInDatabase(
            database,
            {
              expectedRows,
              validationKeys,
              labelOwnerKeys: [],
              replacements: ["first", "second"].map((label) => ({
                sessionKey: scope.sessionKey,
                entry: { ...previous, label },
                previousSessionKeys: mode === "self-alias" ? [scope.sessionKey] : undefined,
              })),
            },
            () => {
              expect(reads.counts.entries).toBe(1);
              expect(reads.rowCounts.entries).toBe(5);
              unrelatedReads = 0;
            },
          );
          expect(reads.counts.entries).toBe(1);
          expect(unrelatedReads).toBe(0);
        } finally {
          observe.mockRestore();
          reads.restore();
        }
      }, options);
      expect(loadSessionEntry({ ...scope, readConsistency: "latest" })).toMatchObject({
        label: "second",
        model: "base",
      });
      for (const [index, sessionKey] of unrelatedKeys.entries()) {
        expect(loadSessionEntry({ storePath, sessionKey })).toMatchObject({
          sessionId: `unrelated-${index}`,
          updatedAt: 10,
        });
      }
    },
  );

  it("publishes detached persisted bytes and participant facts without rereading the writer", () => {
    recordSessionParticipant(scope, {
      identity: { type: "agent", id: "contributor" },
      promptedAt: 1,
    });
    runOpenClawAgentWriteTransaction(
      (database) => {
        const snapshot = readSessionEntrySelectionSnapshot(
          database,
          scope.sessionKey,
          true,
          true,
        )[0]!;
        const previous = snapshot.entry;
        const postimages: SessionEntryWritePostimages = new Map();
        const written = writeSessionEntry(
          database,
          scope.sessionKey,
          {
            ...previous,
            model: "committed",
            participantCount: 99,
            participants: [{ identity: { type: "agent", id: "forged" } }],
            skillsSnapshot: { prompt: "private saved prompt", skills: [] },
          },
          {
            canonicalPreviousEntry: previous,
            canonicalPreviousRow: snapshot.row,
            canonicalPreviousWindow: snapshot.window,
            canonicalPreviousSideTables: snapshot.sideTables,
            postimages,
          },
        );
        const changes = {
          previous: new Map([[scope.sessionKey, previous]]),
          current: new Map([[scope.sessionKey, written]]),
          pendingArchiveRecovery: false,
          membershipInvalidatedKeys: [],
          maintenancePlans: [],
        };
        const reads = trackSqliteStatementExecutions(
          requireNativeSqliteDatabase(database.db),
          ["publication"],
          (sql) =>
            /\bfrom\s+"(?:session_nodes|session_participants|session_windows)"/iu.test(sql)
              ? "publication"
              : null,
        );
        try {
          written.model = "not committed";
          if (previous.participants?.[0]) {
            previous.participants[0].identity.id = "caller-owned";
          }
          const publication = prepareSessionEntryReplacementPublication(changes, database, {
            captureFullFacts: true,
            postimages,
          });
          expect(publication.current.get(scope.sessionKey)).toMatchObject({
            model: "committed",
            participants: [{ identity: { type: "agent", id: "contributor" } }],
            participantCount: 1,
          });
          expect(publication.current.get(scope.sessionKey)?.skillsSnapshot).toBeUndefined();
          expect(publication.fullEntries?.get(scope.sessionKey)?.skillsSnapshot?.prompt).toBe(
            "private saved prompt",
          );
          expect(reads.counts.publication).toBe(0);
        } finally {
          reads.restore();
        }
      },
      { agentId: "main", path: storePath },
    );
    expect(loadSessionEntry(scope)).toMatchObject({
      model: "committed",
      skillsSnapshot: { prompt: "private saved prompt" },
      participants: [{ identity: { type: "agent", id: "contributor" } }],
    });
  });

  it("rejects a replacement prepared under a session owner that changes before commit", async () => {
    const assignedBy = { id: "assigner", type: "human" as const };
    assignSessionOwner(scope, {
      assignedBy,
      owner: { id: "owner-a", type: "human" },
    });

    await expect(
      applySessionEntryReplacements({
        sessionKeys: [scope.sessionKey],
        storePath,
        update: (entries) => {
          expect(entries[0]?.entry.owner?.actor.id).toBe("owner-a");
          assignSessionOwner(scope, {
            assignedBy,
            owner: { id: "owner-b", type: "human" },
          });
          return {
            replacements: entries.map(({ entry, sessionKey }) => ({
              entry: { ...entry, model: "stale-owner-replacement" },
              sessionKey,
            })),
            result: undefined,
          };
        },
      }),
    ).rejects.toThrow("changed before replacement");

    expect(loadSessionEntry({ ...scope, readConsistency: "latest" })).toMatchObject({
      model: "base",
      owner: { actor: { id: "owner-b", type: "human" } },
      sessionId: "replacement-row",
    });
  });
});
