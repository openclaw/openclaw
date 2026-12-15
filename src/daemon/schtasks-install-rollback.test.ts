import fs from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyTreeCloseOnExec } from "../../test/helpers/close-on-exec-copy.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runInstallerDisabledGatewayRefresh } from "../cli/daemon-cli/install.js";
import * as configGuard from "../cli/program/config-guard.js";
import * as cliScope from "../cli/runtime-cleanup-scope.js";
import * as cliCleanup from "../cli/runtime-cleanup.js";
import * as nodeSqlite from "../infra/node-sqlite.js";
import * as openclawRoot from "../infra/openclaw-root.js";
import { createNpmTarget, writePackageRoot } from "../infra/package-update-steps.test-support.js";
import type { PackageUpdateTransaction } from "../infra/package-update-swap-contract.js";
import { swapStagedPackageInstall } from "../infra/package-update-swap.js";
import { listenServer } from "../infra/ports.test-support.js";
import { resolveNpmGlobalPrefixLayoutFromPrefix } from "../infra/update-npm-prefix.js";
import * as windowsEncoding from "../infra/windows-encoding.js";
import { getWindowsCmdExePath } from "../infra/windows-install-roots.js";
import { decodeWindowsLauncherScript } from "../infra/windows-launcher-encoding.js";
import { defaultRuntime } from "../runtime.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { captureFullEnv } from "../test-utils/env.js";
import { quoteCmdScriptArg } from "./cmd-argv.js";
import { renderCmdSetAssignment } from "./cmd-set.js";
import { installDurableServiceCli } from "./durable-service-entrypoint.js";
import {
  commitDaemonRuntimePin,
  readDaemonRuntimePin,
  withDaemonRuntimePinMigration,
} from "./runtime-pin-state.js";
import { installScheduledTask, stageScheduledTask } from "./schtasks-install.js";
import * as taskLayout from "./schtasks-layout.js";
import {
  buildTaskScript,
  encodeWindowsLauncherScript,
  readScheduledTaskCommand,
  resolveTaskScriptPath,
} from "./schtasks-layout.js";
import * as snapshot from "./schtasks-process-snapshot.js";
import * as processes from "./schtasks-process.js";
import type { GatewayServiceDefinitionTransactionHooks } from "./service-stage.js";
import {
  assertGatewayServiceUpdateCurrent,
  withGatewayServiceUpdateAuthority,
} from "./service-update-authority.js";
import { mockSystemAccountHome } from "./service.test-helpers.js";

const native = vi.hoisted(() => ({
  durableUpdate: vi.fn(),
  list: vi.fn<typeof import("./schtasks-state-probe.js").listScheduledTasks>(),
  exec: vi.fn<typeof import("./schtasks-exec.js").execSchtasks>(),
  run: vi.fn<typeof import("./schtasks-control.js").runScheduledTaskOrThrow>(),
  probe: vi.fn<typeof import("./schtasks-state-probe.js").probeScheduledTaskState>(),
  runtime: vi.fn<typeof import("./schtasks-runtime.js").resolveFallbackRuntime>(),
  running: vi.fn<typeof import("./schtasks-runtime.js").waitForScheduledTaskRunningEvidence>(),
  stop: vi.fn<typeof import("./schtasks-control.js").stopRegisteredScheduledTask>(),
}));
// mock-isolation: npm staging is replaced by a prepared stage; the real package swap runs.
vi.mock("../infra/package-update-steps.js", () => ({
  runGlobalPackageUpdateSteps: native.durableUpdate,
}));
// mock-isolation: no npm prefix probe may spawn on the test host.
vi.mock("../infra/update-global.js", async (original) => ({
  ...(await original<typeof import("../infra/update-global.js")>()),
  resolveGlobalInstallTarget: async () => ({ manager: "npm", command: "npm" }),
}));
// mock-isolation: Install recovery changes only the task registration modeled by this fixture.
vi.mock("./schtasks-exec.js", () => ({
  execSchtasks: native.exec,
  execScheduledTaskEnabledChange: (taskName: string, enabled: boolean) =>
    native.exec(["/Change", "/TN", taskName, enabled ? "/ENABLE" : "/DISABLE"]),
}));
vi.mock("./schtasks-control.js", async (original) => ({
  ...(await original<typeof import("./schtasks-control.js")>()),
  runScheduledTaskOrThrow: native.run,
  stopRegisteredScheduledTask: native.stop,
}));
vi.mock("./service-operation-lock.js", () => ({
  withGatewayServiceOperationLock: async (
    _env: unknown,
    operation: (assertCurrent: () => void) => Promise<unknown>,
  ) =>
    operation(() => {
      assertGatewayServiceUpdateCurrent();
    }),
}));
// mock-isolation: Task Scheduler COM state belongs to the synthetic installer fixture.
vi.mock("./schtasks-state-probe.js", () => ({
  listScheduledTasks: native.list,
  probeScheduledTaskState: native.probe,
  probeScheduledTaskExists: (name: string) => native.probe(name).status === "found",
  probeScheduledTaskUpdateAccess: () => ({ status: "allowed" }),
}));
vi.mock("./schtasks-runtime.js", async (original) => ({
  ...(await original<typeof import("./schtasks-runtime.js")>()),
  isStartupEntryInstalled: async () => false,
  resolveFallbackRuntime: native.runtime,
  waitForScheduledTaskRunningEvidence: native.running,
}));

const temporary = useAutoCleanupTempDirTracker(afterEach);
const originalXml =
  "<Task><Settings><Enabled>false</Enabled></Settings><Actions><Exec><Command>original</Command></Exec></Actions></Task>";
beforeEach(() => {
  native.exec.mockReset();
  native.list.mockReset().mockReturnValue([]);
  native.run.mockReset().mockResolvedValue("scheduled-task");
  native.probe.mockReset().mockReturnValue({ status: "found", state: 1, enabled: false });
  native.runtime.mockReset().mockResolvedValue({ status: "stopped" });
  native.running.mockReset().mockResolvedValue(true);
  native.stop.mockReset().mockResolvedValue(false);
});
afterEach(() => vi.restoreAllMocks());

