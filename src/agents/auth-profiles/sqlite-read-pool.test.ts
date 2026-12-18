import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import { SqliteSnapshotCleanupError } from "../../infra/sqlite-lifecycle-errors.js";
import { cleanupSnapshotOperations } from "../../infra/sqlite-readonly-location-cleanup.js";
import { openSqliteReadOnlyDatabase as openReader } from "../../infra/sqlite-snapshot-source.js";
import { readDatabasePathIdentitySync as pathIdentity } from "../../infra/sqlite-worker-identity.js";
import { withArtifactPreservingStateReads } from "../../state/artifact-preserving-state-reads.js";
import { readAuthProfileRowsReadOnly as readRows } from "./sqlite-json.js";
import {
  acquireAuthProfileReadDatabase as acquireReader,
  closeAuthProfileReadPool,
} from "./sqlite-read-pool.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const readable = (raw: object) => ({ status: "readable", raw });
const credentials = (key: string) => ({ profiles: { fixture: { key } } });

function withDatabase(databasePath: string, store: object, run = (_writer: DatabaseSync) => {}) {
  const writer = openNodeSqliteDatabase(databasePath);
  try {
    writer.exec(`
      CREATE TABLE auth_profile_store (store_key TEXT PRIMARY KEY, store_json TEXT);
      CREATE TABLE auth_profile_state (state_key TEXT PRIMARY KEY, state_json TEXT);
    `);
    writer
      .prepare("INSERT INTO auth_profile_store VALUES ('primary', ?)")
      .run(JSON.stringify(store));
    run(writer);
  } finally {
    closeAuthProfileReadPool({ kind: "database", databasePath });
    writer.close();
  }
}

const readerArgs = (file: string) => [file, openReader, undefined, pathIdentity(file).key] as const;
const read = (file: string) => readRows(...readerArgs(file));

it("keeps the auth reader alive across committed writes until owner disposal", () => {
  const databasePath = path.join(tempDirs.make("auth-reader-lifetime-"), "agent.sqlite");
  withDatabase(databasePath, { version: 1, profiles: {} }, (writer) => {
    writer.exec(`INSERT INTO auth_profile_state VALUES ('primary', '{"lastGood":{}}')`);
    const acquired = acquireReader(...readerArgs(databasePath));
    assert(acquired.status === "readable", "Auth reader unavailable");
    const reader = acquired.db;
    expect(read(databasePath)).toMatchObject({
      store: readable({ version: 1, profiles: {} }),
      state: readable({ lastGood: {} }),
    });
    expect(reader.isOpen).toBe(true);

    writer.exec(`UPDATE auth_profile_state SET state_json = '{"lastGood":{"fixture":"new"}}'`);
    const committed = readable({ lastGood: { fixture: "new" } });
    expect(read(databasePath).state).toEqual(committed);
    expect(acquireReader(databasePath, openReader)).toEqual({ status: "readable", db: reader });

    closeAuthProfileReadPool({ kind: "database", databasePath });
    expect(reader.isOpen).toBe(false);
    expect(read(databasePath).state).toEqual(committed);
  });
});
it.skipIf(process.platform === "win32")("does not reuse credentials from a replaced file", () => {
  const databasePath = path.join(tempDirs.make("auth-reader-replacement-"), "agent.sqlite");
  try {
    withDatabase(databasePath, credentials("old-synthetic-key"));
    expect(read(databasePath).store).toMatchObject({ raw: credentials("old-synthetic-key") });
    withDatabase(`${databasePath}.replacement`, credentials("new-synthetic-key"));
    fs.renameSync(databasePath, `${databasePath}.old`);
    fs.renameSync(`${databasePath}.replacement`, databasePath);
    expect(read(databasePath).store).toMatchObject({ raw: credentials("new-synthetic-key") });
  } finally {
    closeAuthProfileReadPool({ kind: "database", databasePath });
  }
});

it.each(["ordinary", "aggregate", "cleanup"] as const)(
  "keeps opener cleanup failure distinct from unavailable auth (%s)",
  (kind) => {
    const file = path.join(tempDirs.make("auth-opener-failure-"), "agent.sqlite");
    withDatabase(file, credentials("preserved"), () => {
      const failure =
        kind === "ordinary"
          ? new Error("source unavailable")
          : new AggregateError(
              [
                new Error("read failed"),
                ...(kind === "cleanup" ? [new SqliteSnapshotCleanupError("cleanup denied")] : []),
              ],
              "read failed",
            );
      const opening = () =>
        readRows(file, () => {
          throw failure;
        });
      if (kind === "cleanup") {
        expect(opening).toThrow(failure);
      } else {
        expect(opening()).toMatchObject({
          store: { status: "unreadable" },
          state: { status: "unreadable" },
        });
      }
    });
  },
);

it.each([false, true])(
  "preserves real artifact cleanup denial after auth extraction (%s)",
  async (operationFails) => {
    const root = tempDirs.make("auth-owner-cleanup-");
    const file = path.join(root, "agent.sqlite");
    withDatabase(file, credentials("preserved"));
    const original = fs.readFileSync(file);
    vi.stubEnv("XDG_CACHE_HOME", root);
    const rm = fs.rmSync;
    const cleanup = Object.assign(new Error("synthetic owner removal denied"), { code: "EACCES" });
    const operation = new Error("synthetic consumer failed after extraction");
    let denied = 0;
    const removal = vi.spyOn(fs, "rmSync").mockImplementation((...args) => {
      if (String(args[0]).startsWith(path.join(root, "openclaw") + path.sep)) {
        denied++;
        throw cleanup;
      }
      return Reflect.apply(rm, fs, args);
    });
    try {
      let failure: unknown;
      try {
        withArtifactPreservingStateReads(
          () => {
            expect(read(file).store).toMatchObject(readable(credentials("preserved")));
            if (operationFails) {
              throw operation;
            }
          },
          { agentDatabases: true },
        );
      } catch (error) {
        failure = error;
      }
      const graph = collectNestedErrorCandidates(failure);
      expect(denied).toBeGreaterThan(0);
      expect(graph.some((error) => error instanceof SqliteSnapshotCleanupError)).toBe(true);
      if (operationFails) {
        expect(graph).toContain(operation);
      }
      expect(fs.readFileSync(file)).toEqual(original);
    } finally {
      removal.mockRestore();
      await cleanupSnapshotOperations();
      closeAuthProfileReadPool({ kind: "database", databasePath: file });
      vi.unstubAllEnvs();
    }
  },
);
