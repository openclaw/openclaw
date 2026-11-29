// Artifact-preserving copies of a WAL family whose writer invalidates a byte copy.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { startSqliteCheckpointWriter } from "./sqlite-checkpoint-writer.test-support.js";
import * as copies from "./sqlite-file-copy.js";
import { prepareSqliteReadOnlyCopyInProcess } from "./sqlite-readonly-location.js";
import * as policy from "./sqlite-snapshot-policy.js";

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

it("resumes byte copies when the family closes between an observed commit and the native open", async () => {
  const source = path.join(tempDirs.make("sqlite-closed-after-commit-"), "openclaw.sqlite");
  const writer = await startWriter(source, { idle: true });
  const canonical = fs.realpathSync.native(source);
  let phase: "copying" | "committed" | "closed" = "copying";
  vi.spyOn(policy, "waitForSnapshotRetrySync").mockImplementation(() => {
    if (phase === "copying") {
      // Another process commits during the observation, then vanishes.
      const child = spawnSync(process.execPath, [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]); db.exec("UPDATE snapshot_pair SET generation = generation + 1"); process.kill(process.pid, "SIGKILL");`,
        source,
      ]);
      expect(child.signal).toBe("SIGKILL");
      phase = "committed";
    }
  });
  const openSync = fs.openSync.bind(fs);
  vi.spyOn(fs, "openSync").mockImplementation((pathname, flags, mode) => {
    if (phase === "committed" && pathname === canonical) {
      // The last holder closes cleanly just before the native open: checkpoint, sidecars gone.
      phase = "closed";
      const closer = spawnSync(process.execPath, [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]); db.prepare("SELECT 1 FROM snapshot_pair").get(); db.close();`,
        source,
      ]);
      expect(closer.status).toBe(0);
    }
    return openSync(pathname, flags, mode);
  });
  const backup = vi.spyOn(sqlite, "backup");
  const copy = copies.copySqliteFile;
  let copiesMade = 0;
  vi.spyOn(copies, "copySqliteFile").mockImplementation(async (...args) => {
    const result = await copy(...args);
    if (args[1].endsWith("database.sqlite.partial") && ++copiesMade === 1) {
      await writer.commit();
      await writer.crash();
    }
    return result;
  });
  const prepared = await prepareSqliteReadOnlyCopyInProcess(source);
  expect(phase).toBe("closed");
  expect(backup).not.toHaveBeenCalled();
  expect(copiesMade).toBe(2);
  expect(fs.existsSync(`${source}-wal`) || fs.existsSync(`${source}-shm`)).toBe(false);
  try {
    using db = new sqlite.DatabaseSync(prepared.location, { readOnly: true });
    expect(db.prepare("SELECT generation FROM snapshot_pair WHERE id = 1").get()).toEqual({
      generation: 3,
    });
  } finally {
    expect(prepared.cleanup()).toBe(true);
  }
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
