import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { createAgentSchemaInspectionWorker } from "./openclaw-agent-schema-inspection-worker.js";
import { inspectAgentSchemaInPlace } from "./openclaw-database-preflight-in-place.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

/** A WAL store whose last connection closed cleanly: SQLite removed both sidecars. */
function closedWalStore() {
  const pathname = path.join(fs.realpathSync(tempDirs.make("in-place-preflight-")), "a.sqlite");
  {
    using database = openNodeSqliteDatabase(pathname);
    database.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=${OPENCLAW_AGENT_SCHEMA_VERSION};`);
  }
  expect(fs.readdirSync(path.dirname(pathname))).toEqual(["a.sqlite"]);
  return { pathname, supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION };
}

it("reads a cleanly closed WAL store in place only for a live maintenance read", async () => {
  const input = closedWalStore();
  await using reader = createAgentSchemaInspectionWorker();
  // Offline inspection and explicit artifact preservation keep the private snapshot.
  expect(
    await inspectAgentSchemaInPlace(input, reader.inspect, { purpose: "maintenance" }),
  ).toBeNull();
  expect(
    await withLiveStateReads(() =>
      inspectAgentSchemaInPlace(input, reader.inspect, {
        purpose: "maintenance",
        preserveSourceArtifacts: true,
      }),
    ),
  ).toBeNull();
  const before = fs.statSync(input.pathname, { bigint: true });
  const live = await withLiveStateReads(() =>
    inspectAgentSchemaInPlace(input, reader.inspect, { purpose: "maintenance" }),
  );
  expect(live?.version).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
  // The read adds only empty sidecars; the database file itself is untouched.
  const after = fs.statSync(input.pathname, { bigint: true });
  expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
  expect(fs.statSync(`${input.pathname}-wal`).size).toBe(0);
});

it("falls back to the snapshot after a failed live maintenance read, but not after cancellation", async () => {
  const input = closedWalStore();
  const failure = new Error("disk I/O error");
  const failing = async () => {
    throw failure;
  };
  await expect(
    withLiveStateReads(() => inspectAgentSchemaInPlace(input, failing, { purpose: "maintenance" })),
  ).resolves.toBeNull();
  // Runtime reads keep reporting their own failure.
  await expect(
    withLiveStateReads(() => inspectAgentSchemaInPlace(input, failing, { purpose: "runtime" })),
  ).rejects.toBe(failure);
  const cancelled = new AbortController();
  cancelled.abort(new Error("startup cancelled"));
  await using reader = createAgentSchemaInspectionWorker();
  await expect(
    withLiveStateReads(() =>
      inspectAgentSchemaInPlace(input, reader.inspect, {
        purpose: "maintenance",
        signal: cancelled.signal,
      }),
    ),
  ).rejects.toThrow("startup cancelled");
});

it("keeps the failure of a store whose WAL family is open instead of copying it", async () => {
  const input = closedWalStore();
  // A live writer holds the family open, so the base already read this store in place.
  using writer = openNodeSqliteDatabase(input.pathname);
  writer.exec("CREATE TABLE IF NOT EXISTS held (id INTEGER)");
  expect(fs.existsSync(`${input.pathname}-wal`) && fs.existsSync(`${input.pathname}-shm`)).toBe(
    true,
  );
  const failure = new Error("database is locked");
  await expect(
    withLiveStateReads(() =>
      inspectAgentSchemaInPlace(
        input,
        async () => {
          throw failure;
        },
        { purpose: "maintenance" },
      ),
    ),
  ).rejects.toBe(failure);
});
