import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertWorkspaceStateMigrationReady,
  LEGACY_WORKSPACE_ATTESTATION_HEADER,
  resolveLegacyWorkspaceSourcePaths,
  WORKSPACE_DOCTOR_CLAIM_SUFFIX,
} from "../agents/workspace-legacy-state.js";
import { registerMaintenanceCommands } from "../cli/program/register.maintenance.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { resolveGatewayService } from "../daemon/service.js";
import { mockSystemAccountHome } from "../daemon/service.test-helpers.js";
import { isFileLoggingSuppressed, withoutFileLogging } from "../logging/state.js";
import { createNonExitingRuntime, defaultRuntime } from "../runtime.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { shortenHomeInString } from "../utils.js";
import { resolveCleanupPlanForDryRun } from "./cleanup-plan.js";
import * as cleanupUtils from "./cleanup-utils.js";

const gatewayService = vi.hoisted(() => ({
  notLoadedText: "is not installed",
  isLoaded: vi.fn(async () => false),
  isAbsent: vi.fn(async () => true),
  stop: vi.fn(async () => undefined),
  uninstall: vi.fn(async () => undefined),
}));
const configState = vi.hoisted(() => ({ isNixMode: false }));

vi.mock("../config/config.js", async () => ({
  ...(await vi.importActual<typeof import("../config/config.js")>("../config/config.js")),
  get isNixMode() {
    return configState.isNixMode;
  },
}));
vi.mock("../daemon/service.js", async () => ({
  ...(await vi.importActual<typeof import("../daemon/service.js")>("../daemon/service.js")),
  resolveGatewayService: vi.fn(() => gatewayService),
}));
const { resetCommand } = await import("./reset.js");
const { uninstallCommand } = await import("./uninstall.js");

const liveOwners = new Set<ChildProcess>();
const testStates = new Set<OpenClawTestState>();

async function stopLiveStateOwner(child: ChildProcess): Promise<void> {
  liveOwners.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.send?.("close");
  const forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    await once(child, "exit");
  } finally {
    clearTimeout(forceKill);
  }
}

afterEach(async () => {
  const results = await Promise.allSettled([
    ...[...liveOwners].map((child) => stopLiveStateOwner(child)),
    ...[...testStates].map((state) => state.cleanup()),
  ]);
  liveOwners.clear();
  testStates.clear();
  configState.isNixMode = false;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      "live cleanup test teardown failed",
    );
  }
});

async function startLiveStateOwner(state: OpenClawTestState): Promise<ChildProcess> {
  const lockModuleUrl = pathToFileURL(path.resolve("src/infra/gateway-lock.ts")).href;
  const script = `
    import path from "node:path";
    import { DatabaseSync } from "node:sqlite";
    const { acquireGatewayLock } = await import(${JSON.stringify(lockModuleUrl)});
    const lock = await acquireGatewayLock({ allowInTests: true, env: process.env, port: 18789 });
    if (!lock) throw new Error("live owner did not acquire the Gateway lock");
    const databasePath = path.join(process.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite");
    const database = new DatabaseSync(databasePath);
    database.exec("PRAGMA journal_mode = WAL; CREATE TABLE live_owner (value TEXT); INSERT INTO live_owner VALUES ('held');");
    process.send?.("ready");
    process.on("message", async (message) => {
      if (message !== "close") return;
      database.close();
      await lock.release().catch(() => undefined);
      process.exit(0);
    });
    setInterval(() => {}, 1_000);
  `;
  const env = { ...state.env };
  for (const key of ["NODE_ENV", "VITEST", "VITEST_POOL_ID", "VITEST_WORKER_ID"]) {
    delete env[key];
  }
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", script, "openclaw", "gateway"],
    { cwd: path.resolve("."), env, stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  liveOwners.add(child);
  const stderr: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
  await Promise.race([
    once(child, "message").then(([message]) => {
      if (message !== "ready") {
        throw new Error(`unexpected live owner message: ${String(message)}`);
      }
    }),
    once(child, "exit").then(([code, signal]) => {
      throw new Error(
        `live state owner exited before ready (${code ?? signal}): ${Buffer.concat(stderr).toString("utf8")}`,
      );
    }),
  ]);
  return child;
}

async function makeState(env?: NodeJS.ProcessEnv) {
  const state = await createOpenClawTestState({
    prefix: "openclaw-cleanup-",
    env,
    layout: "split",
    scenario: "minimal",
    applyEnv: true,
  });
  testStates.add(state);
  return state;
}

function quietRuntime(runtime = createNonExitingRuntime()) {
  vi.spyOn(runtime, "log").mockImplementation(() => {});
  vi.spyOn(runtime, "error").mockImplementation(() => {});
  return runtime;
}

it.for(["missing", "legacy", "parse", "include", "valid-include"] as const)(
  "keeps read-only cleanup preview parity for %s configuration",
  async (kind) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    const workspace = state.statePath("projects", "team");
    const included = path.join(path.dirname(state.configPath), "agents.json5");
    const configData = { agents: { defaults: { workspace } } };
    if (kind === "missing") {
      await fs.unlink(state.configPath);
    } else if (kind === "legacy") {
      await fs.writeFile(
        state.configPath,
        JSON.stringify({ agents: { defaults: { workspace }, list: [{ id: "main" }] } }),
      );
    } else if (kind === "parse") {
      await fs.writeFile(state.configPath, "{");
    } else {
      await fs.writeFile(state.configPath, JSON.stringify({ $include: "agents.json5" }));
      if (kind === "valid-include") {
        await fs.writeFile(included, JSON.stringify(configData));
      }
    }
    const before = kind === "missing" ? undefined : await fs.readFile(state.configPath);
    const configApi = await import("../config/config.js");
    const expected = cleanupUtils.buildCleanupPlan({
      cfg: await withoutFileLogging(() =>
        configApi
          .createConfigIO({ env: cloneEnvWithPlatformSemantics(process.env) })
          .readSourceConfigBestEffort(),
      ),
      stateDir: state.stateDir,
      configPath: state.configPath,
      oauthDir: state.statePath("credentials"),
    });
    const createIO = configApi.createConfigIO;
    const read = vi.spyOn(configApi, "createConfigIO").mockImplementation((options) => {
      expect(isFileLoggingSuppressed()).toBe(true);
      return createIO(options);
    });
    const observe = vi.spyOn(await import("../config/io.observe.js"), "observeConfigSnapshot");
    const activate = vi.spyOn(await import("../plugins/loader.js"), "loadOpenClawPlugins");
    const runtime = quietRuntime();

    const plan = await resolveCleanupPlanForDryRun(runtime);

    expect(plan.workspaceDirs).toEqual(expected.workspaceDirs);
    expect(read).toHaveBeenCalledExactlyOnceWith({
      env: expect.any(Object),
      observe: false,
      pluginValidation: "core-only",
    });
    expect(observe).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    if (kind === "missing") {
      await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      expect(await fs.readFile(state.configPath)).toEqual(before);
    }
    if (kind === "valid-include") {
      expect(plan.configInputPaths).toContain(included);
      expect(await fs.readFile(included, "utf8")).toBe(JSON.stringify(configData));
    }
    if (kind === "parse" || kind === "include") {
      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringMatching(/CONFIG_(SOURCE_INVALID|READ_FAILED)/),
      );
    }
  },
);

