import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { flushLogger, resetLogger, setLoggerOverride } from "../logging/logger.js";
import {
  formatStateDatabaseCheck,
  readStateDatabaseCheckProgress,
  startStateDatabaseCheck,
} from "./state-database-check-progress.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  resetLogger();
  vi.unstubAllEnvs();
});

it("reports bytes read without treating repeated reads as completion", () => {
  const totalBytes = 8_600_000_000;
  expect(formatStateDatabaseCheck({ totalBytes, readBytes: 2_000_000_000 })).toBe(
    "Checking state database, about 2.0 of 8.6 GB read",
  );
  expect(formatStateDatabaseCheck({ totalBytes, readBytes: 9_100_000_000 })).toBe(
    "Checking state database (8.6 GB, about 9.1 GB read so far)",
  );
});

it.each(["configured", "default"])("reads startup progress from the %s log", async (mode) => {
  const root = dirs.make("state-check-progress-");
  const database = path.join(root, "openclaw.sqlite");
  const other = path.join(root, "other.sqlite");
  fs.writeFileSync(database, "state");
  fs.writeFileSync(other, "other");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const settings = {
    file: mode === "configured" ? path.join(root, "gateway.log") : undefined,
    level: "info",
    consoleLevel: "silent",
  } as const;
  setLoggerOverride(settings);
  startStateDatabaseCheck(database, process.pid)();
  await flushLogger();
  await expect(readStateDatabaseCheckProgress(database)).resolves.toBeUndefined();
  expect(fs.readdirSync(root).toSorted()).toEqual(["openclaw.sqlite", "other.sqlite"]);

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const finish = startStateDatabaseCheck(database, process.pid);
  try {
    vi.advanceTimersByTime(5_000);
    await flushLogger();
    setLoggerOverride(settings);
    await expect(readStateDatabaseCheckProgress(database)).resolves.toMatchObject({
      totalBytes: 5,
    });
    await expect(readStateDatabaseCheckProgress(other)).resolves.toBeUndefined();
  } finally {
    finish();
    vi.useRealTimers();
  }
  await flushLogger();
  await expect(readStateDatabaseCheckProgress(database)).resolves.toBeUndefined();
});
