import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { repairAppGatewayInstall } from "../cli/daemon-cli/launchd-recovery.js";
import { registerUpdateCli } from "../cli/update-cli.js";
import * as launchdExec from "../daemon/launchd-exec.js";
import * as launchdInstall from "../daemon/launchd-install.js";
import {
  buildLaunchAgentPlist,
  readLaunchAgentProgramArgumentsFromFile,
} from "../daemon/launchd-plist.js";
import * as launchdRuntime from "../daemon/launchd-runtime.js";
import { resolveLaunchAgentPlistPath } from "../daemon/launchd-service-files.js";
import * as launchdSystem from "../daemon/launchd-system.js";
import * as runtimePaths from "../daemon/runtime-paths.js";
import {
  commitDaemonRuntimePin,
  readDaemonRuntimePin,
  withDaemonRuntimePinMigration,
} from "../daemon/runtime-pin-state.js";
import { restoreAppGatewayLauncher, stageGatewayBunLaunchAgent } from "../daemon/service.js";
import * as supervision from "../infra/gateway-supervision.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import { SqliteWorkerBroker } from "../infra/sqlite-worker-broker.js";
import { defaultRuntime } from "../runtime.js";
import { createNullWriter } from "../shared/null-writer.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { VERSION } from "../version.js";
import type * as AttachLauncherModule from "./attach-launcher.js";

const mocks = vi.hoisted(() => ({
  root: "",
  buildId: "new-build",
  check: vi.fn(),
  attach: vi.fn(),
}));
vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => mocks.root,
}));
vi.mock("../infra/install-owner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/install-owner.js")>()),
  readInstallOwner: async () => ({ owner: "macos-app" }),
}));
vi.mock("../infra/update-git-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-git-runtime.js")>()),
  readBuiltGatewayBuildId: async (root: string) =>
    root === mocks.root ? mocks.buildId : "old-build",
}));
vi.mock("./release-commands.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./release-commands.js")>()),
  runCheckRelease: mocks.check,
}));
vi.mock("./attach-launcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./attach-launcher.js")>()),
  attachLauncher: mocks.attach,
}));
import { UPGRADE_WORK_PREFIX } from "../state/state-upgrade-receipts.js";
import { isManagedReleaseLauncher, writeLauncher } from "./launcher.js";
import { publishAppRelease } from "./publish-app.js";
import {
  acquireUpdateLock,
  readTrial,
  readUpdateLock,
  resolvePrefix,
  switchLink,
  writeTrial,
  type Trial,
} from "./store.js";

let state: string | undefined;
beforeEach(() => {
  mocks.check.mockReset();
  mocks.attach.mockReset();
  mocks.buildId = "new-build";
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (state) {
    await fs.rm(state, { recursive: true, force: true });
  }
});

it("restores an empty launcher when resuming a pending app trial", async () => {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: state };
  const prefix = resolvePrefix(env);
  mocks.root = path.join(state, "runtime/new-build/lib/node_modules/openclaw");
  const serving = path.join(state, "runtime/old-build/lib/node_modules/openclaw");
  const release = path.join(prefix, "releases/new-build/openclaw");
  await Promise.all([serving, release].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.symlink(path.relative(prefix, serving), path.join(prefix, "openclaw"));
  const pending: Trial = {
    v: 2,
    runId: "f3b0dfd0-263f-4ed5-b809-fab5661ad036",
    phase: "pending",
    target: path.relative(prefix, release),
    previous: path.relative(prefix, serving),
    version: VERSION,
    buildId: "new-build",
    attempts: 0,
    createdAt: 0,
  };
  await writeTrial(pending, prefix);
  const launcher = await writeLauncher(prefix);
  await fs.truncate(launcher);

  await expect(publishAppRelease(env)).resolves.toEqual(pending);
  expect(await isManagedReleaseLauncher(launcher, env)).toBe(true);
  expect(mocks.check).not.toHaveBeenCalled();
  expect(await readTrial(prefix)).toEqual(pending);
});

function shift(years: number) {
  const [year, month, day] = VERSION.split(/[.-]/u).map(Number);
  return `${year! + years}.${month}.${day}`;
}

