import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { MAX_SNAPSHOT_ATTEMPTS } from "./sqlite-snapshot-policy.js";
import { observeSqliteWalCommit } from "./sqlite-wal-commit-observation.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

// Dies without closing, as a crash would: the WAL and its index stay behind.
const COMMIT_AND_VANISH = `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1]);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE IF NOT EXISTS t(v); INSERT INTO t VALUES(1);");
  process.kill(process.pid, "SIGKILL");
`;

function commitAndVanish(source: string) {
  const child = spawnSync(process.execPath, ["-e", COMMIT_AND_VANISH, source]);
  expect(child.signal).toBe("SIGKILL");
}

function abandonedFamily() {
  const source = path.join(tempDirs.make("sqlite-wal-observation-"), "openclaw.sqlite");
  commitAndVanish(source);
  expect(fs.existsSync(`${source}-wal`) && fs.existsSync(`${source}-shm`)).toBe(true);
  return source;
}

it("observes a commit that lands within the retry bound and stops waiting", () => {
  const source = abandonedFamily();
  const wait = vi.fn((step: number) => {
    if (step === 3) {
      commitAndVanish(source);
    }
  });
  expect(observeSqliteWalCommit(source, wait)).toBe(true);
  expect(wait).toHaveBeenCalledTimes(4);
});

it("waits out the whole bound without reading a commit into an untouched family", () => {
  const source = abandonedFamily();
  const before = ["", "-wal", "-shm"].map((suffix) => fs.readFileSync(`${source}${suffix}`));
  const wait = vi.fn();
  expect(observeSqliteWalCommit(source, wait)).toBe(false);
  expect(wait).toHaveBeenCalledTimes(MAX_SNAPSHOT_ATTEMPTS - 1);
  expect(["", "-wal", "-shm"].map((suffix) => fs.readFileSync(`${source}${suffix}`))).toEqual(
    before,
  );
});

it("does not mistake another opener's index rebuild for a commit", () => {
  const source = abandonedFamily();
  const index = fs.readFileSync(`${source}-shm`).subarray(0, 96);
  const wait = vi.fn((step: number) => {
    if (step === 0) {
      // The first native opener of an abandoned family rebuilds its index.
      using db = new (requireNodeSqlite().DatabaseSync)(source, { readOnly: true });
      db.prepare("SELECT count(*) FROM t").get();
    }
  });
  expect(observeSqliteWalCommit(source, wait)).toBe(false);
  const rebuilt = fs.readFileSync(`${source}-shm`).subarray(0, 96);
  expect(rebuilt.readUInt32LE(8)).toBe(0); // iChange restarted: the rebuild happened
  expect(rebuilt.equals(index)).toBe(false);
});

it("never counts a torn index header as evidence", () => {
  const source = abandonedFamily();
  const shm = fs.readFileSync(`${source}-shm`);
  shm[48 + 16] ^= 0xff; // the second header copy no longer matches the first
  fs.writeFileSync(`${source}-shm`, shm);
  const wait = vi.fn((step: number) => {
    if (step === 0) {
      const torn = fs.readFileSync(`${source}-shm`);
      torn[17] ^= 0xff; // the first copy moves while the two copies still disagree
      fs.writeFileSync(`${source}-shm`, torn);
    }
  });
  expect(observeSqliteWalCommit(source, wait)).toBe(false);
});
