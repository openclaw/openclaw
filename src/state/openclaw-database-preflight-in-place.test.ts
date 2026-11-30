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

/** A store whose last connection closed cleanly, so no sidecar remains in either journal mode. */
function closedStore(journalMode: "wal" | "delete", damaged = false) {
  const pathname = path.join(fs.realpathSync(tempDirs.make("in-place-preflight-")), "a.sqlite");
  {
    using database = openNodeSqliteDatabase(pathname);
    database.exec(`PRAGMA journal_mode=${journalMode};
      PRAGMA user_version=${OPENCLAW_AGENT_SCHEMA_VERSION};
      CREATE TABLE filler (id INTEGER PRIMARY KEY, note TEXT);`);
  }
  if (damaged) {
    // Keep the 100-byte file header (and its journal mode); destroy the schema page body.
    const fd = fs.openSync(pathname, "r+");
    fs.writeSync(fd, Buffer.alloc(400, 0xa5), 0, 400, 100);
    fs.closeSync(fd);
  }
  expect(fs.readdirSync(path.dirname(pathname))).toEqual(["a.sqlite"]);
  return {
    pathname,
    supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
    // Version-only reads stop at the intact file header. Owned inspection reads the damaged page.
    ...(damaged ? { inspectOwnership: true } : {}),
  };
}

const maintenance = (
  reader: ReturnType<typeof createAgentSchemaInspectionWorker>,
  input: ReturnType<typeof closedStore>,
  options: { preserveSourceArtifacts?: boolean; signal?: AbortSignal } = {},
) => inspectAgentSchemaInPlace(input, reader.inspect, { purpose: "maintenance", ...options });

it("reads a cleanly closed WAL store in place only for a live maintenance read", async () => {
  const input = closedStore("wal");
  await using reader = createAgentSchemaInspectionWorker();
  // Offline inspection and explicit artifact preservation keep the private snapshot.
  expect(await maintenance(reader, input)).toBeNull();
  expect(
    await withLiveStateReads(() => maintenance(reader, input, { preserveSourceArtifacts: true })),
  ).toBeNull();
  const before = fs.statSync(input.pathname, { bigint: true });
  const live = await withLiveStateReads(() => maintenance(reader, input));
  expect(live?.version).toBe(OPENCLAW_AGENT_SCHEMA_VERSION);
  // The read adds only empty sidecars; the database file itself is untouched.
  const after = fs.statSync(input.pathname, { bigint: true });
  expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
  expect(fs.statSync(`${input.pathname}-wal`).size).toBe(0);
});

it("falls back to the snapshot only after a failed closed-WAL read", async () => {
  await using reader = createAgentSchemaInspectionWorker();
  // The newly enabled read hands a damaged store to the snapshot owner, which reports it.
  expect(await withLiveStateReads(() => maintenance(reader, closedStore("wal", true)))).toBeNull();
  // A rollback store was already read in place before; its failure stays its own.
  await expect(
    withLiveStateReads(() => maintenance(reader, closedStore("delete", true))),
  ).rejects.toThrow(/malformed|not a database/u);
  // Runtime reads of a closed WAL store also keep reporting their own failure.
  await expect(
    withLiveStateReads(() =>
      inspectAgentSchemaInPlace(closedStore("wal", true), reader.inspect, { purpose: "runtime" }),
    ),
  ).rejects.toThrow(/malformed|not a database/u);
});

it("propagates cancellation instead of falling back", async () => {
  const cancelled = new AbortController();
  cancelled.abort(new Error("startup cancelled"));
  await using reader = createAgentSchemaInspectionWorker();
  await expect(
    withLiveStateReads(() => maintenance(reader, closedStore("wal"), { signal: cancelled.signal })),
  ).rejects.toThrow("startup cancelled");
});
