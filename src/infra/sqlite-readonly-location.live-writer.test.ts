// Artifact-preserving copies of a WAL family whose writer invalidates a byte copy.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { defaultPayload } from "./gateway-state-owner-record.js";
import { acquireGatewayStateOwner } from "./gateway-state-owner.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { startSqliteCheckpointWriter } from "./sqlite-checkpoint-writer.test-support.js";
import * as copies from "./sqlite-file-copy.js";
import { prepareSqliteReadOnlyCopyInProcess } from "./sqlite-readonly-location.js";
import * as policy from "./sqlite-snapshot-policy.js";
import { prepareSqliteReadOnlyLocationAwaited } from "./sqlite-snapshot-source.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

const sqlite = requireNodeSqlite();
const writers: Array<Awaited<ReturnType<typeof startSqliteCheckpointWriter>>> = [];
const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      await Promise.all(writers.splice(0).map((writer) => writer.stop()));
    } finally {
      cleanup();
    }
  });
});

// Every writer is reaped after its test, including one a failed assertion left running.
async function startWriter(source: string, options?: { idle?: boolean }) {
  const writer = await startSqliteCheckpointWriter(source, options);
  writers.push(writer);
  return writer;
}

// A second connection commits once and closes; a live writer keeps the family open.
function commitFromAnotherConnection(source: string) {
  const child = spawnSync(process.execPath, [
    "-e",
    `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]); db.exec("UPDATE snapshot_pair SET generation = generation + 1"); db.close();`,
    source,
  ]);
  expect(child.status).toBe(0);
}

it("takes one read transaction when the writer commits again after invalidating a raw copy", async () => {
  const root = tempDirs.make("sqlite-live-metadata-");
  const source = path.join(root, "state", "openclaw.sqlite");
  const staging = path.join(root, "staging");
  fs.mkdirSync(path.dirname(source));
  fs.mkdirSync(staging);
  const writer = await startWriter(source, { idle: true });
  const owner = acquireGatewayStateOwner({
    databasePath: source,
    payload: { ...defaultPayload(source), role: "gateway" },
  });
  try {
    let commits = 0;
    vi.spyOn(policy, "waitForSnapshotRetrySync").mockImplementation(() => {
      if (commits === 1) {
        commitFromAnotherConnection(source);
        commits += 1;
      }
    });
    const copy = copies.copySqliteFile;
    const raw = vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
      const result = await copy(...args);
      if (args[1].endsWith("database.sqlite.partial")) {
        // The writer checkpoints a commit into the main file during the copy.
        await writer.commit();
        commits += 1;
      }
      return result;
    });
    const fallback = await prepareSqliteReadOnlyCopyInProcess(source, staging);
    // The follow-up commit lands during the watch, so no second raw copy is made.
    expect(raw).toHaveBeenCalledTimes(1);
    expect(commits).toBe(2);
    raw.mockRestore();
    try {
      using db = new sqlite.DatabaseSync(fallback.location, { readOnly: true });
      const rows = db.prepare("SELECT generation FROM snapshot_pair ORDER BY id").all();
      expect(rows).toEqual([{ generation: 3 }, { generation: 3 }]);
    } finally {
      expect(fallback.cleanup()).toBe(true);
    }
    // A verified live owner skips the raw attempts and takes that transaction directly.
    const prepared = await prepareSqliteReadOnlyLocationAwaited(source, {
      signal: new AbortController().signal,
      expectedSourceIdentity: readDatabasePathIdentitySync(source),
      allowLiveOwner: true,
    });
    try {
      using db = new sqlite.DatabaseSync(prepared.location, { readOnly: true });
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.prepare("SELECT length(data) AS bytes FROM snapshot_payload").get()).toEqual({
        bytes: 33554432,
      });
      const directory = path.dirname(prepared.location);
      const retainedBytes = fs
        .readdirSync(directory)
        .reduce((bytes, name) => bytes + fs.statSync(path.join(directory, name)).size, 0);
      expect(retainedBytes).toBeLessThan(34 * 1024 * 1024);
    } finally {
      expect(await prepared.cleanupAsync()).toBe(true);
    }
    expect(fs.readdirSync(staging)).toEqual([]);
  } finally {
    owner.release();
  }
});

it("takes main's read transaction after ten copies when the writer stays quiet during the watch", async () => {
  const source = path.join(tempDirs.make("sqlite-exhausted-copies-"), "openclaw.sqlite");
  const writer = await startWriter(source, { idle: true });
  vi.spyOn(policy, "waitForSnapshotRetrySync").mockImplementation(() => {});
  const copy = copies.copySqliteFile;
  const raw = vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
    const result = await copy(...args);
    if (args[1].endsWith("database.sqlite.partial")) {
      await writer.commit(); // checkpoints during every copy, never during a watch
    }
    return result;
  });
  const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
  expect(raw).toHaveBeenCalledTimes(10);
  raw.mockRestore();
  try {
    using db = new sqlite.DatabaseSync(prepared.location, { readOnly: true });
    expect(db.prepare("SELECT generation FROM snapshot_pair ORDER BY id").all()).toEqual([
      { generation: 11 },
      { generation: 11 },
    ]);
  } finally {
    expect(prepared.cleanup()).toBe(true);
  }
});

