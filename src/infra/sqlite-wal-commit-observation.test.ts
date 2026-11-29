import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireNodeSqlite } from "./node-sqlite.js";
import { MAX_SNAPSHOT_ATTEMPTS } from "./sqlite-snapshot-policy.js";
import { stopWhileWalCommits } from "./sqlite-wal-commit-observation.js";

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

const flipByte = (file: string, offset: number) => {
  const bytes = fs.readFileSync(file);
  bytes.writeUInt8(bytes.readUInt8(offset) ^ 0xff, offset);
  fs.writeFileSync(file, bytes);
};

// A virtual clock: each poll advances it 100 ms; the first copy "took" copyMs.
function observe(source: string, wait: (step: number) => void, copyMs = 1000) {
  let clock = 0;
  const poll = (step: number) => {
    clock += 100;
    wait(step);
  };
  const stop = stopWhileWalCommits(
    source,
    () => true,
    poll,
    () => clock,
  );
  clock = copyMs;
  return stop(undefined);
}

it("stops retrying when a commit lands before the bound", () => {
  const source = abandonedFamily();
  const wait = vi.fn((step: number) => {
    if (step === 3) {
      commitAndVanish(source);
    }
  });
  expect(observe(source, wait)).toBe(true);
  expect(wait).toHaveBeenCalledTimes(4);
});

it.each([1000, 3000])("watches an untouched family as long as a %i ms copy took", (copyMs) => {
  const source = abandonedFamily();
  const before = ["", "-wal", "-shm"].map((suffix) => fs.readFileSync(`${source}${suffix}`));
  const wait = vi.fn();
  expect(observe(source, wait, copyMs)).toBe(false);
  expect(wait).toHaveBeenCalledTimes(copyMs / 100);
  // Polls back off like copy retries and settle at the longest retry delay.
  expect(wait).toHaveBeenLastCalledWith(MAX_SNAPSHOT_ATTEMPTS - 2);
  expect(["", "-wal", "-shm"].map((suffix) => fs.readFileSync(`${source}${suffix}`))).toEqual(
    before,
  );
});

it("ignores a commit that lands after the bound", () => {
  const source = abandonedFamily();
  const wait = vi.fn((step: number) => {
    if (step === 1) {
      commitAndVanish(source); // at 350 ms on the virtual clock; the bound ends at 300 ms
    }
  });
  expect(observe(source, wait, 150)).toBe(false);
});

it("bounds the watch by the qualifying copy, not by earlier failed attempts", () => {
  const source = abandonedFamily();
  let clock = 0;
  const wait = vi.fn((step: number) => {
    clock += 100;
    if (step === 3) {
      commitAndVanish(source);
    }
  });
  const stop = stopWhileWalCommits(
    source,
    (error: string) => error === "live",
    wait,
    () => clock,
  );
  clock = 1000; // a long first attempt fails without qualifying
  expect(stop("idle")).toBe(false);
  clock = 1100; // the qualifying copy took 100 ms
  expect(stop("live")).toBe(false);
  expect(wait).toHaveBeenCalledTimes(1);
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
  expect(observe(source, wait)).toBe(false);
  const rebuilt = fs.readFileSync(`${source}-shm`).subarray(0, 96);
  expect(rebuilt.readUInt32LE(8)).toBe(0); // iChange restarted: the rebuild happened
  expect(rebuilt.equals(index)).toBe(false);
});

it("does not count WAL frames a writer spilled without committing", () => {
  const source = abandonedFamily();
  const wait = vi.fn((step: number) => {
    if (step === 0) {
      // Spilled frames grow the WAL but publish nothing in the index header.
      fs.appendFileSync(`${source}-wal`, Buffer.alloc(4096 + 24, 1));
    }
  });
  expect(observe(source, wait)).toBe(false);
});

it("does not count a truncating checkpoint as a commit", () => {
  const source = abandonedFamily();
  const index = fs.readFileSync(`${source}-shm`).subarray(0, 48);
  const wait = vi.fn((step: number) => {
    if (step === 0) {
      const child = spawnSync(process.execPath, [
        "-e",
        `const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); process.kill(process.pid, "SIGKILL");`,
        source,
      ]);
      expect(child.signal).toBe("SIGKILL");
    }
  });
  expect(observe(source, wait)).toBe(false);
  const reset = fs.readFileSync(`${source}-shm`).subarray(0, 48);
  expect(reset.subarray(16, 40).equals(index.subarray(16, 40))).toBe(false); // the header moved
  expect(reset.readUInt32LE(16)).toBe(0); // with no frames left to publish
});

it("never counts a torn index header as evidence", () => {
  const source = abandonedFamily();
  flipByte(`${source}-shm`, 48 + 16); // the second header copy no longer matches the first
  const wait = vi.fn((step: number) => {
    if (step === 0) {
      flipByte(`${source}-shm`, 17); // the first copy moves while the copies still disagree
    }
  });
  expect(observe(source, wait)).toBe(false);
});

it("observes only the first qualifying failure and keeps retrying on unreadable families", () => {
  const source = abandonedFamily();
  const wait = vi.fn(() => commitAndVanish(source));
  let clock = 0;
  const stop = stopWhileWalCommits(
    source,
    (error: string) => error === "live",
    wait,
    () => clock,
  );
  clock = 1000;
  expect(stop("idle")).toBe(false); // does not qualify: no observation spent
  expect(wait).not.toHaveBeenCalled();
  clock = 2000; // the next copy took 1000 ms
  expect(stop("live")).toBe(true);
  expect(stop("live")).toBe(false); // later failures keep main's retries
  expect(wait).toHaveBeenCalledTimes(1);
  const unreadable = stopWhileWalCommits(
    source,
    () => {
      throw new Error("family unreadable");
    },
    wait,
  );
  expect(unreadable("live")).toBe(false);
});
