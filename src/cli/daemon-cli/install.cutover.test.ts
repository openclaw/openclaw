import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { copyTreeCloseOnExec } from "../../../test/helpers/close-on-exec-copy.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { quoteCmdScriptArg } from "../../daemon/cmd-argv.js";
import { renderCmdSetAssignment } from "../../daemon/cmd-set.js";
import {
  commitDaemonRuntimePin,
  readDaemonRuntimePin,
  withDaemonRuntimePinMigration,
} from "../../daemon/runtime-pin-state.js";
import * as taskExec from "../../daemon/schtasks-exec.js";
import {
  buildTaskScript,
  encodeWindowsLauncherScript,
  readScheduledTaskCommand,
} from "../../daemon/schtasks-layout.js";
import * as taskProcess from "../../daemon/schtasks-process.js";
import * as taskProbe from "../../daemon/schtasks-state-probe.js";
import { setScheduledTaskXmlEnabled } from "../../daemon/schtasks-xml-enabled.js";
import { buildScheduledTaskXml } from "../../daemon/schtasks-xml.js";
import * as serviceLock from "../../daemon/service-operation-lock.js";
import { mockSystemAccountHome } from "../../daemon/service.test-helpers.js";
import * as nodeSqlite from "../../infra/node-sqlite.js";
import * as packageRoot from "../../infra/openclaw-root.js";
import * as windowsEncoding from "../../infra/windows-encoding.js";
import { getWindowsCmdExePath } from "../../infra/windows-install-roots.js";
import * as processExec from "../../process/exec.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { captureFullEnv } from "../../test-utils/env.js";
import * as startup from "../command-execution-startup.js";
import * as pluginInvocation from "../run-main-plugin-cache.js";
import * as cliCleanup from "../runtime-cleanup.js";
import { runInstallerDisabledGatewayRefresh } from "./install.js";

const hostPlatform = vi.hoisted(() => process.platform);
vi.mock("../../daemon/schtasks-layout.js", async (original) => {
  const actual = await original<typeof import("../../daemon/schtasks-layout.js")>();
  return {
    ...actual,
    readScheduledTaskCommand: (
      env: Parameters<typeof actual.readScheduledTaskCommand>[0],
      options?: Parameters<typeof actual.readScheduledTaskCommand>[1],
    ) =>
      actual.readScheduledTaskCommand(
        env,
        hostPlatform === "win32" ? options : { ...options, requireLoaded: false },
      ),
  };
});

const temporary = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeStateDatabaseForTest();
  vi.restoreAllMocks();
});