async function fixture(enabled = false) {
  const savedXml = enabled ? originalXml.replace("<Enabled>false", "<Enabled>true") : originalXml;
  const root = temporary.make("openclaw-task-rollback-");
  const env = {
    USERPROFILE: root,
    OPENCLAW_STATE_DIR: root,
    OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER: "1",
  };
  const scriptPath = resolveTaskScriptPath(env);
  const launcherPath = scriptPath.replace(/\.cmd$/u, ".vbs");
  const original = encodeWindowsLauncherScript({
    format: "cmd",
    content: buildTaskScript({
      programArguments: ["node", "/prefix-a/openclaw/dist/index.js", "gateway"],
    }),
  });
  await fs.writeFile(scriptPath, original);
  await fs.writeFile(launcherPath, "original hidden launcher");
  const registration = { xml: savedXml };
  native.exec.mockImplementation(async (command) => {
    assertGatewayServiceUpdateCurrent();
    if (command[0] === "/Query") {
      return { code: 0, stdout: registration.xml, stderr: "" };
    }
    if (command[0] === "/Create") {
      registration.xml = (await fs.readFile(command.at(-1)!)).subarray(2).toString("utf16le");
    }
    if (command.includes("/DISABLE")) {
      registration.xml = registration.xml.replace(/(<Settings>[\s\S]*?<Enabled>)true/u, "$1false");
    }
    if (command.includes("/ENABLE")) {
      registration.xml = registration.xml.replace(/(<Settings>[\s\S]*?<Enabled>)false/u, "$1true");
    }
    return { code: 0, stdout: "", stderr: "" };
  });
  const args = {
    env,
    stdout: new PassThrough(),
    warn: vi.fn(),
    programArguments: ["node", "/prefix-b/openclaw/dist/index.js", "gateway"],
  };
  const assertRestored = async () => {
    expect(await fs.readFile(scriptPath)).toEqual(original);
    expect(await fs.readFile(launcherPath, "utf8")).toBe("original hidden launcher");
    expect(registration.xml).toBe(savedXml);
  };
  const assertBackups = async () => {
    expect(await fs.readFile(`${scriptPath}.bak`)).toEqual(original);
    expect(await fs.readFile(`${launcherPath}.bak`, "utf8")).toBe("original hidden launcher");
    expect((await fs.readFile(`${scriptPath}.task.xml.bak`)).subarray(2).toString("utf16le")).toBe(
      savedXml,
    );
  };
  return { args, scriptPath, launcherPath, original, registration, assertRestored, assertBackups };
}

it.each([false, true])(
  "accepts publication timestamp settlement and restores after activation failure (%s)",
  async (failActivation) => {
    const f = await fixture();
    const rename = fs.rename;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to === f.scriptPath || to === f.launcherPath) {
        const stat = await fs.stat(to);
        await fs.utimes(to, stat.atime, new Date(stat.mtimeMs + 10));
      }
    });
    const failure = new Error("Synthetic activation failure");
    if (failActivation) {
      native.run.mockRejectedValueOnce(failure);
      await expect(installScheduledTask(f.args)).rejects.toBe(failure);
      await f.assertRestored();
    } else {
      await expect(installScheduledTask(f.args)).resolves.toEqual({ scriptPath: f.scriptPath });
      expect((await readScheduledTaskCommand(f.args.env))?.programArguments).toEqual(
        f.args.programArguments,
      );
    }
    await f.assertBackups();
    expect(f.args.stdout.read(f.args.stdout.readableLength)?.toString()).toContain(
      `${f.scriptPath}.task.xml.bak and launcher .bak files beside it are retained for recovery`,
    );
    expect(f.args.warn).not.toHaveBeenCalled();
  },
);

it("restores the task when the failed replacement launcher survives between children", async () => {
  const f = await fixture();
  const runtime =
    await vi.importActual<typeof import("./schtasks-runtime.js")>("./schtasks-runtime.js");
  const launcher = path.join(f.args.env.USERPROFILE, "git-install", "openclaw-launcher.mjs");
  const programArguments = ["node", launcher, "gateway", "--port", "18789"];
  const live = [{ ProcessId: 42, CommandLine: programArguments.join(" ") }];
  native.run.mockImplementationOnce(async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.spyOn(snapshot, "readWindowsProcessSnapshot").mockReturnValue(live);
    native.runtime.mockImplementationOnce(runtime.resolveFallbackRuntime);
    throw new Error("Replacement failed");
  });
  vi.spyOn(processes, "terminateScheduledTaskGatewayListeners").mockImplementation(async () =>
    live.splice(0).map((entry) => entry.ProcessId),
  );
  const env = { ...f.args.env, OPENCLAW_GATEWAY_PORT: "18789" };
  await expect(installScheduledTask({ ...f.args, env, programArguments })).rejects.toThrow(
    "Replacement failed",
  );
  expect(live).toHaveLength(0);
  await f.assertRestored();
});

it("leaves a running task untouched when its new port is occupied", async ({ skip }) => {
  const f = await fixture(true);
  native.probe.mockReturnValue({ status: "found", state: 4, enabled: true });
  await using listener = createServer();
  const { port } = await listenServer(skip, listener, 0, "127.0.0.1");
  await expect(
    installScheduledTask({
      ...f.args,
      env: { ...f.args.env, OPENCLAW_GATEWAY_PORT: "18789" },
      programArguments: [...f.args.programArguments, "--port", String(port)],
    }),
  ).rejects.toThrow(String(port));
  expect(native.stop).not.toHaveBeenCalled();
  await f.assertRestored();
});

it.each(
  ["runtime", "arguments", "environment"].flatMap((change) => [
    { change, unattended: false },
    { change, unattended: true },
  ]),
)(
  "replaces a running registered task before publishing a changed $change (unattended=$unattended)",
  async ({ change, unattended }) => {
    const { args, scriptPath, original, registration } = await fixture(true);
    let running = original;
    native.probe.mockReturnValue({ status: "found", state: 4, enabled: true });
    native.stop.mockImplementation(async (params) => {
      expect(await fs.readFile(scriptPath)).toEqual(original);
      running = Buffer.alloc(0);
      params.onEndMutation?.();
      return false;
    });
    native.run.mockImplementation(async () => {
      if (running.length === 0) {
        running = await fs.readFile(scriptPath);
      }
      return "scheduled-task";
    });
    await installScheduledTask({
      ...args,
      env: { ...args.env, ...(unattended ? { USERNAME: "operator" } : {}) },
      programArguments:
        change === "runtime"
          ? ["bun", "/prefix-a/openclaw/dist/index.js", "gateway"]
          : change === "arguments"
            ? args.programArguments
            : ["node", "/prefix-a/openclaw/dist/index.js", "gateway"],
      ...(change === "environment" ? { environment: { SYNTHETIC_SETTING: "updated" } } : {}),
    });
    expect(running).toEqual(await fs.readFile(scriptPath));
    expect(running).not.toEqual(original);
    if (unattended) {
      expect(registration.xml).toContain("<LogonType>S4U</LogonType>");
      expect(registration.xml).toContain("<BootTrigger><Enabled>true</Enabled></BootTrigger>");
      expect(registration.xml).toContain("<LogonTrigger>");
      expect(registration.xml).toContain("<Command>C:\\Windows\\System32\\cmd.exe</Command>");
      expect(registration.xml).toContain(
        `<Arguments>/d /s /c &quot;&quot;${scriptPath}&quot;&quot;</Arguments>`,
      );
    }
  },
);

