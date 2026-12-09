import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as notes from "../../packages/terminal-core/src/note.js";
import { resolveNodeServiceIdentityEnvironment } from "../daemon/constants.js";
import * as futureConfig from "../daemon/future-config-guard.js";
import * as launchdCurrent from "../daemon/launchd-current-service.js";
import * as launchdExec from "../daemon/launchd-exec.js";
import { buildLaunchAgentPlist } from "../daemon/launchd-plist.js";
import { decodeLaunchAgentPlistFixture } from "../daemon/launchd-plist.test-support.js";
import * as launchdSystem from "../daemon/launchd-system.js";
import { resolveNodeService } from "../daemon/node-service.js";
import { resolveGatewaySupervisorLogPaths } from "../daemon/restart-logs.js";
import { mockSystemAccountHome } from "../daemon/service.test-helpers.js";
import { seedCompletedRuntimePinMigration } from "../daemon/test-helpers/service-audit-runtime-pin.js";
import {
  checkGatewayServicesRepairPending,
  runGatewayServicesHealth,
} from "../flows/doctor-health-contribution-runners.gateway.js";
import * as exec from "../process/exec.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import * as foreignJobs from "./doctor-foreign-launchd-jobs.js";
import { createDoctorPrompter } from "./doctor-prompter.js";
import * as repairPolicy from "./doctor-service-repair-policy.js";

vi.mock(import("../infra/tmp-openclaw-dir.js"), async (original) => ({
  ...(await original()),
  resolvePreferredOpenClawTmpDir: () => process.env.HOME!,
}));

const native = { loaded: true, failBootstrap: false, exec: vi.fn() };

const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
let home: string;
let packageRoot: string;
let plist: string;
let original: string;
const nodeOptions = ["node", "run", "--display-name", "Original node"];
const isolatedEnvKeys = [
  "OPENCLAW_HOME",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_PROFILE",
  "OPENCLAW_UPDATE_IN_PROGRESS",
  "OPENCLAW_SERVICE_REPAIR_POLICY",
  "OPENCLAW_SUPERVISOR_MODE",
  "OPENCLAW_NIX_MODE",
];
const bootstrapped = () => native.exec.mock.calls.some(([args]) => args[0] === "bootstrap");

async function writeDefinition(entry = "index.js", customPolicy = false) {
  const env = { ...process.env, ...resolveNodeServiceIdentityEnvironment() };
  const { stdoutPath } = resolveGatewaySupervisorLogPaths(env);
  original = buildLaunchAgentPlist({
    label: "ai.openclaw.node",
    comment: "OpenClaw Node Host",
    programArguments: [
      process.execPath,
      "--no-warnings",
      path.join(packageRoot, "dist", entry),
      ...nodeOptions,
    ],
    workingDirectory: packageRoot,
    environment: {
      HOME: home,
      OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
      ...resolveNodeServiceIdentityEnvironment(),
      CUSTOM_NODE_SETTING: "preserved",
    },
    stdoutPath,
    stderrPath: stdoutPath,
  });
  if (customPolicy) {
    original = original.replace(
      "<key>RunAtLoad</key>\n    <true/>",
      "<key>RunAtLoad</key>\n    <false/>",
    );
  }
  await fs.writeFile(plist, original);
}

