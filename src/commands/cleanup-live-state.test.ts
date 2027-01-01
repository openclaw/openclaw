import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { tryResolveConfiguredAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import {
  assertNoUnmigratedWorkspaceState,
  assertWorkspaceStateMigrationReady,
  LEGACY_WORKSPACE_ATTESTATION_HEADER,
  WORKSPACE_DOCTOR_CLAIM_SUFFIX,
  resolveLegacyWorkspaceSourcePaths,
} from "../agents/workspace-legacy-state.js";
import {
  listWorkspaceStateAliases,
  mergeWorkspaceSetupState,
  readWorkspaceStateSnapshot,
} from "../agents/workspace-state-store.js";
import { registerMaintenanceCommands } from "../cli/program/register.maintenance.js";
import { quoteCliArg } from "../cli/quote-cli-arg.js";
import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { resolveSessionColdArchiveDirectory } from "../config/sessions/paths.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.sqlite-read.js";
import { readSessionColdChunks } from "../config/sessions/session-cold-storage-chunks.js";
import { resolveSessionColdArchivePath } from "../config/sessions/session-cold-storage-codec.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import {
  restoreSessionColdTranscript,
  runSessionColdStorageMaintenance,
} from "../config/sessions/session-cold-storage.js";
import {
  createSessionColdStorageFixture,
  maintenanceConfig,
} from "../config/sessions/session-cold-storage.test-support.js";
import * as sessionTargetPaths from "../config/sessions/session-sqlite-target-paths.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { quoteCmdScriptArg } from "../daemon/cmd-argv.js";
import {
  buildLaunchAgentEnvironmentWrapper,
  LAUNCH_AGENT_ENV_FILE_HEADER,
} from "../daemon/launchd-env-wrapper.js";
import * as launchdExec from "../daemon/launchd-exec.js";
import * as launchdPlist from "../daemon/launchd-plist.js";
import * as launchdRuntime from "../daemon/launchd-runtime.js";
import { macosAppCliScripts } from "../daemon/macos-app-cli-scripts.js";
import { resolveDaemonRuntimePinStorePath } from "../daemon/runtime-pin-paths.js";
import { resolveGatewayService } from "../daemon/service.js";
import { mockSystemAccountHome } from "../daemon/service.test-helpers.js";
import { resolveClientCredentialStorePath } from "../infra/client-credential-paths.js";
import { resolveGatewayDotEnvPath } from "../infra/dotenv-global-paths.js";
import { resolveUserPath, withUserPathBaseDirectory } from "../infra/home-dir.js";
import * as packageRoot from "../infra/openclaw-root.js";
import { encodeWindowsLauncherScript } from "../infra/windows-launcher-encoding.js";
import { isFileLoggingSuppressed, withoutFileLogging } from "../logging/state.js";
import { discoverOpenClawPlugins } from "../plugins/discovery.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { readCurrentInstalledPluginIndex } from "../plugins/installed-plugin-index-store.js";
import { loadInstalledPluginIndex } from "../plugins/installed-plugin-index.js";
import { resolveRetainedPluginResources } from "../plugins/manifest-backup-resources.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createNonExitingRuntime, defaultRuntime } from "../runtime.js";
import {
  inspectOpenClawRegisteredAgentDatabases,
  registerOpenClawAgentDatabase,
  unregisterOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { shortenHomeInString } from "../utils.js";
import { resolveCleanupPlanForDryRun } from "./cleanup-plan.js";
import { pauseRemovalAt } from "./cleanup-removal.test-support.js";
import * as cleanupUtils from "./cleanup-utils.js";
import { MACOS_APP_INSTALL_OWNER_MARKER } from "./test-runtime-config-helpers.js";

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
const pendingCleanups = new Map<Promise<void>, () => void>();

async function stopLiveStateOwner(child: ChildProcess): Promise<void> {
  liveOwners.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) {
    if (child.exitCode !== 0 || child.signalCode !== null) {
      throw new Error("live cleanup child did not release and exit normally");
    }
    return;
  }
  child.send?.("close");
  const forceKill = setTimeout(() => child.kill("SIGKILL"), 5_000);
  try {
    await once(child, "exit");
  } finally {
    clearTimeout(forceKill);
  }
  if (child.exitCode !== 0 || child.signalCode !== null) {
    throw new Error("live cleanup child did not release and exit normally");
  }
}

afterEach(async () => {
  // A failed assertion can strand reset inside a filesystem spy. Drain it
  // before stopping the contender, restoring spies or deleting test state.
  for (const resume of pendingCleanups.values()) {
    resume();
  }
  const results = await Promise.allSettled(pendingCleanups.keys());
  pendingCleanups.clear();
  results.push(...(await Promise.allSettled([...liveOwners].map(stopLiveStateOwner))));
  liveOwners.clear();
  vi.restoreAllMocks();
  results.push(...(await Promise.allSettled([...testStates].map((state) => state.cleanup()))));
  testStates.clear();
  configState.isNixMode = false;
  vi.clearAllMocks();
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      "live cleanup test teardown failed",
    );
  }
});

