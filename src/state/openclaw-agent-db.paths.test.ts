import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withUserPathBaseDirectory } from "../infra/home-dir.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { filterDiscoveryRegisteredAgentDatabases } from "./openclaw-agent-db-registry.read.js";
import {
  AUTH_PROBE_MARKER_FILENAME,
  AUTH_PROBE_TEMP_DIR_PREFIX,
  isAuthProbeOwnedAgentDatabasePath,
  isMissingAuthProbeRegistryPath,
  isPersistentOpenClawAgentDatabasePath,
  resolveActiveAuthProbeTempRoot,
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

it("distinguishes probe-owned stores from durable probe-named stores and ignores unused temp overrides", () => {
  const customTmp = tempDirs.make("openclaw-custom-tmp-");
  const outsideRoot = tempDirs.make("openclaw-custom-agent-root-");
  const invalidUnusedTmp = path.join(outsideRoot, "not-a-dir", "temp");
  fs.writeFileSync(path.join(outsideRoot, "not-a-dir"), "file");
  const activeTempEnvKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const env = {
    OPENCLAW_STATE_DIR: path.join(outsideRoot, "state"),
    [activeTempEnvKey]: customTmp,
    TMP: invalidUnusedTmp,
  };

  const markedProbeDir = path.join(customTmp, `${AUTH_PROBE_TEMP_DIR_PREFIX}xyz789`);
  fs.mkdirSync(markedProbeDir, { recursive: true });
  fs.writeFileSync(path.join(markedProbeDir, AUTH_PROBE_MARKER_FILENAME), "");
  const markedProbeDb = path.join(markedProbeDir, "openclaw-agent.sqlite");

  const durableProbeNamedDir = path.join(customTmp, `${AUTH_PROBE_TEMP_DIR_PREFIX}team`);
  fs.mkdirSync(durableProbeNamedDir, { recursive: true });
  const durableProbeNamedDb = path.join(durableProbeNamedDir, "openclaw-agent.sqlite");

  const missingStaleProbeDb = path.join(
    customTmp,
    `${AUTH_PROBE_TEMP_DIR_PREFIX}gone01`,
    "openclaw-agent.sqlite",
  );
  const normalAgentDb = path.join(
    outsideRoot,
    "state",
    "agents",
    "main",
    "agent",
    "openclaw-agent.sqlite",
  );

  expect(isAuthProbeOwnedAgentDatabasePath(markedProbeDb)).toBe(true);
  expect(isAuthProbeOwnedAgentDatabasePath(durableProbeNamedDb)).toBe(false);
  expect(isAuthProbeOwnedAgentDatabasePath(normalAgentDb)).toBe(false);

  expect(isPersistentOpenClawAgentDatabasePath(durableProbeNamedDb, env)).toBe(true);
  expect(isPersistentOpenClawAgentDatabasePath(normalAgentDb, env)).toBe(true);

  expect(resolveActiveAuthProbeTempRoot(env)).toBe(path.resolve(customTmp));
  expect(isMissingAuthProbeRegistryPath(missingStaleProbeDb, customTmp)).toBe(true);
  expect(isMissingAuthProbeRegistryPath(missingStaleProbeDb, invalidUnusedTmp)).toBe(false);
  expect(isMissingAuthProbeRegistryPath(normalAgentDb, invalidUnusedTmp)).toBe(false);
  expect(
    isMissingAuthProbeRegistryPath(path.join(os.tmpdir(), "other", "openclaw-agent.sqlite")),
  ).toBe(false);
});

it("returns ordinary registry rows before any filesystem inspection during discovery filtering", () => {
  const customTmp = tempDirs.make("openclaw-custom-tmp-");
  const outsideRoot = tempDirs.make("openclaw-custom-agent-root-");
  const ordinaryExistingDb = path.join(
    outsideRoot,
    "state",
    "agents",
    "main",
    "agent",
    "openclaw-agent.sqlite",
  );
  const ordinaryMissingDb = path.join(
    outsideRoot,
    "state",
    "agents",
    "dormant",
    "agent",
    "openclaw-agent.sqlite",
  );
  const durableProbeNamedDir = path.join(customTmp, `${AUTH_PROBE_TEMP_DIR_PREFIX}team`);
  fs.mkdirSync(durableProbeNamedDir, { recursive: true });
  const durableProbeNamedDb = path.join(durableProbeNamedDir, "openclaw-agent.sqlite");
  fs.writeFileSync(durableProbeNamedDb, "");
  const staleMissingProbeDb = path.join(
    customTmp,
    `${AUTH_PROBE_TEMP_DIR_PREFIX}stale1`,
    "openclaw-agent.sqlite",
  );

  const ordinaryRows = [
    {
      agentId: "main",
      path: ordinaryExistingDb,
      schemaVersion: 1,
      lastSeenAt: 1,
      sizeBytes: null,
    },
    {
      agentId: "dormant",
      path: ordinaryMissingDb,
      schemaVersion: 1,
      lastSeenAt: 1,
      sizeBytes: null,
    },
  ];
  const candidateRows = [
    {
      agentId: "custom-durable",
      path: durableProbeNamedDb,
      schemaVersion: 1,
      lastSeenAt: 1,
      sizeBytes: null,
    },
    {
      agentId: "custom-stale",
      path: staleMissingProbeDb,
      schemaVersion: 1,
      lastSeenAt: 1,
      sizeBytes: null,
    },
  ];

  using ordinaryFs = observeMainThreadFs();
  expect(filterDiscoveryRegisteredAgentDatabases(ordinaryRows, customTmp)).toEqual(ordinaryRows);
  expect(ordinaryFs.count()).toBe(0);

  using candidateFs = observeMainThreadFs();
  expect(filterDiscoveryRegisteredAgentDatabases(candidateRows, customTmp)).toEqual([
    candidateRows[0],
  ]);
  expect(candidateFs.count()).toBeGreaterThan(0);
});

it("preserves leading and trailing whitespace in the active probe temp root", () => {
  const parent = tempDirs.make("openclaw-ws-tmp-parent-");
  const whitespaceTmp = path.join(
    parent,
    process.platform === "win32" ? " probe cache" : "probe cache ",
  );
  fs.mkdirSync(whitespaceTmp, { recursive: true });
  const activeTempEnvKey = process.platform === "win32" ? "TEMP" : "TMPDIR";
  const resolvedRoot = resolveActiveAuthProbeTempRoot({
    [activeTempEnvKey]: whitespaceTmp,
  });

  expect(resolvedRoot).toBe(path.resolve(whitespaceTmp));

  const staleMissingProbeDb = path.join(
    whitespaceTmp,
    `${AUTH_PROBE_TEMP_DIR_PREFIX}legacy`,
    "openclaw-agent.sqlite",
  );
  const durableProbeNamedDir = path.join(whitespaceTmp, `${AUTH_PROBE_TEMP_DIR_PREFIX}team`);
  fs.mkdirSync(durableProbeNamedDir, { recursive: true });
  const durableProbeNamedDb = path.join(durableProbeNamedDir, "openclaw-agent.sqlite");
  fs.writeFileSync(durableProbeNamedDb, "");

  expect(isMissingAuthProbeRegistryPath(staleMissingProbeDb, resolvedRoot)).toBe(true);
  expect(
    filterDiscoveryRegisteredAgentDatabases(
      [
        {
          agentId: "custom-stale",
          path: staleMissingProbeDb,
          schemaVersion: 1,
          lastSeenAt: 1,
          sizeBytes: null,
        },
        {
          agentId: "custom-durable",
          path: durableProbeNamedDb,
          schemaVersion: 1,
          lastSeenAt: 1,
          sizeBytes: null,
        },
      ],
      resolvedRoot,
    ).map((entry) => entry.agentId),
  ).toEqual(["custom-durable"]);
});