it.each(
  [
    { initialState: 4, wasRunning: true },
    { initialState: 3, wasRunning: true },
    { initialState: 1, wasRunning: true },
    { initialState: 3, wasRunning: false },
  ].flatMap((prior) =>
    ["publication", "activation"].map((phase) => ({
      initialState: prior.initialState,
      wasRunning: prior.wasRunning,
      phase,
    })),
  ),
)(
  "restores actual process liveness after $phase failure (task $initialState, running $wasRunning)",
  async ({ initialState, wasRunning, phase }) => {
    const { args, scriptPath, assertRestored } = await fixture(initialState !== 1);
    let running = wasRunning;
    let taskState = initialState;
    let enabled = initialState !== 1;
    native.probe.mockImplementation(() => ({
      status: "found",
      state: taskState,
      enabled,
    }));
    native.runtime.mockImplementation(async () => ({ status: running ? "running" : "stopped" }));
    if (!wasRunning) {
      native.runtime.mockResolvedValueOnce({ status: "unknown" });
    }
    native.stop.mockImplementation(async (params) => {
      if (running) {
        params.onProcessStopped?.();
      }
      running = false;
      taskState = enabled ? 3 : 1;
      params.onEndMutation?.();
      return false;
    });
    const execute = native.exec.getMockImplementation()!;
    native.exec.mockImplementation(async (command) => {
      if (command[0] === "/Run") {
        running = true;
        taskState = 4;
      }
      if (command[0] === "/End") {
        running = false;
        taskState = enabled ? 3 : 1;
      }
      if (command.includes("/DISABLE")) {
        enabled = false;
      }
      if (command.includes("/ENABLE")) {
        enabled = true;
      }
      return execute(command);
    });
    const rename = fs.rename;
    let rejected = false;
    vi.spyOn(fs, "rename").mockImplementation(async (...parameters) => {
      if (phase === "publication" && !rejected && parameters[1] === scriptPath) {
        rejected = true;
        expect(running).toBe(false);
        throw new Error("Synthetic publication failure");
      }
      return rename(...parameters);
    });
    if (phase === "activation") {
      native.run.mockRejectedValueOnce(new Error("Synthetic activation failure"));
    }
    await expect(installScheduledTask(args)).rejects.toThrow(`Synthetic ${phase} failure`);
    await assertRestored();
    expect(running).toBe(wasRunning);
    expect(native.run).toHaveBeenCalledTimes(phase === "publication" ? 0 : 1);
  },
);

it("restores the previous definition when registration fails after changing its action", async () => {
  const f = await fixture();
  const execute = native.exec.getMockImplementation()!;
  let rejected = false;
  native.exec.mockImplementation(async (command) => {
    if (command[0] === "/Change" && command.includes("/TR")) {
      f.registration.xml = f.registration.xml.replace("original", "replacement");
    }
    if (command[0] === "/Create" && !rejected) {
      rejected = true;
      throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
    }
    return execute(command);
  });
  await expect(installScheduledTask(f.args)).rejects.toThrow("spawn EINVAL");
  await f.assertRestored();
  expect(f.args.warn).not.toHaveBeenCalled();
});

it.each(["process", "definition"])(
  "preserves a replacement %s observed during stop",
  async (kind) => {
    const { args, scriptPath, original, registration } = await fixture(true);
    native.probe.mockReturnValue({ status: "found", state: 4, enabled: true });
    const foreign =
      "<Task><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>operator</Command></Exec></Actions></Task>";
    native.stop.mockImplementation(async (params) => {
      if (kind === "definition") {
        params.onEndMutation?.();
        registration.xml = foreign;
      }
      return kind === "process";
    });
    await expect(installScheduledTask(args)).rejects.toThrow();
    expect(await fs.readFile(scriptPath)).toEqual(original);
    if (kind === "definition") {
      expect(registration.xml).toBe(foreign);
    }
    expect(native.run).not.toHaveBeenCalled();
    expect(native.exec.mock.calls.every(([command]) => command[0] === "/Query")).toBe(true);
  },
);

it.each(["inspection", "enablement", "queued"] as const)(
  "preserves the original process when recovery cannot capture its %s state",
  async (missing) => {
    const { args, scriptPath, original } = await fixture(true);
    native.probe.mockReturnValue(
      missing === "inspection"
        ? {
            status: "unknown",
            detail: "Synthetic native timeout",
            diagnostic: { kind: "timeout", timeoutMs: 1 },
          }
        : missing === "enablement"
          ? { status: "found", state: 4 }
          : { status: "found", state: 2, enabled: true },
    );
    native.run.mockRejectedValueOnce(new Error("Synthetic activation failure"));
    await expect(installScheduledTask(args)).rejects.toThrow();
    expect(native.stop).not.toHaveBeenCalled();
    expect(native.run).not.toHaveBeenCalled();
    expect(await fs.readFile(scriptPath)).toEqual(original);
  },
);

it.each(["stopped", "running", "unknown"] as const)(
  "uses admitted stopped-state evidence without reacquiring update custody (%s)",
  async (evidence) => {
    const { args, scriptPath, original } = await fixture(true);
    native.probe.mockReturnValue({
      status: "found",
      state: evidence === "running" ? 4 : 3,
      enabled: true,
    });
    native.runtime.mockResolvedValue({ status: evidence === "unknown" ? "unknown" : "stopped" });
    native.stop.mockImplementation(async () => {
      expect(await fs.readFile(scriptPath)).toEqual(original);
      if (evidence !== "running") {
        throw new Error("Stopped-state ownership cannot be acquired");
      }
      return false;
    });
    const definitionTransaction: GatewayServiceDefinitionTransactionHooks = {
      assertCurrent: () => {},
      beforeWrite: async () => {},
      filePrepared: async () => {},
      fileWritten: async () => {},
      taskPrepared: async () => {},
      taskWritten: async () => {},
    };
    const install = installScheduledTask({ ...args, definitionTransaction });
    if (evidence === "unknown") {
      await expect(install).rejects.toThrow("Stopped-state ownership cannot be acquired");
      expect(await fs.readFile(scriptPath)).toEqual(original);
      expect(native.run).not.toHaveBeenCalled();
    } else {
      await install;
      expect(await fs.readFile(scriptPath)).not.toEqual(original);
      expect(native.stop).toHaveBeenCalledTimes(evidence === "running" ? 1 : 0);
      expect(native.run).toHaveBeenCalledOnce();
    }
  },
);

function installWithCustody(
  args: Parameters<typeof installScheduledTask>[0],
  revoked: () => boolean,
) {
  return withGatewayServiceUpdateAuthority(
    () => {
      if (revoked()) {
        throw new Error("Doctor custody revoked");
      }
    },
    () => installScheduledTask(args),
    { updateOwned: false, assertRecoveryCurrent: () => {} },
  );
}