async function startLiveStateOwner(
  state: OpenClawTestState,
  role: "owner" | "contender" = "owner",
): Promise<ChildProcess> {
  const lockModuleUrl = pathToFileURL(path.resolve("src/infra/gateway-lock.ts")).href;
  const script = `
    import path from "node:path";
    import { DatabaseSync } from "node:sqlite";
    const { acquireGatewayLock, isGatewayLifecycleContentionError } = await import(${JSON.stringify(lockModuleUrl)});
    const contender = process.argv.at(-1) === "contender";
    const acquire = () => acquireGatewayLock({
      allowInTests: true, env: process.env, port: 18789,
      ...(contender ? { timeoutMs: 250, pollIntervalMs: 25 } : {}),
    });
    let lock, database;
    if (!contender) {
      lock = await acquire();
      if (!lock) throw new Error("live owner did not acquire the Gateway lock");
      const databasePath = path.join(process.env.OPENCLAW_STATE_DIR, "state", "openclaw.sqlite");
      database = new DatabaseSync(databasePath);
      database.exec("PRAGMA journal_mode = WAL; CREATE TABLE live_owner (value TEXT); INSERT INTO live_owner VALUES ('held');");
    }
    process.send?.("ready");
    process.on("message", async (message) => {
      if (message === "acquire") {
        let acquired;
        try {
          acquired = await acquire();
        } catch (error) {
          if (!isGatewayLifecycleContentionError(error)) throw error;
          process.send?.({ acquired: false, name: error.name });
          return;
        }
        if (!acquired) throw new Error("contender did not get an ownership result");
        await acquired.release();
        process.send?.({ acquired: true });
        return;
      }
      if (message !== "close") return;
      database?.close();
      await lock?.release();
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
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      script,
      "openclaw",
      "gateway",
      ...(role === "contender" ? [role] : []),
    ],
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

async function makeSelectedWorkspace(env?: NodeJS.ProcessEnv) {
  const state = await makeState(env);
  const workspace = state.path("selected-workspace");
  await fs.mkdir(workspace);
  return { state, workspace };
}

function writeWorkspacePair(state: OpenClawTestState, main: string, other: string) {
  return state.writeConfig({
    agents: {
      ownership: "explicit",
      entries: { main: { workspace: main }, other: { workspace: other } },
    },
  });
}

function readCoreConfigSnapshot() {
  return readConfigFileSnapshot({ observe: false, pluginValidation: "core-only" });
}

function makeDefaultWorkspaceState() {
  return makeState({ OPENCLAW_WORKSPACE_DIR: undefined, OPENCLAW_PROFILE: undefined });
}

function isWindowsLinkPermissionError(error: unknown) {
  return (
    process.platform === "win32" &&
    (hasNodeErrorCode(error, "EPERM") || hasNodeErrorCode(error, "EACCES"))
  );
}

async function seedClosedSession(state: OpenClawTestState, sessionKey: string, sessionId: string) {
  const session = {
    agentId: "main",
    sessionKey,
    storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
  };
  const entry = { sessionId, updatedAt: Date.now() };
  await replaceSessionEntry(session, entry);
  await closeOpenClawAgentDatabaseByPathAsync(session.storePath, session.agentId);
  return { session, entry };
}

function quietRuntime(runtime = createNonExitingRuntime()) {
  vi.spyOn(runtime, "log").mockImplementation(() => {});
  vi.spyOn(runtime, "error").mockImplementation(() => {});
  return runtime;
}

async function uninstallWorkspaces(dryRun = false) {
  const runtime = quietRuntime();
  try {
    await uninstallCommand(runtime, { workspace: true, yes: true, nonInteractive: true, dryRun });
  } catch (cause) {
    throw new Error(vi.mocked(runtime.error).mock.calls.flat().join("\n"), { cause });
  }
}

async function expectAliasCanBeReseeded(alias: string) {
  await expect(
    readWorkspaceStateSnapshot(alias, { checkLegacySources: true }),
  ).resolves.toMatchObject({ setupExists: false });
  await expect(
    mergeWorkspaceSetupState(alias, { bootstrapSeededAt: "2026-01-02T00:00:00.000Z" }),
  ).resolves.toMatchObject({ bootstrapSeededAt: "2026-01-02T00:00:00.000Z" });
}

async function writeAliasLegacyMarkers(state: OpenClawTestState, alias: string) {
  const key = createHash("sha256").update(path.resolve(alias)).digest("hex");
  const sources = [
    path.join(state.stateDir, "workspace-attestations", `${key}.attested`),
    `${alias}.attested`,
  ];
  const candidates = sources.flatMap((source) => [source, `${source}.doctor-importing`]);
  for (const candidate of candidates) {
    await fs.mkdir(path.dirname(candidate), { recursive: true });
    await fs.writeFile(candidate, "openclaw-workspace-attestation:v1\n");
  }
  return candidates;
}

it.for(["missing", "legacy", "parse", "include", "valid-include"] as const)(
  "keeps read-only cleanup preview parity for %s configuration",
  async (kind) => {
    const state = await makeDefaultWorkspaceState();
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
    const state = await makeDefaultWorkspaceState();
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

it.each(["reset", "state-only uninstall", "full uninstall"] as const)(
  "keeps Windows terminal installations without changing POSIX cleanup (%s)",
  async (scope) => {
    const state = await makeState();
    const windows = process.platform === "win32";
    const directory = windows ? "terminal-cli" : "bin";
    const executable = windows ? "openclaw.cmd" : "openclaw";
    const pkg = windows ? "npm/node_modules/openclaw" : "npm/lib/node_modules/openclaw";
    await state.writeJson(`${pkg}/package.json`, { name: "openclaw" });
    const entry = await state.writeText(`${pkg}/dist/index.js`, "cli");
    const node = await state.writeText(`tools/Node^!/node${windows ? ".exe" : ""}`, "runtime");
    const launcher = await state.writeText(`${directory}/${executable}`, "");
    const script = windows
      ? "@echo off\r\n@rem OpenClaw managed terminal CLI\r\nsetlocal DisableDelayedExpansion\r\n" +
        `${[node, entry].map((arg) => quoteCmdScriptArg(arg, { delayedExpansion: false })).join(" ")} %*\r\n`
      : `#!/bin/sh\n# OpenClaw managed terminal CLI\nexec ${[node, entry].map(quoteCliArg).join(" ")} "$@"\n`;
    const content = windows
      ? encodeWindowsLauncherScript({ format: "cmd", content: script })
      : Buffer.from(script);
    await fs.writeFile(launcher, content);
    const other = await state.writeText(`${directory}/unrelated`, "remove");
    const otherRuntime = await state.writeText("tools/Node^!/unrelated", "remove");

    await runCleanup(scope !== "reset", quietRuntime(), scope === "full uninstall");

    if (!windows) {
      for (const file of [launcher, node]) {
        await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      }
    } else {
      expect(await fs.readFile(launcher)).toEqual(content);
      expect(await fs.readFile(node, "utf8")).toBe("runtime");
    }
    if (windows || (process.platform === "darwin" && scope !== "full uninstall")) {
      expect(await fs.readFile(entry, "utf8")).toBe("cli");
    } else {
      await expect(fs.stat(entry)).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const file of [state.configPath, other, otherRuntime]) {
      await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

function runFromRelease(prefix: string) {
  vi.spyOn(packageRoot, "resolveOpenClawPackageRoot").mockResolvedValue(
    path.join(prefix, "releases", "current", "openclaw"),
  );
}

async function writeHistoricalClaims(state: OpenClawTestState, workspace: string) {
  const key = createHash("sha256").update(workspace).digest("hex");
  const marker = path.join(state.home, ".clawdbot", "workspace-attestations", `${key}.attested`);
  const claims = [marker, `${marker}${WORKSPACE_DOCTOR_CLAIM_SUFFIX}`];
  await fs.mkdir(path.dirname(marker), { recursive: true });
  for (const claim of claims) {
    await fs.writeFile(claim, `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n`);
  }
  return claims;
}

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "keeps historical claims when the running release sweep cannot remove the project",
  async () => {
    const state = await makeState();
    const release = state.statePath("git-install");
    const workspace = path.join(release, "project");
    const note = await state.writeText("git-install/project/notes.txt", "selected");
    const claims = await writeHistoricalClaims(state, workspace);
    await state.writeConfig({ agents: { defaults: { workspace } } });
    runFromRelease(release);
    await fs.chmod(workspace, 0o555);
    try {
      await expect(
        uninstallCommand(quietRuntime(), {
          state: true,
          workspace: true,
          yes: true,
          nonInteractive: true,
        }),
      ).rejects.toMatchObject({ name: "ExitError", code: 1 });
      await fs.access(note);
      for (const claim of claims) {
        await fs.access(claim);
      }
    } finally {
      await fs.chmod(workspace, 0o755);
    }
  },
);

it.each(["inactive", "running", ...(process.platform === "win32" ? [] : ["aliased"])])(
  "removes a workspace inside the %s update installation without reporting a failure",
  async (installation) => {
    const state = await makeState();
    const release = state.statePath("git-install");
    const project = path.join(release, "project");
    const alias = state.path("release-alias");
    const workspace = installation === "aliased" ? path.join(alias, "project") : project;
    await state.writeText("git-install/project/notes.txt", "selected");
    const claims = await writeHistoricalClaims(state, project);
    if (installation === "aliased") {
      await fs.symlink(release, alias);
      claims.push(...(await writeHistoricalClaims(state, workspace)));
    }
    await state.writeConfig({ agents: { defaults: { workspace } } });
    if (installation !== "inactive") {
      runFromRelease(release);
    }
    const runtime = quietRuntime();
    await uninstallCommand(runtime, {
      state: true,
      workspace: true,
      yes: true,
      nonInteractive: true,
    });
    expect(runtime.error).not.toHaveBeenCalled();
    for (const removed of [workspace, ...claims]) {
      await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
    }
    await expect(fs.stat(release)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.skipIf(process.platform === "win32").each(["terminal", "intermediate", "external alias"])(
  "preserves the external target of the %s workspace link in the running update installation",
  async (kind) => {
    const { state, workspace: external } = await makeSelectedWorkspace();
    const release = state.statePath("git-install");
    const link = path.join(release, "link");
    const workspace =
      kind === "external alias"
        ? state.path("alias")
        : kind === "terminal"
          ? link
          : path.join(link, "project");
    const target = kind === "intermediate" ? path.join(external, "project") : external;
    const marker = `${LEGACY_WORKSPACE_ATTESTATION_HEADER}\n2026-07-15T11:00:00.000Z\n`;
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, "notes.txt"), "retained");
    await fs.writeFile(`${target}.attested`, marker);
    await fs.mkdir(release, { recursive: true });
    await fs.symlink(external, link);
    if (kind === "external alias") {
      await fs.symlink(link, workspace);
      await fs.writeFile(`${workspace}.attested`, marker);
    }
    await fs.writeFile(`${link}.attested`, marker);
    await state.writeConfig({ agents: { defaults: { workspace } } });
    runFromRelease(release);
    const runtime = quietRuntime();
    await uninstallCommand(runtime, {
      state: true,
      workspace: true,
      yes: true,
      nonInteractive: true,
    });
    expect(runtime.error).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(target, "notes.txt"), "utf8")).toBe("retained");
    expect(await fs.readFile(`${target}.attested`, "utf8")).toBe(marker);
    for (const removed of [release, workspace, `${workspace}.attested`]) {
      await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["project", "openclaw", "releases/serving/openclaw", "active"])(
  "handles workspace %s while retaining the running macOS service installation",
  async (name) => {
    mockSystemAccountHome();
    const state = await makeState();
    const prefix = state.statePath("git-install");
    const release = path.join(prefix, "releases", "serving", "openclaw");
    await fs.mkdir(release, { recursive: true });
    const active = path.join(prefix, "active");
    await fs.symlink(release, active);
    await fs.symlink(active, path.join(prefix, "openclaw"));
    const { writeLauncher } = await import("../update/launcher.js");
    const launcher = await writeLauncher(prefix);
    const workspace = path.join(prefix, name);
    if (name === "project") {
      await state.writeText("git-install/project/notes.txt", "selected");
    }
    await state.writeConfig({ agents: { defaults: { workspace } } });
    runFromRelease(prefix);
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(launchdExec, "execLaunchctl").mockResolvedValue({
      code: 113,
      stdout: "",
      stderr: "Could not find service",
      termination: "exit",
    });
    for (const dryRun of [true, false]) {
      const runtime = quietRuntime();
      const uninstall = uninstallCommand(runtime, {
        state: true,
        workspace: true,
        yes: true,
        nonInteractive: true,
        dryRun,
      });
      if (name === "project") {
        await uninstall;
        if (dryRun) {
          await fs.access(workspace);
        } else {
          await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
        }
      } else {
        await expect(uninstall).rejects.toMatchObject({ name: "ExitError", code: 1 });
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("retained update installation"),
        );
        await fs.access(state.configPath);
      }
    }
    await fs.access(launcher);
    expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(await fs.realpath(release));
  },
);

it.skipIf(process.platform === "win32")(
  "settles a workspace inspection error when the state sweep removes a loop",
  async () => {
    const state = await makeState();
    await state.writeText("git-install/installed", "release");
    await fs.symlink("loop", state.statePath("loop"));
    await state.writeConfig({
      agents: { defaults: { workspace: state.statePath("loop", "project") } },
    });
    runFromRelease(state.statePath("git-install"));
    const runtime = quietRuntime();
    await uninstallCommand(runtime, {
      state: true,
      workspace: true,
      yes: true,
      nonInteractive: true,
    });
    expect(runtime.error).not.toHaveBeenCalled();
    await expect(fs.lstat(state.statePath("loop"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(state.statePath("git-install"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "finishes an enclosing workspace after removing the update installation",
  async () => {
    const { workspace } = await makeSelectedWorkspace();
    const stateDir = path.join(workspace, "nested", ".openclaw");
    const configPath = path.join(stateDir, "openclaw.json");
    const release = path.join(stateDir, "git-install");
    await fs.mkdir(release, { recursive: true });
    runFromRelease(release);
    await fs.writeFile(configPath, JSON.stringify({ agents: { defaults: { workspace } } }));
    await fs.writeFile(path.join(workspace, "notes.txt"), "selected");
    await withEnvAsync(
      { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configPath },
      async () => {
        const options = { all: true, yes: true, nonInteractive: true };
        await uninstallCommand(quietRuntime(), { ...options, dryRun: true });
        await fs.access(release);
        await fs.access(configPath);
        await uninstallCommand(quietRuntime(), options);
      },
    );
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "continues after an inaccessible workspace during update installation cleanup",
  async () => {
    const { state, workspace } = await makeSelectedWorkspace();
    const parent = state.path("private");
    const inaccessible = path.join(parent, "first");
    await fs.mkdir(inaccessible, { recursive: true });
    await writeWorkspacePair(state, inaccessible, workspace);
    await state.writeText("git-install/installed", "release");
    runFromRelease(state.statePath("git-install"));
    const runtime = quietRuntime();
    await fs.chmod(parent, 0);
    try {
      await expect(runCleanup(true, runtime, true)).rejects.toMatchObject({
        name: "ExitError",
        code: 1,
      });
      await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringContaining(`Workspace cleanup incomplete: ${inaccessible}`),
      );
      await expect(fs.stat(state.statePath("git-install"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await fs.chmod(parent, 0o700);
    }
    await fs.access(inaccessible);
  },
);

it.each(["inactive", "running"])(
  "defers only the running CLI during external workspace cleanup (%s)",
  async (installation) => {
    const { state, workspace } = await makeSelectedWorkspace();
    await state.writeConfig({ agents: { defaults: { workspace } } });
    const modulePath = await state.writeText(
      "git-install/releases/current/openclaw/dist/workspace-filesystem.mjs",
      "export {};",
    );
    if (installation === "running") {
      runFromRelease(state.statePath("git-install"));
    }
    const legacy = await import("../agents/workspace-legacy-state.js");
    const cleanup = legacy.removeLegacyWorkspaceStateForReset;
    const worker = vi
      .spyOn(legacy, "removeLegacyWorkspaceStateForReset")
      .mockImplementation(async (...args) => {
        if (installation === "running") {
          await fs.access(modulePath);
        } else {
          await expect(fs.stat(modulePath)).rejects.toMatchObject({ code: "ENOENT" });
        }
        return cleanup(...args);
      });

    await uninstallCommand(quietRuntime(), {
      service: true,
      state: true,
      workspace: true,
      yes: true,
      nonInteractive: true,
    });

    expect(worker).toHaveBeenCalledOnce();
    for (const removed of [workspace, state.statePath("git-install")]) {
      await expect(fs.stat(removed)).rejects.toMatchObject({ code: "ENOENT" });
    }
  },
);

it.skipIf(process.platform === "win32").for(["reset", "uninstall"] as const)(
  "keeps the install-cli.sh launcher and private Node installation through full %s",
  async (command) => {
    const state = await makeState();
    const runtime = "tools/node-v24.24.0";
    const pkg = `${runtime}/lib/node_modules/openclaw`;
    const launcher = await state.writeText("bin/openclaw", "launcher");
    await state.writeText(`${runtime}/bin/node`, "node");
    await state.writeJson(`${pkg}/package.json`, { name: "openclaw" });
    const entry = await state.writeText(`${pkg}/dist/entry.js`, "cli");
    await fs.symlink(state.statePath(runtime), state.statePath("tools/node"));
    const other = await state.writeText("tools/other", "remove");

    if (command === "uninstall") {
      await uninstallCommand(quietRuntime(), {
        service: true,
        state: true,
        workspace: true,
        yes: true,
        nonInteractive: true,
      });
    } else {
      await runCleanup(false, quietRuntime());
    }

    expect(await fs.readFile(launcher, "utf8")).toBe("launcher");
    expect(await fs.readFile(state.statePath("tools/node/bin/node"), "utf8")).toBe("node");
    expect(await fs.readFile(entry, "utf8")).toBe("cli");
    await expect(fs.stat(other)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.runIf(process.platform === "linux")("removes state when bin is a symlink loop", async () => {
  const state = await makeState();
  const runtime = "tools/node-v24.24.0";
  await state.writeJson(`${runtime}/lib/node_modules/openclaw/package.json`, { name: "openclaw" });
  await fs.symlink(state.statePath(runtime), state.statePath("tools/node"));
  await fs.symlink("bin", state.statePath("bin"));

  await runCleanup(true, quietRuntime(), true);

  await expect(fs.lstat(state.stateDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform === "win32")(
  "keeps installed Gateway files during macOS state uninstall and the app CLI through full reset",
  async () => {
    mockSystemAccountHome();
    const label = "ai.openclaw.gateway";
    const state = await createOpenClawTestState({
      layout: "home",
      scenario: "minimal",
      env: { OPENCLAW_PROFILE: undefined, OPENCLAW_LAUNCHD_LABEL: undefined },
    });
    testStates.add(state);
    const plist = path.join(state.home, "Library", "LaunchAgents", `${label}.plist`);
    const dir = path.join(state.stateDir, "service-env");
    const env = path.join(dir, `${label}.env`);
    const wrapper = path.join(dir, `${label}-env-wrapper.sh`);
    await fs.mkdir(path.dirname(plist), { recursive: true });
    await fs.mkdir(dir);
    await fs.writeFile(plist, "installed");
    const custom = path.join(dir, "my-wrapper.sh");
    const programArguments = ["/bin/sh", wrapper, env, custom, "gateway"];
    vi.spyOn(launchdExec, "execLaunchctl").mockResolvedValue({
      code: 113,
      stdout: "",
      stderr: "Could not find service",
      termination: "exit",
    });
    const metadata = vi.spyOn(launchdPlist, "decodeLaunchdPlistMetadata");
    const definition = {
      Label: label,
      WorkingDirectory: state.stateDir,
      ProgramArguments: programArguments,
      EnvironmentVariables: {
        HOME: state.home,
        OPENCLAW_STATE_DIR: state.stateDir,
        OPENCLAW_CONFIG_PATH: state.configPath,
        OPENCLAW_SERVICE_MARKER: "openclaw",
        OPENCLAW_SERVICE_KIND: "gateway",
      },
    };
    metadata.mockResolvedValue(definition);
    const wrapperEnv = `export OPENCLAW_WRAPPER='${custom}'\n`;
    await fs.writeFile(env, `${LAUNCH_AGENT_ENV_FILE_HEADER}\n${wrapperEnv}`);
    await fs.writeFile(wrapper, buildLaunchAgentEnvironmentWrapper());
    await fs.writeFile(custom, '#!/bin/sh\nexec openclaw "$@"\n', { mode: 0o755 });
    await fs.writeFile(path.join(dir, "old.env"), "unused");
    const files = [plist, env, wrapper, custom];
    const before = await readFiles(files);
    using _ = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    await runCleanup(true, quietRuntime());
    expect(await readFiles(files)).toEqual(before);
    expect(await fs.readdir(dir)).toHaveLength(3);
    await expect(fs.stat(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });

    metadata.mockResolvedValueOnce({ ...definition, ProgramArguments: ["openclaw", "gateway"] });
    vi.spyOn(launchdRuntime, "readLoadedLaunchAgentState").mockResolvedValueOnce({
      installed: true,
      running: false,
      env: state.env,
      command: null,
      loadState: { status: "loaded" },
      launchAgent: {
        target: `gui/501/${label}`,
        sourcePath: plist,
        program: "/bin/sh",
        programArguments,
        environment: definition.EnvironmentVariables,
      },
    });
    await runCleanup(true, quietRuntime());
    expect(await readFiles(files)).toEqual(before);

    const actual =
      await vi.importActual<typeof import("../daemon/service.js")>("../daemon/service.js");
    vi.mocked(resolveGatewayService).mockReturnValueOnce(actual.resolveGatewayService());
    await uninstallCommand(createNonExitingRuntime(), {
      service: true,
      yes: true,
      nonInteractive: true,
    });
    await expect(fs.stat(plist)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readdir(dir)).toEqual(["my-wrapper.sh"]);

    const npmRoot = "npm/lib/node_modules/openclaw";
    await state.writeJson(`${npmRoot}/package.json`, { name: "openclaw" });
    const entry = await state.writeText(`${npmRoot}/dist/index.js`, "gateway");
    const executable = await state.writeText(`${npmRoot}/openclaw.mjs`, "cli");
    const link = state.statePath("npm", "bin", "openclaw");
    await fs.mkdir(path.dirname(link));
    await fs.symlink(executable, link);
    await runCleanup(true, quietRuntime());
    expect(await fs.readFile(link, "utf8")).toBe("cli");
    expect(await fs.readFile(entry, "utf8")).toBe("gateway");

    const cli = macosAppCliScripts(state.stateDir, "default");
    const command = await state.writeText("bin/openclaw", cli.script);
    await fs.chmod(command, 0o755);
    await fs.mkdir(state.statePath("runtime", "build"), { recursive: true });
    await fs.symlink("build", state.statePath("runtime", "current"));
    await fs.mkdir(cli.packageRoot, { recursive: true });
    const owner = path.join(cli.packageRoot, "openclaw-install-owner.json");
    await fs.writeFile(owner, MACOS_APP_INSTALL_OWNER_MARKER);
    await runCleanup(true, quietRuntime());
    expect(await fs.readFile(command, "utf8")).toBe(cli.script);
    expect(await fs.readFile(owner, "utf8")).toBe(MACOS_APP_INSTALL_OWNER_MARKER);

    await fs.mkdir(dir, { recursive: true });
    await Promise.all(files.map((file, index) => fs.writeFile(file, before[index]!)));
    await runCleanup(false, quietRuntime());
    expect(await fs.readFile(command, "utf8")).toBe(cli.script);
    expect(await fs.readFile(owner, "utf8")).toBe(MACOS_APP_INSTALL_OWNER_MARKER);
    await expect(fs.stat(env)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.unlink(plist);

    const { writeLauncher } = await import("../update/launcher.js");
    const prefix = state.statePath("git-install");
    const release = path.join(prefix, "releases", "current", "openclaw");
    await fs.mkdir(release, { recursive: true });
    await fs.symlink(release, path.join(prefix, "openclaw"));
    const launcher = await writeLauncher(prefix);
    await fs.unlink(command);
    await runCleanup(true, quietRuntime());
    expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(await fs.realpath(release));
    await fs.access(launcher);
  },
);

async function readFiles(paths: readonly string[]): Promise<Buffer[]> {
  return Promise.all(paths.map((filePath) => fs.readFile(filePath)));
}

function expectWorkspaceRemovalRefused(runtime: ReturnType<typeof quietRuntime>, dryRun: boolean) {
  return expect(
    uninstallCommand(runtime, { workspace: true, dryRun, yes: true, nonInteractive: true }),
  ).rejects.toMatchObject({ name: "ExitError", code: 1 });
}

async function expectWorkspaceRefusalPreserves(
  paths: readonly string[],
  expectedError = "retained OpenClaw state",
) {
  const before = await readFiles(paths);
  for (const dryRun of [true, false]) {
    const runtime = quietRuntime();
    await expectWorkspaceRemovalRefused(runtime, dryRun);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(expectedError));
    expect(await readFiles(paths)).toEqual(before);
  }
}

for (const kind of ["missing", "unreadable", "invalid-nested", "partial-chain"] as const) {
  it.skipIf(process.platform === "win32" && kind === "unreadable")(
    `refuses incomplete ${kind} includes only at workspace removal and recovers`,
    async (context) => {
      if (kind === "unreadable" && process.getuid?.() === 0) {
        context.skip("Root bypasses file read permissions.");
        return;
      }
      const state = await makeDefaultWorkspaceState();
      const workspace = state.statePath("workspace");
      await fs.mkdir(workspace, { recursive: true });
      const marker = path.join(workspace, "MEMORY.md");
      const credential = state.path("retained-provider.json");
      await fs.writeFile(marker, "workspace bytes");
      await fs.writeFile(credential, "{}");
      const include = path.join(path.dirname(state.configPath), "retained.json");
      const outer = path.join(path.dirname(state.configPath), "outer.json");
      const known = path.join(path.dirname(state.configPath), "known.json");
      const recoveredConfig = (file: string) => ({
        agents: { entries: { main: { workspace } } },
        secrets: { providers: { retained: { source: "file", path: file } } },
      });
      if (kind === "invalid-nested") {
        await fs.writeFile(outer, JSON.stringify({ $include: "retained.json" }));
        await fs.writeFile(include, "{ invalid");
      } else if (kind === "partial-chain") {
        await fs.writeFile(known, JSON.stringify({ secrets: recoveredConfig(credential).secrets }));
      } else if (kind === "unreadable") {
        await fs.writeFile(include, JSON.stringify(recoveredConfig(credential)), { mode: 0o600 });
        await fs.chmod(include, 0o000);
      }
      await state.writeConfig({
        $include:
          kind === "invalid-nested"
            ? "outer.json"
            : kind === "partial-chain"
              ? ["known.json", "retained.json"]
              : "retained.json",
      });
      const files = [state.configPath, marker, credential];
      const before = await readFiles(files);
      try {
        if (kind === "unreadable") {
          await expect(fs.readFile(include)).rejects.toMatchObject({ code: "EACCES" });
        }
        const snapshot = await readCoreConfigSnapshot();
        expect(snapshot.valid).toBe(false);
        expect(snapshot.authoredConfig).toBeUndefined();
        expect(
          snapshot.issues.some(
            (issue) =>
              issue.errorCode === "CONFIG_READ_FAILED" ||
              issue.errorCode === "CONFIG_SOURCE_INVALID",
          ),
        ).toBe(true);
        for (const dryRun of [true, false]) {
          const runtime = quietRuntime();
          await expectWorkspaceRemovalRefused(runtime, dryRun);
          expect(runtime.error).toHaveBeenCalledWith(
            expect.stringContaining(
              dryRun
                ? "Cannot verify retained configuration:"
                : "Cannot safely remove OpenClaw state",
            ),
          );
          expect(await readFiles(files)).toEqual(before);
        }
        await uninstallCommand(quietRuntime(), {
          state: true,
          dryRun: true,
          yes: true,
          nonInteractive: true,
        });
        expect(await readFiles(files)).toEqual(before);
      } finally {
        if (kind === "unreadable") {
          await fs.chmod(include, 0o600);
        }
      }

      await fs.writeFile(include, JSON.stringify(recoveredConfig(credential)));
      expect((await readCoreConfigSnapshot()).valid).toBe(true);
      await uninstallWorkspaces(true);
      await uninstallWorkspaces();
      await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(state.configPath)).toEqual(before[0]);
      expect(await fs.readFile(credential)).toEqual(before[2]);

      await fs.mkdir(workspace);
      await fs.writeFile(marker, "workspace bytes");
      const inside = path.join(workspace, "retained-provider.json");
      await fs.writeFile(inside, "{}");
      await fs.writeFile(include, JSON.stringify(recoveredConfig(inside)));
      await expectWorkspaceRefusalPreserves([state.configPath, include, inside, marker]);
    },
  );
}

for (const layout of ["configured", "database-link", "agent-layout", "cold-link"] as const) {
  it.skipIf(process.platform === "win32" && (layout === "database-link" || layout === "cold-link"))(
    `retains file-backed cold history for a ${layout} store during workspace removal`,
    async () => {
      const state = await makeState();
      const storePath =
        layout === "agent-layout"
          ? state.path("custom-agent", "agent", "openclaw-agent.sqlite")
          : state.path("external-history", "sessions.sqlite");
      await fs.mkdir(path.dirname(storePath), { recursive: true });
      const fixture = await createSessionColdStorageFixture(storePath);
      const original = loadTranscriptEventsSync(fixture.scope);
      const result = await runSessionColdStorageMaintenance({
        config: maintenanceConfig(storePath),
      });
      expect(result.archivedTranscripts).toBeGreaterThan(0);
      const archive = readSessionColdTranscript(fixture.database(), fixture.scope.sessionId);
      expect(archive).toMatchObject({ storage: "file" });
      if (!archive) {
        throw new Error("Expected the real cold archive producer to retain history");
      }
      const chunks = readSessionColdChunks(fixture.database(), archive);
      const archiveFiles = (chunks.length ? chunks : [archive]).map(({ archive_name }) =>
        resolveSessionColdArchivePath(storePath, archive_name),
      );
      expect(
        fixture
          .database()
          .prepare("SELECT archive_blob FROM session_transcript_cold_archives WHERE session_id = ?")
          .get(fixture.scope.sessionId),
      ).toEqual({ archive_blob: null });
      expect(
        fixture
          .database()
          .prepare(
            "SELECT archive_blob FROM session_transcript_cold_archive_chunks WHERE session_id = ? ORDER BY chunk_index",
          )
          .all(fixture.scope.sessionId),
      ).toEqual(chunks.map(() => ({ archive_blob: null })));
      const coldRows = fixture
        .database()
        .prepare(
          "SELECT seq, event_json, event_zstd, navigation_json FROM transcript_events WHERE session_id = ? ORDER BY seq",
        )
        .all(fixture.scope.sessionId);
      expect(coldRows).toHaveLength(original.length);
      const [header, ...messages] = coldRows;
      expect(original[0]).toMatchObject({ type: "session" });
      expect(header).toEqual({
        seq: 0,
        event_json: fixture.original.events.find(
          (row) => row.session_id === fixture.scope.sessionId && row.seq === 0,
        )?.event_json,
        event_zstd: null,
        navigation_json: null,
      });
      expect(JSON.parse(String(header?.event_json))).toEqual(original[0]);
      expect(messages).toHaveLength(original.length - 1);
      expect(
        messages.every(
          (row) =>
            row.navigation_json !== null && row.event_json === null && row.event_zstd === null,
        ),
      ).toBe(true);
      expect(() => loadTranscriptEventsSync(fixture.scope)).toThrow(/cold storage/);
      const archiveBytes = await readFiles(archiveFiles);
      const coldDirectory = resolveSessionColdArchiveDirectory(storePath);
      await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
      let workspace = coldDirectory;
      let configuredStore = storePath;
      if (layout === "database-link") {
        configuredStore = state.path("configured-history", "sessions.sqlite");
        await fs.mkdir(path.dirname(configuredStore));
        await fs.symlink(storePath, configuredStore);
      } else if (layout === "cold-link") {
        workspace = state.path("selected-cold-history");
        await fs.rename(coldDirectory, workspace);
        await fs.symlink(workspace, coldDirectory, "dir");
      }
      if (layout === "database-link" || layout === "agent-layout") {
        // Configured paths alone must reveal these cold directories.
        unregisterOpenClawAgentDatabase({ agentId: "main", path: storePath, env: state.env });
        expect(
          (await inspectOpenClawRegisteredAgentDatabases({ env: state.env })).some(
            (entry) => entry.path === storePath,
          ),
        ).toBe(false);
      }
      const config = {
        agents: {
          entries: {
            main: {
              workspace,
              ...(layout === "agent-layout" ? { agentDir: path.dirname(storePath) } : {}),
            },
          },
        },
        ...(layout === "agent-layout" ? {} : { session: { store: configuredStore } }),
      };
      await state.writeConfig(config);
      await expectWorkspaceRefusalPreserves([state.configPath, ...archiveFiles]);
      expect(readSessionColdTranscript(fixture.database(), fixture.scope.sessionId)).toEqual(
        archive,
      );
      expect(await readFiles(archiveFiles)).toEqual(archiveBytes);
      await restoreSessionColdTranscript(fixture.scope);
      expect(loadTranscriptEventsSync(fixture.scope)).toEqual(original);
      await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");

      const sibling = path.join(path.dirname(coldDirectory), "unrelated-workspace");
      await fs.mkdir(sibling);
      await fs.writeFile(path.join(sibling, "MEMORY.md"), "removable workspace");
      config.agents.entries.main.workspace = sibling;
      await state.writeConfig(config);
      if (layout === "agent-layout") {
        unregisterOpenClawAgentDatabase({ agentId: "main", path: storePath, env: state.env });
        expect(
          (await inspectOpenClawRegisteredAgentDatabases({ env: state.env })).some(
            (entry) => entry.path === storePath,
          ),
        ).toBe(false);
      }
      await uninstallWorkspaces(true);
      await uninstallWorkspaces();
      await expect(fs.lstat(sibling)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFiles(archiveFiles)).toEqual(archiveBytes);
      expect(loadTranscriptEventsSync(fixture.scope)).toEqual(original);
      await closeOpenClawAgentDatabaseByPathAsync(storePath, "main");
    },
  );
}

it.skipIf(process.platform === "win32").for([
  { owner: "client", suffix: "" },
  { owner: "services", suffix: "" },
  { owner: "client", suffix: "-wal" },
  { owner: "client", suffix: "-shm" },
  { owner: "client", suffix: "-journal" },
] as const)(
  "retains the $owner store or orphan $suffix during workspace removal",
  async ({ owner, suffix }) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const canonical =
      owner === "client"
        ? resolveClientCredentialStorePath(state.env)
        : resolveDaemonRuntimePinStorePath(state.env);
    await fs.mkdir(path.dirname(canonical), { recursive: true });
    const retained = path.join(workspace, `store${suffix}`);
    await fs.writeFile(retained, "retained owner bytes");
    await fs.symlink(retained, `${canonical}${suffix}`);
    await state.writeConfig({ agents: { entries: { main: { workspace } } } });
    await expectWorkspaceRefusalPreserves([state.configPath, retained]);
    expect((await fs.lstat(`${canonical}${suffix}`)).isSymbolicLink()).toBe(true);
  },
);

it
  .skipIf(process.platform === "win32")
  .for([
    ".env",
    "identity/device.json",
    "identity/node-device-auth.json.doctor-importing",
    "identity/share-device.json.native-importing",
  ] as const)("retains external %s bytes during workspace removal", async (relativePath) => {
  const { state, workspace } = await makeSelectedWorkspace();
  const retained = path.join(workspace, "retained-source");
  await fs.writeFile(
    retained,
    relativePath === ".env" ? "RETAINED_VALUE=synthetic\n" : "retained legacy bytes",
  );
  const canonical = path.join(state.stateDir, relativePath);
  await fs.mkdir(path.dirname(canonical), { recursive: true });
  await fs.symlink(retained, canonical);
  await state.writeConfig({ agents: { entries: { main: { workspace } } } });
  await expectWorkspaceRefusalPreserves([state.configPath, retained]);
  expect((await fs.lstat(canonical)).isSymbolicLink()).toBe(true);
});

it("retains authored skill revision files during workspace removal", async () => {
  const state = await makeState();
  const workspace = path.join(state.stateDir, "skill-library");
  const skill = path.join(workspace, "authored-skill", "revisions", "revision", "SKILL.md");
  await fs.mkdir(path.dirname(skill), { recursive: true });
  await fs.writeFile(skill, "authored skill instructions");
  await state.writeConfig({ agents: { entries: { main: { workspace } } } });
  await expectWorkspaceRefusalPreserves([state.configPath, skill]);
});

it.skipIf(process.platform === "win32").for([
  { mode: "json", link: false },
  { mode: "singleValue", link: true },
] as const)("retains an unused $mode file provider (link=$link)", async ({ mode, link }) => {
  const { state, workspace } = await makeSelectedWorkspace();
  const credential = path.join(workspace, "credential");
  await fs.writeFile(credential, "retained bytes that are not valid JSON");
  const providerPath = link ? state.path("credential-link") : credential;
  if (link) {
    await fs.symlink(credential, providerPath);
  }
  await state.writeConfig({
    agents: { entries: { main: { workspace } } },
    secrets: { providers: { retained: { source: "file", path: providerPath, mode } } },
  });
  await expectWorkspaceRefusalPreserves([state.configPath, credential]);
  if (link) {
    expect((await fs.lstat(providerPath)).isSymbolicLink()).toBe(true);
  }
});

it("does not invent file storage for environment and exec secret providers", async () => {
  const { state, workspace } = await makeSelectedWorkspace();
  const command = path.join(workspace, "unused-command");
  await fs.writeFile(command, "unused command must not execute");
  await state.writeConfig({
    agents: { entries: { main: { workspace } } },
    secrets: {
      providers: { environment: { source: "env" }, command: { source: "exec", command } },
    },
  });
  await uninstallWorkspaces();
  await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses relative file providers when Gateway and cleanup path bases differ", async () => {
  const state = await makeState();
  const gatewayBase = state.path("gateway-base");
  const cliBase = state.path("cli-base");
  const workspace = path.join(gatewayBase, "workspace");
  const relative = path.join("workspace", "private.json");
  const credential = path.join(workspace, "private.json");
  const other = path.join(cliBase, relative);
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(path.dirname(other), { recursive: true });
  await fs.writeFile(credential, "retained Gateway credential");
  await fs.writeFile(other, "different CLI file");
  expect(withUserPathBaseDirectory(gatewayBase, () => resolveUserPath(relative))).toBe(credential);
  expect(withUserPathBaseDirectory(cliBase, () => resolveUserPath(relative))).toBe(other);
  await state.writeConfig({
    agents: { entries: { main: { workspace } } },
    secrets: { providers: { retained: { source: "file", path: relative } } },
  });
  await withUserPathBaseDirectory(cliBase, () =>
    expectWorkspaceRefusalPreserves(
      [state.configPath, credential, other],
      "Set a literal fully qualified path",
    ),
  );
});

it.for(["json", "singleValue"] as const)(
  "removes a disjoint workspace with a literal %s file provider",
  async (mode) => {
    const state = await makeState();
    const workspace = state.path("removable-workspace");
    const home = state.path("provider-home");
    const credential = path.join(home, "retained-credential");
    await fs.mkdir(workspace);
    await fs.mkdir(home);
    await fs.writeFile(credential, "unused provider bytes");
    await withEnvAsync({ HOME: home, USERPROFILE: home, OPENCLAW_HOME: home }, async () => {
      await state.writeConfig({
        agents: { entries: { main: { workspace } } },
        secrets: {
          providers: {
            retained: {
              source: "file",
              path: credential,
              mode,
            },
          },
        },
      });
      const before = await readFiles([state.configPath, credential]);
      for (const dryRun of [true, false]) {
        await uninstallWorkspaces(dryRun);
        expect(await readFiles([state.configPath, credential])).toEqual(before);
      }
      await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

it("refuses a home-relative provider shared by different Gateway and CLI homes", async () => {
  const state = await makeState();
  const workspace = state.path("gateway-home");
  const cliHome = state.path("cli-home");
  await fs.mkdir(workspace);
  await fs.mkdir(cliHome);
  const credential = path.join(workspace, "private.json");
  const decoy = path.join(cliHome, "private.json");
  await fs.writeFile(credential, "retained Gateway bytes");
  await fs.writeFile(decoy, "different CLI bytes");
  await state.writeConfig({
    agents: { entries: { main: { workspace } } },
    secrets: { providers: { retained: { source: "file", path: "~/private.json" } } },
  });
  expect(
    await withEnvAsync(
      { HOME: workspace, USERPROFILE: workspace, OPENCLAW_HOME: workspace },
      async () => resolveUserPath("~/private.json"),
    ),
  ).toBe(credential);
  await withEnvAsync({ HOME: cliHome, USERPROFILE: cliHome, OPENCLAW_HOME: cliHome }, async () => {
    expect(resolveUserPath("~/private.json")).toBe(decoy);
    await expectWorkspaceRefusalPreserves(
      [state.configPath, credential, decoy],
      "Set a literal fully qualified path",
    );
  });
});

it.for(["outside", "inside"] as const)(
  "retries workspace removal after pinning the same Gateway file (%s)",
  async (layout) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const gatewayHome = layout === "inside" ? workspace : state.path("gateway-home");
    const cliHome = state.path("cli-home");
    await fs.mkdir(gatewayHome, { recursive: true });
    await fs.mkdir(cliHome);
    const credential = path.join(gatewayHome, "secrets.json");
    const decoy = path.join(cliHome, "secrets.json");
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(credential, '{"token":"synthetic Gateway value"}');
    await fs.writeFile(decoy, '{"token":"different CLI value"}');
    await fs.writeFile(marker, "selected workspace bytes");
    const identity = await fs.stat(credential, { bigint: true });
    expect(
      await withEnvAsync(
        { HOME: gatewayHome, USERPROFILE: gatewayHome, OPENCLAW_HOME: gatewayHome },
        async () => resolveUserPath("~/secrets.json"),
      ),
    ).toBe(credential);
    await fs.writeFile(
      state.configPath,
      JSON.stringify({
        agents: { entries: { main: { workspace } } },
        secrets: {
          providers: {
            retained: { source: "${CLEANUP_PIN_PROVIDER}", path: "~/secrets.json", mode: "json" },
          },
        },
      }),
    );
    await withEnvAsync(
      { HOME: cliHome, USERPROFILE: cliHome, OPENCLAW_HOME: cliHome, CLEANUP_PIN_PROVIDER: "file" },
      async () => {
        expect(resolveUserPath("~/secrets.json")).toBe(decoy);
        const original = await readCoreConfigSnapshot();
        expect(original.valid).toBe(true);
        expect(original.sourceConfig).toMatchObject({
          secrets: { providers: { retained: { source: "file" } } },
        });
        await expectWorkspaceRefusalPreserves(
          [state.configPath, credential, decoy, marker],
          "Use a literal provider source",
        );

        await state.writeConfig({
          agents: { entries: { main: { workspace } } },
          secrets: { providers: { retained: { source: "file", path: credential, mode: "json" } } },
        });
        const pinned = await readCoreConfigSnapshot();
        expect(pinned.valid).toBe(true);
        expect(pinned.authoredConfig).toMatchObject({
          secrets: { providers: { retained: { source: "file", path: credential } } },
        });
        const retained = [state.configPath, credential, decoy];
        const before = await readFiles(retained);
        if (layout === "inside") {
          await expectWorkspaceRefusalPreserves([...retained, marker]);
        } else {
          await uninstallWorkspaces(true);
          await expect(fs.readFile(marker, "utf8")).resolves.toBe("selected workspace bytes");
          await uninstallWorkspaces();
          await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
        }
        expect(await readFiles(retained)).toEqual(before);
        const after = await fs.stat(credential, { bigint: true });
        expect([after.dev, after.ino]).toEqual([identity.dev, identity.ino]);
      },
    );
  },
);

it.for([
  { field: "path", value: "resolved", include: false },
  { field: "path", value: "missing", include: true },
  { field: "path", value: "default", include: true },
  { field: "source", value: "file", include: true },
  { field: "source", value: "env", include: true },
] as const)(
  "refuses authored provider $field substitutions ($value, include=$include)",
  async ({ field, value, include }) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const prefix = state.path("provider-prefix");
    await fs.mkdir(prefix);
    const credential = path.join(workspace, "private.json");
    await fs.writeFile(credential, "retained credential bytes");
    const pathToken =
      value === "default"
        ? "${CLEANUP_PROVIDER_TAIL:-../selected-workspace/private.json}"
        : "${CLEANUP_PROVIDER_TAIL}";
    const provider =
      field === "source"
        ? {
            source: "${CLEANUP_PROVIDER_SOURCE}",
            ...(value === "file" ? { path: credential } : {}),
          }
        : { source: "file", path: path.join(prefix, pathToken) };
    const includePath = path.join(path.dirname(state.configPath), "providers.json");
    if (include) {
      await fs.writeFile(
        includePath,
        JSON.stringify({ secrets: { providers: { retained: provider } } }),
      );
    }
    await fs.writeFile(
      state.configPath,
      JSON.stringify({
        agents: { entries: { main: { workspace } } },
        ...(include
          ? { $include: "providers.json" }
          : { secrets: { providers: { retained: provider } } }),
      }),
    );
    await withEnvAsync(
      {
        CLEANUP_PROVIDER_TAIL: value === "resolved" ? path.relative(prefix, credential) : undefined,
        CLEANUP_PROVIDER_SOURCE: field === "source" ? value : undefined,
      },
      async () => {
        const snapshot = await readCoreConfigSnapshot();
        expect(snapshot.valid).toBe(true);
        expect(snapshot.authoredConfig).toMatchObject({
          secrets: { providers: { retained: provider } },
        });
        if (value === "missing") {
          expect(snapshot.warnings.some((issue) => issue.path.endsWith("retained.path"))).toBe(
            true,
          );
        }
        await expectWorkspaceRefusalPreserves(
          [state.configPath, credential, ...(include ? [includePath] : [])],
          field === "source"
            ? "Use a literal provider source"
            : "Set a literal fully qualified path",
        );
      },
    );
  },
);

it("preserves escaped literal provider paths from included authored configuration", async () => {
  const { state, workspace } = await makeSelectedWorkspace();
  const directory = state.path("literal-provider");
  await fs.mkdir(directory);
  const credential = path.join(directory, "${CLEANUP_LITERAL}");
  await fs.writeFile(credential, "literal filename credential");
  const includePath = path.join(path.dirname(state.configPath), "providers.json");
  await fs.writeFile(
    includePath,
    JSON.stringify({
      secrets: {
        providers: {
          retained: {
            source: "file",
            path: path.join(directory, "$${CLEANUP_LITERAL}"),
          },
        },
      },
    }),
  );
  await fs.writeFile(
    state.configPath,
    JSON.stringify({ $include: "providers.json", agents: { entries: { main: { workspace } } } }),
  );
  const snapshot = await readCoreConfigSnapshot();
  expect(snapshot.valid).toBe(true);
  expect(snapshot.sourceConfig).toMatchObject({
    secrets: { providers: { retained: { path: credential } } },
  });
  const retained = [state.configPath, includePath, credential];
  const before = await readFiles(retained);
  await uninstallWorkspaces(true);
  await uninstallWorkspaces();
  expect(await readFiles(retained)).toEqual(before);
  await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps workspace preview available for an unrelated unknown secrets sibling", async () => {
  const { state, workspace } = await makeSelectedWorkspace();
  const marker = path.join(workspace, "MEMORY.md");
  const credential = state.path("retained-credential");
  await fs.writeFile(marker, "retained preview bytes");
  await fs.writeFile(credential, "retained credential bytes");
  await fs.writeFile(
    state.configPath,
    JSON.stringify({
      agents: { entries: { main: { workspace } } },
      secrets: {
        providers: { retained: { source: "file", path: credential } },
        unknownSibling: true,
      },
    }),
  );
  const snapshot = await readCoreConfigSnapshot();
  expect(snapshot.valid).toBe(false);
  expect(snapshot.issues.some((issue) => issue.path === "secrets")).toBe(true);
  const retained = [state.configPath, marker, credential];
  const before = await readFiles(retained);
  const runtime = quietRuntime();
  await uninstallCommand(runtime, {
    workspace: true,
    dryRun: true,
    yes: true,
    nonInteractive: true,
  });
  expect(runtime.log).toHaveBeenCalledWith(
    expect.stringMatching(/\[dry-run\].*selected-workspace/),
  );
  expect(runtime.error).not.toHaveBeenCalledWith(
    expect.stringContaining("Cannot verify retained secret providers"),
  );
  expect(await readFiles(retained)).toEqual(before);
});

it.for([
  { label: "secrets", patch: { secrets: null } },
  { label: "providers", patch: { secrets: { providers: null } } },
  { label: "provider", patch: { secrets: { providers: { broken: null } } } },
  {
    label: "file path",
    patch: { secrets: { providers: { broken: { source: "file", path: 42 } } } },
  },
])(
  "reports snapshot validation for malformed $label during workspace preview",
  async ({ patch }) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "retained workspace bytes");
    await fs.writeFile(
      state.configPath,
      JSON.stringify({ agents: { entries: { main: { workspace } } }, ...patch }),
    );
    const snapshot = await readCoreConfigSnapshot();
    expect(snapshot.valid).toBe(false);
    expect(snapshot.issues.some((issue) => issue.path.startsWith("secrets"))).toBe(true);
    const before = await readFiles([state.configPath, marker]);
    const runtime = quietRuntime();
    await expectWorkspaceRemovalRefused(runtime, true);
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("Cannot verify retained secret providers:"),
    );
    expect(runtime.error).not.toHaveBeenCalledWith(
      expect.stringMatching(/TypeError|Cannot read properties/),
    );
    expect(await readFiles([state.configPath, marker])).toEqual(before);
  },
);

it.for([
  { field: "secrets", secrets: null },
  { field: "secrets.providers", secrets: { providers: [] } },
  { field: "secrets.providers.broken", secrets: { providers: { broken: null } } },
  { field: "secrets.providers.broken.source", secrets: { providers: { broken: {} } } },
  { field: "secrets.providers.broken.source", secrets: { providers: { broken: { source: 42 } } } },
  {
    field: "secrets.providers.broken.source",
    secrets: { providers: { broken: { source: "unknown" } } },
  },
  {
    field: "secrets.providers.broken.path",
    secrets: { providers: { broken: { source: "file" } } },
  },
  {
    field: "secrets.providers.broken.path",
    secrets: { providers: { broken: { source: "file", path: 42 } } },
  },
])(
  "reports authored $field when legacy roster validation stops early",
  async ({ field, secrets }) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "preserved preview bytes");
    await fs.writeFile(
      state.configPath,
      JSON.stringify({ agents: { entries: { main: { workspace, default: true } } }, secrets }),
    );
    const snapshot = await readCoreConfigSnapshot();
    expect(snapshot.valid).toBe(false);
    expect(snapshot.issues.some((issue) => issue.path === "agents.entries")).toBe(true);
    expect(snapshot.issues.some((issue) => issue.path.startsWith("secrets"))).toBe(false);
    const before = await readFiles([state.configPath, marker]);
    const runtime = quietRuntime();
    await expectWorkspaceRemovalRefused(runtime, true);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(`field ${field}: expected`));
    expect(runtime.error).not.toHaveBeenCalledWith(
      expect.stringMatching(/TypeError|indexOf|Cannot read properties/),
    );
    expect(await readFiles([state.configPath, marker])).toEqual(before);
  },
);

it.for(
  [
    { field: "acp.defaultAgent", acp: { defaultAgent: 42 } },
    { field: "acp.allowedAgents[0]", acp: { allowedAgents: [42] } },
    {
      field: "agents.entries.main.runtime.acp.agent",
      runtime: { type: "acp", acp: { agent: 42 } },
    },
  ].flatMap((selection) =>
    [undefined, "sessions/{agentId}/history.json"].map((store) => ({
      field: selection.field,
      selection,
      store,
    })),
  ),
)(
  "reports malformed $field before resolving session storage $store",
  async ({ field, store, selection }) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "preserved preview bytes");
    await fs.writeFile(
      state.configPath,
      JSON.stringify({
        agents: {
          entries: {
            main: {
              workspace,
              default: true,
              ...("runtime" in selection ? { runtime: selection.runtime } : {}),
            },
          },
        },
        ...("acp" in selection ? { acp: selection.acp } : {}),
        ...(store ? { session: { store } } : {}),
      }),
    );
    const snapshot = await readCoreConfigSnapshot();
    expect(snapshot.valid).toBe(false);
    expect(snapshot.issues.some((issue) => issue.path === "agents.entries")).toBe(true);
    const before = await readFiles([state.configPath, marker]);
    const runtime = quietRuntime();
    await expectWorkspaceRemovalRefused(runtime, true);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining(`field ${field}: expected`));
    expect(runtime.error).not.toHaveBeenCalledWith(
      expect.stringMatching(/TypeError|trim|Cannot read properties/),
    );
    expect(await readFiles([state.configPath, marker])).toEqual(before);
  },
);

it("removes a disjoint workspace when plugin discovery contains only blank paths", async () => {
  const { state, workspace } = await makeSelectedWorkspace();
  const marker = path.join(workspace, "MEMORY.md");
  await fs.writeFile(marker, "workspace bytes");
  await fs.writeFile(
    state.configPath,
    JSON.stringify({
      agents: { entries: { main: { workspace } } },
      plugins: { load: { paths: ["", " ", "\t"] } },
    }),
  );
  const snapshot = await readCoreConfigSnapshot();
  expect(snapshot.valid).toBe(true);
  expect(snapshot.authoredConfig?.plugins?.load?.paths).toEqual(["", " ", "\t"]);
  const config = await fs.readFile(state.configPath);
  await uninstallWorkspaces(true);
  expect(await fs.readFile(marker, "utf8")).toBe("workspace bytes");
  await uninstallWorkspaces();
  await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await fs.readFile(state.configPath)).toEqual(config);
});

it.for(["file", "env"] as const)(
  "keeps inspectable %s provider preview with an unrelated legacy roster error",
  async (source) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const credential = state.path("retained-credential");
    await fs.writeFile(credential, "retained credential bytes");
    await fs.writeFile(
      state.configPath,
      JSON.stringify({
        agents: { entries: { main: { workspace, default: true } } },
        secrets: {
          providers: { retained: source === "file" ? { source, path: credential } : { source } },
        },
      }),
    );
    const snapshot = await readCoreConfigSnapshot();
    expect(snapshot.valid).toBe(false);
    expect(snapshot.issues.some((issue) => issue.path === "agents.entries")).toBe(true);
    const before = await readFiles([state.configPath, credential]);
    const runtime = quietRuntime();
    await uninstallCommand(runtime, {
      workspace: true,
      dryRun: true,
      yes: true,
      nonInteractive: true,
    });
    expect(runtime.log).toHaveBeenCalledWith(
      expect.stringMatching(/\[dry-run\].*selected-workspace/),
    );
    expect(await readFiles([state.configPath, credential])).toEqual(before);
  },
);

it.for(["unrelated issue", "state-only"] as const)(
  "does not broaden retained-provider validation to %s preview",
  async (scope) => {
    const { state, workspace } = await makeSelectedWorkspace();
    await fs.writeFile(
      state.configPath,
      JSON.stringify({
        agents: { entries: { main: { workspace } } },
        ...(scope === "state-only"
          ? { secrets: { providers: { broken: null } } }
          : { gateway: { port: "invalid" } }),
      }),
    );
    const before = await fs.readFile(state.configPath);
    await uninstallCommand(quietRuntime(), {
      ...(scope === "state-only" ? { state: true } : { workspace: true }),
      dryRun: true,
      yes: true,
      nonInteractive: true,
    });
    expect(await fs.readFile(state.configPath)).toEqual(before);
    expect((await fs.lstat(workspace)).isDirectory()).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "refuses removal when an unlistable session family hides a retained link target",
  async (context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory read permissions.");
      return;
    }
    const state = await makeState();
    const directory = state.path("session-family");
    const workspace = state.path("selected-workspace");
    await fs.mkdir(directory);
    await fs.mkdir(workspace, { recursive: true });
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "selected workspace notes");
    const session = {
      agentId: "main",
      sessionKey: "agent:main:unlistable-family",
      storePath: path.join(directory, "history.sqlite"),
    };
    const entry = { sessionId: "unlistable-family-session", updatedAt: Date.now() };
    await replaceSessionEntry(session, entry);
    await closeOpenClawAgentDatabaseByPathAsync(session.storePath, session.agentId);
    const orphan = path.join(directory, "history.main.3.sqlite-wal");
    const target = path.join(workspace, "retained-wal");
    await fs.writeFile(target, "retained orphan sidecar");
    await fs.symlink(target, orphan);
    await state.writeConfig({
      agents: { entries: { main: { workspace } } },
      session: { store: path.join(directory, "history.json") },
    });
    const retained = [state.configPath, session.storePath, orphan, target, marker];
    const before = await readFiles(retained);
    const mode = (await fs.stat(directory)).mode & 0o777;
    await fs.chmod(directory, 0o111);
    try {
      await expect(fs.readdir(directory)).rejects.toMatchObject({ code: "EACCES" });
      for (const dryRun of [true, false]) {
        const runtime = quietRuntime();
        await expectWorkspaceRemovalRefused(runtime, dryRun);
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("Restore read access to its directory, then retry"),
        );
        expect(await readFiles(retained)).toEqual(before);
        expect((await fs.lstat(orphan)).isSymbolicLink()).toBe(true);
        expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
      }
    } finally {
      await fs.chmod(directory, mode);
    }
    expect(loadSessionEntry(session)).toMatchObject(entry);
    await closeOpenClawAgentDatabaseByPathAsync(session.storePath, session.agentId);
  },
);

it.for([
  { owner: "agent", inside: true },
  { owner: "agent", inside: false },
  { owner: "session", inside: true },
  { owner: "session", inside: false },
] as const)(
  "pins the same $owner storage across reader environments (inside=$inside)",
  async ({ owner, inside }) => {
    const state = await makeState();
    const workspace = state.path("selected-workspace");
    const gatewayRoot = inside ? path.join(workspace, "retained") : state.path("gateway-store");
    const cliRoot = state.path("cli-store");
    await fs.mkdir(gatewayRoot, { recursive: true });
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(cliRoot);
    const retained = path.join(gatewayRoot, "history.retired.7.sqlite-wal");
    const decoy = path.join(cliRoot, "history.retired.7.sqlite-wal");
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(retained, "Gateway orphan bytes");
    await fs.writeFile(decoy, "CLI decoy bytes");
    await fs.writeFile(marker, "workspace notes");
    const config = (root: string) => ({
      agents: {
        entries: { main: { workspace, ...(owner === "agent" ? { agentDir: root } : {}) } },
      },
      ...(owner === "session" ? { session: { store: `${root}/history.json` } } : {}),
    });
    const initial = config("${CLEANUP_STORAGE_ROOT}");
    if (owner === "session") {
      const includePath = path.join(path.dirname(state.configPath), "retained-storage.json");
      await fs.writeFile(includePath, JSON.stringify({ session: initial.session }));
      await fs.writeFile(
        state.configPath,
        JSON.stringify({ agents: initial.agents, $include: "retained-storage.json" }),
      );
    } else {
      await fs.writeFile(state.configPath, JSON.stringify(initial));
    }
    await withEnvAsync({ CLEANUP_STORAGE_ROOT: gatewayRoot }, async () => {
      const snapshot = await readCoreConfigSnapshot();
      expect(snapshot.valid).toBe(true);
      expect(
        owner === "agent"
          ? snapshot.sourceConfig.agents?.entries?.main?.agentDir
          : snapshot.sourceConfig.session?.store,
      ).toBe(owner === "agent" ? gatewayRoot : `${gatewayRoot}/history.json`);
    });
    for (const selectedRoot of [cliRoot, undefined]) {
      await withEnvAsync({ CLEANUP_STORAGE_ROOT: selectedRoot }, async () => {
        await expectWorkspaceRefusalPreserves(
          [state.configPath, retained, decoy, marker],
          owner === "agent" ? "agents.entries.main.agentDir" : "session.store",
        );
      });
    }
    await withEnvAsync({ CLEANUP_STORAGE_ROOT: cliRoot }, async () => {
      await state.writeConfig(config(gatewayRoot));
      const before = await readFiles([state.configPath, retained, decoy]);
      if (inside) {
        await expectWorkspaceRefusalPreserves([state.configPath, retained, decoy, marker]);
      } else {
        await uninstallWorkspaces(true);
        expect(await fs.readFile(marker, "utf8")).toBe("workspace notes");
        await uninstallWorkspaces();
        await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await readFiles([state.configPath, retained, decoy])).toEqual(before);
    });
  },
);

it("refuses a home-relative agent directory from a different cleanup home", async () => {
  const state = await makeState();
  const workspace = state.path("selected-workspace");
  const cliHome = state.path("cli-home");
  const agentDir = path.join(workspace, "agent");
  const retained = path.join(agentDir, "identity.json");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(cliHome);
  await fs.writeFile(retained, "retained agent identity");
  await fs.writeFile(
    state.configPath,
    JSON.stringify({ agents: { entries: { main: { workspace, agentDir: "~/agent" } } } }),
  );
  await withEnvAsync(
    { HOME: workspace, USERPROFILE: workspace, OPENCLAW_HOME: workspace },
    async () => {
      expect(resolveUserPath("~/agent")).toBe(agentDir);
    },
  );
  await withEnvAsync({ HOME: cliHome, USERPROFILE: cliHome, OPENCLAW_HOME: cliHome }, async () => {
    expect(resolveUserPath("~/agent")).not.toBe(agentDir);
    await expectWorkspaceRefusalPreserves(
      [state.configPath, retained],
      "agents.entries.main.agentDir",
    );
  });
});

it.skipIf(process.platform === "win32")(
  "retains an orphan from a fixed family whose owner is not configured",
  async () => {
    const { state, workspace } = await makeSelectedWorkspace();
    const directory = state.path("shared-session-family");
    await fs.mkdir(directory);
    const retained = path.join(workspace, "retained-sidecar");
    const orphan = path.join(directory, "history.retired.7.sqlite-wal");
    await fs.writeFile(retained, "orphan retained by another owner");
    await fs.symlink(retained, orphan);
    await state.writeConfig({
      agents: { entries: { main: { workspace } } },
      session: { store: path.join(directory, "history.json") },
    });
    await expectWorkspaceRefusalPreserves([state.configPath, retained, orphan]);
  },
);

it("retains the layout-defined gateway.env even when cleanup HOME differs", async () => {
  const state = await makeState();
  const gatewayHome = state.path("gateway-home");
  const stateDir = path.join(gatewayHome, ".openclaw");
  const workspace = path.join(gatewayHome, ".config");
  const gatewayEnv = path.join(workspace, "openclaw", "gateway.env");
  const cliHome = state.path("cli-home");
  await fs.mkdir(path.dirname(gatewayEnv), { recursive: true });
  await fs.mkdir(stateDir);
  await fs.mkdir(cliHome);
  await fs.writeFile(gatewayEnv, "SYNTHETIC_RETAINED=one\n");
  await state.writeConfig({ agents: { entries: { main: { workspace } } } });
  await withEnvAsync(
    { HOME: cliHome, USERPROFILE: cliHome, OPENCLAW_HOME: cliHome, OPENCLAW_STATE_DIR: stateDir },
    async () => {
      await expectWorkspaceRefusalPreserves([state.configPath, gatewayEnv]);
    },
  );
});

it.runIf(process.platform === "win32")(
  "refuses a session template that becomes drive-relative",
  async () => {
    const { state, workspace } = await makeSelectedWorkspace();
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "workspace bytes");
    await state.writeConfig({
      agents: { entries: { c: { workspace } } },
      session: { store: "{agentId}:history.json" },
    });
    await expectWorkspaceRefusalPreserves([state.configPath, marker], "session.store");
  },
);

it("requires a pinned workspace path even when the current shell uses the same home", async () => {
  const state = await makeState();
  const home = state.path("shared-home");
  const workspace = path.join(home, "project");
  await fs.mkdir(workspace, { recursive: true });
  const marker = path.join(workspace, "MEMORY.md");
  await fs.writeFile(marker, "workspace bytes");
  await fs.writeFile(
    state.configPath,
    JSON.stringify({ agents: { entries: { main: { workspace: "~/project" } } } }),
  );
  await withEnvAsync({ HOME: home, USERPROFILE: home, OPENCLAW_HOME: home }, async () => {
    expect(resolveUserPath("~/project")).toBe(workspace);
    await expectWorkspaceRefusalPreserves(
      [state.configPath, marker],
      "agents.entries.main.workspace",
    );
    await state.writeConfig({ agents: { entries: { main: { workspace } } } });
    await uninstallWorkspaces(true);
    expect(await fs.readFile(marker, "utf8")).toBe("workspace bytes");
    await uninstallWorkspaces();
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("conservatively retains a potential legacy env file beside a custom .openclaw state", async () => {
  const state = await makeState();
  const layout = state.path("custom-layout");
  const stateDir = path.join(layout, ".openclaw");
  const workspace = path.join(layout, ".config");
  const potentialEnv = path.join(workspace, "openclaw", "gateway.env");
  const currentHome = state.path("unrelated-home");
  await fs.mkdir(path.dirname(potentialEnv), { recursive: true });
  await fs.mkdir(stateDir);
  await fs.mkdir(currentHome);
  await fs.writeFile(potentialEnv, "POTENTIAL_LEGACY_ENV=one\n");
  expect(resolveGatewayDotEnvPath(path.join(stateDir, ".env"), currentHome)).toBeUndefined();
  await state.writeConfig({ agents: { entries: { main: { workspace } } } });
  await withEnvAsync(
    {
      HOME: currentHome,
      USERPROFILE: currentHome,
      OPENCLAW_HOME: currentHome,
      OPENCLAW_STATE_DIR: stateDir,
    },
    async () => {
      await expectWorkspaceRefusalPreserves([state.configPath, potentialEnv]);
    },
  );
});

it("does not mask a session-family I/O error as a permission failure", async () => {
  const { state, workspace } = await makeSelectedWorkspace();
  const marker = path.join(workspace, "MEMORY.md");
  await fs.writeFile(marker, "selected workspace notes");
  await state.writeConfig({ agents: { entries: { main: { workspace } } } });
  const error = Object.assign(new Error("synthetic session directory I/O failure"), {
    code: "EIO",
  });
  vi.spyOn(
    sessionTargetPaths,
    "listSqliteTargetCandidatePathsForSessionStorePath",
  ).mockImplementation(() => {
    throw error;
  });
  await expectWorkspaceRefusalPreserves([state.configPath, marker], error.message);
});

async function configureRetainedPlugin(state: OpenClawTestState, workspace: string) {
  const plugin = await writeRetainedResourcePlugin(state, {
    scope: "state",
    relativePath: "retention-owner/data",
  });
  await state.writeConfig({
    agents: { entries: { main: { workspace } } },
    plugins: { enabled: false, load: { paths: [plugin] } },
  });
  return plugin;
}

async function linkRetainedPluginData(state: OpenClawTestState, retained: string) {
  const resource = state.statePath("retention-owner", "data");
  await fs.mkdir(path.dirname(resource));
  await fs.symlink(retained, resource);
  const plugin = await writeRetainedResourcePlugin(state, {
    scope: "state",
    relativePath: "retention-owner/data",
  });
  return { plugin, resource };
}

async function writeRetainedResourcePlugin(
  state: OpenClawTestState,
  resource: {
    scope: "state" | "agent";
    relativePath: string;
    disposition?: "include" | "regenerable";
  },
) {
  const plugin = state.path("resource-plugin");
  await fs.mkdir(plugin);
  await fs.writeFile(
    path.join(plugin, "openclaw.plugin.json"),
    JSON.stringify({
      id: "retention-owner",
      configSchema: { type: "object", additionalProperties: false },
      backupResources: [{ disposition: "include", ...resource }],
    }),
  );
  await fs.writeFile(
    path.join(plugin, "index.ts"),
    'throw new Error("resource runtime must not execute")',
  );
  return plugin;
}

it.skipIf(process.platform === "win32").for([
  { location: "configured", scope: "state" },
  { location: "file", scope: "agent" },
  { location: "missing-file", scope: "state" },
  { location: "workspace", scope: "agent" },
  { location: "shared", scope: "state" },
  { location: "tracked", scope: "agent" },
  { location: "bundled", scope: "state" },
  { location: "global", scope: "state" },
] as const)(
  "retains $scope declarations from a $location plugin without its runtime",
  async ({ location, scope }) => {
    const { state, workspace } = await makeSelectedWorkspace({
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    });
    const shared = state.path("shared-workspace");
    await fs.mkdir(shared);
    const retained = path.join(workspace, "retained-data");
    const notes = path.join(workspace, "MEMORY.md");
    await fs.writeFile(retained, "retained declaration bytes");
    await fs.writeFile(notes, "selected workspace bytes");
    const anchor = scope === "state" ? state.stateDir : state.agentDir();
    const resource = path.join(anchor, "retention-owner", "data");
    await fs.mkdir(path.dirname(resource), { recursive: true });
    await fs.symlink(retained, resource);
    let plugin = await writeRetainedResourcePlugin(state, {
      scope,
      relativePath: "retention-owner/data",
    });
    const bundle = state.path("bundled-plugins");
    const destination =
      location === "workspace" || location === "shared"
        ? path.join(
            location === "workspace" ? workspace : shared,
            ".openclaw",
            "extensions",
            "retention-owner",
          )
        : location === "bundled"
          ? path.join(bundle, "retention-owner")
          : location === "global"
            ? state.statePath("extensions", "retention-owner")
            : undefined;
    if (destination) {
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.rename(plugin, destination);
      plugin = destination;
    }
    const envOverrides =
      location === "bundled"
        ? { OPENCLAW_BUNDLED_PLUGINS_DIR: bundle, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0" }
        : { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" };
    const loadPath =
      location === "file" || location === "missing-file"
        ? path.join(plugin, "entry.ts")
        : location === "configured"
          ? plugin
          : undefined;
    const config = {
      agents: {
        ownership: "explicit" as const,
        defaults: { workspace: shared },
        entries: { main: { workspace }, support: {} },
      },
      plugins: { enabled: false, ...(loadPath ? { load: { paths: [loadPath] } } : {}) },
    };
    await state.writeConfig(config);
    await withEnvAsync(envOverrides, async () => {
      const env = { ...state.env, ...envOverrides };
      if (location === "tracked") {
        const index = withPluginCache(createPluginCache(), () =>
          loadInstalledPluginIndex({
            config,
            env,
            stateDir: state.stateDir,
            workspaceDir: workspace,
            installRecords: { "retention-owner": { source: "archive", installPath: plugin } },
          }),
        );
        await writePersistedInstalledPluginIndex(index, { env, stateDir: state.stateDir });
      }
      await fs.unlink(path.join(plugin, "index.ts"));
      if (location === "file") {
        await fs.writeFile(loadPath!, "throw new Error('configured entry must not execute')");
      } else if (location === "configured") {
        await fs.writeFile(path.join(plugin, "entry.ts"), "throw new Error('must not execute')");
        await fs.writeFile(
          path.join(plugin, "package.json"),
          JSON.stringify({
            openclaw: { extensions: ["./entry.ts"], runtimeExtensions: ["./missing.js"] },
          }),
        );
      }
      const options = { config, env, stateDir: state.stateDir, workspaceDir: workspace };
      const metadata = withPluginCache(createPluginCache(), () =>
        resolvePluginMetadataSnapshot({ ...options, allowCurrent: false, preferPersisted: false }),
      );
      if (location !== "file") {
        expect(metadata.plugins.some((item) => item.id === "retention-owner")).toBe(false);
      }
      expect(
        resolveRetainedPluginResources({ ...options, workspaceDirs: [workspace, shared] })
          .resources,
      ).toContainEqual({
        pluginId: "retention-owner",
        scope,
        relativePath: "retention-owner/data",
        disposition: "include",
      });
      const files = [state.configPath, notes, retained, path.join(plugin, "openclaw.plugin.json")];
      await expectWorkspaceRefusalPreserves(files);
      expect(await fs.readlink(resource)).toBe(retained);
      // A declaration retains only its resource, not every sibling workspace.
      await fs.unlink(resource);
      await fs.writeFile(resource, "retained declaration bytes");
      const before = await readFiles([state.configPath, resource]);
      await uninstallWorkspaces(true);
      expect(await fs.readFile(notes, "utf8")).toBe("selected workspace bytes");
      await uninstallWorkspaces();
      await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFiles([state.configPath, resource])).toEqual(before);
    });
  },
);

it.skipIf(process.platform === "win32").for(["workspace", "tracked"] as const)(
  "uses fresh retained discovery with a persisted index and %s plugin",
  async (kind) => {
    const { state, workspace } = await makeSelectedWorkspace({
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_DEV_SOURCE_ROOT: undefined,
    });
    const retained = path.join(workspace, "plugin-data");
    await fs.writeFile(retained, "retained plugin bytes");
    const resource = state.statePath("retention-owner", "data");
    await fs.mkdir(path.dirname(resource));
    await fs.symlink(retained, resource);
    const config = { agents: { entries: { main: { workspace } } }, plugins: { enabled: false } };
    await state.writeConfig(config);
    const plugin =
      kind === "tracked"
        ? await writeRetainedResourcePlugin(state, {
            scope: "state",
            relativePath: "retention-owner/data",
          })
        : undefined;
    const installRecords: Record<string, PluginInstallRecord> = plugin
      ? { "retention-owner": { source: "archive", installPath: plugin } }
      : {};
    const options = { config, env: state.env, stateDir: state.stateDir, workspaceDir: workspace };
    const index = withPluginCache(createPluginCache(), () =>
      loadInstalledPluginIndex({ ...options, installRecords }),
    );
    await writePersistedInstalledPluginIndex(index, { env: state.env, stateDir: state.stateDir });
    const persisted = await readCurrentInstalledPluginIndex({
      env: state.env,
      stateDir: state.stateDir,
      artifactPreservingReadOnly: true,
    });
    expect(persisted).not.toBeNull();
    const database = resolveOpenClawStateSqlitePath(state.env);
    await withPluginCache(createPluginCache(), async () => {
      const warm = resolvePluginMetadataSnapshot(options);
      expect(warm.registrySource).toBe("persisted");
      if (kind === "workspace") {
        expect(warm.plugins.some((item) => item.id === "retention-owner")).toBe(false);
        const added = await writeRetainedResourcePlugin(state, {
          scope: "state",
          relativePath: "retention-owner/data",
        });
        const destination = path.join(workspace, ".openclaw", "extensions", "retention-owner");
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.rename(added, destination);
      }
      await closeOpenClawStateDatabaseByPathAsync(database);
      const before = await readFiles([database, state.configPath, retained]);
      const inventory = resolveRetainedPluginResources({ ...options, workspaceDirs: [workspace] });
      expect(inventory.resources).toContainEqual(
        expect.objectContaining({
          pluginId: "retention-owner",
          relativePath: "retention-owner/data",
        }),
      );
      expect(await readFiles([database, state.configPath, retained])).toEqual(before);
      await expectWorkspaceRefusalPreserves([state.configPath, retained]);
      expect(await fs.readlink(resource)).toBe(retained);
      expect(
        await readCurrentInstalledPluginIndex({
          env: state.env,
          stateDir: state.stateDir,
          artifactPreservingReadOnly: true,
        }),
      ).toEqual(persisted);
    });
  },
);

it.skipIf(process.platform === "win32").for(["implicit", "runtime"] as const)(
  "refuses incomplete %s plugin inspection while ordinary fallback works and recovers",
  async (kind, context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory access permissions.");
      return;
    }
    const { state, workspace } = await makeSelectedWorkspace(
      kind === "runtime" ? { OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1" } : undefined,
    );
    const retained = path.join(workspace, "plugin-data");
    await fs.writeFile(retained, "retained implicit plugin bytes");
    const { plugin, resource } = await linkRetainedPluginData(state, retained);
    const bundle = state.path("bundled-plugins");
    const installed =
      kind === "runtime"
        ? path.join(bundle, "retention-owner")
        : state.statePath("extensions", "retention-owner");
    await fs.mkdir(path.dirname(installed), { recursive: true });
    await fs.rename(plugin, installed);
    const privateDir = path.join(installed, "private");
    await fs.mkdir(privateDir);
    const target = path.join(privateDir, "entry.ts");
    await fs.writeFile(target, "throw new Error('must not execute')");
    await fs.unlink(path.join(installed, "index.ts"));
    await fs.symlink(target, path.join(installed, "index.ts"));
    await fs.writeFile(
      path.join(installed, "index.js"),
      "throw new Error('fallback must not execute')",
    );
    if (kind === "runtime") {
      await fs.writeFile(path.join(installed, "entry.ts"), "throw new Error('must not execute')");
      await fs.writeFile(
        path.join(installed, "package.json"),
        JSON.stringify({
          openclaw: { extensions: ["./entry.ts"], runtimeExtensions: ["./index.ts"] },
        }),
      );
    }
    await state.writeConfig({
      agents: { entries: { main: { workspace } } },
      plugins: { enabled: false },
    });
    const envOverrides =
      kind === "runtime"
        ? { OPENCLAW_BUNDLED_PLUGINS_DIR: bundle, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0" }
        : {};
    const inspect = () =>
      withPluginCache(createPluginCache(), () =>
        discoverOpenClawPlugins({
          env: { ...state.env, ...envOverrides },
          workspaceDir: workspace,
          installRecords: {},
        }),
      );
    await withEnvAsync(envOverrides, async () => {
      const mode = (await fs.stat(privateDir)).mode & 0o777;
      await fs.chmod(privateDir, 0);
      try {
        await expect(fs.stat(path.join(installed, "index.ts"))).rejects.toMatchObject({
          code: "EACCES",
        });
        const partial = inspect();
        expect(partial.candidates).toContainEqual(
          expect.objectContaining({ source: path.join(installed, "index.js") }),
        );
        expect(partial.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "plugin-discovery-inspection-failed",
            source: path.join(installed, "index.ts"),
            errorCode: "EACCES",
          }),
        );
        await expectWorkspaceRefusalPreserves(
          [state.configPath, retained],
          "Cannot verify retained plugin resources",
        );
      } finally {
        await fs.chmod(privateDir, mode);
      }
      let restored = inspect();
      if (kind === "runtime") {
        // Restoring access does not admit a selected entry that is still a symlink.
        expect(restored.candidates).toEqual([]);
        expect(restored.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "plugin-discovery-inspection-failed",
            errorCode: "symlink",
            source: installed,
            message: expect.stringContaining("extension entry escapes package directory"),
          }),
        );
        await fs.unlink(path.join(installed, "index.ts"));
        await fs.writeFile(path.join(installed, "index.ts"), await fs.readFile(target));
        restored = inspect();
      }
      expect(restored.candidates).toContainEqual(
        expect.objectContaining({
          source: path.join(installed, "index.ts"),
        }),
      );
      expect(restored.diagnostics).not.toContainEqual(
        expect.objectContaining({
          code: "plugin-discovery-inspection-failed",
          source: path.join(installed, "index.ts"),
        }),
      );
      await expectWorkspaceRefusalPreserves([state.configPath, retained]);
      expect(await fs.readlink(resource)).toBe(retained);
    });
  },
);

it.skipIf(process.platform === "win32")(
  "retains plugin resources discovered at the shared explicit-agent workspace root",
  async () => {
    const state = await makeState();
    const shared = state.path("shared-workspaces");
    const workspace = path.join(shared, "main");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(path.join(shared, "support"));
    const retained = path.join(workspace, "plugin-state");
    await fs.writeFile(retained, "shared plugin data");
    const { plugin, resource } = await linkRetainedPluginData(state, retained);
    const discovered = path.join(shared, ".openclaw", "extensions", "retention-owner");
    await fs.mkdir(path.dirname(discovered), { recursive: true });
    await fs.rename(plugin, discovered);
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        defaults: { workspace: shared },
        entries: { main: {}, support: {} },
      },
    });

    await expectWorkspaceRefusalPreserves([
      state.configPath,
      retained,
      path.join(discovered, "openclaw.plugin.json"),
    ]);
    expect(await fs.readlink(resource)).toBe(retained);
  },
);

it.runIf(process.platform === "win32")(
  "preserves mixed-case Windows environment lookups during retained plugin discovery",
  async () => {
    const { state, workspace } = await makeSelectedWorkspace({
      OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    });
    const retained = path.join(workspace, "plugin-state");
    await fs.writeFile(retained, "retained Windows plugin data");
    const resource = state.statePath("retention-owner");
    await fs.symlink(workspace, resource, "junction");
    const plugin = await writeRetainedResourcePlugin(state, {
      scope: "state",
      relativePath: "retention-owner/plugin-state",
    });
    const bundle = state.path("mixed-case-bundle");
    await fs.mkdir(bundle);
    await fs.rename(plugin, path.join(bundle, "retention-owner"));
    const key = "OpenClaw_Bundled_Plugins_Dir";
    await withEnvAsync({ [key]: bundle }, async () => {
      expect(process.env.OPENCLAW_BUNDLED_PLUGINS_DIR).toBe(bundle);
      await state.writeConfig({ agents: { entries: { main: { workspace } } } });
      const before = await readFiles([state.configPath, retained]);
      const runtime = quietRuntime();
      const preview = await resolveCleanupPlanForDryRun(runtime);
      expect(preview.env?.OPENCLAW_BUNDLED_PLUGINS_DIR).toBe(bundle);
      expect(Object.keys(preview.env ?? {})).toContain(key);

      await expectWorkspaceRemovalRefused(runtime, true);

      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringContaining("retained OpenClaw state"),
      );
      expect(await readFiles([state.configPath, retained])).toEqual(before);
      expect(process.env[key]).toBe(bundle);
    });
  },
);

