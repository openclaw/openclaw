import { MessageChannel } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { runWithSqliteBusyTimeout } from "../../infra/sqlite-busy-timeout.js";
import {
  currentSqliteWorkerOperationAdmission,
  type SqliteWorkerOperationContext,
} from "../../infra/sqlite-worker-operation-settlement.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { createSessionCompoundWorkerFixture } from "./session-compound-worker.test-support.js";
import {
  commitSessionEntryPatch,
  readSessionEntryPatchSnapshot,
} from "./session-entry-patch.worker.js";
import { SqliteSessionMutationConflictError } from "./session-mutation-conflict-error.js";

it.each([
  "released",
  "held",
  "fields",
  "refused",
  "newer",
  "replaced",
  "lifecycle",
  "callback",
  "lost reply",
  "admission",
  "entry merge",
  "entry held",
  "entry conflict",
] as const)("handles a busy session patch (%s)", (outcome) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const f = createSessionCompoundWorkerFixture();
    const { db, path, agentId } = f.database;
    const { sessionKey, sessionId } = f.scope;
    const options = { path, agentId };
    const digest = {
      sessionKey,
      sessionId,
      runId: "observer-run",
      revision: 1,
      updatedAt: 2,
      headline: "Checking progress",
      health: "on-track" as const,
    };
    const foreign = new (requireNodeSqlite().DatabaseSync)(path);
    const { port1, port2 } = new MessageChannel();
    const timeouts: unknown[] = [];
    const timeout = () => db.prepare("PRAGMA busy_timeout").get()?.timeout;
    const exec = db.exec.bind(db);
    const native = vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql === "BEGIN IMMEDIATE") {
        timeouts.push(timeout());
      }
      exec(sql);
    });
    const busy = Object.assign(new Error("not a busy BEGIN"), { errcode: 5 });
    let attempts = 0;
    let callbacks = 0;
    const commitTimeouts: unknown[] = [];
    const injected = outcome === "callback" || outcome === "lost reply" || outcome === "admission";
    const stale = outcome === "newer" || outcome === "replaced" || outcome === "lifecycle";
    const held = outcome === "held" || outcome === "entry held";
    const conflict = outcome === "entry conflict";
    const entry = {
      selection: { kind: "entry", sessionKey, exact: true },
      sessionKey,
      operationLabel: "session-entry.patch",
      validateCanonicalKeys: true,
      preserveActivity: true,
    } as const;
    const fields = { kind: "fields", patch: { label: "changed" } } as const;
    const input = (): Parameters<typeof commitSessionEntryPatch>[0] => {
      if (conflict) {
        const prepared = readSessionEntryPatchSnapshot(f.database, entry.selection, true);
        const writeBase = prepared[0]?.entry;
        if (!writeBase) {
          throw new Error("Expected a prepared session entry");
        }
        return { ...entry, prepared, writeBase, next: { ...writeBase, ...fields.patch } };
      }
      if (outcome === "entry merge" || outcome === "entry held") {
        return { ...entry, operation: fields };
      }
      return {
        ...entry,
        selection: { kind: "target", target: f.target },
        operationLabel: "session-entry-target.patch",
        operation: outcome === "fields" ? fields : { kind: "observer-digest", sessionId, digest },
      };
    };
    const owner: SqliteWorkerOperationContext = { port: port1 };
    const commit = () =>
      currentSqliteWorkerOperationAdmission.run({ owner, port: port1, active: true }, () =>
        commitSessionEntryPatch(input(), {
          options,
          open: () => f.database,
          admit(stage) {
            if (stage === "commit") {
              commitTimeouts.push(timeout());
            }
          },
          writeTransaction(operationLabel, _owner, write) {
            attempts++;
            if (outcome === "admission") {
              throw busy;
            }
            if (attempts === 2 && outcome === "refused") {
              throw new Error("owner changed");
            }
            try {
              const result = runOpenClawAgentWriteTransaction(
                (current) => {
                  callbacks++;
                  const receipt = write(current);
                  if (outcome === "callback") {
                    throw busy;
                  }
                  return receipt;
                },
                options,
                { operationLabel },
              );
              if (outcome === "lost reply") {
                throw busy;
              }
              return result;
            } finally {
              if (foreign.isTransaction && !held) {
                foreign.exec("ROLLBACK");
                if (conflict || outcome === "entry merge") {
                  replaceSessionEntrySync(f.scope, { ...f.read()!, displayName: "sibling" });
                } else if (stale) {
                  const next = { ...f.read()! };
                  if (outcome === "newer") {
                    next.observerDigest = { ...digest, revision: 2 };
                  } else if (outcome === "replaced") {
                    next.sessionId = "replacement";
                  } else {
                    next.lifecycleRevision = "replacement";
                  }
                  replaceSessionEntrySync(f.scope, next);
                }
              }
            }
          },
        }),
      );
    try {
      if (!injected) {
        foreign.exec("BEGIN IMMEDIATE");
      }
      runWithSqliteBusyTimeout(db, 0, () => {
        if (conflict) {
          expect(commit).toThrow(SqliteSessionMutationConflictError);
          expect(attempts).toBe(2);
          expect(callbacks).toBe(1);
          expect(commitTimeouts).toEqual([]);
        } else if (outcome === "released" || stale || outcome === "entry merge") {
          expect(commit().kind).toBe("session-entry-patch-committed");
          expect(attempts).toBe(2);
          expect(callbacks).toBe(1);
          expect(commitTimeouts).toEqual([0]);
          expect(timeouts.at(-1)).toBe(250);
        } else if (injected) {
          expect(commit).toThrow(busy);
          expect(attempts).toBe(1);
          expect(callbacks).toBe(outcome === "admission" ? 0 : 1);
        } else {
          expect(commit).toThrow(
            outcome === "refused" ? "owner changed" : expect.objectContaining({ errcode: 5 }),
          );
          expect(attempts).toBe(outcome === "fields" ? 1 : 2);
          expect(timeouts).toEqual(held ? [0, 250] : [0]);
          expect(callbacks).toBe(0);
          expect(commitTimeouts).toEqual([]);
        }
        const committed =
          outcome === "released" || stale || outcome === "lost reply" || outcome === "entry merge";
        expect(owner.committed !== undefined).toBe(committed);
        expect(timeout()).toBe(0);
        expect(db.isTransaction).toBe(false);
      });
    } finally {
      native.mockRestore();
      foreign.close();
      port1.close();
      port2.close();
    }
    const row = f.read()!;
    if (conflict || outcome === "entry merge") {
      expect(row).toMatchObject({
        displayName: "sibling",
        label: conflict ? "initial" : "changed",
      });
    } else if (outcome === "entry held") {
      expect(row.label).toBe("initial");
    }
    expect(row.sessionId).toBe(outcome === "replaced" ? "replacement" : sessionId);
    if (outcome === "lifecycle") {
      expect(row.lifecycleRevision).toBe("replacement");
    }
    if (outcome === "newer") {
      expect(row.observerDigest?.revision).toBe(2);
    } else {
      const persisted = outcome === "released" || outcome === "lost reply";
      expect(row.observerDigest).toEqual(persisted ? digest : undefined);
    }
  }),
);