it("restores Password-task launchers after failed activation without re-registering credentials", async () => {
  const f = await fixture();
  const originalTask = f.registration.xml.replace(
    "<Task>",
    "<Task><Principals><Principal><UserId>operator</UserId><LogonType>Password</LogonType></Principal></Principals>",
  );
  f.registration.xml = originalTask;
  native.run.mockRejectedValueOnce(new Error("activation rejected"));

  await expect(installScheduledTask(f.args)).rejects.toThrow("activation rejected");
  expect(f.registration.xml).toBe(originalTask);
  expect(await fs.readFile(f.scriptPath)).toEqual(f.original);
  expect(await fs.readFile(f.launcherPath, "utf8")).toBe("original hidden launcher");
  expect(native.exec.mock.calls.some(([args]) => args[0] === "/Create")).toBe(false);
});

it("selects the Windows task from the state directory before inspecting it", async () => {
  const restore = captureFullEnv();
  const state = temporary.make("dotenv-task-");
  try {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    process.env.OPENCLAW_STATE_DIR = state;
    delete process.env.OPENCLAW_WINDOWS_TASK_NAME;
    delete process.env.openclaw_windows_task_name;
    await fs.writeFile(path.join(state, ".env"), 'openclaw_windows_task_name="Custom Gateway"\n');
    native.probe.mockImplementationOnce(() => {
      throw new Error("stop after task selection");
    });
    await expect(runInstallerDisabledGatewayRefresh(state)).rejects.toThrow();
    expect(native.probe.mock.calls[0]?.[0]).toBe("Custom Gateway");
  } finally {
    restore.restore();
  }
});