it("rebinds only the saved CLI entry and keeps its state-scoped pin", async () => {
  const restoreEnv = captureFullEnv();
  const exitCode = process.exitCode;
  const originalArgv = process.argv;
  const callerNodeOptions = process.env.NODE_OPTIONS;
  const root = temporary.make("installer-cutover-");
  const oldRoot = path.join(root, "npm", "openclaw");
  const replacementRoot = path.join(root, "Git checkout=preserved", "openclaw");
  const stateDir = path.join(root, "saved-state-alias");
  const shellState = path.join(root, ".openclaw-cutover");
  const cwd = path.join(root, "working directory");
  const runtimePath = path.join(root, "pinned runtime", path.basename(process.execPath));
  const configPath = path.join(stateDir, "openclaw.json");
  for (const directory of [oldRoot, replacementRoot]) {
    await fs.mkdir(path.join(directory, "dist"), { recursive: true });
    await fs.writeFile(path.join(directory, "package.json"), '{"name":"openclaw"}');
    await fs.writeFile(path.join(directory, "dist", "entry.js"), "");
  }
  for (const directory of [shellState, cwd, path.dirname(runtimePath)]) {
    await fs.mkdir(directory);
  }
  copyTreeCloseOnExec(process.execPath, runtimePath);
  await fs.symlink(shellState, stateDir, "junction");
  await fs.writeFile(path.join(cwd, ".env"), "CUTOVER_BOOTSTRAP_SCOPE=saved\n");
  await fs.writeFile(configPath, '{"gateway":{"mode":"local"}}');
  const script = path.join(root, "custom launcher.cmd");
  const wrapper = script.replace(/\.cmd$/, ".vbs");
  const environment = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_SERVICE_KIND: "gateway",
    OPENCLAW_PROFILE: "cutover",
    OPENCLAW_WINDOWS_TASK_NAME: "\\OpenClaw Gateway (cutover)",
    OPENCLAW_TASK_SCRIPT: script,
    PATH: path.dirname(process.execPath),
    CUSTOM: "saved value",
    EMPTY_VALUE: "",
    NODE_OPTIONS: "--stack-trace-limit=17",
  };
  const savedEntry = path.join(oldRoot, "dist", "entry.js");
  const argv = [
    runtimePath,
    "--max-old-space-size=2048",
    savedEntry,
    "--log-level",
    "debug",
    "gateway",
    "--port",
    "19437",
    "--bind",
    "loopback",
  ];
  const logPath = path.join(oldRoot, "gateway.log");
  const content = buildTaskScript({
    programArguments: argv,
    workingDirectory: cwd,
    environment,
  })
    .replace(
      "@echo off\r\n",
      `@echo off\r\n${renderCmdSetAssignment("PATH", environment.PATH)}\r\n${renderCmdSetAssignment("EMPTY_VALUE", "")}\r\n`,
    )
    .replace(/\r\n$/, ` >> ${quoteCmdScriptArg(logPath)} 2>&1\r\n`);
  await fs.writeFile(script, encodeWindowsLauncherScript({ format: "cmd", content }));
  await fs.writeFile(wrapper, "unrelated operator wrapper");
  const xml = setScheduledTaskXmlEnabled(
    buildScheduledTaskXml({
      taskDescription: "OpenClaw Gateway (cutover)",
      taskUser: "operator",
      launchPath: script,
    }),
    false,
  );
  const savedEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    OPENCLAW_HOME: root,
    USERNAME: "operator",
    USERDOMAIN: "",
    ...environment,
    OPENCLAW_PROFILE: "cutover",
  };
  const shellEnv = {
    ...savedEnv,
    OPENCLAW_STATE_DIR: shellState,
    OPENCLAW_CONFIG_PATH: path.join(shellState, "openclaw.json"),
    OPENCLAW_WINDOWS_TASK_NAME: undefined,
  };
  vi.spyOn(serviceLock, "withGatewayServiceOperationLock").mockImplementation(async (_env, run) =>
    run(() => {}),
  );
  await withDaemonRuntimePinMigration(shellEnv, () => undefined);
  await withDaemonRuntimePinMigration(savedEnv, () => undefined);
  vi.spyOn(taskProbe, "probeScheduledTaskState").mockReturnValue({
    status: "found",
    taskPath: "\\OpenClaw Gateway (cutover)",
    state: 1,
    enabled: false,
    actions: [
      {
        type: 0,
        path: hostPlatform === "win32" ? getWindowsCmdExePath() : process.execPath,
        arguments: `/d /s /c ""${script}""`,
        workingDirectory: path.dirname(script),
      },
    ],
  });
  vi.spyOn(taskProbe, "probeScheduledTaskExists").mockReturnValue(true);
  vi.spyOn(taskExec, "execSchtasks").mockImplementation(async (args) => {
    if (args[0] !== "/Query") {
      throw new Error(`Unexpected native mutation: ${args.join(" ")}`);
    }
    return { code: 0, stdout: xml, stderr: "" };
  });
  vi.spyOn(taskProcess, "readBoundedScheduledTaskProcess").mockImplementation(
    async (_env, _deadline, command) => (command ? { port: 19437, pid: null, command } : null),
  );
  vi.spyOn(windowsEncoding, "resolveWindowsOemCodePage").mockReturnValue(437);
  const resolveRoot = packageRoot.resolveOpenClawPackageRoot;
  vi.spyOn(packageRoot, "resolveOpenClawPackageRoot").mockImplementation((params) =>
    params?.moduleUrl?.includes("/cli/daemon-cli/")
      ? Promise.resolve(replacementRoot)
      : resolveRoot(params),
  );
  vi.spyOn(cliCleanup, "closeCliResources").mockResolvedValue(undefined);
  vi.spyOn(pluginInvocation, "withCliPluginInvocation").mockImplementation(async (_enabled, run) =>
    run(),
  );
  const runExec = processExec.runExec;
  vi.spyOn(processExec, "runExec").mockImplementation((command, args, options = 10_000) => {
    if (hostPlatform === "win32" || path.basename(args[0] ?? "") !== "daemon-runtime-probe.mjs") {
      return runExec(command, args, options);
    }
    const opts = typeof options === "number" ? { timeoutMs: options } : options;
    return promisify(execFile)(command, args, {
      cwd: opts.cwd,
      env: { ...(opts.baseEnv ?? process.env), ...opts.env },
      timeout: opts.timeoutMs,
      encoding: "utf8",
    });
  });
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  mockSystemAccountHome();
  const existingUri = nodeSqlite.resolveExistingSqliteFileUri;
  vi.spyOn(nodeSqlite, "resolveExistingSqliteFileUri").mockImplementation((pathname) =>
    existingUri(pathname, hostPlatform),
  );
  try {
    process.argv = [
      process.execPath,
      path.join(replacementRoot, "dist", "entry.js"),
      "gateway",
      "install",
      "--force",
    ];
    delete process.env.OPENCLAW_WINDOWS_TASK_NAME;
    const original = await readScheduledTaskCommand(savedEnv, {
      requireEffective: true,
      requireLoaded: true,
    });
    expect(original?.environment).toEqual(environment);
    const scope = { kind: "gateway" as const, env: savedEnv };
    const pin = { runtime: "node" as const, path: runtimePath };
    commitDaemonRuntimePin(
      scope,
      { expected: readDaemonRuntimePin(scope, original), pin },
      original,
    );
    Object.assign(process.env, shellEnv, { CUSTOM: "shell value" });
    delete process.env.OPENCLAW_WINDOWS_TASK_NAME;
    if (callerNodeOptions === undefined) {
      delete process.env.NODE_OPTIONS;
    } else {
      process.env.NODE_OPTIONS = callerNodeOptions;
    }
    process.exitCode = 0;
    let bootstrapScope: unknown;
    vi.spyOn(startup, "ensureCliExecutionBootstrap").mockImplementation(async () => {
      bootstrapScope = {
        state: process.env.OPENCLAW_STATE_DIR,
        config: process.env.OPENCLAW_CONFIG_PATH,
        dotenv: process.env.CUTOVER_BOOTSTRAP_SCOPE,
        task: process.env.OPENCLAW_WINDOWS_TASK_NAME,
        nodeOptions: process.env.NODE_OPTIONS,
      };
    });
    const mayRetire = await runInstallerDisabledGatewayRefresh(oldRoot);
    expect.soft(bootstrapScope).toEqual({
      state: stateDir,
      config: configPath,
      dotenv: "saved",
      task: environment.OPENCLAW_WINDOWS_TASK_NAME,
      nodeOptions: callerNodeOptions,
    });
    const replacement = path.join(replacementRoot, "dist", "entry.js");
    expect(await fs.readFile(script)).toEqual(
      encodeWindowsLauncherScript({
        format: "cmd",
        content: content.replace(quoteCmdScriptArg(argv[2]!), quoteCmdScriptArg(replacement)),
      }),
    );
    const saved = await readScheduledTaskCommand(savedEnv, {
      requireEffective: true,
      requireLoaded: true,
    });
    const expectedArguments = [argv[0], argv[1], replacement, ...argv.slice(3)];
    expect(saved).toMatchObject({
      programArguments: expectedArguments,
      workingDirectory: cwd,
      environment,
    });
    expect(readDaemonRuntimePin(scope, saved).pin).toEqual(pin);
    expect(readDaemonRuntimePin({ kind: "gateway", env: shellEnv }, saved).stored).toBe(false);
    expect(await fs.readFile(wrapper, "utf8")).toBe("unrelated operator wrapper");
    expect(process.exitCode).toBe(1);
    expect(mayRetire).toBe(false);
  } finally {
    process.exitCode = exitCode;
    process.argv = originalArgv;
    restoreEnv.restore();
  }
});
