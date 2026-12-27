import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { tryInspectSqliteReadOnlyInProcess } from "./sqlite-readonly-inspection.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.unstubAllEnvs());

it("resolves the snapshot lock budget for each inspection", () => {
  const pathname = path.join(tempDirs.make("sqlite-inspection-timeout-"), "source.sqlite");
  {
    using writer = new DatabaseSync(pathname);
    writer.exec("CREATE TABLE records(id INTEGER PRIMARY KEY)");
  }
  for (const [configured, expected] of [
    [undefined, 30_000],
    [403, 403],
    [42_001, 42_001],
    [-1, 30_000],
  ] as const) {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "infra.sqlite-source-read-busy": configured }),
    );
    expect(
      tryInspectSqliteReadOnlyInProcess(
        pathname,
        (db) => db.prepare("PRAGMA busy_timeout").get()?.timeout,
      ),
    ).toEqual({ value: expected });
  }
});