it("rebinds only the saved npm CLI entry before allowing npm retirement", async () => {
  const { args, registration, scriptPath, launcherPath } = await fixture();
  const host = process.platform;
  const restore = captureFullEnv();
  const { argv: callerArgv, exitCode } = process;
  const root = args.env.USERPROFILE;
  const npm = path.join(root, "npm");
  const checkout = path.join(root, "Git checkout");
  let candidate = checkout;
  const previous = path.join(npm, "dist", "index.js");
  const replacement = path.join(checkout, "dist", "index.js");
  await writePackageRoot(npm, "1.0.0");
  await writePackageRoot(checkout, "2.0.0");
  await fs.writeFile(path.join(checkout, "dist", "entry.js"), "");
  const doctorProof = path.join(root, "doctor.json");
  await fs.writeFile(
    path.join(checkout, "openclaw.mjs"),
    `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(doctorProof)}, JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), runtime: process.execPath,
      state: process.env.OPENCLAW_STATE_DIR, config: process.env.OPENCLAW_CONFIG_PATH,
      readOnly: process.env.OPENCLAW_CONFIG_READONLY,
      taskOnly: process.env.CUTOVER_TASK_ONLY ?? null,
      launcher: fs.readFileSync(${JSON.stringify(scriptPath)}, 'utf8')
    }));
    if (fs.existsSync(${JSON.stringify(doctorProof + ".fail")})) process.exit(1);
  `,
  );

  const runtimePath = path.join(root, "node.exe");
  const installerNode = path.join(checkout, "node.exe");
  copyTreeCloseOnExec(process.execPath, installerNode);
  await fs.writeFile(runtimePath, "incompatible runtime", { mode: 0o755 });
  const shellState = path.join(root, ".openclaw-cutover");
  const savedHome = path.join(temporary.make("home-alias-"), "saved home");
  const state = path.join(savedHome, ".openclaw-cutover");
  const storage = path.join(root, "storage");
  const profile = path.join(storage, "profile");
  await fs.mkdir(profile, { recursive: true });
  await fs.symlink(profile, shellState, "junction");
  await fs.symlink(root, savedHome, "junction");
  const config = path.join(state, "openclaw.json");
  const savedConfig = '{"gateway":{"mode":"local"}}';
  const task = "OpenClaw Gateway (cutover)";
  const environment = {
    OPENCLAW_PROFILE: "cutover",
    HOME: savedHome,
    OPENCLAW_WINDOWS_TASK_NAME: "\\" + task,
    OPENCLAW_TASK_SCRIPT: scriptPath,
    OPENCLAW_SERVICE_KIND: "gateway",
    OPENCLAW_SERVICE_MARKER: "openclaw",
    OPENCLAW_LAUNCHD_LABEL: "ai.openclaw.gateway",
    OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway.service",
    PATH: path.dirname(process.execPath),
    EMPTY_VALUE: "",
  };
  const argv = [runtimePath, "--max-old-space-size=2048", previous, "gateway", "--port", "19437"];
  const caBundle = path.join(root, "custom-ca.pem");
  const logTarget = "%USERPROFILE%\\.openclaw\\logs\\gateway-stdout.log";
  const content = buildTaskScript({ programArguments: argv, workingDirectory: root, environment })
    .replace(
      "@echo off\r\n",
      [
        "@echo off",
        renderCmdSetAssignment("PATH", environment.PATH),
        renderCmdSetAssignment("CUTOVER_TASK_ONLY", "saved"),
        renderCmdSetAssignment("NODE_EXTRA_CA_CERTS", caBundle),
        renderCmdSetAssignment("OPENCLAW_CONFIG_READONLY", "1"),
        'set "EMPTY_VALUE="',
        "",
      ].join("\r\n"),
    )
    .replace(/< NUL\r\n$/u, `< "NUL" >> "${logTarget}" 2>&1\r\n`);
  await Promise.all([
    fs.writeFile(scriptPath, encodeWindowsLauncherScript({ format: "cmd", content })),
    fs.writeFile(config, savedConfig),
    fs.writeFile(path.join(root, ".env"), "CUTOVER_BOOTSTRAP_SCOPE=saved\n"),
  ]);

  const env = {
    ...args.env,
    ...environment,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    USERNAME: "operator",
    USERDOMAIN: "",
  };
  const shell = {
    ...env,
    HOME: root,
    OPENCLAW_HOME: root,
    OPENCLAW_STATE_DIR: shellState,
    OPENCLAW_CONFIG_PATH: path.join(shellState, "openclaw.json"),
  };
  await withDaemonRuntimePinMigration(shell, () => undefined);
  await withDaemonRuntimePinMigration(env, () => undefined);
  const selected = {
    status: "found" as const,
    taskPath: "\\" + task,
    state: 1,
    enabled: false,
    actions: [
      {
        type: 0,
        path: host === "win32" ? getWindowsCmdExePath() : process.execPath,
        arguments: '/d /s /c ""' + scriptPath + '""',
        workingDirectory: root,
      },
    ],
  };
  native.probe.mockReturnValue(selected);
  let running = false;
  vi.spyOn(processes, "readBoundedScheduledTaskProcess").mockImplementation(
    async (_env, _deadline, command) =>
      command ? { port: 19437, pid: running ? 42 : null, command } : null,
  );

  vi.spyOn(process, "execPath", "get").mockReturnValue(installerNode);
  if (host !== "win32") {
    const readCommand = readScheduledTaskCommand;
    vi.spyOn(taskLayout, "readScheduledTaskCommand").mockImplementation((taskEnv, options) =>
      readCommand(taskEnv, { ...options, requireLoaded: false, requireEffective: true }),
    );
  }
  vi.spyOn(windowsEncoding, "resolveWindowsOemCodePage").mockReturnValue(437);
  const resolveRoot = openclawRoot.resolveOpenClawPackageRoot;
  vi.spyOn(openclawRoot, "resolveOpenClawPackageRoot").mockImplementation((params) =>
    params?.moduleUrl?.includes("/cli/daemon-cli/")
      ? Promise.resolve(candidate)
      : resolveRoot(params),
  );
  vi.spyOn(cliCleanup, "closeCliResources").mockResolvedValue(undefined);
  vi.spyOn(cliScope, "withCliCommandCleanup").mockImplementation(async (_gateway, run) => run());
  const existingUri = nodeSqlite.resolveExistingSqliteFileUri;
  vi.spyOn(nodeSqlite, "resolveExistingSqliteFileUri").mockImplementation((file) =>
    existingUri(file, host),
  );
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  mockSystemAccountHome();
  try {
    process.argv = [process.execPath, replacement, "gateway", "install", "--force"];
    process.exitCode = 0;
    const scope = { kind: "gateway" as const, env };
    const pin = { runtime: "node" as const, path: runtimePath };
    const before = await readScheduledTaskCommand(env, { requireLoaded: true });
    commitDaemonRuntimePin(scope, { expected: readDaemonRuntimePin(scope, before), pin }, before);
    Object.assign(process.env, shell);
    delete process.env.OPENCLAW_WINDOWS_TASK_NAME;
    delete process.env.OPENCLAW_CONFIG_READONLY;
    let bootstrap: unknown;
    vi.spyOn(configGuard, "ensureConfigReady").mockImplementation(async () => {
      bootstrap = [
        process.env.OPENCLAW_STATE_DIR,
        process.env.OPENCLAW_CONFIG_PATH,
        process.env.OPENCLAW_WINDOWS_TASK_NAME,
        process.env.CUTOVER_BOOTSTRAP_SCOPE,
        process.env.OPENCLAW_CONFIG_READONLY,
      ];
    });
    const expectOriginalLauncher = async () => {
      expect(decodeWindowsLauncherScript({ buffer: await fs.readFile(scriptPath) })).toBe(content);
      expect(readDaemonRuntimePin(scope, before).pin).toEqual(pin);
    };
    const writeLauncher = (text: string) =>
      fs.writeFile(scriptPath, encodeWindowsLauncherScript({ format: "cmd", content: text }));
    await writeLauncher(content.replace(savedHome, checkout));
    await expect(runInstallerDisabledGatewayRefresh(npm)).rejects.toThrow(
      "non-default state dir or config path",
    );
    const withState = (dir: string) =>
      content.replace(
        "@echo off",
        `@echo off\r\n${renderCmdSetAssignment("OPENCLAW_STATE_DIR", dir)}`,
      );
    await writeLauncher(withState("C:relative"));
    await expect(runInstallerDisabledGatewayRefresh(npm)).rejects.toThrow();
    await writeLauncher(content);
    await expect(runInstallerDisabledGatewayRefresh(storage)).rejects.toThrow(
      /outside the npm package/iu,
    );
    await expect(fs.stat(doctorProof)).rejects.toMatchObject({ code: "ENOENT" });
    for (const logPath of [path.join(npm, "out.log"), "%UNKNOWN%\\out.log"]) {
      await writeLauncher(content.replace(logTarget, logPath));
      await expect(runInstallerDisabledGatewayRefresh(npm)).rejects.toThrow(/Gateway log path/iu);
    }
    await writeLauncher(content);
    const log = vi.spyOn(defaultRuntime, "log");
    await expect(runInstallerDisabledGatewayRefresh(npm)).resolves.toBe(false);
    await expect(fs.stat(doctorProof)).rejects.toMatchObject({ code: "ENOENT" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(path.dirname(runtimePath)));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/disabled.*PATH.*retry/iu));
    await expectOriginalLauncher();
    await fs.unlink(runtimePath);
    await fs.link(installerNode, runtimePath);
    running = true;
    await expect(runInstallerDisabledGatewayRefresh(npm)).resolves.toBe(false);
    await expect(fs.stat(doctorProof), "Doctor ran for a running Gateway").rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/stop.*gateway.*disabled.*retry/iu));
    await expectOriginalLauncher();
    running = false;
    const oldBundle = path.join(npm, "custom-ca.pem");
    await fs.writeFile(oldBundle, "fixture");
    const unsafe = content.replace(caBundle, path.join(savedHome, "npm", "custom-ca.pem"));
    await writeLauncher(unsafe);
    await expect(runInstallerDisabledGatewayRefresh(npm)).rejects.toThrow(
      /NODE_EXTRA_CA_CERTS.*retry/iu,
    );
    expect(decodeWindowsLauncherScript({ buffer: await fs.readFile(scriptPath) })).toBe(unsafe);
    expect(readDaemonRuntimePin(scope, before).pin).toEqual(pin);
    await expect(fs.stat(doctorProof)).rejects.toMatchObject({ code: "ENOENT" });
    await fs.rename(oldBundle, caBundle);
    await fs.writeFile(doctorProof + ".fail", "");
    await writeLauncher(withState(state + path.sep));
    await expect(runInstallerDisabledGatewayRefresh(npm)).rejects.toThrow();
    expect(JSON.parse(await fs.readFile(doctorProof, "utf8"))).toMatchObject({ state, config });
    await writeLauncher(content);
    await expect(runInstallerDisabledGatewayRefresh(npm)).rejects.toThrow();
    expect
      .soft(JSON.parse(await fs.readFile(doctorProof, "utf8")))
      .toMatchObject({ readOnly: "1", state, config });
    await expectOriginalLauncher();
    await fs.unlink(doctorProof + ".fail");
    await fs.unlink(doctorProof);
    candidate = path.join(root, "Claw!Lab");
    await writePackageRoot(candidate, "2.0.0");
    await fs.copyFile(path.join(checkout, "openclaw.mjs"), path.join(candidate, "openclaw.mjs"));
    await expect(runInstallerDisabledGatewayRefresh(npm)).rejects.toThrow(/exclamation mark/iu);
    await expect(fs.stat(doctorProof)).rejects.toMatchObject({ code: "ENOENT" });
    await expectOriginalLauncher();
    candidate = checkout;
    const sibling = { ...selected, taskPath: "OpenClaw Node", actions: [] };
    native.list.mockReturnValueOnce([sibling]);
    await expect(runInstallerDisabledGatewayRefresh(npm)).resolves.toBe(false);
    await expect(fs.stat(doctorProof)).rejects.toMatchObject({ code: "ENOENT" });
    await expectOriginalLauncher();
    native.list.mockReturnValueOnce([]).mockReturnValueOnce([sibling]);
    await expect(runInstallerDisabledGatewayRefresh(npm)).resolves.toBe(false);
    expect
      .soft(bootstrap)
      .toEqual([state, config, environment.OPENCLAW_WINDOWS_TASK_NAME, undefined, "1"]);
    const rebound = content.replace(quoteCmdScriptArg(previous), quoteCmdScriptArg(replacement));
    expect(decodeWindowsLauncherScript({ buffer: await fs.readFile(scriptPath) })).toBe(rebound);
    const after = await readScheduledTaskCommand(env, { requireLoaded: true });
    expect(readDaemonRuntimePin(scope, after).pin).toEqual(pin);
    expect(await fs.readFile(config, "utf8")).toBe(savedConfig);
    expect(await fs.readFile(launcherPath, "utf8")).toBe("original hidden launcher");
    expect(registration.xml).toBe(originalXml);
    expect(native.run).not.toHaveBeenCalled();
    expect(native.stop).not.toHaveBeenCalled();
    expect(native.exec.mock.calls.every(([command]) => command[0] === "/Query")).toBe(true);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Keep this checkout"));
    const doctor = JSON.parse(await fs.readFile(doctorProof, "utf8"));
    expect(doctor).toMatchObject({
      argv: ["doctor", "--fix", "--non-interactive"],
      cwd: process.cwd(),
      runtime: process.execPath,
      taskOnly: null,
      state,
      config,
    });
    expect(doctor.launcher).toBe(content);
    await expect(runInstallerDisabledGatewayRefresh(npm)).resolves.toBe(true);
    expect(native.run).not.toHaveBeenCalled();
    native.probe.mockReturnValue({ ...selected, state: 3, enabled: true });
    await expect(runInstallerDisabledGatewayRefresh(npm)).resolves.toBe(true);
    selected.actions[0]!.workingDirectory = npm;
    await expect(runInstallerDisabledGatewayRefresh(npm)).resolves.toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`working directory "${npm}"`));
  } finally {
    await closeStateDatabaseForTest();
    process.argv = callerArgv;
    process.exitCode = exitCode;
    restore.restore();
  }
});