async function publishTrial(env: NodeJS.ProcessEnv) {
  const trial = await publishAppRelease(env);
  if (trial.phase === "kept") {
    throw new Error("expected a published trial");
  }
  return trial;
}

it.each(["pending", "trial", "restoring"] as const)(
  "refuses publishAppRelease with HOLD when a historical upgrade plan exists even for a matching-build %s trial",
  async (phase) => {
    state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-hold-"));
    const env = { ...process.env, OPENCLAW_STATE_DIR: state };
    const prefix = resolvePrefix(env);
    mocks.root = path.join(state, "runtime/new-build/lib/node_modules/openclaw");
    const serving = path.join(state, "runtime/old-build/lib/node_modules/openclaw");
    const release = path.join(prefix, "releases/new-build/openclaw");
    await Promise.all([serving, release].map((dir) => fs.mkdir(dir, { recursive: true })));
    await fs.symlink(path.relative(prefix, serving), path.join(prefix, "openclaw"));
    const existing: Trial = {
      v: 2,
      runId: "f3b0dfd0-263f-4ed5-b809-fab5661ad036",
      phase,
      target: path.relative(prefix, release),
      previous: path.relative(prefix, serving),
      version: VERSION,
      buildId: "new-build",
      attempts: 0,
      createdAt: 0,
    };
    await writeTrial(existing, prefix);

    const workDir = path.join(state, `${UPGRADE_WORK_PREFIX}2026.11.10-app`);
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(
      path.join(workDir, "plan.json"),
      JSON.stringify({ appVersion: "2026.11.10", ops: [] }),
    );

    await expect(publishAppRelease(env)).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    expect(mocks.check).not.toHaveBeenCalled();
    expect(await readTrial(prefix)).toEqual(existing);
  },
);

async function seedPublication(converted = false) {
  state = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-publish-app-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", state);
  vi.stubEnv("OPENCLAW_LAUNCHER_IPC", "");
  const env = process.env;
  const prefix = resolvePrefix(env);
  mocks.root = path.join(state, "runtime", mocks.buildId, "lib/node_modules/openclaw");
  const serving = converted
    ? path.join(prefix, "releases/old-build/openclaw")
    : path.join(state, "old/openclaw");
  await fs.mkdir(mocks.root, { recursive: true });
  await fs.writeFile(path.join(mocks.root, "package.json"), "{}");
  await fs.mkdir(serving, { recursive: true });
  await fs.mkdir(prefix, { recursive: true });
  await fs.symlink(serving, path.join(prefix, "openclaw"));
  mocks.check.mockResolvedValue({ ok: true });
  mocks.attach.mockResolvedValue({ previous: path.relative(prefix, serving) });
  return { env, prefix };
}

it("keeps a newer serving release instead of arming its bundled build", async () => {
  const { env, prefix } = await seedPublication();
  const serving = await fs.realpath(path.join(prefix, "openclaw"));
  await fs.writeFile(path.join(serving, "package.json"), JSON.stringify({ version: shift(1) }));

  await expect(publishAppRelease(env)).resolves.toEqual({ phase: "kept" });
  expect(await readTrial(prefix)).toBeNull();
  expect(await fs.realpath(path.join(prefix, "openclaw"))).toBe(serving);
  await expect(fs.stat(path.join(prefix, "releases/new-build"))).rejects.toThrow();
  expect(mocks.check).not.toHaveBeenCalled();
  expect(mocks.attach).not.toHaveBeenCalled();
  expect(await readUpdateLock(prefix)).toBeNull();
});

it.each([
  ["the same version", () => VERSION],
  ["an older version", () => shift(-1)],
])("hands off when the serving release has %s", async (_label, version) => {
  const { env, prefix } = await seedPublication();
  const serving = await fs.realpath(path.join(prefix, "openclaw"));
  await fs.writeFile(path.join(serving, "package.json"), JSON.stringify({ version: version() }));

  const pending = await publishTrial(env);
  expect(pending).toMatchObject({ phase: "pending", buildId: "new-build", version: VERSION });
  expect(await readTrial(prefix)).toEqual(pending);
  expect(mocks.attach).toHaveBeenCalledOnce();
});