it.for(["workspace-env", "workspace-tilde"] as const)(
  "previews invalid config with its captured %s path context without publishing it",
  async (kind) => {
    const state = await makeState({
      OPENCLAW_STATE_DIR: undefined,
      OPENCLAW_OAUTH_DIR: undefined,
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    const selectedState = path.join(state.home, "source-state");
    const oauthDir = path.join(state.home, "source-credentials");
    const workspace = path.join(state.home, "source-workspace");
    const configBytes = JSON.stringify({
      env: {
        vars: {
          OPENCLAW_STATE_DIR: selectedState,
          OPENCLAW_OAUTH_DIR: oauthDir,
          OPENCLAW_WORKSPACE_DIR: workspace,
        },
      },
      agents: {
        ownership: "explicit",
        entries: { main: kind === "workspace-tilde" ? { workspace: "~/authored-preview" } : {} },
        list: [{ id: "main" }],
      },
    });
    await fs.writeFile(state.configPath, configBytes);
    const keys = ["OPENCLAW_STATE_DIR", "OPENCLAW_OAUTH_DIR", "OPENCLAW_WORKSPACE_DIR"];
    const before = keys.map((key) => process.env[key]);

    const plan = await resolveCleanupPlanForDryRun(quietRuntime());

    expect(plan.stateDir).toBe(selectedState);
    expect(plan.configPath).toBe(state.configPath);
    expect(plan.oauthDir).toBe(oauthDir);
    expect(plan.workspaceDirs).toEqual([
      kind === "workspace-tilde" ? path.join(state.home, "authored-preview") : workspace,
    ]);
    expect(keys.map((key) => process.env[key])).toEqual(before);
    expect(await fs.readFile(state.configPath, "utf8")).toBe(configBytes);
  },
);

it("previews a missing config with dotenv paths loaded once into the private environment", async () => {
  const state = await makeState({
    OPENCLAW_OAUTH_DIR: undefined,
    OPENCLAW_WORKSPACE_DIR: undefined,
    OPENCLAW_PROFILE: undefined,
  });
  const oauthDir = path.join(state.home, "dotenv-credentials");
  const workspace = path.join(state.home, "dotenv-workspace");
  const dotenv = path.join(state.stateDir, ".env");
  const bytes = `OPENCLAW_OAUTH_DIR=${oauthDir}\nOPENCLAW_WORKSPACE_DIR=${workspace}\n`;
  await fs.writeFile(dotenv, bytes);
  await fs.unlink(state.configPath);
  const keys = ["OPENCLAW_OAUTH_DIR", "OPENCLAW_WORKSPACE_DIR"];
  const before = keys.map((key) => process.env[key]);
  const load = vi.spyOn(await import("../infra/dotenv.js"), "loadDotEnv");

  const plan = await resolveCleanupPlanForDryRun(quietRuntime());

  expect(plan.stateDir).toBe(state.stateDir);
  expect(plan.configPath).toBe(state.configPath);
  expect(plan.oauthDir).toBe(oauthDir);
  expect(plan.workspaceDirs).toEqual([workspace]);
  expect(keys.map((key) => process.env[key])).toEqual(before);
  expect(load).toHaveBeenCalledTimes(1);
  expect(await fs.readFile(dotenv, "utf8")).toBe(bytes);
  await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it.for(["state", "workspace", "full", "unsafe-home"] as const)(
  "uses captured state and home for %s preview without mutating their claims",
  async (scope) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    state.envVars.OPENCLAW_HOME = undefined;
    state.envVars.OPENCLAW_STATE_DIR = undefined;
    state.applyEnv();
    const selectedHome = state.path("preview-home");
    const selectedState = path.join(selectedHome, "preview-state");
    const workspace =
      scope === "unsafe-home" ? selectedHome : path.join(selectedState, "workspace-main");
    await fs.mkdir(workspace, { recursive: true });
    const note = path.join(workspace, "MEMORY.md");
    await fs.writeFile(note, "Retain workspace bytes during preview");
    await state.writeConfig({
      env: { vars: { OPENCLAW_HOME: selectedHome, OPENCLAW_STATE_DIR: selectedState } },
      agents: {
        ownership: "explicit",
        entries: { main: { workspace: scope === "unsafe-home" ? "~" : workspace } },
      },
    });
    const env = { ...process.env, OPENCLAW_HOME: selectedHome, OPENCLAW_STATE_DIR: selectedState };
    const selected = resolveLegacyWorkspaceSourcePaths(workspace, { env }).stateDirAttestationPaths;
    const decoys = resolveLegacyWorkspaceSourcePaths(workspace).stateDirAttestationPaths;
    for (const claim of [...selected, ...decoys]) {
      await fs.mkdir(path.dirname(claim), { recursive: true });
      await fs.writeFile(
        claim,
        `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n2026-07-15T11:00:00.000Z\n`,
      );
    }
    const files = [state.configPath, note, ...selected, ...decoys];
    const before = await readFiles(files);
    const runtime = quietRuntime();
    const options = { dryRun: true, yes: true, nonInteractive: true };
    const action =
      scope === "full" || scope === "unsafe-home"
        ? resetCommand(runtime, { ...options, scope: "full" })
        : uninstallCommand(runtime, {
            ...options,
            state: scope === "state",
            workspace: scope === "workspace",
          });

    if (scope === "unsafe-home") {
      await expect(action).rejects.toMatchObject({ name: "ExitError", code: 1 });
      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringContaining("Refusing to remove unsafe path"),
      );
    } else {
      await action;
      const messages = vi.mocked(runtime.log).mock.calls.flat();
      const selectedMessages = selected.map(
        (claim) => `[dry-run] remove ${shortenHomeInString(claim)}`,
      );
      for (const message of selectedMessages) {
        expect(messages).toContain(message);
      }
      for (const claim of decoys) {
        const message = `[dry-run] remove ${shortenHomeInString(claim)}`;
        expect(selectedMessages).not.toContain(message);
        expect(messages).not.toContain(message);
      }
    }
    expect(await readFiles(files)).toEqual(before);
    expect(process.env.OPENCLAW_HOME).toBeUndefined();
    expect(process.env.OPENCLAW_STATE_DIR).toBeUndefined();
  },
);

function runCleanup(
  uninstall: boolean,
  runtime: ReturnType<typeof createNonExitingRuntime>,
  all = false,
) {
  const options = { yes: true, nonInteractive: true };
  return uninstall
    ? uninstallCommand(runtime, { ...options, ...(all ? { all: true } : { state: true }) })
    : resetCommand(runtime, { ...options, scope: "full" });
}

async function readFiles(paths: readonly string[]): Promise<Buffer[]> {
  return Promise.all(paths.map((filePath) => fs.readFile(filePath)));
}

describe.each([
  ["reset", "--scope", "full"],
  ["uninstall", "--state", "--workspace"],
])("registered %s workspace guard", (...args) => {
  it.each([
    { agentId: "123", warningPath: 'agents.entries["123"].workspace' },
    { agentId: "constructor", warningPath: "agents.entries.constructor.workspace" },
    { agentId: "123", warningPath: undefined },
  ])("handles workspace warning $warningPath for $agentId", async ({ agentId, warningPath }) => {
    const state = await makeState({ OPENCLAW_TEST_MISSING_WORKSPACE: undefined });
    await state.writeConfig({
      ...(!warningPath
        ? { env: { vars: { constructor: "${OPENCLAW_TEST_MISSING_WORKSPACE}" } } }
        : {}),
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: {
          [agentId]: {
            workspace: warningPath ? "${OPENCLAW_TEST_MISSING_WORKSPACE}" : state.workspaceDir,
          },
          main: { workspace: state.workspaceDir },
        },
      },
      talk: { agentId: "main" },
    });
    const removeState = vi.spyOn(cleanupUtils, "removeStateAndLinkedPaths").mockResolvedValue(true);
    const removeWorkspaces = vi.spyOn(cleanupUtils, "removeWorkspaceDirs").mockResolvedValue([]);
    const removePath = vi.spyOn(cleanupUtils, "removePath").mockResolvedValue({ ok: true });
    quietRuntime(defaultRuntime);
    vi.spyOn(defaultRuntime, "exit").mockImplementation(createNonExitingRuntime().exit);
    const program = new Command();
    registerMaintenanceCommands(program);
    const run = program.parseAsync([...args, "--yes", "--non-interactive"], { from: "user" });

    if (warningPath) {
      await expect(run).rejects.toMatchObject({ name: "ExitError", code: 1 });
      expect(defaultRuntime.error).toHaveBeenCalledWith(expect.stringContaining(warningPath));
      expect(defaultRuntime.error).toHaveBeenCalledWith(
        expect.stringContaining("workspace configuration could not be resolved"),
      );
      expect(removeState).not.toHaveBeenCalled();
      expect(removeWorkspaces).not.toHaveBeenCalled();
    } else {
      await expect(run).resolves.toBe(program);
      expect(removeState).toHaveBeenCalledOnce();
      expect(removeWorkspaces).toHaveBeenCalledWith([state.workspaceDir], defaultRuntime, {
        dryRun: false,
        removeStateRows: false,
      });
    }
    expect(removePath).not.toHaveBeenCalled();
  });
});

it.each([
  ["unmanaged reset --scope full", false, 1, false, false],
  ["Nix reset --scope full", true, 0, false, false],
  ["uninstall --state", false, 0, true, false],
  ["managerless uninstall --all", false, 0, true, true],
] as const)(
  "refuses %s until the SQLite owner exits",
  async (_command, nixMode, serviceChecks, uninstall, all) => {
    if (all && process.platform === "darwin") {
      // Keep native parent/child lock semantics while excluding the host's installed app.
      const removePath = cleanupUtils.removePath;
      vi.spyOn(cleanupUtils, "removePath").mockImplementation((target, runtime, options) =>
        target === "/Applications/OpenClaw.app"
          ? Promise.resolve({ ok: true })
          : removePath(target, runtime, options),
      );
    }
    const state = await makeState();
    configState.isNixMode = nixMode;
    const workspaceDir = uninstall && !all ? state.root : state.workspaceDir;
    const workspacePath = path.join(workspaceDir, "project.bin");
    await state.writeConfig({ agents: { entries: { main: { workspace: workspaceDir } } } });
    const markerPath = await state.writeText("keep.txt", "preserved");
    await fs.mkdir(path.dirname(workspacePath), { recursive: true });
    await fs.writeFile(workspacePath, Buffer.from([0, 1, 2, 3, 255]));
    const cachePath = await state.writeText("completions/openclaw.bash", "# cached completion\n");
    const profilePath = path.join(state.home, ".bashrc");
    const retainedProfile = '# User settings\r\nexport PATH="$HOME/.local/bin:$PATH"\n';
    const completionHook = `# OpenClaw Completion\nsource "${cachePath}"\n`;
    await fs.mkdir(state.home, { recursive: true });
    await fs.writeFile(profilePath, completionHook + retainedProfile);

    const databasePath = state.statePath("state", "openclaw.sqlite");
    await fs.mkdir(path.dirname(databasePath), { recursive: true });
    const owner = await startLiveStateOwner(state);
    const livePaths = [databasePath, `${databasePath}-wal`, `${databasePath}-shm`];
    const preservedPaths = [...livePaths, state.configPath, markerPath, profilePath, workspacePath];
    const liveBytes = await readFiles(preservedPaths);

    const blockedRuntime = quietRuntime();
    if (uninstall) {
      await expect(runCleanup(uninstall, blockedRuntime, all)).rejects.toMatchObject({
        name: "ExitError",
        code: 1,
      });
      expect(blockedRuntime.error).toHaveBeenCalledWith(
        expect.stringMatching(/Gateway|state directory/i),
      );
    } else {
      await expect(runCleanup(uninstall, blockedRuntime, all)).rejects.toThrow(
        /Gateway|state directory/i,
      );
    }
    if (!all) {
      expect(gatewayService.isLoaded).toHaveBeenCalledTimes(serviceChecks);
    }
    expect(owner.exitCode).toBeNull();
    await expect(readFiles(preservedPaths)).resolves.toEqual(liveBytes);

    await stopLiveStateOwner(owner);
    const releasedRuntime = quietRuntime();
    await expect(
      runCleanup(uninstall, releasedRuntime, all).catch((cause: unknown) => {
        throw new Error(vi.mocked(releasedRuntime.error).mock.calls.flat().join("\n"), { cause });
      }),
    ).resolves.toBeUndefined();
    await expect(fs.readFile(profilePath, "utf8")).resolves.toBe(
      uninstall ? retainedProfile : completionHook + retainedProfile,
    );

    if (uninstall && !all) {
      await expect(fs.readFile(workspacePath)).resolves.toEqual(Buffer.from([0, 1, 2, 3, 255]));
      for (const filePath of [markerPath, ...livePaths]) {
        await expect(fs.access(filePath)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } else {
      await expect(fs.access(state.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(fs.access(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("preserves config, credentials, and sessions when combined reset cannot acquire ownership", async () => {
  const state = await makeState();
  const credentials = await state.writeText("credentials/fixture", "synthetic credentials");
  const session = {
    agentId: "main",
    sessionKey: "agent:main:reset-fixture",
    storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
  };
  const entry = { sessionId: "reset-fixture", updatedAt: Date.now() };
  await replaceSessionEntry(session, entry);
  await closeOpenClawAgentDatabaseByPathAsync(session.storePath, session.agentId);
  await fs.mkdir(state.statePath("state"), { recursive: true });
  const owner = await startLiveStateOwner(state);
  const paths = [state.configPath, credentials];
  const bytes = await readFiles(paths);

  quietRuntime(defaultRuntime);
  vi.spyOn(defaultRuntime, "exit").mockImplementation(createNonExitingRuntime().exit);
  const reset = () => {
    const program = new Command();
    registerMaintenanceCommands(program);
    return program.parseAsync(
      ["reset", "--scope", "config+creds+sessions", "--yes", "--non-interactive"],
      { from: "user" },
    );
  };

  await expect(reset()).rejects.toMatchObject({ name: "ExitError", code: 1 });
  expect(defaultRuntime.error).toHaveBeenCalledWith(
    expect.stringContaining("owns this state directory. Stop the Gateway and retry."),
  );
  expect(owner.exitCode).toBeNull();
  expect(loadSessionEntry(session)).toMatchObject(entry);
  await expect(readFiles(paths)).resolves.toEqual(bytes);

  await stopLiveStateOwner(owner);
  await reset();
  await expect(fs.access(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.access(path.dirname(credentials))).rejects.toMatchObject({ code: "ENOENT" });
  expect(loadSessionEntry(session)).toBeUndefined();
});

it("preserves a live unmanaged Gateway workspace when uninstall selects service and workspace only", async () => {
  const state = await makeState();
  await state.writeConfig({ agents: { defaults: { workspace: state.workspaceDir } } });
  await fs.mkdir(state.workspaceDir, { recursive: true });
  const marker = path.join(state.workspaceDir, "project.txt");
  await fs.writeFile(marker, "user data");
  openOpenClawStateDatabase({ env: state.env });
  const owner = await startLiveStateOwner(state);
  const runtime = quietRuntime();
  const uninstall = () =>
    uninstallCommand(runtime, {
      service: true,
      workspace: true,
      yes: true,
      nonInteractive: true,
    });

  await expect(uninstall()).rejects.toMatchObject({ name: "ExitError", code: 1 });
  await expect(fs.readFile(marker, "utf8")).resolves.toBe("user data");
  expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("owns this state directory"));
  await stopLiveStateOwner(owner);

  await expect(uninstall()).resolves.toBeUndefined();
  await expect(fs.access(state.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.access(state.configPath)).resolves.toBeUndefined();
});

describe.each(["missing", "valid-main-only", "dangling-link"] as const)(
  "state-only uninstall retry with %s config",
  (configKind) => {
    it("preserves default workspace files through preview and retry until explicitly selected", async (context) => {
      const state = await makeState({
        OPENCLAW_WORKSPACE_DIR: undefined,
        OPENCLAW_PROFILE: undefined,
      });
      await state.writeConfig({
        agents: { ownership: "explicit", entries: { main: {}, support: {} } },
      });
      const files = ["main", "support"].flatMap((agentId) =>
        ["AGENTS.md", "MEMORY.md"].map((name) => state.statePath(`workspace-${agentId}`, name)),
      );
      files.push(state.statePath("workspace", "MEMORY.md"));
      for (const file of files) {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(
          file,
          `Retain ${path.basename(path.dirname(file))}/${path.basename(file)}`,
        );
      }
      const bytes = await readFiles(files);
      openOpenClawStateDatabase({ env: state.env });
      const databasePath = state.statePath("state", "openclaw.sqlite");
      await expect(fs.access(databasePath)).resolves.toBeUndefined();
      const runtime = quietRuntime();
      const uninstall = (options: { dryRun?: boolean; workspace?: boolean } = {}) =>
        uninstallCommand(runtime, { state: true, yes: true, nonInteractive: true, ...options });

      await expect(uninstall()).resolves.toBeUndefined();
      await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.access(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFiles(files)).resolves.toEqual(bytes);

      const missingConfig = state.path("missing-config.json");
      if (configKind === "valid-main-only") {
        await state.writeConfig({ agents: { ownership: "explicit", entries: { main: {} } } });
      } else if (configKind === "dangling-link") {
        try {
          await fs.symlink(missingConfig, state.configPath, "file");
        } catch (error) {
          if (
            process.platform === "win32" &&
            (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
          ) {
            context.skip();
            return;
          }
          throw error;
        }
      }
      const configBytes =
        configKind === "valid-main-only" ? await fs.readFile(state.configPath) : undefined;

      await expect(uninstall({ dryRun: true })).resolves.toBeUndefined();
      await expect(readFiles(files)).resolves.toEqual(bytes);
      await expect(fs.access(databasePath)).rejects.toMatchObject({ code: "ENOENT" });
      if (configKind === "valid-main-only") {
        await expect(fs.readFile(state.configPath)).resolves.toEqual(configBytes);
      } else if (configKind === "dangling-link") {
        await expect(fs.readlink(state.configPath)).resolves.toBe(missingConfig);
      } else {
        await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
      }

      await expect(uninstall()).resolves.toBeUndefined();
      await expect(readFiles(files)).resolves.toEqual(bytes);
      await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(uninstall({ workspace: true })).resolves.toBeUndefined();
      for (const file of files) {
        await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
      }
    });
  },
);

it.each(["state root", "workspace ancestor"] as const)(
  "lets the state walker remove credentials at the %s while preserving a workspace",
  async (location) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    const credentials = location === "state root" ? state.stateDir : state.statePath("tmp");
    const workspace =
      location === "state root"
        ? state.statePath("workspace")
        : path.join(credentials, "workspace-project");
    const notes = path.join(workspace, "MEMORY.md");
    const selected = path.join(credentials, "selected-credentials.bin");
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(notes, "Retained workspace notes");
    await fs.writeFile(selected, "Selected credentials");
    state.envVars.OPENCLAW_OAUTH_DIR = credentials;
    state.applyEnv();
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { main: { workspace } } },
    });
    expect(process.env.OPENCLAW_OAUTH_DIR).toBe(credentials);
    openOpenClawStateDatabase({ env: state.env });
    const database = state.statePath("state", "openclaw.sqlite");
    const runtime = quietRuntime();
    const uninstall = (dryRun = false) =>
      uninstallCommand(runtime, { state: true, yes: true, nonInteractive: true, dryRun });

    await expect(uninstall(true)).resolves.toBeUndefined();
    await expect(fs.readFile(selected, "utf8")).resolves.toBe("Selected credentials");
    await expect(uninstall()).resolves.toBeUndefined();
    await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(database)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(selected)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
    if (location === "state root") {
      await expect(uninstall()).resolves.toBeUndefined();
      await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
    }
  },
);

it("preserves case-equivalent default workspace names through a roster-loss retry", async (context) => {
  const state = await makeState({ OPENCLAW_WORKSPACE_DIR: undefined, OPENCLAW_PROFILE: undefined });
  const directories = [state.statePath("Workspace"), state.statePath("Workspace-support")];
  for (const directory of directories) {
    await fs.rm(path.join(path.dirname(directory), path.basename(directory).toLowerCase()), {
      recursive: true,
      force: true,
    });
    await fs.mkdir(directory, { recursive: true });
    const actual = await fs.lstat(directory, { bigint: true });
    const alias = await fs
      .lstat(path.join(path.dirname(directory), path.basename(directory).toLowerCase()), {
        bigint: true,
      })
      .catch((error: unknown) => {
        if (hasNodeErrorCode(error, "ENOENT")) {
          return undefined;
        }
        throw error;
      });
    if (!alias || alias.dev !== actual.dev || alias.ino !== actual.ino) {
      context.skip();
      return;
    }
  }
  expect(await fs.readdir(state.stateDir)).toEqual(
    expect.arrayContaining(["Workspace", "Workspace-support"]),
  );
  const external = state.path("external-project");
  const intermediate = state.statePath("Projects-Current");
  const linked = state.statePath("Workspace-linked");
  await fs.mkdir(path.join(external, "support"), { recursive: true });
  await fs.writeFile(path.join(external, "support", "MEMORY.md"), "Linked workspace notes");
  await fs.symlink(external, intermediate, process.platform === "win32" ? "junction" : "dir");
  await fs.symlink(
    state.statePath("projects-current", "support"),
    linked,
    process.platform === "win32" ? "junction" : "dir",
  );
  const files = directories.map((directory) => path.join(directory, "MEMORY.md"));
  for (const file of files) {
    await fs.writeFile(file, "Case-equivalent workspace notes");
  }
  await state.writeConfig({
    agents: { ownership: "explicit", entries: { main: {}, support: {} } },
  });
  const runtime = quietRuntime();
  const uninstall = (dryRun = false) =>
    uninstallCommand(runtime, { state: true, yes: true, nonInteractive: true, dryRun });

  await expect(uninstall()).resolves.toBeUndefined();
  await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(uninstall(true)).resolves.toBeUndefined();
  await expect(uninstall()).resolves.toBeUndefined();
  for (const file of files) {
    await expect(fs.readFile(file, "utf8")).resolves.toBe("Case-equivalent workspace notes");
  }
  await expect(fs.readFile(path.join(linked, "MEMORY.md"), "utf8")).resolves.toBe(
    "Linked workspace notes",
  );
  await expect(fs.readlink(intermediate)).resolves.toBe(external);
});

it.for(["directory", "regular file"] as const)(
  "retains a workspace link and marker-named %s through state-only uninstall retry",
  async (kind, context) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { main: {}, support: {}, attestations: {} } },
    });
    const external = state.path("external-workspace");
    const externalNotes = path.join(external, "MEMORY.md");
    const link = state.statePath("workspace-support");
    await fs.mkdir(external);
    await fs.writeFile(externalNotes, "External workspace notes");
    try {
      await fs.symlink(external, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (
        process.platform === "win32" &&
        (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
      ) {
        context.skip();
        return;
      }
      throw error;
    }
    const linkValue = await fs.readlink(link);
    const markerPath = state.statePath("workspace-attestations", `${"a".repeat(64)}.attested`);
    const contentPath = kind === "directory" ? path.join(markerPath, "MEMORY.md") : markerPath;
    await fs.mkdir(path.dirname(contentPath), { recursive: true });
    await fs.writeFile(contentPath, "User workspace content");
    openOpenClawStateDatabase({ env: state.env });
    const runtime = quietRuntime();
    const uninstall = (options: { dryRun?: boolean; workspace?: boolean } = {}) =>
      uninstallCommand(runtime, { state: true, yes: true, nonInteractive: true, ...options });
    const expectRetained = async () => {
      await expect(fs.readlink(link)).resolves.toBe(linkValue);
      await expect(fs.readFile(externalNotes, "utf8")).resolves.toBe("External workspace notes");
      await expect(fs.readFile(contentPath, "utf8")).resolves.toBe("User workspace content");
    };

    await expect(uninstall()).resolves.toBeUndefined();
    await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expectRetained();
    vi.mocked(runtime.log).mockClear();
    await expect(uninstall({ dryRun: true })).resolves.toBeUndefined();
    const preview = vi
      .mocked(runtime.log)
      .mock.calls.map(([message]) => message)
      .join("\n");
    expect(preview).toContain("[dry-run] remove");
    expect(preview).toContain("workspace-support");
    expect(preview).toContain("workspace-attestations");
    await expectRetained();
    await expect(uninstall()).resolves.toBeUndefined();
    await expectRetained();

    await expect(uninstall({ workspace: true })).resolves.toBeUndefined();
    await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(contentPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(externalNotes, "utf8")).resolves.toBe("External workspace notes");
  },
);

it.for(["file", "symlink"] as const)(
  "removes selected config %s inside a preserved workspace",
  async (kind, context) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    const selectedConfig = state.statePath("workspace-settings", "openclaw.json");
    const notes = state.statePath("workspace-settings", "MEMORY.md");
    const externalConfig = state.path("external-config.json");
    const config = JSON.stringify({ agents: { ownership: "explicit", entries: { main: {} } } });
    await fs.mkdir(path.dirname(selectedConfig));
    if (kind === "symlink") {
      await fs.writeFile(externalConfig, config);
      try {
        await fs.symlink(externalConfig, selectedConfig, "file");
      } catch (error) {
        if (
          process.platform === "win32" &&
          (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
        ) {
          context.skip();
          return;
        }
        throw error;
      }
    } else {
      await fs.writeFile(selectedConfig, config);
    }
    await fs.writeFile(notes, "Retained settings workspace notes");
    await fs.unlink(state.configPath);
    state.envVars.OPENCLAW_CONFIG_PATH = selectedConfig;
    state.env.OPENCLAW_CONFIG_PATH = selectedConfig;
    state.applyEnv();
    const runtime = quietRuntime();
    const uninstall = (dryRun = false) =>
      uninstallCommand(runtime, { state: true, yes: true, nonInteractive: true, dryRun });

    await expect(uninstall(true)).resolves.toBeUndefined();
    await expect(fs.access(selectedConfig)).resolves.toBeUndefined();
    expect(
      vi
        .mocked(runtime.log)
        .mock.calls.map(([message]) => message)
        .join("\n"),
    ).toContain("workspace-settings/openclaw.json".split("/").join(path.sep));
    await expect(uninstall()).resolves.toBeUndefined();
    await expect(fs.lstat(selectedConfig)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained settings workspace notes");
    if (kind === "symlink") {
      await expect(fs.readFile(externalConfig, "utf8")).resolves.toBe(config);
    }
  },
);

it.for([
  { roster: "missing", alias: false },
  { roster: "reduced", alias: false },
  { roster: "missing", alias: true },
] as const)(
  "retires identity-matched legacy claims after roster=$roster, alias=$alias",
  async ({ roster, alias }, context) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    let requestedStateDir = state.stateDir;
    if (alias) {
      requestedStateDir = state.path("state-alias");
      try {
        await fs.symlink(
          state.stateDir,
          requestedStateDir,
          process.platform === "win32" ? "junction" : "dir",
        );
      } catch (error) {
        if (
          process.platform === "win32" &&
          (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
        ) {
          context.skip();
          return;
        }
        throw error;
      }
      state.envVars.OPENCLAW_STATE_DIR = requestedStateDir;
      state.env.OPENCLAW_STATE_DIR = requestedStateDir;
      state.applyEnv();
    }
    const workspace = path.join(requestedStateDir, "workspace-support");
    const notes = path.join(workspace, "MEMORY.md");
    await fs.mkdir(workspace);
    await fs.writeFile(notes, "Support workspace notes");
    await state.writeConfig({
      agents: { ownership: "explicit", entries: { main: {}, support: { workspace } } },
    });
    const runtime = quietRuntime();
    const uninstall = (dryRun = false) =>
      uninstallCommand(runtime, { state: true, yes: true, nonInteractive: true, dryRun });
    await expect(uninstall()).resolves.toBeUndefined();
    if (roster === "reduced") {
      await state.writeConfig({ agents: { ownership: "explicit", entries: { main: {} } } });
    }
    const sources = resolveLegacyWorkspaceSourcePaths(workspace, {
      env: { ...state.env, OPENCLAW_STATE_DIR: state.stateDir },
      homedir: () => state.home,
    });
    const claims = sources.stateDirAttestationPaths
      .filter((candidate) => candidate.startsWith(`${state.stateDir}${path.sep}`))
      .map((source) => `${source}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`);
    const foreign = state.statePath("workspace-attestations", `${"0".repeat(64)}.attested`);
    await fs.mkdir(path.dirname(claims[0]!), { recursive: true });
    for (const claim of claims) {
      await fs.writeFile(claim, "truncated owned claim");
    }
    await fs.writeFile(foreign, "Unknown workspace content");
    const readiness = () =>
      assertWorkspaceStateMigrationReady({
        workspaceDirs: [workspace],
        env: state.env,
        homedir: () => state.home,
      });
    expect(readiness).toThrow(/Legacy workspace setup state requires migration/);

    await expect(uninstall(true)).resolves.toBeUndefined();
    for (const claim of claims) {
      await expect(fs.readFile(claim, "utf8")).resolves.toBe("truncated owned claim");
    }
    await expect(uninstall()).resolves.toBeUndefined();
    for (const claim of claims) {
      await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(fs.readFile(foreign, "utf8")).resolves.toBe("Unknown workspace content");
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("Support workspace notes");
    expect(readiness).not.toThrow();
  },
);

it.each([true, false])(
  "only cleans historical-root claims for configured workspaces (configured=%s)",
  async (configured) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    const workspace = state.statePath("workspace-support");
    const notes = path.join(workspace, "MEMORY.md");
    await fs.mkdir(workspace);
    await fs.writeFile(notes, "Retained workspace notes");
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries: { main: {}, ...(configured ? { support: { workspace } } : {}) },
      },
    });
    const historical = resolveLegacyWorkspaceSourcePaths(workspace, {
      env: state.env,
      homedir: () => state.home,
    }).stateDirAttestationPaths.find(
      (candidate) => !candidate.startsWith(`${state.stateDir}${path.sep}`),
    )!;
    const claim = `${historical}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`;
    await fs.mkdir(path.dirname(claim), { recursive: true });
    await fs.writeFile(claim, "truncated historical claim");
    const runtime = quietRuntime();
    const options = { state: true, yes: true, nonInteractive: true };

    await expect(uninstallCommand(runtime, { ...options, dryRun: true })).resolves.toBeUndefined();
    await expect(fs.readFile(claim, "utf8")).resolves.toBe("truncated historical claim");
    await expect(uninstallCommand(runtime, options)).resolves.toBeUndefined();
    await expect(fs.readFile(notes, "utf8")).resolves.toBe("Retained workspace notes");
    if (configured) {
      await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
      expect(() =>
        assertWorkspaceStateMigrationReady({
          workspaceDirs: [workspace],
          env: state.env,
          homedir: () => state.home,
        }),
      ).not.toThrow();
    } else {
      await expect(fs.readFile(claim, "utf8")).resolves.toBe("truncated historical claim");
    }
  },
);

it.skipIf(process.platform === "win32").each(["workspace-support", "workspace-support/child"])(
  "preserves an unconfigured looping workspace link through %s during state-only cleanup",
  async (target) => {
    const state = await makeState({
      OPENCLAW_WORKSPACE_DIR: undefined,
      OPENCLAW_PROFILE: undefined,
    });
    await state.writeConfig({ agents: { ownership: "explicit", entries: { main: {} } } });
    const link = state.statePath("workspace-support");
    await fs.symlink(target, link, "dir");
    const runtime = quietRuntime();
    const uninstall = (dryRun = false) =>
      uninstallCommand(runtime, { state: true, yes: true, nonInteractive: true, dryRun });

    await expect(uninstall(true)).resolves.toBeUndefined();
    await expect(fs.readlink(link)).resolves.toBe(target);
    await expect(uninstall()).resolves.toBeUndefined();
    await expect(fs.lstat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readlink(link)).resolves.toBe(target);
    expect(runtime.error).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform !== "linux")(
  "uninstalls state and workspace with no manager or installed service",
  async () => {
    mockSystemAccountHome();
    const state = await createOpenClawTestState({
      prefix: "openclaw-managerless-uninstall-",
      layout: "home",
      scenario: "minimal",
      applyEnv: true,
      env: {
        DBUS_SESSION_BUS_ADDRESS: undefined,
        DBUS_SYSTEM_BUS_ADDRESS: undefined,
        SYSTEMD_UNIT_PATH: undefined,
        SUDO_USER: undefined,
        OPENCLAW_SERVICE_MARKER: undefined,
      },
    });
    testStates.add(state);
    await state.writeConfig({ agents: { defaults: { workspace: state.workspaceDir } } });
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(path.join(state.workspaceDir, "project.txt"), "remove selected workspace");

    // Only host service-manager files are synthetic; configuration, state ownership,
    // and selected file removal run through their real implementations.
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation((file, ...args) =>
      String(file).includes("/systemd")
        ? Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }))
        : lstat(file, ...args),
    );
    const access = fs.access;
    vi.spyOn(fs, "access").mockImplementation((file, ...args) =>
      String(file).includes("/systemd/")
        ? Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }))
        : access(file, ...args),
    );
    const readdir = fs.readdir;
    vi.spyOn(fs, "readdir").mockImplementation((file, options) =>
      String(file).includes("/systemd/")
        ? Promise.resolve([])
        : readdir(file, { ...options, recursive: false }),
    );
    const native = vi.spyOn(await import("../daemon/exec-file.js"), "execFileUtf8");
    native.mockResolvedValue({
      stdout: "",
      stderr: "busctl not found",
      code: 1,
      termination: "error",
      errorCode: "ENOENT",
    });
    const actual =
      await vi.importActual<typeof import("../daemon/service.js")>("../daemon/service.js");
    vi.mocked(resolveGatewayService).mockReturnValueOnce(actual.resolveGatewayService());
    const runtime = quietRuntime();

    const error = await runCleanup(true, runtime, true).then(
      () => null,
      (failure: unknown) => failure,
    );
    expect({ error, messages: vi.mocked(runtime.error).mock.calls }).toEqual({
      error: null,
      messages: [["No Gateway service to remove. Continuing uninstall."]],
    });

    expect(native).not.toHaveBeenCalled();
    await expect(fs.access(state.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(state.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("preserves state when workspace configuration is invalid", async () => {
  const state = await makeState();
  const workspaceDir = state.statePath("nested-workspace");
  const workspacePath = path.join(workspaceDir, "project.bin");
  const markerPath = await state.writeText("keep.txt", "preserved");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(workspacePath, Buffer.from([9, 8, 7, 6]));
  await fs.writeFile(
    state.configPath,
    `{"agents":{"entries":{"main":{"workspace":${JSON.stringify(workspaceDir)}}}`,
  );
  const preservedPaths = [markerPath, workspacePath, state.configPath];
  const preservedBytes = await readFiles(preservedPaths);
  const runtime = quietRuntime();

  await expect(runCleanup(true, runtime)).rejects.toMatchObject({ name: "ExitError", code: 1 });

  expect(runtime.error).toHaveBeenCalledWith(
    expect.stringContaining("workspace configuration could not be resolved"),
  );
  await expect(readFiles(preservedPaths)).resolves.toEqual(preservedBytes);
});
