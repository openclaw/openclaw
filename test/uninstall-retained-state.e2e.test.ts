import "../src/test-utils/prepare-compiled-subprocesses.js";
import { createHash } from "node:crypto";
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
  const run = (dryRun = false, overrides: NodeJS.ProcessEnv = {}) => {
    const result = runBuiltCli(
      state.home,
      ["uninstall", "--workspace", "--yes", "--non-interactive", ...(dryRun ? ["--dry-run"] : [])],
      { ...env, ...overrides },
      { inheritEnvironment: false },
    );
    expect(result.error, result.stderr).toBeUndefined();
    return result;
  };
  return { state, run };
}

it.skipIf(process.platform === "win32").each(["requested", "canonical"] as const)(
  "built workspace uninstall refuses the %s spelling of a configured home",
  async (spelling) => {
    const { state, run } = await createFixture();
    const parent = state.path("home-parent");
    const home = path.join(parent, "home");
    const alias = state.path("home-parent-link");
    const requested = path.join(alias, "home");
    await fs.mkdir(home, { recursive: true });
    await fs.symlink(parent, alias, "dir");
    const marker = path.join(home, "MEMORY.md");
    await fs.writeFile(marker, "retained home data");
    await state.writeConfig({
      agents: { entries: { main: { workspace: spelling === "requested" ? requested : home } } },
    });

    for (const dryRun of [true, false]) {
      const result = run(dryRun, { OPENCLAW_HOME: requested });
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toContain("unsafe workspace path");
      expect(await fs.readFile(marker, "utf8")).toBe("retained home data");
    }
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "built workspace uninstall retires an unlinked alias when its target removal fails",
  async () => {
    const { state, run } = await createFixture();
    const parent = state.path("read-only-parent");
    const target = path.join(parent, "workspace");
    const alias = state.path("workspace-link");
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, alias, "dir");
    await fs.writeFile(path.join(target, "MEMORY.md"), "selected target");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries: { main: { workspace: alias }, other: { workspace: target } },
      },
    });
    await fs.chmod(target, 0o555);
    await fs.chmod(parent, 0o555);
    try {
      const result = run();
      expect(result.status, result.stderr).toBe(1);
      await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readWorkspaceStateSnapshot(target, { readOnly: true })).setupExists).toBe(true);
      await fs.mkdir(alias);
      await expect(
        readWorkspaceStateSnapshot(alias, { checkLegacySources: true }),
      ).resolves.toMatchObject({ setupExists: false });
    } finally {
      await fs.chmod(parent, 0o755);
      await fs.chmod(target, 0o755);
    }
  },
);

it.for(["nested-state", "state-lock", "include", "traversal-link"] as const)(
  "built workspace uninstall preserves retained configuration and sessions (%s)",
  async (layout, context) => {
    const { state, run } = await createFixture();
    const configDir = path.dirname(state.configPath);
    const workspace =
      layout === "nested-state"
        ? state.root
        : layout === "state-lock"
          ? state.statePath("tmp")
          : path.join(configDir, "workspace");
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

it.skipIf(process.platform === "win32").for(["nested", "alias", "nested-alias"] as const)(
  "built workspace uninstall settles only removed setup identities (%s)",
  async (layout) => {
    const { state, run } = await createFixture();
    const parent = state.path("workspace");
    const child = path.join(parent, "child");
    const container = state.path("container");
    const alias =
      layout === "nested-alias"
        ? path.join(container, "workspace-link")
        : state.path("workspace-link");
    await fs.mkdir(child, { recursive: true });
    if (layout !== "nested") {
      await fs.mkdir(path.dirname(alias), { recursive: true });
      await fs.symlink(parent, alias, "dir");
    }
    await mergeWorkspaceSetupState(layout !== "nested" ? alias : parent, {
      setupCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await mergeWorkspaceSetupState(child, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const aliasMarkers: string[] = [];
    if (layout !== "nested") {
      const key = createHash("sha256").update(path.resolve(alias)).digest("hex");
      for (const source of [
        path.join(state.stateDir, "workspace-attestations", `${key}.attested`),
        `${alias}.attested`,
      ]) {
        for (const candidate of [source, `${source}.doctor-importing`]) {
          await fs.mkdir(path.dirname(candidate), { recursive: true });
          await fs.writeFile(candidate, "openclaw-workspace-attestation:v1\n");
          aliasMarkers.push(candidate);
        }
      }
    }
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries:
          layout === "nested"
            ? { main: { workspace: parent }, other: { workspace: child } }
            : layout === "nested-alias"
              ? { main: { workspace: container }, other: { workspace: alias } }
              : { main: { workspace: alias } },
      },
    });
    for (const dryRun of [true, false]) {
      const result = run(dryRun);
      expect(result.status, result.stderr).toBe(0);
      for (const workspace of [parent, child]) {
        expect((await readWorkspaceStateSnapshot(workspace, { readOnly: true })).setupExists).toBe(
          dryRun || layout !== "nested",
        );
      }
      for (const candidate of aliasMarkers) {
        if (dryRun) {
          expect(await fs.readFile(candidate, "utf8")).toContain(
            "openclaw-workspace-attestation:v1",
          );
        } else {
          await expect(fs.lstat(candidate)).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    }
    await expect(
      fs.lstat(layout === "nested" ? parent : layout === "alias" ? alias : container),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    if (layout !== "nested") {
      await expect(fs.stat(child)).resolves.toBeDefined();
      await fs.mkdir(alias, { recursive: true });
      await expect(
        readWorkspaceStateSnapshot(alias, { checkLegacySources: true }),
      ).resolves.toMatchObject({ setupExists: false });
      await expect(
        mergeWorkspaceSetupState(alias, { bootstrapSeededAt: "2026-01-02T00:00:00.000Z" }),
      ).resolves.toMatchObject({ bootstrapSeededAt: "2026-01-02T00:00:00.000Z" });
      expect(
        (await readWorkspaceStateSnapshot(parent, { readOnly: true })).setup.setupCompletedAt,
      ).toBe("2026-01-01T00:00:00.000Z");
    }
  },
);