it("refuses a held update lock without publishing a trial", async () => {
  const { env, prefix } = await seedPublication();
  const lock = await acquireUpdateLock({ runId: "ordinary-update", deadlineMs: 60_000 }, prefix);
  if (!lock.acquired) {
    throw new Error("fixture lock was not acquired");
  }
  try {
    await expect(publishAppRelease(env)).rejects.toThrow(
      "Update ordinary-update is already running.",
    );
    expect(await readTrial(prefix)).toBeNull();
    expect(mocks.check).not.toHaveBeenCalled();
  } finally {
    await lock.release();
  }
});

it("publishes the same app release after an interrupted copy", async () => {
  const { env, prefix } = await seedPublication();
  const copy = vi.spyOn(fs, "cp").mockImplementationOnce(async (_source, destination) => {
    await fs.mkdir(String(destination));
    await fs.writeFile(path.join(String(destination), "partial"), "");
    throw new Error("copy interrupted");
  });
  await expect(publishAppRelease(env)).rejects.toThrow("copy interrupted");

  await expect(publishAppRelease(env)).resolves.toMatchObject({ phase: "pending" });
  expect(copy).toHaveBeenCalledTimes(2);
  expect(await fs.readdir(path.join(prefix, "releases/new-build/openclaw"))).toEqual([
    "package.json",
  ]);
});

it("serializes racing app publications and preserves the first trial", async () => {
  const { env, prefix } = await seedPublication();
  const checking = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  mocks.check.mockImplementationOnce(async () => {
    checking.resolve();
    await proceed.promise;
    return { ok: true };
  });
  const first = publishTrial(env);
  try {
    await checking.promise;
    const lock = await readUpdateLock(prefix);
    mocks.buildId = "other-build";
    await expect(publishAppRelease(env)).rejects.toThrow(
      `Update ${lock!.runId} is already running.`,
    );
  } finally {
    proceed.resolve();
    await first.catch(() => undefined);
  }
  const pending = await first;
  expect(await readUpdateLock(prefix)).toBeNull();
  expect(await readTrial(prefix)).toEqual(pending);
  const replacement = await publishTrial(env);
  expect(replacement).toMatchObject({ phase: "pending", buildId: "other-build" });
  expect(replacement.runId).not.toBe(pending.runId);
  await writeTrial({ ...replacement, phase: "trial" }, prefix);
  mocks.buildId = "third-build";
  await expect(publishAppRelease(env)).rejects.toThrow(
    `Update ${replacement.runId} is already running.`,
  );
  expect(await readUpdateLock(prefix)).toBeNull();
});

async function seedDirectAppGateway() {
  const { env, prefix } = await seedPublication(true);
  const stateDir = path.dirname(prefix);
  vi.stubEnv("HOME", stateDir);
  vi.stubEnv("OPENCLAW_LAUNCHD_LABEL", "org.openclaw.test-launcher");
  vi.spyOn(supervision, "assertGatewayServiceMutationAllowed").mockImplementation(() => {});
  vi.spyOn(launchdSystem, "assertNoSystemLaunchDaemonOwnership").mockResolvedValue();
  const trial = { ...(await publishTrial(env)), phase: "restoring" } as const;
  await writeTrial(trial, prefix);
  const launcher = await writeLauncher(prefix);
  const direct = path.join(mocks.root, "dist", "index.js");
  await fs.mkdir(path.dirname(direct));
  await fs.writeFile(direct, "");
  const plistPath = resolveLaunchAgentPlistPath(env);
  const environment = {
    OPENCLAW_SERVICE_MARKER: "openclaw",
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(stateDir, "custom.json"),
  };
  const savedScope = { kind: "gateway", env: { ...env, ...environment } } as const;
  await fs.mkdir(path.dirname(plistPath), { recursive: true });
  const writeCommand = (
    programArguments: string[],
    sqliteLibrary?: string,
    workingDirectory?: string,
  ) =>
    fs.writeFile(
      plistPath,
      buildLaunchAgentPlist({
        label: env.OPENCLAW_LAUNCHD_LABEL!,
        programArguments,
        workingDirectory,
        environment: { ...environment, OPENCLAW_SQLITE_LIBRARY: sqliteLibrary },
        stdoutPath: "/dev/null",
        stderrPath: "/dev/null",
      }),
    );
  return {
    env,
    prefix,
    trial,
    launcher,
    direct,
    plistPath,
    environment,
    stateDir,
    savedScope,
    writeCommand,
  };
}

