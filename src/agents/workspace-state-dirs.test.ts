import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as paths from "../infra/path-existence.js";
import {
  closeOpenClawAgentDatabasesForTest,
  resolveOpenClawAgentSqlitePath,
} from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { resolveSandboxWorkspaceLayoutPaths } from "./sandbox/shared.js";
import {
  assertNoUnmigratedWorkspaceState,
  LEGACY_WORKSPACE_ATTESTATION_HEADER,
  resolveLegacyWorkspaceSourcePaths,
} from "./workspace-legacy-state.js";
import { assertConfiguredWorkspaceStateReady } from "./workspace-state-dirs.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

afterEach(() => {
  vi.restoreAllMocks();
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
});

function setup(mode: "all" | "non-main" = "all", otherAgent = false) {
  const home = fs.realpathSync(tempDirs.make("openclaw-workspace-readiness-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, "state"));
  const env = { ...process.env };
  const workspaceDir = path.join(home, "workspace");
  const workspaceRoot = path.join(home, "sandboxes");
  fs.mkdirSync(workspaceDir);
  const scope = { agentId: "main", env };
  const databasePath = resolveOpenClawAgentSqlitePath(scope);
  const cfg = {
    session: { store: databasePath },
    agents: {
      entries: {
        main: otherAgent ? { workspace: workspaceDir } : {},
        ...(otherAgent ? { other: { sandbox: { scope: "agent" as const } } } : {}),
      },
      defaults: {
        workspace: workspaceDir,
        sandbox: { mode, scope: "session", workspaceAccess: "ro", workspaceRoot },
      },
    },
  } satisfies OpenClawConfig;
  return {
    ready: (operation?: "doctor") => assertConfiguredWorkspaceStateReady({ cfg, env, operation }),
    databasePath,
    addLegacyWorkspace(sessionKey: string, required = false, attested = true) {
      const entry = {
        sessionId: sessionKey,
        updatedAt: 1,
        ...(required ? { sandbox: "required", createdActor: creator } : {}),
      } satisfies Parameters<typeof replaceSessionEntrySync>[1];
      replaceSessionEntrySync({ ...scope, sessionKey }, entry);
      const { sandboxWorkspaceDir: dir } = resolveSandboxWorkspaceLayoutPaths({
        cfg: cfg.agents.defaults.sandbox,
        agentId: "main",
        rawSessionKey: sessionKey,
        workspaceDir,
      });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "openclaw-workspace-state.json"), '{"version":1}');
      if (attested) {
        const attestation = resolveLegacyWorkspaceSourcePaths(dir).stateDirAttestationPaths[0]!;
        fs.mkdirSync(path.dirname(attestation), { recursive: true });
        fs.writeFileSync(attestation, "");
      }
      return dir;
    },
  };
}

const creator = { type: "human", source: "profile", id: "test-creator" } as const;

it("reports all blocked workspaces without reading sessions on the main thread", async () => {
  const state = setup();
  const workspaces = Array.from({ length: 32 }, (_, index) =>
    state.addLegacyWorkspace(`agent:main:readiness-${index}`),
  );
  closeOpenClawAgentDatabasesForTest();
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  const readiness = state.ready();
  await expect(readiness).rejects.toThrow("Legacy workspace setup state requires migration");
  for (const workspace of workspaces) {
    await expect(readiness).rejects.toThrow(workspace);
  }
  expect(prepare.mock.calls.filter(([sql]) => /from\s+"session_nodes"/i.test(sql))).toEqual([]);
});

it.each([false, true])("classifies non-main mode (required: %s)", async (required) => {
  const state = setup("non-main");
  const workspace = state.addLegacyWorkspace("agent:main:main", required);
  closeOpenClawAgentDatabasesForTest();
  const readiness = state.ready();
  if (required) {
    await expect(readiness).rejects.toThrow(workspace);
  } else {
    await expect(readiness).resolves.toBeUndefined();
  }
});

it.each(["EACCES", "ENOTDIR"])(
  "keeps other workspaces available when one sandbox lookup fails with %s",
  async (code) => {
    const state = setup("all", true);
    const copy = state.addLegacyWorkspace("agent:main:unavailable", false, false);
    const lookup = paths.lstatIfExists;
    vi.spyOn(paths, "lstatIfExists").mockImplementation(async (dir, missing) => {
      if (dir === copy) {
        throw Object.assign(new Error(code), { code });
      }
      return lookup(dir, missing);
    });
    await expect(state.ready()).resolves.toBeUndefined();
    await expect(state.ready("doctor")).rejects.toThrow(code);
    const blocked = state.addLegacyWorkspace("agent:main:attested");
    await expect(state.ready()).rejects.toThrow(blocked);
  },
);

it("does not create a missing session store during readiness", async () => {
  const state = setup();
  await expect(state.ready()).resolves.toBeUndefined();
  expect(fs.existsSync(state.databasePath)).toBe(false);
});

it("does not let sandbox-written files in the sandbox root refuse the Gateway", async () => {
  const state = setup();
  const copy = state.addLegacyWorkspace("agent:main:guest", false, false);
  fs.writeFileSync(`${copy}.attested`, `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`);
  closeOpenClawAgentDatabasesForTest();
  await expect(state.ready()).resolves.toBeUndefined();
  await expect(assertNoUnmigratedWorkspaceState({ workspaceDir: copy })).rejects.toThrow(
    "Legacy workspace setup state requires migration",
  );
});