it.skipIf(process.platform === "win32").for(["directory", "ancestor"] as const)(
  "refuses an incomplete shared plugin scan with an unreadable %s until access is restored",
  async (kind, context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory read permissions.");
      return;
    }
    const state = await makeState();
    const shared = state.path("shared-workspaces");
    const workspace = path.join(shared, "main");
    const safe = state.path("safe-workspace");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(safe);
    const notes = path.join(workspace, "MEMORY.md");
    const retained = path.join(workspace, "plugin-state");
    await fs.writeFile(notes, "selected workspace bytes");
    await fs.writeFile(retained, "retained plugin bytes");
    const { plugin, resource } = await linkRetainedPluginData(state, retained);
    const extensions = path.join(shared, ".openclaw", "extensions");
    await fs.mkdir(extensions, { recursive: true });
    await fs.rename(plugin, path.join(extensions, "retention-owner"));
    const writeConfig = (selected: string) =>
      state.writeConfig({
        agents: {
          ownership: "explicit",
          defaults: { workspace: shared },
          entries: { main: { workspace: selected }, support: {} },
        },
        plugins: { enabled: false },
      });
    await writeConfig(workspace);
    const snapshot = await readCoreConfigSnapshot();
    expect(snapshot.valid).toBe(true);
    expect(tryResolveConfiguredAgentWorkspaceDir(snapshot.authoredConfig!, state.env)).toBe(shared);
    const files = [state.configPath, notes, retained];
    const before = await readFiles(files);
    const blocked = kind === "directory" ? extensions : path.dirname(extensions);
    const mode = (await fs.stat(blocked)).mode & 0o777;
    await fs.chmod(blocked, kind === "directory" ? 0o111 : 0);
    try {
      await expect(fs.readdir(extensions)).rejects.toMatchObject({ code: "EACCES" });
      for (const dryRun of [true, false]) {
        const runtime = quietRuntime();
        await expect(
          withPluginCache(createPluginCache(), () =>
            uninstallCommand(runtime, { workspace: true, yes: true, nonInteractive: true, dryRun }),
          ),
        ).rejects.toMatchObject({ name: "ExitError", code: 1 });
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("Cannot verify retained plugin resources"),
        );
        expect(await readFiles(files)).toEqual(before);
        expect(await fs.readlink(resource)).toBe(retained);
      }
    } finally {
      await fs.chmod(blocked, mode);
    }
    await writeConfig(safe);
    const config = await fs.readFile(state.configPath);
    await withPluginCache(createPluginCache(), () => uninstallWorkspaces(true));
    await withPluginCache(createPluginCache(), () => uninstallWorkspaces());
    await expect(fs.lstat(safe)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(state.configPath)).toEqual(config);
    expect(await readFiles([notes, retained])).toEqual(before.slice(1));
    await writeConfig(workspace);
    await withPluginCache(createPluginCache(), () => expectWorkspaceRefusalPreserves(files));
    expect(await fs.readlink(resource)).toBe(retained);
  },
);