it("leaves both original launchers intact when staging cannot capture the hidden launcher", async () => {
  const { args, scriptPath, launcherPath, original } = await fixture();
  await fs.unlink(launcherPath);
  await fs.mkdir(launcherPath);
  await expect(stageScheduledTask(args)).rejects.toThrow();
  expect(await fs.readFile(scriptPath)).toEqual(original);
  expect((await fs.stat(launcherPath)).isDirectory()).toBe(true);
});

it("keeps the registration and recovery when the XML upgrade is rejected", async () => {
  const { args, scriptPath, registration, assertBackups } = await fixture();
  const execute = native.exec.getMockImplementation()!;
  native.exec.mockImplementation(async (command) =>
    command[0] === "/Create"
      ? { code: 2, stdout: "", stderr: "registration rejected" }
      : execute(command),
  );
  await expect(installScheduledTask(args)).resolves.toEqual({ scriptPath });
  expect(args.warn).toHaveBeenCalledWith(
    expect.stringMatching(
      /left unchanged.*battery settings.*registration rejected.*Inspect Task Scheduler.*retry the service installation/u,
    ),
  );
  expect(registration.xml).toBe(originalXml);
  expect(native.exec.mock.calls.some(([command]) => command[0] === "/Change")).toBe(false);
  expect(native.run).toHaveBeenCalledOnce();
  expect((await readScheduledTaskCommand(args.env))?.programArguments).toEqual(
    args.programArguments,
  );
  await assertBackups();
});

it.each([
  "backup-read",
  "before-publication",
  "partial-publication",
  "before-activation",
  "after-registration",
  "during-activation",
])("compensates only owned effects after custody revocation %s", async (phase) => {
  const { args, scriptPath, launcherPath, assertRestored, assertBackups } = await fixture();
  let revoked = false;
  const execute = native.exec.getMockImplementation()!;
  native.exec.mockImplementation(async (command) => {
    const result = await execute(command);
    if (phase === "backup-read" && command[0] === "/Query") {
      revoked = true;
      assertGatewayServiceUpdateCurrent();
    }
    if (
      phase === "after-registration" &&
      command[0] === "/Query" &&
      result.stdout !== originalXml
    ) {
      revoked = true;
    }
    return result;
  });
  const rename = fs.rename;
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementation(async (...parameters) => {
    const handle = await open(...parameters);
    if (
      phase === "before-publication" &&
      typeof parameters[0] === "string" &&
      parameters[0].startsWith(
        path.join(path.dirname(scriptPath), `.${path.basename(scriptPath)}.openclaw`),
      )
    ) {
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => {
        await sync();
        revoked = true;
      });
    }
    return handle;
  });
  vi.spyOn(fs, "rename").mockImplementation(async (...parameters) => {
    await rename(...parameters);
    if (
      (phase === "partial-publication" && parameters[1] === scriptPath) ||
      (phase === "before-activation" && parameters[1] === launcherPath)
    ) {
      revoked = true;
    }
  });
  native.run.mockImplementation(async () => {
    revoked = true;
    return "scheduled-task";
  });
  await expect(installWithCustody(args, () => revoked)).rejects.toMatchObject({
    code: "service-authority-revoked",
    outcome: phase === "before-publication" || phase === "backup-read" ? "unchanged" : "restored",
  });
  await assertRestored();
  if (phase === "backup-read") {
    await expect(fs.stat(`${scriptPath}.task.xml.bak`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(`${scriptPath}.bak`)).rejects.toMatchObject({ code: "ENOENT" });
  } else {
    await assertBackups();
  }
  const mutations = native.exec.mock.calls
    .map(([command]) => command)
    .filter((command) => command[0] !== "/Query");
  if (phase === "during-activation" || phase === "after-registration") {
    expect(mutations.map((command) => command[0])).toEqual([
      "/Create",
      "/Change",
      "/End",
      "/Create",
    ]);
    expect(mutations[1]).toContain("/DISABLE");
  } else {
    expect(mutations).toEqual([]);
    expect(native.run).not.toHaveBeenCalled();
  }
  expect(args.warn).not.toHaveBeenCalled();
});

