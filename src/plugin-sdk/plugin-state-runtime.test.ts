import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { restoreMocksAndTimers } from "../test-utils/mock-cleanup.js";
import {
  closeMemorySqliteWalMaintenance,
  configureMemorySqliteWalMaintenance,
} from "./memory-core-host-engine-storage.js";
import {
  configureSqliteConnectionPragmas,
  createPluginStateErrorReporter,
} from "./plugin-state-runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const failure = () => {
  throw new Error("unavailable");
};
const runtime = () => ({ logging: { getChildLogger: () => ({ warn: () => undefined }) } }) as never;
const bindings = ["test-plugin", "state-cache", "persistent state failed"] as const;
const reporter = (
  getRuntime: Parameters<typeof createPluginStateErrorReporter>[0],
  formatError?: Parameters<typeof createPluginStateErrorReporter>[4],
) => createPluginStateErrorReporter(getRuntime, ...bindings, formatError);

afterEach(restoreMocksAndTimers);

it("logs state failures with plugin bindings and default details", () => {
  const warn = vi.fn();
  const getChildLogger = vi.fn(() => ({ warn }));
  reporter(() => ({ logging: { getChildLogger } }) as never)(new Error("boom"));

  expect(getChildLogger).toHaveBeenCalledWith({
    plugin: "test-plugin",
    feature: "state-cache",
  });
  expect(warn).toHaveBeenCalledWith("persistent state failed", { error: "Error: boom" });
});

it("swallows failures from runtime lookup and error formatting", () => {
  expect(() => reporter(failure)(new Error("boom"))).not.toThrow();
  expect(() => reporter(runtime, failure)(new Error("boom"))).not.toThrow();
});
it("keeps the WAL retry budget stable across wall-clock jumps", () => {
  vi.useFakeTimers();
  const databasePath = path.join(tempDirs.make("openclaw-plugin-state-wal-"), "state.sqlite");
  const database = new DatabaseSync(databasePath);
  let journalModeAttempts = 0;
  const prepare = database.prepare.bind(database);
  vi.spyOn(database, "prepare").mockImplementation((sql) => {
    const statement = prepare(sql);
    if (sql === "PRAGMA journal_mode = WAL;" && journalModeAttempts++ === 0) {
      vi.spyOn(statement, "get").mockImplementationOnce(() => {
        vi.setSystemTime(Date.now() + 1_000_000);
        throw Object.assign(new Error("database is locked"), {
          code: "ERR_SQLITE_ERROR",
          errcode: 5,
        });
      });
    }
    return statement;
  });

  try {
    const maintenance = configureSqliteConnectionPragmas(database, {
      busyTimeoutMs: 50,
      checkpointIntervalMs: 0,
      databasePath,
    });

    expect(journalModeAttempts).toBe(2);
    expect(database.prepare("PRAGMA journal_mode;").get()).toEqual({ journal_mode: "wal" });
    expect(maintenance.close()).toBe(true);
  } finally {
    database.close();
  }
});

it.runIf(process.platform === "linux").each([
  { owner: "plugin", checkpointIntervalMs: 0, busyTimeoutMs: 50 },
  { owner: "plugin", checkpointIntervalMs: 60_000, busyTimeoutMs: 50 },
  { owner: "memory", checkpointIntervalMs: 0, busyTimeoutMs: undefined },
  { owner: "memory", checkpointIntervalMs: 0, busyTimeoutMs: 50 },
])(
  "keeps $owner writeback free of Gateway probes (interval $checkpointIntervalMs, busy $busyTimeoutMs)",
  async ({ owner, checkpointIntervalMs, busyTimeoutMs }) => {
    const databasePath = path.join(tempDirs.make("openclaw-plugin-wal-"), "plugin.sqlite");
    const db = new DatabaseSync(databasePath);
    try {
      const options = { databasePath, checkpointIntervalMs, busyTimeoutMs };
      const maintenance =
        owner === "memory"
          ? configureMemorySqliteWalMaintenance(db, options)
          : configureSqliteConnectionPragmas(db, options);
      const scans = vi.spyOn(fs, "readdirSync");
      try {
        db.exec("CREATE TABLE events(value TEXT); INSERT INTO events VALUES ('saved')");
        expect(maintenance.checkpoint()).toBe(true);
      } finally {
        await maintenance.stop();
        const flushed =
          owner === "memory" ? closeMemorySqliteWalMaintenance(db) : maintenance.close();
        expect(flushed).toBe(true);
      }
      db.close();
      expect(scans).not.toHaveBeenCalledWith("/proc/self/fd");
    } finally {
      if (db.isOpen) {
        db.close();
      }
    }
  },
);
