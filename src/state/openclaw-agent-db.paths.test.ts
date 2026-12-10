import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import {
  AUTH_PROBE_TEMP_DIR_PREFIX,
  isAuthProbeAgentDatabasePath,
  isPersistentOpenClawAgentDatabasePath,
  resolveIncognitoOpenClawAgentSqlitePath as incognitoPath,
  resolveOpenClawAgentSqlitePath as agentPath,
} from "./openclaw-agent-db.paths.js";
import { resolveOpenClawStateSqlitePath as statePath } from "./openclaw-state-db.paths.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

function expectedPath(root: string, agentId = "worker"): string {
  return path.join(root, "agents", agentId, "agent", "openclaw-agent.sqlite");
}

function expectPaths(env: NodeJS.ProcessEnv, root: string) {
  expect(statePath(env)).toBe(path.join(root, "state", "openclaw.sqlite"));
  expect(agentPath({ agentId: "worker", env })).toBe(expectedPath(root));
}

it("follows changes to the same environment without crossing agent roots", () => {
  const root = tempDirs.make("openclaw-agent-paths-");
  const env = { OPENCLAW_STATE_DIR: path.join(root, "first") };
  for (const dir of ["first", "second", "first"]) {
    env.OPENCLAW_STATE_DIR = path.join(root, dir);
    expect(statePath(env)).toBe(path.join(env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite"));
    for (const agentId of ["Worker", "other", "Worker"]) {
      expect(agentPath({ agentId, env })).toBe(
        expectedPath(env.OPENCLAW_STATE_DIR, agentId.toLowerCase()),
      );
    }
    expect(incognitoPath({ agentId: "Worker", env })).toBe(
      path.join(
        path.dirname(expectedPath(env.OPENCLAW_STATE_DIR)),
        "incognito-openclaw-agent.sqlite",
      ),
    );
  }
});

it("resolves relative overrides and explicit paths against the current cwd", () => {
  const root = tempDirs.make("openclaw-agent-path-cwd-");
  const cwd = vi.spyOn(process, "cwd");
  const env = { OPENCLAW_STATE_DIR: "relative-state" };
  for (const dir of ["first", "second", "first"]) {
    const workingDir = path.join(root, dir);
    cwd.mockReturnValue(workingDir);
    expectPaths(env, path.join(workingDir, "relative-state"));
    expect(agentPath({ agentId: "worker", env, path: "custom.sqlite" })).toBe(
      path.join(workingDir, "custom.sqlite"),
    );
  }
});

it("keeps home and updater invocation-base changes visible", () => {
  const root = tempDirs.make("openclaw-path-context-");
  for (const name of ["first", "second", "first"]) {
    const home = path.join(root, name);
    expect(statePath({ HOME: home, OPENCLAW_STATE_DIR: "~/.openclaw" })).toBe(
      path.join(home, ".openclaw", "state", "openclaw.sqlite"),
    );
    withUserPathBaseDirectory(home, () => {
      expectPaths({ OPENCLAW_STATE_DIR: "relative-state" }, path.join(home, "relative-state"));
    });
  }
});

it("treats only direct tmpdir auth-probe directories as non-persistent probe databases", () => {
  const customTmp = tempDirs.make("openclaw-custom-tmp-");
  const outsideRoot = tempDirs.make("openclaw-custom-agent-root-");
  const env = { OPENCLAW_STATE_DIR: path.join(outsideRoot, "state"), TMPDIR: customTmp };

  const defaultTmpProbe = path.join(
    os.tmpdir(),
    `${AUTH_PROBE_TEMP_DIR_PREFIX}abc123`,
    "openclaw-agent.sqlite",
  );
  const customTmpProbe = path.join(
    customTmp,
    `${AUTH_PROBE_TEMP_DIR_PREFIX}xyz789`,
    "openclaw-agent.sqlite",
  );
  const nestedUnderProbe = path.join(
    customTmp,
    `${AUTH_PROBE_TEMP_DIR_PREFIX}xyz789`,
    "nested",
    "openclaw-agent.sqlite",
  );
  const normalAgentUnderTmp = path.join(
    customTmp,
    "state",
    "agents",
    "main",
    "agent",
    "openclaw-agent.sqlite",
  );
  const customOutsideTmp = path.join(
    outsideRoot,
    "nested",
    `${AUTH_PROBE_TEMP_DIR_PREFIX}custom`,
    "openclaw-agent.sqlite",
  );

  expect(isAuthProbeAgentDatabasePath(defaultTmpProbe, env)).toBe(true);
  expect(isPersistentOpenClawAgentDatabasePath(defaultTmpProbe, env)).toBe(false);
  expect(isAuthProbeAgentDatabasePath(customTmpProbe, env)).toBe(true);
  expect(isPersistentOpenClawAgentDatabasePath(customTmpProbe, env)).toBe(false);

  expect(isAuthProbeAgentDatabasePath(nestedUnderProbe, env)).toBe(false);
  expect(isPersistentOpenClawAgentDatabasePath(nestedUnderProbe, env)).toBe(true);
  expect(isAuthProbeAgentDatabasePath(normalAgentUnderTmp, env)).toBe(false);
  expect(isPersistentOpenClawAgentDatabasePath(normalAgentUnderTmp, env)).toBe(true);
  expect(isAuthProbeAgentDatabasePath(customOutsideTmp, env)).toBe(false);
  expect(isPersistentOpenClawAgentDatabasePath(customOutsideTmp, env)).toBe(true);
});
