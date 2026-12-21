import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { sqliteDatabaseAdmissionState } from "../infra/sqlite-database-admission-context.js";
import { captureSqliteDatabaseDescriptorCustodyLocations } from "../infra/sqlite-database-admission.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "./openclaw-agent-db.js";
import {
  openClawStateDatabaseCache as cache,
  releaseOpenClawStateDatabaseCustody,
} from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) => {
  afterEach(() => {
    vi.restoreAllMocks();
    closeOpenClawAgentDatabasesForTest();
    cache.closeOpenClawStateDatabaseForTest();
    cleanup();
  });
});

function heldPosixLocks(pathname: string): string[] {
  const { ino } = fs.statSync(pathname, { bigint: true });
  return fs
    .readFileSync("/proc/locks", "utf8")
    .split("\n")
    .filter((line) => {
      const fields = line.trim().split(/\s+/u);
      return (
        fields[1] === "POSIX" &&
        fields[4] === String(process.pid) &&
        fields[5]?.split(":").at(-1) === String(ino)
      );
    });
}

describe("descriptor custody release with open agent databases", () => {
  it.skipIf(process.platform !== "linux")(
    "keeps an open agent database's SQLite lock across custody release",
    async () => {
      const root = tempDirs.make("openclaw-agent-lock-custody-");
      const env = { OPENCLAW_STATE_DIR: root };
      openOpenClawStateDatabase({ path: path.join(root, "state", "openclaw.sqlite") });
      const agent = openOpenClawAgentDatabase({ env, agentId: "custody" });
      agent.db.prepare("SELECT count(*) FROM sqlite_schema").get();
      const anchor = fs.openSync(agent.path, "r");
      sqliteDatabaseAdmissionState.registry.retainDescriptorCustody(
        agent.path,
        anchor,
        fs.fstatSync(anchor, { bigint: true }),
      );
      expect([...captureSqliteDatabaseDescriptorCustodyLocations()]).toContain(agent.path);
      expect(heldPosixLocks(agent.path)).not.toEqual([]);

      await releaseOpenClawStateDatabaseCustody();

      expect(agent.db.isOpen).toBe(true);
      expect(heldPosixLocks(agent.path)).not.toEqual([]);
      expect([...captureSqliteDatabaseDescriptorCustodyLocations()]).toContain(agent.path);
      expect(fs.fstatSync(anchor).isFile()).toBe(true);

      closeOpenClawAgentDatabasesForTest();
      await releaseOpenClawStateDatabaseCustody();
      expect([...captureSqliteDatabaseDescriptorCustodyLocations()]).toEqual([]);
      expect(() => fs.fstatSync(anchor)).toThrowError(expect.objectContaining({ code: "EBADF" }));
    },
  );
});