it.skipIf(process.platform === "win32")(
  "uses the private preview environment for retained plugin inventory",
  async () => {
    const { state, workspace } = await makeSelectedWorkspace({
      OPENCLAW_BUNDLED_PLUGINS_DIR: undefined,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
      OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1",
    });
    const retained = path.join(workspace, "plugin-state");
    await fs.writeFile(retained, "retained plugin bytes");
    const { plugin, resource } = await linkRetainedPluginData(state, retained);
    const bundle = state.path("preview-bundle");
    await fs.mkdir(bundle);
    const bundledPlugin = path.join(bundle, "retention-owner");
    await fs.rename(plugin, bundledPlugin);
    await state.writeConfig({
      env: {
        vars: { OPENCLAW_BUNDLED_PLUGINS_DIR: bundle, OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0" },
      },
      agents: { entries: { main: { workspace } } },
      plugins: { enabled: false },
    });
    const files = [state.configPath, retained, path.join(bundledPlugin, "openclaw.plugin.json")];
    const before = await readFiles(files);
    const runtime = quietRuntime();

    await expectWorkspaceRemovalRefused(runtime, true);

    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("retained OpenClaw state"));
    expect(await readFiles(files)).toEqual(before);
    expect(await fs.readlink(resource)).toBe(retained);
    expect(process.env.OPENCLAW_BUNDLED_PLUGINS_DIR).toBeUndefined();
    expect(process.env.OPENCLAW_DISABLE_BUNDLED_PLUGINS).toBeUndefined();
  },
);