beforeEach(async () => {
  vi.spyOn(launchdExec, "execLaunchctl").mockImplementation(native.exec);
  vi.spyOn(launchdCurrent, "isCurrentProcessInsideLaunchdService").mockResolvedValue(false);
  vi.spyOn(launchdSystem, "inspectSystemLaunchDaemonOwnership").mockResolvedValue({
    status: "absent",
    serviceTarget: "system/ai.openclaw.node",
  });
  vi.spyOn(launchdSystem, "assertNoSystemLaunchDaemonOwnership").mockResolvedValue(undefined);
  vi.spyOn(futureConfig, "assertFutureConfigActionAllowed").mockResolvedValue(undefined);
  vi.spyOn(notes, "note").mockImplementation(() => {});
  vi.spyOn(foreignJobs, "noteMacForeignLaunchdJobs").mockResolvedValue(undefined);
  vi.spyOn(repairPolicy, "shouldManageGatewayService").mockResolvedValue(false);
  home = await fs.realpath(await fs.mkdtemp(path.join(process.env.HOME!, "doctor-node-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
  for (const key of isolatedEnvKeys) {
    vi.stubEnv(key, undefined);
  }
  mockSystemAccountHome();
  // Private SQLite creation belongs to the host OS, before the launchd simulation.
  await seedCompletedRuntimePinMigration(process.env);
  const hostPlatform = process.platform;
  mockProcessPlatform("darwin");
  if (hostPlatform !== "darwin") {
    vi.spyOn(exec, "runExec").mockImplementation(async (file, args, options) => {
      if (file !== "/usr/bin/plutil" || typeof options !== "object" || !options.input) {
        throw new Error(`Unexpected native command: ${file}`);
      }
      return decodeLaunchAgentPlistFixture(options.input, args[1]);
    });
  }
  packageRoot = path.join(home, "openclaw");
  plist = path.join(home, "Library", "LaunchAgents", "ai.openclaw.node.plist");
  await fs.mkdir(path.dirname(plist), { recursive: true });
  await fs.mkdir(path.join(packageRoot, "dist"), { recursive: true });
  await fs.writeFile(path.join(packageRoot, "package.json"), JSON.stringify({ name: "openclaw" }));
  await fs.writeFile(path.join(packageRoot, "openclaw.mjs"), "// fixture launcher\n");
  native.loaded = true;
  native.failBootstrap = false;
  native.exec.mockReset().mockImplementation(async (args: string[]) => {
    const result = { code: 0, stdout: "", stderr: "", termination: "exit" };
    if (args[0] === "print") {
      return native.loaded
        ? { ...result, stdout: `${args[1]} = {\n\tstate = running\n\tpid = 567890\n}\n` }
        : { ...result, code: 113, stderr: "Could not find service" };
    }
    if (args[0] === "print-disabled") {
      return { ...result, stdout: '"ai.openclaw.node" => false' };
    }
    if (args[0] === "bootout" || args[0] === "unload") {
      native.loaded = false;
    }
    if (args[0] === "bootstrap") {
      if (native.failBootstrap) {
        native.failBootstrap = false;
        return { ...result, code: 5, stderr: "Fixture bootstrap failure" };
      }
      native.loaded = true;
    }
    return result;
  });
  vi.clearAllMocks();
  await writeDefinition();
});

afterEach(async () => {
  closeOpenClawStateDatabaseForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(home, { recursive: true, force: true });
});

function context(gatewayMaintenanceActive = false) {
  const options = { repair: true, nonInteractive: true };
  const updateWarnings: string[] = [];
  return {
    gatewayMaintenanceActive,
    updateWarnings,
    runtime,
    prompter: createDoctorPrompter({ runtime, options }),
    options,
    cfg: { gateway: { mode: "remote" as const } },
    cfgForPersistence: {},
    configResult: { cfg: {} },
    configPath: path.join(process.env.OPENCLAW_STATE_DIR!, "openclaw.json"),
    sourceConfigValid: true,
  };
}

function repair() {
  return runGatewayServicesHealth(context());
}

it.each([
  ["index.js", true],
  ["index.mjs", true],
  ["index.js", false],
] as const)("repairs %s and preserves activation (%s)", async (entry, loaded) => {
  native.loaded = loaded;
  await writeDefinition(entry);
  const before = await resolveNodeService().readCommand(process.env);
  await repair();
  expect(runtime.error).not.toHaveBeenCalled();
  const after = await resolveNodeService().readCommand(process.env);
  expect(after?.programArguments).toEqual([
    process.execPath,
    "--no-warnings",
    path.join(packageRoot, "openclaw.mjs"),
    ...nodeOptions,
  ]);
  expect(after?.workingDirectory).toBe(before?.workingDirectory);
  expect(after?.environment).toEqual(before?.environment);
  expect(native.loaded).toBe(loaded);
  expect(bootstrapped()).toBe(loaded);
});

it("repairs a stopped node during updater maintenance without starting it", async () => {
  native.loaded = false;
  vi.spyOn(foreignJobs, "checkMacForeignLaunchdJobRepairPending").mockResolvedValue("none");
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
  vi.stubEnv("OPENCLAW_SERVICE_REPAIR_POLICY", "external");
  const update = context(true);
  expect(await checkGatewayServicesRepairPending(update)).toBe("work");
  await runGatewayServicesHealth(update);
  expect((await resolveNodeService().readCommand(process.env))?.programArguments).toEqual([
    process.execPath,
    "--no-warnings",
    path.join(packageRoot, "openclaw.mjs"),
    ...nodeOptions,
  ]);
  expect(await checkGatewayServicesRepairPending(update)).toBe("none");
  expect(native.loaded).toBe(false);
  expect(bootstrapped()).toBe(false);
  expect(repairPolicy.shouldManageGatewayService).not.toHaveBeenCalled();
});

it.each(["running", "unknown", "external"] as const)(
  "leaves a stopped-update exception unavailable for a %s node",
  async (state) => {
    vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
    vi.stubEnv("OPENCLAW_SERVICE_REPAIR_POLICY", "external");
    if (state === "external") {
      native.loaded = false;
      vi.stubEnv("OPENCLAW_SUPERVISOR_MODE", "external");
    } else if (state === "unknown") {
      const execute = native.exec.getMockImplementation()!;
      native.exec.mockImplementation((args: string[]) =>
        args[0] === "print"
          ? Promise.resolve({
              code: 1,
              stdout: "",
              stderr: "Permission denied",
              termination: "exit",
            })
          : execute(args),
      );
    }
    vi.spyOn(foreignJobs, "checkMacForeignLaunchdJobRepairPending").mockResolvedValue("none");
    const update = context(true);
    expect(await checkGatewayServicesRepairPending(update)).toBe("none");
    expect(update.updateWarnings).toEqual([
      expect.stringMatching(/Node service.*(deferred|externally|runtime)/u),
    ]);
    expect(await fs.readFile(plist, "utf8")).toBe(original);
    expect(bootstrapped()).toBe(false);
    expect(notes.note).toHaveBeenCalledWith(
      expect.stringMatching(/Node service.*(deferred|externally|runtime)/u),
      "Node service",
    );
  },
);

it("does not claim a restart while Doctor can still hold offline maintenance", async () => {
  await repair();
  expect(runtime.error).not.toHaveBeenCalled();
  expect(notes.note).toHaveBeenCalledWith(
    expect.stringContaining("openclaw node start after Doctor exits"),
    "Node service",
  );
  expect(notes.note).not.toHaveBeenCalledWith(expect.stringContaining("restarted"), "Node service");
});

it("reports an env-wrapped legacy node without rewriting the wrapper", async () => {
  native.loaded = false;
  original = original.replace(
    `<string>${process.execPath}</string>`,
    `<string>/usr/bin/env</string>\n    <string>${process.execPath}</string>`,
  );
  await fs.writeFile(plist, original);
  vi.stubEnv("OPENCLAW_UPDATE_IN_PROGRESS", "1");
  vi.stubEnv("OPENCLAW_SERVICE_REPAIR_POLICY", "external");
  vi.spyOn(foreignJobs, "checkMacForeignLaunchdJobRepairPending").mockResolvedValue("none");
  const update = context(true);
  expect(await checkGatewayServicesRepairPending(update)).toBe("none");
  expect(update.updateWarnings).toEqual([
    expect.stringMatching(/wrapper.*Doctor does not rewrite.*openclaw node install --force/u),
  ]);
  expect(notes.note).toHaveBeenCalledTimes(1);
  expect(notes.note).toHaveBeenCalledWith(
    expect.stringMatching(/wrapper.*Doctor does not rewrite.*openclaw node install --force/u),
    "Node service",
  );
  expect(await fs.readFile(plist, "utf8")).toBe(original);
  expect(bootstrapped()).toBe(false);
});

it("preserves the previous definition when native activation fails", async () => {
  native.failBootstrap = true;
  await repair();
  expect(runtime.error).toHaveBeenCalled();
  expect(await fs.readFile(plist, "utf8")).toBe(original);
  expect(native.loaded).toBe(true);
});

it("leaves an absent node service alone", async () => {
  await fs.unlink(plist);
  native.loaded = false;
  await repair();
  expect(runtime.error).not.toHaveBeenCalled();
  expect(await resolveNodeService().readCommand(process.env)).toBeNull();
  expect(bootstrapped()).toBe(false);
});

it.each([
  ["external", "OPENCLAW_SERVICE_REPAIR_POLICY", "external"],
  ["nix", "OPENCLAW_NIX_MODE", "1"],
  ["relocated-state", "OPENCLAW_STATE_DIR", "other-state"],
  ["custom-policy", undefined, undefined],
  ["custom-launcher", undefined, undefined],
] as const)("leaves %s ownership unchanged", async (owner, key, value) => {
  if (key) {
    process.env[key] = key === "OPENCLAW_STATE_DIR" ? path.join(home, value) : value;
  }
  if (owner === "custom-policy") {
    await writeDefinition("index.js", true);
  }
  if (owner === "custom-launcher") {
    original = original.replace("<key>CUSTOM_NODE_SETTING</key>", "<key>OPENCLAW_WRAPPER</key>");
    await fs.writeFile(plist, original);
  }
  await repair();
  expect(await fs.readFile(plist, "utf8")).toBe(original);
  expect(bootstrapped()).toBe(false);
});
