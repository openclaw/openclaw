import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  formatUpdateCommandStateCorruptionDiagnosis,
  isUpdateStateCorruptionError,
} from "./update-command-state-corruption.js";

const tracker = useAutoCleanupTempDirTracker(afterEach);

function createStateDatabase(dir: string): string {
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, "openclaw.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE demo (id INTEGER PRIMARY KEY, value TEXT)");
    for (let i = 0; i < 128; i++) {
      db.prepare("INSERT INTO demo (value) VALUES (?)").run(Buffer.alloc(64, i).toString("hex"));
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  return dbPath;
}

function corruptDatabasePages(dbPath: string): void {
  const size = fs.statSync(dbPath).size;
  const pages = Math.max(1, Math.floor(size / 4096) - 1);
  const fd = fs.openSync(dbPath, "r+");
  try {
    for (let page = 1; page <= Math.min(pages, 6); page++) {
      fs.writeSync(fd, Buffer.alloc(4096), 0, 4096, page * 4096);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function envFor(dir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPENCLAW_STATE_DIR: dir,
    OPENCLAW_CONFIG_PATH: path.join(dir, "missing-config.json"),
  };
}

it("ignores failures that are not SQLite state corruption", () => {
  expect(formatUpdateCommandStateCorruptionDiagnosis(new Error("network timeout"))).toBeUndefined();
  expect(isUpdateStateCorruptionError(new Error("network timeout"))).toBe(false);
});

it("detects SQLite corruption through the error chain", () => {
  const nested = new Error("outer", {
    cause: Object.assign(new Error("database disk image is malformed"), { errcode: 267 }),
  });
  expect(isUpdateStateCorruptionError(nested)).toBe(true);
  expect(
    isUpdateStateCorruptionError(Object.assign(new Error("read failed"), { errcode: 11 })),
  ).toBe(true);
});

it("names the damaged shared state database and recovery steps", () => {
  const dir = tracker.make("openclaw-update-corruption-");
  const dbPath = createStateDatabase(dir);
  corruptDatabasePages(dbPath);
  const lines = formatUpdateCommandStateCorruptionDiagnosis(
    new Error("database disk image is malformed"),
    envFor(dir),
  );
  expect(lines).toBeDefined();
  expect(lines?.join("\n")).toContain(`Affected database: ${dbPath}`);
  expect(lines?.join("\n")).toContain("integrity check");
  expect(lines?.join("\n")).toContain("`openclaw doctor`");
  expect(lines?.join("\n")).toContain(`${path.join(dir, "backups")}`);
});

it("falls back to the shared state path when no candidate proves damaged", () => {
  const dir = tracker.make("openclaw-update-corruption-");
  const dbPath = createStateDatabase(dir);
  const lines = formatUpdateCommandStateCorruptionDiagnosis(
    new Error("database disk image is malformed"),
    envFor(dir),
  );
  expect(lines).toBeDefined();
  expect(lines?.join("\n")).toContain(`Suspected database: ${dbPath}`);
});