it.skipIf(process.platform === "win32")(
  "refuses unreadable configured plugin metadata until a fresh operation can inspect it",
  async (context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses file read permissions.");
      return;
    }
    const { state, workspace } = await makeSelectedWorkspace();
    const notes = path.join(workspace, "MEMORY.md");
    await fs.writeFile(notes, "selected workspace bytes");
    const resource = state.statePath("retention-owner", "data");
    await fs.mkdir(path.dirname(resource));
    await fs.writeFile(resource, "retained plugin bytes");
    const plugin = await configureRetainedPlugin(state, workspace);
    const manifestPath = path.join(plugin, "openclaw.plugin.json");
    const mode = (await fs.stat(manifestPath)).mode & 0o777;
    const paths = [state.configPath, notes, resource];
    const before = await readFiles(paths);
    await fs.chmod(manifestPath, 0);
    try {
      await expect(fs.readFile(manifestPath)).rejects.toMatchObject({ code: "EACCES" });
      for (const dryRun of [true, false]) {
        const runtime = quietRuntime();
        await expect(
          withPluginCache(createPluginCache(), () =>
            uninstallCommand(runtime, { workspace: true, yes: true, nonInteractive: true, dryRun }),
          ),
        ).rejects.toMatchObject({ name: "ExitError", code: 1 });
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("Cannot verify retained plugin resources"),
        );
        expect(await readFiles(paths)).toEqual(before);
      }
    } finally {
      await fs.chmod(manifestPath, mode);
    }
    await withPluginCache(createPluginCache(), () => uninstallWorkspaces());
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(resource, "utf8")).toBe("retained plugin bytes");
  },
);