it.runIf(process.platform === "darwin").each(["service", "shell"] as const)(
  "reattaches the saved app service when resuming a trial with a pin for the %s config",
  async (pinOwner) => {
    const {
      env,
      prefix,
      trial,
      launcher,
      direct,
      plistPath,
      environment,
      stateDir,
      savedScope,
      writeCommand,
    } = await seedDirectAppGateway();
    const installedNode = resolveTestNodeExecPath();
    const pin = {
      runtime: "node",
      path: pinOwner === "service" ? installedNode : path.join(stateDir, "node"),
    } as const;
    const selectNode = vi
      .spyOn(runtimePaths, "resolveReplacementServiceNode")
      .mockResolvedValue(installedNode);
    const programArguments = [pin.path, direct, "gateway"];
    const scope = { kind: "gateway", env: pinOwner === "service" ? savedScope.env : env } as const;
    await withDaemonRuntimePinMigration(scope.env, () => {
      commitDaemonRuntimePin(
        scope,
        { expected: readDaemonRuntimePin(scope, null), pin },
        { programArguments },
      );
    });
    await writeCommand(programArguments);
    vi.spyOn(supervision, "resolveGatewayServiceMutationError").mockReturnValue(null);
    vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
    let stagedNode: string | undefined;
    let enabled = false;
    vi.spyOn(launchdExec, "execLaunchctl").mockImplementation(async ([command]) => {
      if (command === "print-disabled") {
        const stdout = `"${env.OPENCLAW_LAUNCHD_LABEL}" => ${enabled ? "enabled" : "disabled"}`;
        return { code: 0, stdout, stderr: "", termination: "exit" };
      }
      if (command === "enable" || command === "disable") {
        enabled = command === "enable";
        return { code: 0, stdout: "", stderr: "", termination: "exit" };
      }
      if (command === "bootstrap") {
        stagedNode = (await readLaunchAgentProgramArgumentsFromFile(plistPath))
          ?.programArguments[0];
        return { code: 1, stdout: "", stderr: "fixture bootstrap refusal", termination: "exit" };
      }
      if (command === "print" || command === "bootout" || command === "kickstart") {
        return { code: 113, stdout: "", stderr: "Could not find service", termination: "exit" };
      }
      throw new Error(`Unexpected launchctl command: ${command}`);
    });
    const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
    vi.spyOn(defaultRuntime, "exit").mockImplementation(() => {});
    const original = await fs.readFile(plistPath);
    const previousPin = readDaemonRuntimePin(scope, { programArguments });
    if (pinOwner === "shell") {
      const unusable = path.join(stateDir, "unsupported", "node");
      await fs.mkdir(path.dirname(unusable));
      await fs.writeFile(unusable, "#!/bin/sh\nprintf 'v18.0.0\\n'\n", { mode: 0o755 });
      selectNode.mockResolvedValueOnce(unusable);
      await expect(repairAppGatewayInstall(true)).resolves.toBe(true);
      expect(stagedNode).toBeUndefined();
      expect(output).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: false,
          error: expect.stringContaining("cannot run OpenClaw"),
        }),
      );
    }
    await expect(repairAppGatewayInstall(true)).resolves.toBe(true);
    expect(output).toHaveBeenCalledWith(
      expect.objectContaining({
        ok: false,
        error: expect.stringContaining("fixture bootstrap refusal"),
      }),
    );
    expect(await fs.readFile(plistPath)).toEqual(original);
    expect(enabled).toBe(false);
    expect(readDaemonRuntimePin(scope, { programArguments })).toEqual(previousPin);
    expect(stagedNode).toBe(installedNode);
    if (pinOwner === "shell") {
      await fs.symlink(installedNode, pin.path);
    }
    const runtimePath = path.join(stateDir, "runtime", "service", "bun");
    await expect(publishAppRelease(env, runtimePath)).resolves.toEqual(trial);
    await expect(stageGatewayBunLaunchAgent({ env, runtimePath })).resolves.toBe(true);
    expect(await readTrial(prefix)).toEqual(trial);
    const saved = await readLaunchAgentProgramArgumentsFromFile(plistPath);
    expect(saved).toMatchObject({
      programArguments: [pin.path, launcher, "gateway"],
      environment,
    });
    expect(readDaemonRuntimePin(savedScope, saved).stored).toBe(pinOwner === "service");
    expect(
      readDaemonRuntimePin(scope, pinOwner === "service" ? saved : { programArguments }).pin,
    ).toEqual(pin);
    await switchLink(trial.target, prefix);
    await writeTrial({ ...trial, phase: "committed" }, prefix);
    vi.spyOn(launchdRuntime, "isLaunchAgentLoaded").mockResolvedValue(true);
    vi.spyOn(launchdRuntime, "launchAgentNeedsReloadSync").mockReturnValue(false);
    const staged = await fs.readFile(plistPath);
    await expect(repairAppGatewayInstall(true)).resolves.toBe(false);
    expect(await fs.readFile(plistPath)).toEqual(staged);
  },
);