it.each(["before-rename", "after-rename", "foreign-after-rename"])(
  "settles a launcher publication failure %s before reporting recovery",
  async (phase) => {
    const { args, scriptPath, launcherPath, original, assertRestored, assertBackups } =
      await fixture();
    await fs.chmod(scriptPath, 0o640);
    const originalMode = (await fs.stat(scriptPath)).mode & 0o7777;
    let revoked = false;
    let renamed = false;
    let faulted = false;
    let foreignInode: number | undefined;
    const rename = fs.rename;
    const open = fs.open;
    vi.spyOn(fs, "rename").mockImplementation(async (...parameters) => {
      if (!faulted && parameters[1] === scriptPath && phase === "before-rename") {
        faulted = true;
        revoked = true;
        throw new Error("Launcher rename rejected");
      }
      await rename(...parameters);
      if (parameters[1] === scriptPath) {
        renamed = true;
      }
    });
    vi.spyOn(fs, "open").mockImplementation(async (...parameters) => {
      const handle = await open(...parameters);
      if (
        parameters[1] === "wx" &&
        typeof parameters[0] === "string" &&
        parameters[0].startsWith(
          path.join(path.dirname(scriptPath), `.${path.basename(scriptPath)}.openclaw`),
        )
      ) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementation(async () => {
          await close();
          if (!renamed || faulted) {
            return;
          }
          faulted = true;
          if (phase === "foreign-after-rename") {
            const replacement = `${scriptPath}.operator`;
            await fs.writeFile(replacement, await fs.readFile(scriptPath), { mode: 0o600 });
            await rename(replacement, scriptPath);
            foreignInode = (await fs.stat(scriptPath)).ino;
          }
          revoked = true;
          throw new Error("Published launcher descriptor close failed");
        });
      }
      return handle;
    });

    await expect(installWithCustody(args, () => revoked)).rejects.toMatchObject({
      code: "service-authority-revoked",
      outcome:
        phase === "before-rename"
          ? "unchanged"
          : phase === "after-rename"
            ? "restored"
            : "recovery-pending",
    });
    expect(faulted).toBe(true);
    if (phase === "foreign-after-rename") {
      expect((await fs.stat(scriptPath)).ino).toBe(foreignInode);
      expect(await fs.readFile(scriptPath)).not.toEqual(original);
      expect(await fs.readFile(launcherPath, "utf8")).toBe("original hidden launcher");
    } else {
      await assertRestored();
      expect((await fs.stat(scriptPath)).mode & 0o7777).toBe(originalMode);
    }
    await assertBackups();
    expect(native.run).not.toHaveBeenCalled();
    expect(native.exec.mock.calls.every(([command]) => command[0] === "/Query")).toBe(true);
  },
);

it.each([
  "queued",
  "unknown-state",
  "unknown-process",
  "foreign-registration",
  "foreign-launcher",
  "foreign-partial-publication",
  "registration-without-receipt",
])("retains backups with an incomplete outcome when compensation sees %s", async (failure) => {
  const { args, scriptPath, original, registration, assertBackups } = await fixture();
  let revoked = false;
  const rename = fs.rename;
  if (failure === "foreign-partial-publication") {
    vi.spyOn(fs, "rename").mockImplementation(async (...parameters) => {
      await rename(...parameters);
      if (parameters[1] === scriptPath) {
        await fs.writeFile(scriptPath, "unrelated replacement");
        revoked = true;
      }
    });
  }
  if (failure === "registration-without-receipt") {
    const execute = native.exec.getMockImplementation()!;
    native.exec.mockImplementation(async (command) => {
      const result = await execute(command);
      if (command[0] === "/Create") {
        revoked = true;
      }
      return result;
    });
  }
  native.run.mockImplementation(async () => {
    revoked = true;
    if (failure === "queued") {
      native.probe.mockReturnValue({ status: "found", state: 2, enabled: false });
    }
    if (failure === "unknown-state") {
      native.probe.mockReturnValue({
        status: "unknown",
        detail: "unavailable",
        diagnostic: { kind: "invalid-response" },
      });
    }
    if (failure === "unknown-process") {
      native.runtime.mockResolvedValue({ status: "unknown" });
    }
    if (failure === "foreign-registration") {
      registration.xml = originalXml;
    }
    if (failure === "foreign-launcher") {
      await fs.writeFile(scriptPath, "unrelated replacement");
    }
    return "scheduled-task";
  });
  await expect(installWithCustody(args, () => revoked)).rejects.toMatchObject({
    code: "service-authority-revoked",
    outcome: "recovery-pending",
  });
  await assertBackups();
  expect(await fs.readFile(scriptPath)).not.toEqual(original);
  expect(args.warn).toHaveBeenCalledWith(expect.stringContaining("queued task may still start"));
  expect(native.exec.mock.calls.filter(([command]) => command[0] === "/Create")).toHaveLength(
    failure === "foreign-partial-publication" ? 0 : 1,
  );
  if (failure.startsWith("foreign-")) {
    expect(
      native.exec.mock.calls.some(
        ([command]) => command.includes("/DISABLE") || command[0] === "/End",
      ),
    ).toBe(false);
  }
});

