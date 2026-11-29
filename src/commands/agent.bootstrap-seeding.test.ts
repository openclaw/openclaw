import fs from "node:fs";
import path from "node:path";
import { withTempHome } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./agent-command.test-mocks.js";
import { prepareAgentCommandExecution } from "../agents/command/prepare.js";
import { ensureAgentWorkspace } from "../agents/workspace.js";
import type * as WorkspaceModule from "../agents/workspace.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { createThrowingTestRuntime } from "./test-runtime-config-helpers.js";

const configIoMocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  readConfigFileSnapshotForWrite: vi.fn(),
}));

// mock-isolation: Seeding cases supply workspace config in memory without loading persisted config.
vi.mock("../config/io.js", () => ({
  captureRuntimeConfigAsyncReader: () => async () => configIoMocks.loadConfig(),
  getRuntimeConfig: configIoMocks.loadConfig,
  loadConfig: configIoMocks.loadConfig,
  readConfigFileSnapshotForWrite: configIoMocks.readConfigFileSnapshotForWrite,
}));

const runtime = createThrowingTestRuntime();
const actualWorkspace = await vi.importActual<typeof WorkspaceModule>("../agents/workspace.js");

describe("agent command bootstrap seeding", () => {
  beforeEach(() => {
    vi.mocked(ensureAgentWorkspace)
      .mockReset()
      .mockImplementation(actualWorkspace.ensureAgentWorkspace);
    clearSessionStoreCacheForTest();
  });

  afterEach(closeOpenClawStateDatabaseForTest);

  it.for([
    { oneShotCliRun: true, seeded: false },
    { oneShotCliRun: false, seeded: true },
  ])(
    "seeds the bootstrap ritual only when a later turn can finish it: oneShotCliRun=$oneShotCliRun",
    async ({ oneShotCliRun, seeded }) => {
      await withTempHome(async (home) => {
        const workspace = path.join(home, "openclaw");
        const cfg: OpenClawConfig = {
          agents: {
            defaults: {
              model: { primary: "anthropic/claude-opus-4-6" },
              models: { "anthropic/claude-opus-4-6": {} },
              workspace,
            },
          },
          session: { store: path.join(home, "sessions.json"), mainKey: "main" },
        };
        configIoMocks.loadConfig.mockReturnValue(cfg);

        await prepareAgentCommandExecution(
          { message: "hi", agentId: "main", sessionId: "first-run", oneShotCliRun },
          runtime,
        );

        for (const name of ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md", "BOOTSTRAP.md"]) {
          expect(fs.existsSync(path.join(workspace, name)), name).toBe(seeded);
        }
      });
    },
  );

  function prepareTurn(home: string, workspace: string, sessionId: string, oneShotCliRun: boolean) {
    configIoMocks.loadConfig.mockReturnValue({
      agents: {
        defaults: {
          model: { primary: "anthropic/claude-opus-4-6" },
          models: { "anthropic/claude-opus-4-6": {} },
          workspace,
        },
      },
      session: { store: path.join(home, "sessions.json"), mainKey: "main" },
    } satisfies OpenClawConfig);
    return prepareAgentCommandExecution(
      { message: "hi", agentId: "main", sessionId, oneShotCliRun },
      runtime,
    );
  }

  function writeFiles(dir: string, files: Record<string, string>) {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
  }

  it.for([
    { name: "project files", files: { "README.md": "# task\n" }, bootstrap: true },
    {
      name: "a project AGENTS.md",
      files: { "README.md": "# task\n", "AGENTS.md": "Project rules.\n" },
      bootstrap: true,
    },
    {
      // A Git repository counts as an existing project, so the ritual is not seeded.
      name: "a git project",
      files: { "README.md": "# task\n", ".git/HEAD": "ref: refs/heads/main\n" },
      bootstrap: false,
    },
  ])(
    "seeds the first persistent turn after a one-shot turn like a direct first turn: $name",
    async ({ files, bootstrap }) => {
      await withTempHome(async (home) => {
        const direct = path.join(home, "direct");
        const afterOneShot = path.join(home, "after-one-shot");
        writeFiles(direct, files);
        writeFiles(afterOneShot, files);

        await prepareTurn(home, direct, "direct", false);
        await prepareTurn(home, afterOneShot, "one-shot", true);
        await prepareTurn(home, afterOneShot, "persistent", false);

        expect(fs.readdirSync(afterOneShot).toSorted()).toEqual(fs.readdirSync(direct).toSorted());
        expect(fs.existsSync(path.join(afterOneShot, "BOOTSTRAP.md"))).toBe(bootstrap);
        expect(await actualWorkspace.isWorkspaceBootstrapPending(afterOneShot)).toBe(bootstrap);
        expect(await actualWorkspace.isWorkspaceBootstrapPending(direct)).toBe(bootstrap);
      });
    },
  );

  it.for([
    {
      name: "a seeded workspace keeps only project files",
      oneShotCliRun: false,
      survivors: ["README.md"],
    },
    { name: "a one-shot workspace is emptied", oneShotCliRun: true, survivors: [] },
  ])(
    "still refuses to reseed a recently attested workspace when $name",
    async ({ oneShotCliRun, survivors }) => {
      await withTempHome(async (home) => {
        const workspace = path.join(home, "project");
        writeFiles(workspace, { "README.md": "# task\n" });
        await prepareTurn(home, workspace, "first", oneShotCliRun);
        for (const entry of fs.readdirSync(workspace)) {
          if (!survivors.includes(entry)) {
            fs.rmSync(path.join(workspace, entry), { recursive: true, force: true });
          }
        }

        await expect(prepareTurn(home, workspace, "second", false)).rejects.toMatchObject({
          code: actualWorkspace.WORKSPACE_VANISHED_ERROR_CODE,
        });
        expect(fs.readdirSync(workspace).toSorted()).toEqual(survivors);
      });
    },
  );
});