it.skipIf(process.platform === "win32").for(["load", "workspace"] as const)(
  "refuses environment-dependent plugin discovery via %s before removing retained bytes",
  async (selector) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const gatewayWorkspace = state.path("gateway-workspace");
    await fs.mkdir(gatewayWorkspace);
    const retained = path.join(workspace, "plugin-state");
    await fs.writeFile(retained, "retained plugin bytes");
    const { plugin } = await linkRetainedPluginData(state, retained);
    const gatewayPlugin = path.join(gatewayWorkspace, ".openclaw", "extensions", "retention-owner");
    await fs.mkdir(path.dirname(gatewayPlugin), { recursive: true });
    await fs.rename(plugin, gatewayPlugin);
    const decoy = state.path("empty-plugin-root");
    await fs.mkdir(decoy);
    await fs.writeFile(
      state.configPath,
      JSON.stringify({
        agents: {
          entries: {
            main: { workspace: selector === "workspace" ? "${CLEANUP_DISCOVERY_ROOT}" : workspace },
          },
        },
        ...(selector === "load"
          ? { plugins: { load: { paths: ["${CLEANUP_DISCOVERY_ROOT}"] } } }
          : {}),
      }),
    );
    await withEnvAsync(
      { CLEANUP_DISCOVERY_ROOT: selector === "workspace" ? workspace : decoy },
      async () => {
        await expectWorkspaceRefusalPreserves(
          [state.configPath, retained, path.join(gatewayPlugin, "openclaw.plugin.json")],
          selector === "workspace" ? "agents.entries.main.workspace" : "plugins.load.paths[0]",
        );
      },
    );
  },
);

it.skipIf(process.platform === "win32").for([
  { disabled: "global", scope: "state", directory: false },
  { disabled: "entry", scope: "state", directory: true },
  { disabled: "global", scope: "agent", directory: false },
] as const)(
  "retains $scope data with $disabled plugin disablement",
  async ({ disabled, scope, directory }) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const anchor = scope === "state" ? state.stateDir : state.agentDir();
    await fs.mkdir(anchor, { recursive: true });
    await fs.symlink(workspace, path.join(anchor, "retention-owner"), "dir");
    const relativePath = directory ? "retention-owner/frames" : "retention-owner/data";
    const retained = path.join(workspace, directory ? "frames/one.frame" : "data");
    await fs.mkdir(path.dirname(retained), { recursive: true });
    await fs.writeFile(retained, "retained plugin bytes");
    const plugin = await writeRetainedResourcePlugin(state, { scope, relativePath });
    await state.writeConfig({
      agents: { entries: { main: { workspace } } },
      plugins: {
        load: { paths: [plugin] },
        ...(disabled === "global"
          ? { enabled: false }
          : { entries: { "retention-owner": { enabled: false } } }),
      },
    });
    await expectWorkspaceRefusalPreserves([state.configPath, retained]);
  },
);

it.skipIf(process.platform === "win32").for(["-wal", "-shm", "-journal"] as const)(
  "retains a disabled plugin's orphan %s without guessing a database extension",
  async (suffix) => {
    const { state, workspace } = await makeSelectedWorkspace();
    await fs.mkdir(path.join(state.stateDir, "retention-owner"));
    const retained = path.join(workspace, "orphan");
    await fs.writeFile(retained, "retained sidecar bytes");
    await fs.symlink(retained, path.join(state.stateDir, "retention-owner", `data${suffix}`));
    await configureRetainedPlugin(state, workspace);
    await expectWorkspaceRefusalPreserves([state.configPath, retained]);
  },
);

it("removes a sibling workspace under state while preserving retained owner resources", async () => {
  const state = await makeState();
  const workspace = path.join(state.stateDir, "selected-workspace");
  const retained = path.join(state.stateDir, "retention-owner", "data");
  await fs.mkdir(workspace);
  await fs.mkdir(path.dirname(retained));
  await fs.writeFile(retained, "retained plugin bytes");
  await fs.writeFile(path.join(workspace, "MEMORY.md"), "selected workspace bytes");
  await configureRetainedPlugin(state, workspace);
  const before = await readFiles([state.configPath, retained]);
  await uninstallWorkspaces(true);
  expect(await fs.readFile(path.join(workspace, "MEMORY.md"), "utf8")).toBe(
    "selected workspace bytes",
  );
  await uninstallWorkspaces();
  await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFiles([state.configPath, retained])).toEqual(before);
});

it("removes regenerable plugin data without treating an unrelated invalid manifest as a refusal", async () => {
  const state = await makeState();
  const workspace = path.join(state.stateDir, "retention-owner");
  await fs.mkdir(workspace);
  const plugin = await writeRetainedResourcePlugin(state, {
    scope: "state",
    relativePath: "retention-owner",
    disposition: "regenerable",
  });
  const invalid = state.path("invalid-plugin");
  await fs.mkdir(invalid);
  await fs.writeFile(
    path.join(invalid, "openclaw.plugin.json"),
    JSON.stringify({
      id: "invalid-owner",
      configSchema: { type: "object" },
      backupResources: [{ relativePath: "../invalid" }],
    }),
  );
  await fs.writeFile(
    path.join(invalid, "index.ts"),
    'throw new Error("invalid runtime must not execute")',
  );
  await state.writeConfig({
    agents: { entries: { main: { workspace } } },
    plugins: { enabled: false, load: { paths: [plugin, invalid, state.path("missing-plugin")] } },
  });
  const runtime = quietRuntime();
  await uninstallCommand(runtime, { workspace: true, yes: true, nonInteractive: true });
  await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
  expect(runtime.log).toHaveBeenCalledWith(
    expect.stringContaining("invalid plugin manifest backupResources"),
  );
});

it.skipIf(process.platform === "win32").for([false, true])(
  "limits unresolved plugin-resource refusal to the selected removal (inside=%s)",
  async (inside) => {
    const { state, workspace } = await makeSelectedWorkspace();
    const outside = state.path("retained-owner");
    await fs.mkdir(outside);
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "selected workspace notes");
    const loop = path.join(inside ? workspace : outside, "loop");
    await fs.symlink(loop, loop);
    await fs.mkdir(path.join(state.stateDir, "retention-owner"));
    await fs.symlink(`${loop}/child`, path.join(state.stateDir, "retention-owner", "data"));
    await configureRetainedPlugin(state, workspace);
    if (inside) {
      await expectWorkspaceRefusalPreserves([state.configPath, marker], "Cannot verify");
    } else {
      await uninstallWorkspaces();
      await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await fs.lstat(loop)).isSymbolicLink()).toBe(true);
    }
  },
);

it.skipIf(process.platform === "win32").for(["reused-directory", "container"] as const)(
  "retires only registered aliases actually removed with a %s",
  async (layout) => {
    const state = await makeState();
    const target = state.path("retained-target");
    const container = state.path("selected-container");
    const alias = path.join(container, "registered-alias");
    const liveAlias = state.path("live-alias");
    await fs.mkdir(target);
    await fs.mkdir(container);
    const marker = path.join(target, "MEMORY.md");
    await fs.writeFile(marker, "retained target notes");
    await fs.symlink(target, alias, "dir");
    await fs.symlink(target, liveAlias, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await mergeWorkspaceSetupState(liveAlias, {});
    if (layout === "reused-directory") {
      await fs.unlink(alias);
      await fs.mkdir(alias);
    }
    const workspace = layout === "reused-directory" ? alias : container;
    await state.writeConfig({ agents: { entries: { main: { workspace } } } });
    expect(
      (await listWorkspaceStateAliases({ env: state.env })).map((entry) => entry.workspacePath),
    ).toContain(alias);
    await uninstallWorkspaces();
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(marker, "utf8")).toBe("retained target notes");
    expect((await readWorkspaceStateSnapshot(target, { readOnly: true })).setupExists).toBe(true);
    const aliases = (await listWorkspaceStateAliases({ env: state.env })).map(
      (entry) => entry.workspacePath,
    );
    expect(aliases).not.toContain(alias);
    expect(aliases).toContain(liveAlias);
    expect((await fs.lstat(liveAlias)).isSymbolicLink()).toBe(true);
  },
);