it.runIf(process.platform === "darwin")(
  "refuses repair when the launcher selects a separate checkout",
  async () => {
    const { env, prefix, direct, stateDir, plistPath, writeCommand } = await seedDirectAppGateway();
    await writeCommand([resolveTestNodeExecPath(), direct, "gateway"]);
    const checkout = path.join(stateDir, "checkout");
    await fs.mkdir(checkout);
    const slot = path.join(prefix, "openclaw");
    await fs.unlink(slot);
    await fs.symlink(checkout, slot);
    const install = vi.spyOn(launchdInstall, "installLaunchAgent").mockResolvedValue({ plistPath });
    await expect(restoreAppGatewayLauncher(env, { stdout: createNullWriter() })).rejects.toThrow(
      "selected Gateway release",
    );
    expect(install).not.toHaveBeenCalled();
    const runtimePath = path.join(stateDir, "runtime", "service", "bun");
    await expect(stageGatewayBunLaunchAgent({ env, runtimePath })).rejects.toThrow(
      "selected Gateway release",
    );
  },
);

it.runIf(process.platform === "darwin").each(["missing", "empty"])(
  "repairs a %s launcher on forced install only with the saved launcher binding",
  async (damage) => {
    const { env, launcher, direct, plistPath, savedScope, writeCommand } =
      await seedDirectAppGateway();
    const pin = { runtime: "node", path: resolveTestNodeExecPath() } as const;
    const command = { programArguments: [pin.path, direct, "gateway"] };
    const repaired = { programArguments: [pin.path, launcher, "gateway"] };
    await writeCommand(command.programArguments);
    const bind = (target: typeof command) =>
      withDaemonRuntimePinMigration(savedScope.env, () =>
        commitDaemonRuntimePin(
          savedScope,
          { expected: readDaemonRuntimePin(savedScope, null), pin },
          target,
        ),
      );
    const install = vi
      .spyOn(launchdInstall, "installLaunchAgent")
      .mockImplementation(async (_, repair) => {
        await repair!.stage();
        return { plistPath };
      });
    const force = () => restoreAppGatewayLauncher(env, { stdout: createNullWriter() });
    await bind(command);
    if (damage === "empty") {
      await fs.truncate(launcher);
    } else {
      await fs.unlink(launcher);
    }
    await expect(force()).rejects.toThrow("changed since its runtime pin was saved");
    expect(install).not.toHaveBeenCalled();
    await bind(repaired);
    await expect(force()).resolves.toBe(true);
    expect(await isManagedReleaseLauncher(launcher, env)).toBe(true);
    expect(await readLaunchAgentProgramArgumentsFromFile(plistPath)).toMatchObject(repaired);
    await writeCommand(command.programArguments);
    await fs.writeFile(launcher, "custom");
    await expect(force()).resolves.toBe(false);
    expect(await fs.readFile(launcher, "utf8")).toBe("custom");
  },
);

