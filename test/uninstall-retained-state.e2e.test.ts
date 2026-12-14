import "../src/test-utils/prepare-compiled-subprocesses.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  mergeWorkspaceSetupState,
  readWorkspaceStateSnapshot,
} from "../src/agents/workspace-state-store.js";
import { readConfigFileSnapshot } from "../src/config/config.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../src/config/sessions/session-accessor.sqlite-entry.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../src/state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../src/test-utils/openclaw-test-state.js";
import { runBuiltCli } from "./cli-json-stdout.test-support.js";

const fixtures = new Set<OpenClawTestState>();
afterEach(async () => {
  await Promise.all([...fixtures].map((fixture) => fixture.cleanup()));
  fixtures.clear();
});

async function createFixture() {
  const state = await createOpenClawTestState({
    prefix: "openclaw-uninstall-retained-",
    layout: "split",
    scenario: "minimal",
    applyEnv: true,
    env: { OPENCLAW_WORKSPACE_DIR: undefined, OPENCLAW_PROFILE: undefined },
  });
  fixtures.add(state);
  const env: NodeJS.ProcessEnv = {
    OPENCLAW_HOME: state.home,
    OPENCLAW_STATE_DIR: state.stateDir,
    OPENCLAW_CONFIG_PATH: state.configPath,
    OPENCLAW_TEST_FAST: undefined,
    XDG_CONFIG_HOME: state.path("xdg-config"),
    XDG_DATA_HOME: state.path("xdg-data"),
    XDG_CACHE_HOME: state.path("xdg-cache"),
    XDG_STATE_HOME: state.path("xdg-state"),
    XDG_RUNTIME_DIR: state.path("xdg-runtime"),
  };
  await fs.mkdir(env.XDG_RUNTIME_DIR!, { mode: 0o700 });
  const run = (dryRun = false) => {
    const result = runBuiltCli(
      state.home,
      ["uninstall", "--workspace", "--yes", "--non-interactive", ...(dryRun ? ["--dry-run"] : [])],
      env,
      { inheritEnvironment: false },
    );
    expect(result.error, result.stderr).toBeUndefined();
    return result;
  };
  return { state, run };
}

it.for(["nested-state", "include", "traversal-link"] as const)(
  "built workspace uninstall preserves retained configuration and sessions (%s)",
  async (layout, context) => {
    const { state, run } = await createFixture();
    const configDir = path.dirname(state.configPath);
    const workspace = layout === "nested-state" ? state.root : path.join(configDir, "workspace");
    const safeWorkspace = state.path("safe-workspace");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(safeWorkspace);
    const sourcePath =
      layout === "include"
        ? path.join(workspace, "settings.json5")
        : layout === "traversal-link"
          ? path.join(configDir, "source.json")
          : state.configPath;
    const writeSource = (selected: string) =>
      fs.writeFile(
        sourcePath,
        JSON.stringify({ agents: { entries: { main: { workspace: selected } } } }),
      );
    await writeSource(workspace);
    if (layout === "include") {
      await state.writeConfig({ $include: "workspace/settings.json5" });
    } else if (layout === "traversal-link") {
      await fs.unlink(state.configPath);
      try {
        await fs.symlink("workspace/../source.json", state.configPath, "file");
      } catch (error) {
        if (
          process.platform === "win32" &&
          ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")
        ) {
          context.skip();
          return;
        }
        throw error;
      }
    }
    const session = {
      agentId: "main",
      sessionKey: "agent:main:retained-cli",
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    };
    const entry = { sessionId: "retained-cli-session", updatedAt: Date.now() };
    await replaceSessionEntry(session, entry);
    await closeOpenClawAgentDatabaseByPathAsync(session.storePath, session.agentId);
    const before = await fs.readFile(sourcePath);
    for (const dryRun of [true, false]) {
      const result = run(dryRun);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("retained OpenClaw state");
      expect(await fs.readFile(sourcePath)).toEqual(before);
      expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
      expect(loadSessionEntry(session)).toMatchObject(entry);
    }
    await writeSource(safeWorkspace);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    await expect(fs.lstat(safeWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
    expect(loadSessionEntry(session)).toMatchObject(entry);
  },
);

it.skipIf(process.platform === "win32").for(["nested", "alias"] as const)(
  "built workspace uninstall settles only removed setup identities (%s)",
  async (layout) => {
    const { state, run } = await createFixture();
    const parent = state.path("workspace");
    const child = path.join(parent, "child");
    const alias = state.path("workspace-link");
    await fs.mkdir(child, { recursive: true });
    await mergeWorkspaceSetupState(parent, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await mergeWorkspaceSetupState(child, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    if (layout === "alias") {
      await fs.symlink(parent, alias, "dir");
    }
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries:
          layout === "nested"
            ? { main: { workspace: parent }, other: { workspace: child } }
            : { main: { workspace: alias } },
      },
    });
    for (const dryRun of [true, false]) {
      const result = run(dryRun);
      expect(result.status, result.stderr).toBe(0);
      for (const workspace of [parent, child]) {
        expect((await readWorkspaceStateSnapshot(workspace, { readOnly: true })).setupExists).toBe(
          dryRun || layout === "alias",
        );
      }
    }
    await expect(fs.lstat(layout === "alias" ? alias : parent)).rejects.toMatchObject({
      code: "ENOENT",
    });
    if (layout === "alias") {
      await expect(fs.stat(child)).resolves.toBeDefined();
    }
  },
);
