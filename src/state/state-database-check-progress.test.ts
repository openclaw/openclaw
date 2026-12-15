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
afterEach(() => resetLogger());

it("reports bytes read without treating repeated reads as completion", () => {
  const totalBytes = 8_600_000_000;
  expect(formatStateDatabaseCheck({ totalBytes, readBytes: 2_000_000_000 })).toBe(
    "Checking state database, about 2.0 of 8.6 GB read",
  );
  expect(formatStateDatabaseCheck({ totalBytes, readBytes: 9_100_000_000 })).toBe(
    "Checking state database (8.6 GB, about 9.1 GB read so far)",
  );
});

it("reports the selected database while its startup verification is running", async () => {
  const root = dirs.make("state-check-progress-");
  const logfile = path.join(root, "gateway.log");
  const database = path.join(root, "openclaw.sqlite");
  const other = path.join(root, "other.sqlite");
  fs.writeFileSync(database, "state");
  fs.writeFileSync(other, "other");
  setLoggerOverride({ file: logfile, level: "info", consoleLevel: "silent" });
  startStateDatabaseCheck(database, process.pid)();
  await flushLogger();
  expect(fs.existsSync(logfile)).toBe(false);

  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const finish = startStateDatabaseCheck(database, process.pid);
  try {
    vi.advanceTimersByTime(5_000);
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