it.each(["publication", "activation"])(
  "leaves transactional repair recovery to its caller after revoked %s",
  async (phase) => {
    const { args, scriptPath, launcherPath, original } = await fixture();
    let revoked = false;
    const written: string[] = [];
    const definitionTransaction: GatewayServiceDefinitionTransactionHooks = {
      assertCurrent: () => {},
      beforeWrite: async () => {},
      filePrepared: async () => {},
      fileWritten: async (file) => {
        written.push(file);
        if (phase === "publication" && file === scriptPath) {
          revoked = true;
        }
      },
      taskPrepared: async () => {},
      taskWritten: async () => {},
    };
    native.run.mockImplementation(async () => {
      revoked = true;
      return "scheduled-task";
    });
    await expect(
      installWithCustody({ ...args, definitionTransaction }, () => revoked),
    ).rejects.toMatchObject({ code: "service-authority-revoked", outcome: undefined });
    expect(await fs.readFile(scriptPath)).not.toEqual(original);
    expect(written).toEqual(phase === "publication" ? [scriptPath] : [scriptPath, launcherPath]);
    expect(native.exec.mock.calls.map(([command]) => command[0])).toEqual(
      phase === "publication" ? [] : ["/Query", "/Create"],
    );
    for (const backup of [
      `${scriptPath}.bak`,
      `${launcherPath}.bak`,
      `${scriptPath}.task.xml.bak`,
    ]) {
      await expect(fs.stat(backup)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(args.warn).not.toHaveBeenCalled();
  },
);

it.each([
  "running",
  "running-disabled",
  "stopped",
  "revival-unconfirmed",
  "revival-denied",
  "disabled-revival-unconfirmed",
])("restores the original Scheduled Task runtime after rollback (%s)", async (scenario) => {
  const enabled = scenario !== "running-disabled" && scenario !== "disabled-revival-unconfirmed";
  const { args, scriptPath, original, registration, assertRestored, assertBackups } =
    await fixture(enabled);
  const originallyRunning = scenario !== "stopped";
  let taskRunning = originallyRunning;
  let taskEnabled = enabled;
  native.probe.mockImplementation(() => ({
    status: "found",
    state: taskRunning ? 4 : 3,
    enabled: taskEnabled,
  }));
  let revoked = false;
  native.run.mockImplementation(async () => {
    revoked = true;
    return "scheduled-task";
  });
  const execute = native.exec.getMockImplementation()!;
  native.exec.mockImplementation(async (command) => {
    if (command[0] === "/Run") {
      assertGatewayServiceUpdateCurrent();
      expect(await fs.readFile(scriptPath)).toEqual(original);
      expect(registration.xml).toBe(originalXml.replace("<Enabled>false", "<Enabled>true"));
      if (scenario === "revival-denied") {
        return { code: 1, stdout: "", stderr: "Access denied" };
      }
      taskRunning = !scenario.endsWith("revival-unconfirmed");
    }
    if (command[0] === "/End") {
      taskRunning = false;
    }
    if (command.includes("/DISABLE")) {
      taskEnabled = false;
    }
    if (command.includes("/ENABLE")) {
      taskEnabled = true;
    }
    return execute(command);
  });
  native.running.mockImplementation(async () => taskRunning);
  const pending = scenario.includes("revival-");
  await expect(installWithCustody(args, () => revoked)).rejects.toMatchObject({
    code: "service-authority-revoked",
    outcome: pending ? "recovery-pending" : "restored",
  });
  await assertRestored();
  await assertBackups();
  expect(native.exec.mock.calls.filter(([command]) => command[0] === "/Run")).toHaveLength(
    originallyRunning ? 1 : 0,
  );
  expect(native.exec.mock.calls.some(([command]) => command.includes("/ENABLE"))).toBe(true);
  expect(taskRunning).toBe(originallyRunning && !pending);
  if (pending) {
    expect(args.warn).toHaveBeenCalledWith(
      expect.stringContaining("recovery did not confirm completion"),
    );
  } else {
    expect(args.warn).not.toHaveBeenCalled();
  }
});

it("runs the caller's recovery hook once the replacement has stopped, before the previous task runs", async () => {
  const { args } = await fixture(true);
  let running = true;
  let enabled = true;
  native.probe.mockImplementation(() => ({
    status: "found",
    state: running ? 4 : enabled ? 3 : 1,
    enabled,
  }));
  native.runtime.mockImplementation(async () => ({ status: running ? "running" : "stopped" }));
  native.stop.mockImplementation(async (params) => {
    params.onProcessStopped?.();
    running = false;
    params.onEndMutation?.();
    return false;
  });
  const events: string[] = [];
  const execute = native.exec.getMockImplementation()!;
  native.exec.mockImplementation(async (command) => {
    if (command[0] === "/End" || command[0] === "/Run") {
      events.push(command[0]);
      running = command[0] === "/Run";
    }
    if (command.includes("/DISABLE")) {
      enabled = false;
    }
    if (command.includes("/ENABLE")) {
      enabled = true;
    }
    return execute(command);
  });
  native.run.mockRejectedValueOnce(new Error("Synthetic activation failure"));

  await expect(
    installScheduledTask({
      ...args,
      beforeRecovery: async () => {
        events.push(running || enabled ? "hook before settlement" : "hook");
      },
    }),
  ).rejects.toThrow("Synthetic activation failure");
  expect(events).toEqual(["/End", "hook", "/Run"]);
});

it("keeps the durable copy and its backup when task recovery cannot settle the replacement", async () => {
  const { args } = await fixture();
  const durable = resolveNpmGlobalPrefixLayoutFromPrefix(
    path.join(args.env.OPENCLAW_STATE_DIR, "npm"),
  );
  const packageRoot = path.join(durable.globalRoot, "openclaw");
  const liveVersion = async () =>
    JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8")).version;
  await writePackageRoot(packageRoot, "1.0.0");
  native.durableUpdate.mockImplementation(
    async (params: {
      validateCandidate?: (root: string) => Promise<unknown>;
      beforeActivate?: () => Promise<void>;
      onTransaction?: (transaction: PackageUpdateTransaction) => void | Promise<void>;
    }) => {
      const prefix = path.join(args.env.OPENCLAW_STATE_DIR, "stage");
      const layout = resolveNpmGlobalPrefixLayoutFromPrefix(prefix);
      const stagedRoot = path.join(layout.globalRoot, "openclaw");
      await writePackageRoot(stagedRoot, "2.0.0");
      await fs.mkdir(layout.binDir, { recursive: true });
      await fs.writeFile(path.join(layout.binDir, "openclaw"), "launcher 2.0.0\n");
      await params.validateCandidate?.(stagedRoot);
      await params.beforeActivate?.();
      const result = await swapStagedPackageInstall({
        installTarget: createNpmTarget(durable.globalRoot),
        packageName: "openclaw",
        stage: {
          prefix,
          layout,
          packageRoot: stagedRoot,
          installTarget: createNpmTarget(layout.globalRoot),
        },
        ...(params.onTransaction ? { onTransaction: params.onTransaction } : {}),
      });
      return { failedStep: result.status === "committed" ? null : result.step };
    },
  );
  native.run.mockImplementation(async () => {
    native.probe.mockReturnValue({ status: "found", state: 2, enabled: false });
    throw new Error("Synthetic activation failure");
  });
  const warn = vi.fn();

  await expect(
    installDurableServiceCli({
      env: args.env,
      replacement: {
        version: "2.0.0",
        globalRoot: durable.globalRoot,
        packageRoot,
        entrypoint: path.join(packageRoot, "dist", "index.js"),
      },
      install: async (beforeMutation, beforeRecovery) => {
        await beforeMutation?.();
        await installScheduledTask({ ...args, beforeRecovery });
      },
      verify: async () => true,
      warn,
    }),
  ).rejects.toThrow("previous service definition could not be restored");
  expect(await liveVersion()).toBe("2.0.0");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("without a settled service recovery"));
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("inspect the installation and backups"),
  );
});

it("restores an enabled task whose export places the update's disable in schema order", async () => {
  const f = await fixture(true);
  const exported =
    "<Task><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><Hidden>false</Hidden></Settings><Actions><Exec><Command>original</Command></Exec></Actions></Task>";
  let enabled = true;
  const exportXml = (xml: string) =>
    xml
      .replace(/(<Settings>[\s\S]*?)<Enabled>(?:true|false)<\/Enabled>/u, "$1")
      .replace("</Hidden>", enabled ? "</Hidden>" : "</Hidden><Enabled>false</Enabled>");
  f.registration.xml = exported;
  native.probe.mockImplementation(() => ({ status: "found", state: 3, enabled }));
  const execute = native.exec.getMockImplementation()!;
  native.exec.mockImplementation(async (command) => {
    if (command[0] === "/Query") {
      return { code: 0, stdout: exportXml(f.registration.xml), stderr: "" };
    }
    if (command.includes("/DISABLE") || command.includes("/ENABLE")) {
      enabled = command.includes("/ENABLE");
      return { code: 0, stdout: "", stderr: "" };
    }
    return execute(command);
  });
  const failure = new Error("Synthetic activation failure");
  native.run.mockRejectedValueOnce(failure);
  await expect(installScheduledTask(f.args)).rejects.toBe(failure);
  expect(await fs.readFile(f.scriptPath)).toEqual(f.original);
  expect(enabled).toBe(true);
  expect(exportXml(f.registration.xml)).toBe(exported);
});
