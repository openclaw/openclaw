import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { collectRetainedUnconfiguredAgentDatabaseWarnings } from "./doctor-unconfigured-agent-databases.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const cfg: OpenClawConfig = { agents: { ownership: "explicit", entries: { main: {} } } };

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

function seed(agentId: string, name?: string) {
  const stateDir = fs.realpathSync.native(tempDirs.make("doctor-freeze-unconfigured-"));
  const env = { OPENCLAW_STATE_DIR: stateDir };
  const pathname = name ? path.join(stateDir, name) : undefined;
  openOpenClawAgentDatabase({ agentId, env, ...(pathname ? { path: pathname } : {}) });
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  return { env, stateDir, pathname };
}

describe("freeze: former agent databases", () => {
  it("never deletes the database it warns about (holds steady)", () => {
    const { env, pathname } = seed("retired", "retired.sqlite");
    collectRetainedUnconfiguredAgentDatabaseWarnings({ cfg, env });
    expect(fs.existsSync(pathname!)).toBe(true);
  });

  it("repeats the same warning on a second run (holds steady)", () => {
    const { env } = seed("retired", "retired.sqlite");
    const first = collectRetainedUnconfiguredAgentDatabaseWarnings({ cfg, env });
    expect(first).toHaveLength(1);
    expect(collectRetainedUnconfiguredAgentDatabaseWarnings({ cfg, env })).toEqual(first);
  });

  it("stays quiet when the custom database belongs to nobody because its file is gone (holds steady)", () => {
    const { env, pathname } = seed("retired", "retired.sqlite");
    fs.rmSync(pathname!);
    expect(collectRetainedUnconfiguredAgentDatabaseWarnings({ cfg, env })).toEqual([]);
  });

  it("stays quiet on a state directory with no registry (holds steady)", () => {
    const stateDir = tempDirs.make("doctor-freeze-empty-");
    expect(
      collectRetainedUnconfiguredAgentDatabaseWarnings({
        cfg,
        env: { OPENCLAW_STATE_DIR: stateDir },
      }),
    ).toEqual([]);
  });

  it("reports a registered database outside the state directory as foreign and keeps it (holds steady)", () => {
    const { env } = seed("main");
    const outside = path.join(
      fs.realpathSync.native(tempDirs.make("doctor-freeze-outside-")),
      "other.sqlite",
    );
    openOpenClawAgentDatabase({ agentId: "retired", env, path: outside });
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();

    expect(collectRetainedUnconfiguredAgentDatabaseWarnings({ cfg, env })).toEqual([
      expect.stringContaining("Skipped foreign agent database"),
    ]);
    expect(fs.existsSync(outside)).toBe(true);
  });
});