const familyBytes = (source: string) =>
  ["", "-wal", "-shm"].map((suffix) =>
    fs.existsSync(`${source}${suffix}`) ? fs.readFileSync(`${source}${suffix}`) : null,
  );

it("byte-copies a crashed WAL family with its index and no writer, never opening it", async () => {
  const root = tempDirs.make("sqlite-crashed-family-");
  const source = path.join(root, "openclaw.sqlite");
  let family: (Buffer | null)[];
  {
    using db = new (requireNodeSqlite().DatabaseSync)(source);
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(v); INSERT INTO t VALUES(1);",
    );
    family = familyBytes(source);
  }
  // The holder vanished without checkpointing: WAL frames and index remain on disk.
  ["", "-wal", "-shm"].forEach((suffix, index) =>
    fs.writeFileSync(`${source}${suffix}`, family[index]!),
  );
  const raw = vi.spyOn(copies, "copySqliteFile");
  const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
  expect(raw).toHaveBeenCalledTimes(1); // one byte-copy attempt
  expect(familyBytes(source)).toEqual(family);
  expect(prepared.cleanup()).toBe(true);
});

it("keeps copying bytes when the writer closes right after invalidating the first copy", async () => {
  const root = tempDirs.make("sqlite-closing-writer-");
  const source = path.join(root, "openclaw.sqlite");
  const writer = await startWriter(source);
  const copy = copies.copySqliteFile;
  let copiesMade = 0;
  const raw = vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
    const result = await copy(...args);
    if (args[1].endsWith("database.sqlite.partial") && ++copiesMade === 1) {
      await writer.commit();
      await writer.stop();
    }
    return result;
  });
  const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
  raw.mockRestore();
  // A closed family proves no live writer: as on main, the next byte copy succeeds.
  expect(copiesMade).toBe(2);
  expect(fs.existsSync(`${source}-shm`)).toBe(false);
  expect(prepared.cleanup()).toBe(true);
});

const familyDigests = (source: string) =>
  familyBytes(source).map((bytes) => bytes && createHash("sha256").update(bytes).digest("hex"));

// The writer commits once to invalidate the first raw copy, then dies or idles.
async function copyAfterOneInvalidatingCommit(
  name: string,
  after: (writer: Awaited<ReturnType<typeof startSqliteCheckpointWriter>>) => Promise<void>,
) {
  const source = path.join(tempDirs.make(name), "openclaw.sqlite");
  const writer = await startWriter(source, { idle: true });
  vi.spyOn(policy, "waitForSnapshotRetrySync").mockImplementation(() => {});
  const copy = copies.copySqliteFile;
  let copiesMade = 0;
  let settled: (string | null)[] = [];
  vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
    const result = await copy(...args);
    if (args[1].endsWith("database.sqlite.partial") && ++copiesMade === 1) {
      await writer.commit();
      await after(writer);
      settled = familyDigests(source);
    }
    return result;
  });
  const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
  expect(prepared.cleanup()).toBe(true);
  return { copiesMade, settled, family: familyDigests(source) };
}

it("byte-copies a family whose writer crashes right after invalidating the first copy", async () => {
  const result = await copyAfterOneInvalidatingCommit("sqlite-crashed-writer-", (writer) =>
    writer.crash(),
  );
  // No commit follows the crash, so no native open rebuilds the abandoned index.
  expect(result.settled.every(Boolean)).toBe(true);
  expect(result.family).toEqual(result.settled);
  expect(result.copiesMade).toBe(2);
});

it("keeps copying bytes while a live writer idles after invalidating the first copy", async () => {
  const result = await copyAfterOneInvalidatingCommit("sqlite-idle-writer-", async () => {});
  expect(result.copiesMade).toBe(2);
  expect(result.family).toEqual(result.settled);
});

it("keeps a WAL family without its index byte-neutral when every raw copy changes", async () => {
  const root = tempDirs.make("sqlite-unindexed-churn-");
  const source = path.join(root, "openclaw.sqlite");
  {
    using db = new (requireNodeSqlite().DatabaseSync)(source);
    db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE probe(value); INSERT INTO probe VALUES('kept');",
    );
  }
  fs.writeFileSync(`${source}-wal`, Buffer.alloc(0));
  fs.rmSync(`${source}-shm`, { force: true });
  const before = fs.readFileSync(source);
  const copy = copies.copySqliteFile;
  const raw = vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
    const result = await copy(...args);
    if (args[1].endsWith("database.sqlite.partial")) {
      const bytes = fs.readFileSync(args[1]);
      bytes.writeUInt32BE(bytes.readUInt32BE(60) + 1, 60);
      fs.writeFileSync(args[1], bytes);
    }
    return result;
  });
  try {
    await expect(prepareSqliteReadOnlyCopyInProcess(source)).rejects.toThrow(
      "reason=main-changed-during-copy, attempts=10",
    );
  } finally {
    raw.mockRestore();
  }
  expect(fs.existsSync(`${source}-shm`)).toBe(false);
  expect(fs.readFileSync(`${source}-wal`)).toEqual(Buffer.alloc(0));
  expect(fs.readFileSync(source)).toEqual(before);
});