it.runIf(process.platform === "darwin").each([
  ["pending", "direct", "direct"],
  ["committed", "launcher", "per-build launcher"],
  ["committed", "direct", "direct"],
  ["committed", "direct", "per-build launcher"],
  ["committed", "direct", "stable launcher"],
  ["committed", "forced direct", "stable launcher"],
  ["committed", "forced direct", "missing stable launcher"],
  ["committed", "direct", "different port"],
] as const)(
  "preserves the %s trial for a %s service with a %s pin",
  async (phase, entry, binding) => {
    const { env, prefix, trial, launcher, direct, plistPath, stateDir, savedScope, writeCommand } =
      await seedDirectAppGateway();
    const receipt = { ...trial, phase };
    await writeTrial(receipt, prefix);
    const committed = phase === "committed";
    if (committed) {
      await switchLink(trial.target, prefix);
    } else {
      await fs.unlink(launcher);
    }
    const previous = path.join(
      stateDir,
      "runtime",
      committed ? "old-build" : mocks.buildId,
      "bin",
      "bun",
    );
    const stable = path.join(stateDir, "runtime", "service", "bun");
    for (const executable of [previous, stable]) {
      await fs.mkdir(path.dirname(executable), { recursive: true });
      await fs.writeFile(executable, "", { mode: 0o755 });
    }
    const args = (bun: string, script: string) => [bun, "--no-install", script, "gateway"];
    const library = path.join(stateDir, "libsqlite3.dylib");
    await fs.writeFile(library, "");
    const stale = entry === "direct" ? path.join(stateDir, "removed.dylib") : undefined;
    const workingDirectory = entry === "forced direct" ? stateDir : undefined;
    await writeCommand(
      args(previous, entry === "launcher" ? launcher : direct),
      workingDirectory ? path.basename(library) : stale,
      workingDirectory,
    );
    const pinned = binding === "direct" || binding === "per-build launcher" ? previous : stable;
    const programArguments = args(pinned, binding === "direct" ? direct : launcher);
    if (binding === "different port") {
      programArguments.push("--port", "29999");
    }
    await withDaemonRuntimePinMigration(savedScope.env, () => {
      commitDaemonRuntimePin(
        savedScope,
        {
          expected: readDaemonRuntimePin(savedScope, null),
          pin: { runtime: "bun", path: pinned },
        },
        { programArguments, workingDirectory },
      );
    });
    const open = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase");
    await expect(publishAppRelease(env, stable)).resolves.toEqual(receipt);
    expect(open).not.toHaveBeenCalled();
    const force = () => restoreAppGatewayLauncher(env, { stdout: createNullWriter() });
    if (binding === "different port") {
      const original = await fs.readFile(plistPath);
      const pin = readDaemonRuntimePin(savedScope, { programArguments });
      await expect(force()).rejects.toThrow("changed since its runtime pin was saved");
      await expect(stageGatewayBunLaunchAgent({ env, runtimePath: stable })).rejects.toThrow(
        "changed since its runtime pin was saved",
      );
      expect(await fs.readFile(plistPath)).toEqual(original);
      expect(readDaemonRuntimePin(savedScope, { programArguments })).toEqual(pin);
      expect(await readTrial(prefix)).toEqual(receipt);
      return;
    }
    if (entry === "forced direct") {
      if (binding === "missing stable launcher") {
        await fs.unlink(launcher);
      }
      const probe = vi
        .spyOn(runtimePaths, "resolveRecordedDaemonRuntime")
        .mockResolvedValue(undefined);
      vi.spyOn(launchdInstall, "installLaunchAgent").mockImplementation(async (_, repair) => {
        await repair!.stage();
        repair!.commitPin();
        return { plistPath };
      });
      await expect(force()).resolves.toBe(true);
      expect(probe).toHaveBeenCalledWith(
        stable,
        expect.objectContaining({ OPENCLAW_SQLITE_LIBRARY: library }),
      );
    } else {
      vi.stubEnv("OPENCLAW_SQLITE_LIBRARY", library);
      const stage = () => stageGatewayBunLaunchAgent({ env, runtimePath: stable });
      vi.spyOn(runtimePaths, "resolvePinnedDaemonRuntimePath").mockImplementation(
        async (runtime, _, serviceEnv) => {
          if (serviceEnv.OPENCLAW_SQLITE_LIBRARY !== library) {
            throw new Error("Unsupported saved SQLite library");
          }
          return runtime;
        },
      );
      if (stale && binding === "stable launcher") {
        await fs.writeFile(stale, "incompatible");
        const original = await fs.readFile(plistPath);
        const pin = readDaemonRuntimePin(savedScope, { programArguments });
        await expect(stage()).rejects.toThrow("Unsupported saved SQLite library");
        expect(await fs.readFile(plistPath)).toEqual(original);
        expect(readDaemonRuntimePin(savedScope, { programArguments })).toEqual(pin);
        await fs.unlink(stale);
      }
      await expect(stage()).resolves.toBe(true);
      if (stale && binding === "stable launcher") {
        const { ino } = await fs.stat(plistPath);
        vi.mocked(runtimePaths.resolvePinnedDaemonRuntimePath).mockRejectedValueOnce(
          new Error("Replacement Bun cannot use SQLite"),
        );
        await expect(stage()).rejects.toThrow("Replacement Bun cannot use SQLite");
        await expect(stage()).resolves.toBe(true);
        expect((await fs.stat(plistPath)).ino).toBe(ino);
      }
    }
    expect(await readTrial(prefix)).toEqual(receipt);
    await fs.access(launcher);
    const saved = await readLaunchAgentProgramArgumentsFromFile(plistPath);
    expect(saved?.programArguments).toEqual(args(stable, launcher));
    if (entry !== "forced direct") {
      expect(saved?.environment?.OPENCLAW_SQLITE_LIBRARY).toBe(library);
    }
    expect(readDaemonRuntimePin(savedScope, saved).pin).toEqual({ runtime: "bun", path: stable });
  },
);