it.skipIf(process.platform === "win32").for([1, 2])(
  "refuses an unresolved retained path with %s pending parent segments",
  async (parents) => {
    const state = await makeState();
    const parent = state.path("parent");
    const external = path.join(parent, "external");
    const workspace = path.join(parents === 1 ? external : parent, "selected-workspace");
    await fs.mkdir(external, { recursive: true });
    await fs.mkdir(workspace);
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "retained workspace notes");
    const missing = path.join(external, "missing-pivot");
    const rawTarget = `${missing}/${"../".repeat(parents)}selected-workspace`;
    const declared = path.join(state.stateDir, "retention-owner", "data");
    await fs.mkdir(path.dirname(declared));
    await fs.symlink(rawTarget, declared);
    await configureRetainedPlugin(state, workspace);
    await expectWorkspaceRefusalPreserves([state.configPath, marker], "Cannot verify");
    expect(await fs.readlink(declared)).toBe(rawTarget);
    await expect(fs.lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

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

it.each(["config", "credentials"] as const)(
  "holds session-scope ownership through %s removal",
  async (target) => {
    const state = await makeState({ OPENCLAW_OAUTH_DIR: undefined });
    state.envVars.XDG_CACHE_HOME = state.path("cache");
    state.applyEnv();
    state.env.XDG_CACHE_HOME = state.envVars.XDG_CACHE_HOME;
    await state.writeConfig({ agents: { entries: { main: { workspace: state.workspaceDir } } } });
    await state.writeText("credentials/synthetic.txt", "synthetic credential");
    const { session } = await seedClosedSession(
      state,
      "agent:main:reset-ownership",
      "reset-ownership",
    );
    const contender = await startLiveStateOwner(state, "contender");
    const requestOwnership = async () => {
      const reply = Promise.race([
        once(contender, "message").then(([message]) => message),
        once(contender, "exit").then(([code, signal]) => {
          throw new Error(`ownership contender exited before replying (${code ?? signal})`);
        }),
      ]);
      contender.send("acquire");
      return reply;
    };
    const credentials = state.statePath("credentials");
    const pathname = target === "config" ? state.configPath : credentials;
    const pause = pauseRemovalAt(pathname, target === "config" ? "unlink" : "rm");
    const cleanup = resetCommand(quietRuntime(), {
      scope: "config+creds+sessions",
      yes: true,
      nonInteractive: true,
    });
    pendingCleanups.set(cleanup, pause.resume);
    await awaitGateBeforeSettlement(
      pause.started,
      cleanup,
      "reset did not reach the selected removal boundary",
    );

    await expect(fs.access(pathname)).resolves.toBeUndefined();
    await expect(requestOwnership()).resolves.toMatchObject({
      acquired: false,
      name: "GatewayLockError",
    });

    pause.resume();
    await expect(cleanup).resolves.toBeUndefined();
    pendingCleanups.delete(cleanup);
    await expect(fs.access(state.configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.access(credentials)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(requestOwnership()).resolves.toEqual({ acquired: true });
    await stopLiveStateOwner(contender);
    expect(loadSessionEntry(session)).toBeUndefined();
  },
);

it("preserves config, credentials, and sessions when combined reset cannot acquire ownership", async () => {
  const state = await makeState();
  const credentials = await state.writeText("credentials/fixture", "synthetic credentials");
  const { session, entry } = await seedClosedSession(
    state,
    "agent:main:reset-fixture",
    "reset-fixture",
  );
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

it.each([
  "nested-state",
  "state-lock",
  "agent-subtree",
  "registered-external",
  "configured-session",
] as const)("workspace-only uninstall preserves real session state (%s)", async (layout) => {
  const state = await makeState();
  const workspace =
    layout === "nested-state"
      ? state.root
      : layout === "state-lock"
        ? state.statePath("tmp")
        : layout === "agent-subtree"
          ? state.agentDir()
          : state.path("external-data");
  const storePath =
    layout === "registered-external" || layout === "configured-session"
      ? path.join(workspace, "sessions.sqlite")
      : path.join(state.agentDir(), "openclaw-agent.sqlite");
  const agentId = layout === "registered-external" ? "retired" : "main";
  const session = { agentId, sessionKey: `agent:${agentId}:retained`, storePath };
  const entry = { sessionId: "retained-session", updatedAt: Date.now() };
  await fs.mkdir(workspace, { recursive: true });
  await replaceSessionEntry(session, entry);
  await closeOpenClawAgentDatabaseByPathAsync(storePath, agentId);
  if (layout === "registered-external") {
    registerOpenClawAgentDatabase({ agentId, path: storePath, env: state.env, schemaVersion: 1 });
  }
  await state.writeConfig({
    agents: { entries: { main: { workspace } } },
    ...(layout === "configured-session" ? { session: { store: storePath } } : {}),
  });
  const marker = path.join(workspace, "user-content.txt");
  await fs.writeFile(marker, "retain user content");
  const files = [state.configPath, storePath, marker];
  const before = await readFiles(files);
  for (const dryRun of [true, false]) {
    const runtime = quietRuntime();
    await expectWorkspaceRemovalRefused(runtime, dryRun);
    expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("retained OpenClaw state"));
    expect(await readFiles(files)).toEqual(before);
    expect(loadSessionEntry(session)).toMatchObject(entry);
    await closeOpenClawAgentDatabaseByPathAsync(storePath, agentId);
  }
});

it.skipIf(process.platform === "win32").for(["file", "link"] as const)(
  "removes workspaces while a retained config %s parent permits traversal but not listing",
  async (kind, context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory read permissions.");
      return;
    }
    const state = await makeState();
    const workspace = state.path("removable-workspace");
    const marker = path.join(workspace, "notes.txt");
    await fs.mkdir(workspace);
    await fs.writeFile(marker, "Selected workspace contents");
    await state.writeConfig({ agents: { entries: { main: { workspace } } } });
    if (kind === "link") {
      const target = state.path("retained-config.json");
      await fs.rename(state.configPath, target);
      await fs.symlink(target, state.configPath);
    }
    const { session, entry } = await seedClosedSession(
      state,
      "agent:main:retained-config",
      "retained-config-session",
    );
    const config = await fs.readFile(state.configPath);
    const configDir = path.dirname(state.configPath);
    const mode = (await fs.stat(configDir)).mode & 0o777;
    await fs.chmod(configDir, 0o111);
    try {
      await expect(fs.readdir(configDir)).rejects.toMatchObject({ code: "EACCES" });
      for (const dryRun of [true, false]) {
        await uninstallWorkspaces(dryRun);
        expect(await fs.readFile(state.configPath)).toEqual(config);
        expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
        expect(loadSessionEntry(session)).toMatchObject(entry);
        await closeOpenClawAgentDatabaseByPathAsync(session.storePath, session.agentId);
        if (dryRun) {
          await expect(fs.readFile(marker, "utf8")).resolves.toBe("Selected workspace contents");
        } else {
          await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
        }
      }
    } finally {
      await fs.chmod(configDir, mode);
    }
  },
);

it.skipIf(process.platform === "win32").for(["parent", "link", "target", "pivot"] as const)(
  "refuses workspace removal affecting an unlistable config %s",
  async (selection, context) => {
    if (process.getuid?.() === 0) {
      context.skip("Root bypasses directory read permissions.");
      return;
    }
    const state = await makeState();
    const configDir = path.dirname(state.configPath);
    const targetDir = state.path("retained-config");
    const target = path.join(targetDir, "config.json");
    const pivot = path.join(configDir, "pivot");
    await fs.mkdir(path.join(targetDir, "nested"), { recursive: true });
    await fs.symlink(path.join(targetDir, "nested"), pivot);
    const workspace = { parent: configDir, link: state.configPath, target, pivot }[selection];
    await state.writeConfig({ agents: { entries: { main: { workspace } } } });
    await fs.rename(state.configPath, target);
    await fs.symlink("pivot/../config.json", state.configPath);
    const before = await fs.readFile(target);
    const mode = (await fs.stat(configDir)).mode & 0o777;
    await fs.chmod(configDir, 0o111);
    try {
      await expect(fs.readdir(configDir)).rejects.toMatchObject({ code: "EACCES" });
      for (const dryRun of [true, false]) {
        const runtime = quietRuntime();
        await expectWorkspaceRemovalRefused(runtime, dryRun);
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringMatching(/Cannot verify|retained OpenClaw state/),
        );
        expect(await fs.readFile(state.configPath)).toEqual(before);
        expect(await fs.readFile(target)).toEqual(before);
        expect((await fs.lstat(pivot)).isSymbolicLink()).toBe(true);
      }
    } finally {
      await fs.chmod(configDir, mode);
    }
  },
);

it.for(["include", "include-link", "relative-link", "absolute-link"] as const)(
  "honors stored configuration traversal dependencies during workspace-only uninstall (%s)",
  async (layout, context) => {
    const state = await makeState();
    const configDir = path.dirname(state.configPath);
    const workspace = path.join(configDir, "workspace");
    const safeWorkspace = state.path("safe-workspace");
    await fs.mkdir(workspace);
    await fs.mkdir(safeWorkspace);
    const marker = path.join(workspace, "MEMORY.md");
    await fs.writeFile(marker, "retained project notes");
    const sourcePath = path.join(
      layout === "include" ? workspace : configDir,
      "agent-settings.json5",
    );
    const writeSource = (selectedWorkspace: string) =>
      fs.writeFile(
        sourcePath,
        JSON.stringify({ agents: { entries: { main: { workspace: selectedWorkspace } } } }),
      );
    await writeSource(workspace);
    const include = path.join(workspace, "agent-settings.json5");
    try {
      if (layout === "include" || layout === "include-link") {
        if (layout === "include-link") {
          await fs.symlink(sourcePath, include, "file");
        }
        await state.writeConfig({ $include: "workspace/agent-settings.json5" });
      } else {
        await fs.unlink(state.configPath);
        const rawTarget = `workspace/../${path.basename(sourcePath)}`;
        await fs.symlink(
          layout === "absolute-link" ? `${configDir}/${rawTarget}` : rawTarget,
          state.configPath,
          "file",
        );
      }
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
    const { session, entry } = await seedClosedSession(
      state,
      "agent:main:config-retained",
      "retained-session",
    );
    const before = await readFiles([state.configPath, sourcePath, marker]);
    expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
    if (layout === "absolute-link" && process.platform === "win32") {
      // Node normalizes absolute Windows link targets before creating the link, removing the pivot.
      expect(await fs.readlink(state.configPath)).not.toMatch(/(^|[\\/])\.\.([\\/]|$)/);
      expect(await fs.realpath(state.configPath)).toBe(await fs.realpath(sourcePath));
      await uninstallWorkspaces(true);
      expect(await readFiles([state.configPath, sourcePath, marker])).toEqual(before);
      await uninstallWorkspaces();
      await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFiles([state.configPath, sourcePath])).toEqual(before.slice(0, 2));
      expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
      expect(loadSessionEntry(session)).toMatchObject(entry);
    } else {
      for (const dryRun of [true, false]) {
        const runtime = quietRuntime();
        await expectWorkspaceRemovalRefused(runtime, dryRun);
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("retained OpenClaw state"),
        );
        expect(await readFiles([state.configPath, sourcePath, marker])).toEqual(before);
        expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
        expect(loadSessionEntry(session)).toMatchObject(entry);
      }
    }

    await writeSource(safeWorkspace);
    await uninstallWorkspaces();
    await expect(fs.lstat(safeWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
    expect(loadSessionEntry(session)).toMatchObject(entry);
  },
);

it.for(["link", "ancestor"] as const)(
  "refuses a case-equivalent retained configuration %s on an insensitive volume",
  async (kind, context) => {
    const state = await makeState();
    const project = state.path("project");
    const target = state.path("config-target");
    const link = path.join(project, "config-link");
    const selected = kind === "link" ? path.join(project, "Config-Link") : state.path("Project");
    await fs.mkdir(project);
    await fs.mkdir(target);
    try {
      await fs.symlink(target, link, "dir");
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
    const actual = await fs.lstat(kind === "link" ? link : project, { bigint: true });
    const alias = await fs.lstat(selected, { bigint: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    });
    if (!alias || alias.dev !== actual.dev || alias.ino !== actual.ino) {
      context.skip();
      return;
    }
    const marker = path.join(project, "MEMORY.md");
    await fs.writeFile(marker, "retained project notes");
    await state.writeConfig({ agents: { entries: { main: { workspace: selected } } } });
    const source = path.join(target, "openclaw.json");
    await fs.rename(state.configPath, source);
    const activeConfig = path.join(link, "openclaw.json");
    const { session, entry } = await seedClosedSession(
      state,
      "agent:main:case-retained",
      "case-retained-session",
    );
    const before = await readFiles([activeConfig, source, marker]);
    await withEnvAsync({ OPENCLAW_CONFIG_PATH: activeConfig }, async () => {
      for (const dryRun of [true, false]) {
        const runtime = quietRuntime();
        await expectWorkspaceRemovalRefused(runtime, dryRun);
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("retained OpenClaw state"),
        );
        expect(await readFiles([activeConfig, source, marker])).toEqual(before);
        expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
        expect(loadSessionEntry(session)).toMatchObject(entry);
        await closeOpenClawAgentDatabaseByPathAsync(session.storePath, session.agentId);
      }
    });
  },
);

it("unlinks a distinct case-sensitive configuration alias without removing the retained link", async (context) => {
  const state = await makeState();
  const target = state.path("config-target");
  const link = state.path("config-link");
  const selected = state.path("Config-Link");
  await fs.mkdir(target);
  try {
    await fs.symlink(target, link, "dir");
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
  const alias = await fs.lstat(selected).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (alias) {
    context.skip();
    return;
  }
  await fs.symlink(target, selected, "dir");
  await state.writeConfig({ agents: { entries: { main: { workspace: selected } } } });
  const source = path.join(target, "openclaw.json");
  await fs.rename(state.configPath, source);
  const activeConfig = path.join(link, "openclaw.json");
  const before = await readFiles([activeConfig, source]);
  await withEnvAsync({ OPENCLAW_CONFIG_PATH: activeConfig }, async () => {
    await uninstallWorkspaces();
    await expect(fs.lstat(selected)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFiles([activeConfig, source])).toEqual(before);
    expect((await readConfigFileSnapshot({ observe: false })).valid).toBe(true);
  });
});

it("removes both distinct case-sensitive workspace entries", async (context) => {
  const state = await makeState();
  const upper = state.path("Case-Workspace");
  const lower = state.path("case-workspace");
  await fs.mkdir(upper);
  const alias = await fs.lstat(lower).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (alias) {
    context.skip();
    return;
  }
  await fs.mkdir(lower);
  for (const workspace of [upper, lower]) {
    await fs.writeFile(path.join(workspace, "MEMORY.md"), "Distinct workspace notes");
    await mergeWorkspaceSetupState(workspace, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
  }
  await writeWorkspacePair(state, upper, lower);

  await uninstallWorkspaces();

  for (const workspace of [upper, lower]) {
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readWorkspaceStateSnapshot(workspace, { readOnly: true })).setupExists).toBe(
      false,
    );
  }
});

it("settles both workspace identities when selected directories overlap", async () => {
  const state = await makeState();
  const parent = state.path("workspace");
  const child = path.join(parent, "nested");
  await fs.mkdir(child, { recursive: true });
  for (const workspace of [parent, child]) {
    await mergeWorkspaceSetupState(workspace, { bootstrapSeededAt: "2026-01-01T00:00:00.000Z" });
    expect((await readWorkspaceStateSnapshot(workspace, { readOnly: true })).setupExists).toBe(
      true,
    );
  }
  await writeWorkspacePair(state, parent, child);
  await uninstallWorkspaces();
  await expect(fs.lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
  for (const workspace of [parent, child]) {
    expect((await readWorkspaceStateSnapshot(workspace, { readOnly: true })).setupExists).toBe(
      false,
    );
  }
  expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toMatchObject({
    agents: { entries: { main: { workspace: parent }, other: { workspace: child } } },
  });
});

it.runIf(process.platform !== "win32").each(["directory", "link"] as const)(
  "unlinks a registered workspace alias and allows %s reuse without deleting its target",
  async (replacementKind) => {
    const state = await makeState();
    const target = state.path("real-workspace");
    const alias = state.path("workspace-link");
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, "AGENTS.md"), "retained instructions");
    await fs.symlink(target, alias, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const legacyMarkers = await writeAliasLegacyMarkers(state, alias);
    await state.writeConfig({ agents: { entries: { main: { workspace: alias } } } });
    await uninstallWorkspaces();
    await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
    for (const marker of legacyMarkers) {
      await expect(fs.lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fs.readFile(path.join(target, "AGENTS.md"), "utf8")).toBe("retained instructions");
    expect(
      (await readWorkspaceStateSnapshot(target, { readOnly: true })).setup.setupCompletedAt,
    ).toBe("2026-01-01T00:00:00.000Z");
    const replacement = state.path("replacement-workspace");
    await fs.mkdir(replacementKind === "directory" ? alias : replacement);
    if (replacementKind === "link") {
      await fs.symlink(replacement, alias, "dir");
    }
    await expectAliasCanBeReseeded(alias);
    expect(
      (await readWorkspaceStateSnapshot(target, { readOnly: true })).setup.setupCompletedAt,
    ).toBe("2026-01-01T00:00:00.000Z");
  },
);

it.runIf(process.platform !== "win32").each(["requested", "canonical"] as const)(
  "refuses the %s spelling of a configured home before any workspace removal",
  async (spelling) => {
    const state = await makeState();
    const parent = state.path("actual-parent");
    const home = path.join(parent, "home");
    const alias = state.path("parent-link");
    const requested = path.join(alias, "home");
    const other = state.path("other-workspace");
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(other);
    await fs.symlink(parent, alias, "dir");
    await fs.writeFile(path.join(home, "MEMORY.md"), "keep home");
    await fs.writeFile(path.join(other, "MEMORY.md"), "keep batch");
    await writeWorkspacePair(state, other, spelling === "requested" ? requested : home);
    const config = await fs.readFile(state.configPath);

    await withEnvAsync({ OPENCLAW_HOME: requested }, async () => {
      for (const dryRun of [true, false]) {
        await expect(uninstallWorkspaces(dryRun)).rejects.toThrow("unsafe workspace path");
        expect(await fs.readFile(path.join(home, "MEMORY.md"), "utf8")).toBe("keep home");
        expect(await fs.readFile(path.join(other, "MEMORY.md"), "utf8")).toBe("keep batch");
        expect(await fs.readFile(state.configPath)).toEqual(config);
      }
    });
  },
);

it("uses explicit retained state for legacy-only cleanup when ambient state differs", async () => {
  const { state, workspace } = await makeSelectedWorkspace();
  await fs.writeFile(path.join(workspace, "MEMORY.md"), "selected workspace bytes");
  const ownedClaims = await writeAliasLegacyMarkers(state, workspace);
  const otherState = state.path("other-profile-state");
  const key = createHash("sha256").update(path.resolve(workspace)).digest("hex");
  const otherClaim = path.join(otherState, "workspace-attestations", `${key}.attested`);
  const otherClaims = [otherClaim, `${otherClaim}.doctor-importing`];
  for (const claim of otherClaims) {
    await fs.mkdir(path.dirname(claim), { recursive: true });
    await fs.writeFile(claim, "openclaw-workspace-attestation:v1\n");
  }
  await state.writeConfig({ agents: { entries: { main: { workspace } } } });
  const { env: previewEnv, ...retainedState } = await resolveCleanupPlanForDryRun(quietRuntime());
  expect(previewEnv?.OPENCLAW_STATE_DIR).toBe(state.stateDir);
  const before = await readFiles([...ownedClaims, ...otherClaims]);

  await withEnvAsync({ OPENCLAW_STATE_DIR: otherState }, async () => {
    for (const dryRun of [true, false]) {
      expect(
        await cleanupUtils.removeWorkspaceDirs(retainedState.workspaceDirs, quietRuntime(), {
          dryRun,
          removeStateRows: false,
          retainedState,
        }),
      ).toEqual([]);
      if (dryRun) {
        expect(await readFiles([...ownedClaims, ...otherClaims])).toEqual(before);
      }
    }
  });

  for (const claim of ownedClaims) {
    await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
  }
  for (const claim of otherClaims) {
    expect(await fs.readFile(claim, "utf8")).toBe("openclaw-workspace-attestation:v1\n");
  }
});

it.runIf(process.platform !== "win32").each([false, true])(
  "limits registry-only alias claims to the selected state (explicitly selected: %s)",
  async (selected) => {
    const state = await makeState();
    const target = state.path("target-parent");
    const child = path.join(target, "child");
    const finalTarget = state.path("retained-workspace");
    const parent = state.path("parent-link");
    const alias = path.join(parent, "child");
    await fs.mkdir(target);
    await fs.mkdir(finalTarget);
    const notes = path.join(finalTarget, "MEMORY.md");
    await fs.writeFile(notes, "retain terminal workspace bytes");
    await fs.symlink(finalTarget, child, "dir");
    await fs.symlink(target, parent, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const setup = await readWorkspaceStateSnapshot(finalTarget, { readOnly: true });
    const sources = resolveLegacyWorkspaceSourcePaths(alias, {
      env: state.env,
      homedir: () => state.home,
    });
    const key = createHash("sha256").update(path.resolve(alias)).digest("hex");
    const local = state.statePath("workspace-attestations", `${key}.attested`);
    const historical = sources.stateDirAttestationPaths.find(
      (candidate) =>
        !candidate.startsWith(`${state.stateDir}${path.sep}`) &&
        path.basename(candidate) === `${key}.attested`,
    )!;
    const localClaims = [local, `${local}.doctor-importing`];
    const historicalClaims = [historical, `${historical}.doctor-importing`];
    for (const claim of [...localClaims, ...historicalClaims]) {
      await fs.mkdir(path.dirname(claim), { recursive: true });
      await fs.writeFile(claim, "openclaw-workspace-attestation:v1\n");
    }
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries: {
          main: { workspace: parent },
          ...(selected ? { other: { workspace: alias } } : {}),
        },
      },
    });
    const before = await readFiles([...localClaims, ...historicalClaims]);
    await uninstallWorkspaces(true);
    expect(await readFiles([...localClaims, ...historicalClaims])).toEqual(before);

    await uninstallWorkspaces();

    for (const claim of localClaims) {
      await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const claim of historicalClaims) {
      if (selected) {
        await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(await fs.readFile(claim, "utf8")).toBe("openclaw-workspace-attestation:v1\n");
      }
    }
    expect((await listWorkspaceStateAliases()).some((entry) => entry.workspacePath === alias)).toBe(
      false,
    );
    expect(await fs.readFile(notes, "utf8")).toBe("retain terminal workspace bytes");
    expect(await readWorkspaceStateSnapshot(finalTarget, { readOnly: true })).toEqual(setup);
  },
);

it.runIf(process.platform !== "win32").for([
  { removeContainer: false, terminalLink: false },
  { removeContainer: true, terminalLink: false },
  { removeContainer: false, terminalLink: true },
])(
  "retires nested registrations invalidated by a removed parent (container: $removeContainer, terminal link: $terminalLink)",
  async ({ removeContainer, terminalLink }) => {
    const state = await makeState();
    const target = state.path("target-parent");
    const container = state.path("alias-container");
    const parent = path.join(container, "parent-link");
    const alias = path.join(parent, "child");
    const child = path.join(target, "child");
    const direct = state.path("direct-link");
    const finalTarget = state.path("final-target");
    await fs.mkdir(target);
    if (terminalLink) {
      await fs.mkdir(finalTarget);
      await fs.symlink(finalTarget, child, "dir");
    } else {
      await fs.mkdir(child);
    }
    await fs.mkdir(container);
    await fs.symlink(target, parent, "dir");
    await fs.symlink(child, direct, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await readWorkspaceStateSnapshot(direct);
    const before = await readWorkspaceStateSnapshot(child, { readOnly: true });
    const markers = await writeAliasLegacyMarkers(state, alias);
    const canonicalClaims = [
      `${child}.attested`,
      `${child}.attested.doctor-importing`,
      ...(terminalLink
        ? [`${finalTarget}.attested`, `${finalTarget}.attested.doctor-importing`]
        : []),
    ];
    for (const claim of canonicalClaims) {
      await fs.writeFile(claim, "openclaw-workspace-attestation:v1\n");
    }
    const lexicalClaims = markers.filter((candidate) => !candidate.startsWith(parent));
    const retained = await readFiles(canonicalClaims);
    const beforeClaims = await readFiles(markers);
    await state.writeConfig({
      agents: { entries: { main: { workspace: removeContainer ? container : parent } } },
    });

    await uninstallWorkspaces(true);
    expect(await readFiles(markers)).toEqual(beforeClaims);
    expect(await readFiles(canonicalClaims)).toEqual(retained);
    expect((await listWorkspaceStateAliases()).some((entry) => entry.workspacePath === alias)).toBe(
      true,
    );
    await uninstallWorkspaces();

    await expect(fs.lstat(removeContainer ? container : parent)).rejects.toMatchObject({
      code: "ENOENT",
    });
    for (const claim of lexicalClaims) {
      await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readFiles(canonicalClaims)).toEqual(retained);
    expect(await readWorkspaceStateSnapshot(child, { readOnly: true })).toEqual(before);
    expect(await readWorkspaceStateSnapshot(direct, { readOnly: true })).toEqual(before);
    expect((await listWorkspaceStateAliases()).some((entry) => entry.workspacePath === alias)).toBe(
      false,
    );
    await fs.mkdir(alias, { recursive: true });
    await expectAliasCanBeReseeded(alias);
    expect(await readWorkspaceStateSnapshot(child, { readOnly: true })).toEqual(before);
  },
);

it.runIf(process.platform !== "win32")(
  "retires a removed parent alias without following its retained looping sibling marker",
  async () => {
    const state = await makeState();
    const parent = state.path("parent-link");
    const target = state.path("target-parent");
    const child = path.join(target, "child");
    const alias = path.join(parent, "child");
    await fs.mkdir(child, { recursive: true });
    await fs.symlink(target, parent, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const before = await readWorkspaceStateSnapshot(child, { readOnly: true });
    const markers = await writeAliasLegacyMarkers(state, alias);
    const loop = `${child}.attested`;
    await fs.unlink(loop);
    await fs.symlink(path.basename(loop), loop);
    await state.writeConfig({ agents: { entries: { main: { workspace: parent } } } });

    await uninstallWorkspaces();

    expect((await fs.lstat(loop)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(`${loop}.doctor-importing`, "utf8")).toBe(
      "openclaw-workspace-attestation:v1\n",
    );
    for (const claim of markers.filter((candidate) => !candidate.startsWith(parent))) {
      await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readWorkspaceStateSnapshot(child, { readOnly: true })).toEqual(before);
    await fs.mkdir(alias, { recursive: true });
    await expect(
      readWorkspaceStateSnapshot(alias, { checkLegacySources: true }),
    ).resolves.toMatchObject({ setupExists: false });
  },
);

it.runIf(process.platform !== "win32").for([
  { leafFirst: false, failParent: false },
  { leafFirst: true, failParent: false },
  { leafFirst: false, failParent: true },
])(
  "keeps selected leaf cleanup separate from parent alias retirement (leaf first: $leafFirst, parent fails: $failParent)",
  async ({ leafFirst, failParent }) => {
    const state = await makeState();
    const target = state.path("target-parent");
    const parent = state.path("parent-link");
    const child = path.join(target, "child");
    const alias = path.join(parent, "child");
    const finalTarget = state.path("final-workspace");
    await fs.mkdir(target);
    await fs.mkdir(finalTarget);
    await fs.symlink(target, parent, "dir");
    await fs.symlink(finalTarget, child, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const before = await readWorkspaceStateSnapshot(finalTarget, { readOnly: true });
    const markers = await writeAliasLegacyMarkers(state, alias);
    const finalClaim = `${finalTarget}.attested`;
    await fs.writeFile(finalClaim, "openclaw-workspace-attestation:v1\n");
    await writeWorkspacePair(state, leafFirst ? alias : parent, leafFirst ? parent : alias);
    const rm = fs.rm;
    const removal = vi.spyOn(fs, "rm").mockImplementation(async (entry, options) => {
      if (failParent && entry === parent) {
        throw Object.assign(new Error("parent removal denied"), { code: "EACCES" });
      }
      return rm(entry, options);
    });
    try {
      if (failParent) {
        await expect(uninstallWorkspaces()).rejects.toThrow("parent removal denied");
      } else {
        await uninstallWorkspaces();
      }
    } finally {
      removal.mockRestore();
    }

    await expect(fs.lstat(child)).rejects.toMatchObject({ code: "ENOENT" });
    for (const claim of markers) {
      const physical = claim.startsWith(parent) ? `${child}${claim.slice(alias.length)}` : claim;
      await expect(fs.lstat(physical)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fs.readFile(finalClaim, "utf8")).toBe("openclaw-workspace-attestation:v1\n");
    expect(await readWorkspaceStateSnapshot(finalTarget, { readOnly: true })).toEqual(before);
  },
);

it.runIf(process.platform !== "win32").each([false, true])(
  "settles a nested alias after the first successful lookup removal (first fails: %s)",
  async (failFirst) => {
    const state = await makeState();
    const target = state.path("target-parent");
    const second = state.path("second-link");
    const first = state.path("first-link");
    const alias = path.join(first, "child");
    const child = path.join(target, "child");
    const direct = state.path("direct-link");
    await fs.mkdir(child, { recursive: true });
    await fs.symlink(target, second, "dir");
    await fs.symlink(second, first, "dir");
    await fs.symlink(child, direct, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await readWorkspaceStateSnapshot(direct);
    const before = await readWorkspaceStateSnapshot(child, { readOnly: true });
    const markers = await writeAliasLegacyMarkers(state, alias);
    const canonicalClaims = [`${child}.attested`, `${child}.attested.doctor-importing`];
    const retained = await readFiles(canonicalClaims);
    const lexicalClaims = markers.filter((candidate) => !candidate.startsWith(first));
    await writeWorkspacePair(state, first, second);
    const rm = fs.rm;
    const removal = vi.spyOn(fs, "rm").mockImplementation(async (entry, options) => {
      if (failFirst && entry === first) {
        throw Object.assign(new Error("first removal denied"), { code: "EACCES" });
      }
      return rm(entry, options);
    });
    try {
      if (failFirst) {
        await expect(uninstallWorkspaces()).rejects.toThrow("first removal denied");
      } else {
        await uninstallWorkspaces();
      }
    } finally {
      removal.mockRestore();
    }
    await expect(fs.lstat(second)).rejects.toMatchObject({ code: "ENOENT" });
    if (failFirst) {
      expect((await fs.lstat(first)).isSymbolicLink()).toBe(true);
    } else {
      await expect(fs.lstat(first)).rejects.toMatchObject({ code: "ENOENT" });
    }
    for (const claim of lexicalClaims) {
      await expect(fs.lstat(claim)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readFiles(canonicalClaims)).toEqual(retained);
    expect(await readWorkspaceStateSnapshot(child, { readOnly: true })).toEqual(before);
    expect(await readWorkspaceStateSnapshot(direct, { readOnly: true })).toEqual(before);
    expect((await listWorkspaceStateAliases()).some((entry) => entry.workspacePath === alias)).toBe(
      false,
    );
    await fs.mkdir(failFirst ? second : first);
    await fs.mkdir(alias);
    await expectAliasCanBeReseeded(alias);
  },
);

it.runIf(process.platform === "win32")(
  "removes case-equivalent Windows workspace selections once and retires both spellings",
  async (context) => {
    const state = await makeState();
    const workspace = state.path("MixedCaseWorkspace");
    const equivalent = state.path("mixedcaseworkspace");
    await fs.mkdir(workspace);
    const [actual, alternate] = await Promise.all([
      fs.stat(workspace),
      fs.stat(equivalent).catch(() => undefined),
    ]);
    if (!alternate || actual.dev !== alternate.dev || actual.ino !== alternate.ino) {
      context.skip();
      return;
    }
    await mergeWorkspaceSetupState(workspace, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const markers = [
      ...(await writeAliasLegacyMarkers(state, workspace)),
      ...(await writeAliasLegacyMarkers(state, equivalent)),
    ];
    await writeWorkspacePair(state, workspace, equivalent);
    const removals = vi.spyOn(fs, "rm");

    await uninstallWorkspaces();

    expect(
      removals.mock.calls.filter(
        ([target]) => String(target).toLowerCase() === workspace.toLowerCase(),
      ),
    ).toHaveLength(1);
    await expect(fs.lstat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    for (const marker of markers) {
      await expect(fs.lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect((await readWorkspaceStateSnapshot(workspace, { readOnly: true })).setupExists).toBe(
      false,
    );
  },
);

it.runIf(process.platform !== "win32").each([false, true])(
  "retires a removed alias when its selected target cannot be removed (link first: %s)",
  async (linkFirst) => {
    const state = await makeState();
    const target = state.path("target-workspace");
    const alias = state.path("workspace-link");
    await fs.mkdir(target);
    await fs.symlink(target, alias, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const before = await readWorkspaceStateSnapshot(target, { readOnly: true });
    const markers = await writeAliasLegacyMarkers(state, alias);
    const targetMarker = `${target}.attested`;
    await fs.writeFile(targetMarker, "openclaw-workspace-attestation:v1\n");
    await writeWorkspacePair(state, linkFirst ? alias : target, linkFirst ? target : alias);
    const rm = fs.rm;
    const removal = vi.spyOn(fs, "rm").mockImplementation(async (entry, options) => {
      if (entry === target) {
        throw Object.assign(new Error("target removal denied"), { code: "EACCES" });
      }
      return rm(entry, options);
    });
    try {
      await expect(uninstallWorkspaces()).rejects.toThrow("target removal denied");
    } finally {
      removal.mockRestore();
    }

    await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
    for (const marker of markers) {
      await expect(fs.lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fs.readFile(targetMarker, "utf8")).toBe("openclaw-workspace-attestation:v1\n");
    expect(await readWorkspaceStateSnapshot(target, { readOnly: true })).toEqual(before);
    await fs.mkdir(alias);
    await expectAliasCanBeReseeded(alias);
  },
);

it.skipIf(process.platform === "win32")(
  "retires three alias spellings including an old-target binding on a case-insensitive volume",
  async (context) => {
    const state = await makeState();
    const target = state.path("case-alias-target");
    const oldTarget = state.path("old-case-alias-target");
    const actual = state.path("Workspace-Link");
    const requested = state.path("workspace-link");
    const third = state.path("WORKSPACE-LINK");
    const liveAlias = state.path("live-case-alias");
    await fs.mkdir(target);
    await fs.mkdir(oldTarget);
    await fs.symlink(oldTarget, actual, "dir");
    const actualStat = await fs.lstat(actual, { bigint: true });
    const requestedStat = await fs.lstat(requested, { bigint: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    });
    if (
      !requestedStat ||
      requestedStat.dev !== actualStat.dev ||
      requestedStat.ino !== actualStat.ino
    ) {
      context.skip();
      return;
    }
    const thirdStat = await fs.lstat(third, { bigint: true });
    expect(thirdStat.dev).toBe(actualStat.dev);
    expect(thirdStat.ino).toBe(actualStat.ino);
    await mergeWorkspaceSetupState(third, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await fs.symlink(oldTarget, liveAlias, "dir");
    await mergeWorkspaceSetupState(liveAlias, {});
    const oldBefore = await readWorkspaceStateSnapshot(oldTarget, { readOnly: true });
    await fs.unlink(actual);
    await fs.symlink(target, actual, "dir");
    await mergeWorkspaceSetupState(actual, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const before = await readWorkspaceStateSnapshot(target, { readOnly: true });
    const markers = [
      ...(await writeAliasLegacyMarkers(state, actual)),
      ...(await writeAliasLegacyMarkers(state, requested)),
      ...(await writeAliasLegacyMarkers(state, third)),
    ];
    expect(
      new Set(markers.filter((marker) => marker.startsWith(state.stateDir + path.sep))).size,
    ).toBe(6);
    expect(
      (await listWorkspaceStateAliases({ env: state.env })).map((alias) => alias.workspacePath),
    ).toEqual(expect.arrayContaining([actual, third, liveAlias]));
    await state.writeConfig({ agents: { entries: { main: { workspace: requested } } } });

    await uninstallWorkspaces(true);
    expect((await fs.lstat(actual)).isSymbolicLink()).toBe(true);
    for (const marker of markers) {
      await expect(fs.access(marker)).resolves.toBeUndefined();
    }
    await uninstallWorkspaces();
    await expect(fs.lstat(actual)).rejects.toMatchObject({ code: "ENOENT" });
    for (const marker of markers) {
      await expect(fs.lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readWorkspaceStateSnapshot(target, { readOnly: true })).toEqual(before);
    expect(await readWorkspaceStateSnapshot(oldTarget, { readOnly: true })).toEqual(oldBefore);
    const aliases = (await listWorkspaceStateAliases({ env: state.env })).map(
      (alias) => alias.workspacePath,
    );
    expect(aliases).not.toContain(third);
    expect(aliases).toContain(liveAlias);
    expect((await fs.lstat(liveAlias)).isSymbolicLink()).toBe(true);
    await fs.mkdir(actual);
    await expect(
      readWorkspaceStateSnapshot(third, { checkLegacySources: true }),
    ).resolves.toMatchObject({ setupExists: false });
    await expect(
      mergeWorkspaceSetupState(third, { bootstrapSeededAt: "2026-01-02T00:00:00.000Z" }),
    ).resolves.toMatchObject({ bootstrapSeededAt: "2026-01-02T00:00:00.000Z" });
    expect(await readWorkspaceStateSnapshot(target, { readOnly: true })).toEqual(before);
    expect(await readWorkspaceStateSnapshot(oldTarget, { readOnly: true })).toEqual(oldBefore);
  },
);

it.runIf(process.platform !== "win32")(
  "retires lexical legacy markers for a workspace below a parent alias",
  async () => {
    const state = await makeState();
    const parent = state.path("real-parent");
    const alias = state.path("parent-alias");
    const workspace = path.join(alias, "workspace");
    await fs.mkdir(path.join(parent, "workspace"), { recursive: true });
    await fs.symlink(parent, alias, "dir");
    await state.writeConfig({ agents: { entries: { main: { workspace } } } });
    const markers = resolveLegacyWorkspaceSourcePaths(workspace, {
      env: state.env,
    }).stateDirAttestationPaths.filter((candidate) =>
      candidate.startsWith(state.stateDir + path.sep),
    );
    expect(markers).toHaveLength(2);
    for (const marker of markers) {
      await fs.mkdir(path.dirname(marker), { recursive: true });
      await fs.writeFile(marker, "openclaw-workspace-attestation:v1\n");
      await fs.writeFile(`${marker}.doctor-importing`, "openclaw-workspace-attestation:v1\n");
    }
    await expect(assertNoUnmigratedWorkspaceState({ workspaceDir: workspace })).rejects.toThrow();
    await uninstallWorkspaces();
    for (const marker of markers) {
      await expect(fs.lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.lstat(`${marker}.doctor-importing`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    await expect(
      assertNoUnmigratedWorkspaceState({ workspaceDir: workspace }),
    ).resolves.toBeUndefined();
    await fs.mkdir(workspace);
    await expect(
      mergeWorkspaceSetupState(workspace, { bootstrapSeededAt: "2026-01-01T00:00:00.000Z" }),
    ).resolves.toMatchObject({ bootstrapSeededAt: "2026-01-01T00:00:00.000Z" });
    expect(await fs.readFile(state.configPath, "utf8")).toContain(workspace);
  },
);

it.runIf(process.platform !== "win32").each([false, true])(
  "retires an alias removed by its selected parent while preserving its external target (link first: %s)",
  async (linkFirst) => {
    const state = await makeState();
    const container = state.path("container");
    const target = state.path("external-workspace");
    const alias = path.join(container, "link");
    await fs.mkdir(container);
    await fs.mkdir(target);
    await fs.symlink(target, alias, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    const legacyMarkers = await writeAliasLegacyMarkers(state, alias);
    const before = await readWorkspaceStateSnapshot(target, { readOnly: true });
    await writeWorkspacePair(state, linkFirst ? alias : container, linkFirst ? container : alias);
    await uninstallWorkspaces();
    await expect(fs.lstat(container)).rejects.toMatchObject({ code: "ENOENT" });
    for (const marker of legacyMarkers) {
      await expect(fs.lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await readWorkspaceStateSnapshot(target, { readOnly: true })).toEqual(before);
    await fs.mkdir(alias, { recursive: true });
    await expectAliasCanBeReseeded(alias);
    expect(await readWorkspaceStateSnapshot(target, { readOnly: true })).toEqual(before);
  },
);

it.runIf(process.platform !== "win32").each([
  { linkFirst: false, inside: false },
  { linkFirst: true, inside: false },
  { linkFirst: false, inside: true },
  { linkFirst: true, inside: true },
])(
  "settles a selected link's removed target (link first: $linkFirst, inside: $inside)",
  async ({ linkFirst, inside }) => {
    const state = await makeState();
    const parent = state.path("parent");
    const target = path.join(parent, "target");
    const alias = inside ? path.join(parent, "target-link") : state.path("target-link");
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(target, alias, "dir");
    await mergeWorkspaceSetupState(alias, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await writeWorkspacePair(state, linkFirst ? alias : parent, linkFirst ? parent : alias);
    await uninstallWorkspaces();
    await expect(fs.lstat(parent)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.lstat(alias)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readWorkspaceStateSnapshot(target, { readOnly: true })).setupExists).toBe(false);
    await fs.mkdir(target, { recursive: true });
    await expect(
      mergeWorkspaceSetupState(target, { bootstrapSeededAt: "2026-01-02T00:00:00.000Z" }),
    ).resolves.toMatchObject({ bootstrapSeededAt: "2026-01-02T00:00:00.000Z" });
  },
);

it.runIf(process.platform !== "win32").each([false, true])(
  "cleans child metadata after another selection removes its parent alias (container: %s)",
  async (container) => {
    const state = await makeState();
    const parent = state.path("real-parent");
    const child = path.join(parent, "child");
    const selectedContainer = state.path("selected-parent");
    const alias = container ? path.join(selectedContainer, "link") : selectedContainer;
    await fs.mkdir(child, { recursive: true });
    if (container) {
      await fs.mkdir(selectedContainer);
    }
    await fs.symlink(parent, alias, "dir");
    const requestedChild = path.join(alias, "child");
    await mergeWorkspaceSetupState(child, { setupCompletedAt: "2026-01-01T00:00:00.000Z" });
    await writeWorkspacePair(state, selectedContainer, requestedChild);
    const sibling = `${child}.attested`;
    const claim = `${sibling}.doctor-importing`;
    for (const marker of [sibling, claim]) {
      await fs.writeFile(marker, "openclaw-workspace-attestation:v1\n");
    }
    await uninstallWorkspaces();
    for (const removed of [selectedContainer, child, sibling, claim]) {
      await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect((await readWorkspaceStateSnapshot(child, { readOnly: true })).setupExists).toBe(false);
    await expect(
      assertNoUnmigratedWorkspaceState({ workspaceDir: child }),
    ).resolves.toBeUndefined();
    await fs.mkdir(child);
    await expect(
      mergeWorkspaceSetupState(child, { bootstrapSeededAt: "2026-01-02T00:00:00.000Z" }),
    ).resolves.toMatchObject({ bootstrapSeededAt: "2026-01-02T00:00:00.000Z" });
    expect(await fs.readFile(state.configPath, "utf8")).toContain(requestedChild);
  },
);

it.runIf(process.platform !== "win32").for(["sole", "self", "pair", "reverse-pair"] as const)(
  "workspace-only uninstall removes a %s cycle and preserves real session data",
  async (kind) => {
    const state = await makeState();
    const loop = state.path("looping-workspace");
    const healthy = state.path("healthy-workspace");
    const peer = state.path("loop-peer");
    const paired = kind === "pair" || kind === "reverse-pair";
    await fs.symlink(paired ? peer : loop, loop, "dir");
    if (paired) {
      await fs.symlink(loop, peer, "dir");
    }
    await fs.mkdir(healthy);
    const { session, entry } = await seedClosedSession(
      state,
      "agent:main:retained",
      "retained-session",
    );
    await state.writeConfig({
      agents: {
        ownership: "explicit",
        entries:
          kind === "sole"
            ? { main: { workspace: loop } }
            : paired
              ? {
                  main: { workspace: kind === "pair" ? loop : peer },
                  other: { workspace: kind === "pair" ? peer : loop },
                  healthy: { workspace: healthy },
                }
              : { main: { workspace: loop }, other: { workspace: healthy } },
      },
    });
    const configBefore = await fs.readFile(state.configPath);
    await uninstallWorkspaces(true);
    expect((await fs.lstat(loop)).isSymbolicLink()).toBe(true);
    await uninstallWorkspaces();
    for (const removed of [
      loop,
      ...(paired ? [peer] : []),
      ...(kind === "sole" ? [] : [healthy]),
    ]) {
      await expect(fs.lstat(removed)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(await fs.readFile(state.configPath)).toEqual(configBefore);
    expect(loadSessionEntry(session)).toMatchObject(entry);
  },
);

it.runIf(process.platform !== "win32")(
  "refuses remaining cycle removal after an already removed link is replaced",
  async () => {
    const state = await makeState();
    const first = state.path("cycle-first");
    const second = state.path("cycle-second");
    const replacement = state.path("replacement");
    await fs.mkdir(replacement);
    await fs.symlink(second, first, "dir");
    await fs.symlink(first, second, "dir");
    await writeWorkspacePair(state, first, second);
    const config = await fs.readFile(state.configPath);
    const remove = fs.rm;
    vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
      await remove(target, options);
      if (target === first) {
        await fs.symlink(replacement, first, "dir");
      }
    });
    await expect(uninstallWorkspaces()).rejects.toThrow("Workspace cycle path changed");
    expect(await fs.readlink(first)).toBe(replacement);
    expect(await fs.readlink(second)).toBe(first);
    expect(await fs.readFile(state.configPath)).toEqual(config);
  },
);

it.runIf(process.platform !== "win32")(
  "keeps a cyclic plugin directory under a real workspace strict",
  async () => {
    const state = await makeState();
    const workspace = state.path("real-workspace");
    const extensions = path.join(workspace, ".openclaw", "extensions");
    await fs.mkdir(path.dirname(extensions), { recursive: true });
    await fs.symlink(extensions, extensions, "dir");
    const notes = path.join(workspace, "MEMORY.md");
    await fs.writeFile(notes, "retained workspace notes");
    await state.writeConfig({ agents: { entries: { main: { workspace } } } });
    await expectWorkspaceRefusalPreserves(
      [state.configPath, notes],
      "Cannot verify retained plugin resources",
    );
    expect(await fs.readlink(extensions)).toBe(extensions);
  },
);

it.runIf(process.platform !== "win32")(
  "does not treat a long finite workspace link chain as a proven cycle",
  async () => {
    const state = await makeState();
    const target = state.path("finite-target");
    await fs.mkdir(target);
    const notes = path.join(target, "MEMORY.md");
    await fs.writeFile(notes, "retained finite target");
    let selected = target;
    for (let index = 0; index < 80; index++) {
      const link = state.path(`finite-link-${index}`);
      await fs.symlink(selected, link, "dir");
      selected = link;
    }
    await state.writeConfig({ agents: { entries: { main: { workspace: selected } } } });
    await expectWorkspaceRefusalPreserves(
      [state.configPath, notes],
      "Cannot verify retained plugin resources",
    );
    expect((await fs.lstat(selected)).isSymbolicLink()).toBe(true);
  },
);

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
      const state = await makeDefaultWorkspaceState();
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
          if (!isWindowsLinkPermissionError(error)) {
            throw error;
          }
          context.skip();
          return;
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
    const state = await makeDefaultWorkspaceState();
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
    const state = await makeDefaultWorkspaceState();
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
      if (!isWindowsLinkPermissionError(error)) {
        throw error;
      }
      context.skip();
      return;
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
    const state = await makeDefaultWorkspaceState();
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
        if (!isWindowsLinkPermissionError(error)) {
          throw error;
        }
        context.skip();
        return;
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
    const state = await makeDefaultWorkspaceState();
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
        if (!isWindowsLinkPermissionError(error)) {
          throw error;
        }
        context.skip();
        return;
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
    const state = await makeDefaultWorkspaceState();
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
    const state = await makeDefaultWorkspaceState();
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