it("opens no store when publishing for an already-converted service", async () => {
  const { env, prefix } = await seedPublication(true);
  const realAttachment = await vi.importActual<typeof AttachLauncherModule>("./attach-launcher.js");
  mocks.attach.mockImplementation(realAttachment.attachLauncher);
  const nativeOpen = vi.spyOn(nodeSqlite, "openNodeSqliteDatabase").mockImplementation(() => {
    throw new Error("Unexpected native store open during publication");
  });
  const workerOpen = vi
    .spyOn(SqliteWorkerBroker.prototype, "open")
    .mockRejectedValue(new Error("Unexpected worker store open during publication"));
  await expect(publishAppRelease(env)).resolves.toMatchObject({ phase: "pending" });
  expect(mocks.check).toHaveBeenCalledExactlyOnceWith(
    path.join(prefix, "releases", "new-build", "openclaw"),
    process.execPath,
    env,
    45 * 60_000,
  );
  expect(nativeOpen).not.toHaveBeenCalled();
  expect(workerOpen).not.toHaveBeenCalled();
});

it("releases the preparation lock after a failed candidate check", async () => {
  const { env, prefix } = await seedPublication();
  const program = new Command().exitOverride().configureOutput({ writeErr: () => undefined });
  registerUpdateCli(program);
  const runtime = path.join(prefix, "runtime", "bun");
  const output = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
  const publish = () =>
    program.parseAsync(["update", "publish-app", "--service-runtime", runtime, "--json"], {
      from: "user",
    });
  mocks.check.mockResolvedValue({ ok: false, reason: "invalid candidate" });
  await expect(publish()).rejects.toThrow("invalid candidate");
  expect(mocks.attach).not.toHaveBeenCalled();
  expect(output).not.toHaveBeenCalled();
  expect(await readTrial(prefix)).toBeNull();
  expect(await readUpdateLock(prefix)).toBeNull();
  mocks.check.mockResolvedValue({ ok: true });
  await publish();
  expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ serviceRuntime: runtime, env }),
  );
  const trial = await readTrial(prefix);
  expect(trial).toMatchObject({ phase: "pending", buildId: "new-build" });
  expect(output).toHaveBeenCalledExactlyOnceWith(trial, 0);
});
