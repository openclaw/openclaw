import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { encodeWindowsLauncherScript } from "../infra/windows-launcher-encoding.js";
import { assertDaemonRuntimePinDefinition } from "./runtime-pin-state.js";
import {
  buildHiddenLauncherScript,
  buildTaskScript,
  buildStartupLauncherScript,
  readScheduledTaskCommand,
  readStartupEntryCommand,
  resolveStartupEntryPath,
  resolveStartupEntryPaths,
  resolveTaskScriptPath,
} from "./schtasks-layout.js";
import { isScheduledTaskEnabled, readScheduledTaskRuntime } from "./schtasks-runtime.js";
import { sanitizeServiceInspectionError } from "./service-inspection-error.js";
import { hasGatewayServiceLauncherOverride } from "./service-types.js";

const resolveWindowsOemEncodingMock = vi.hoisted(() => vi.fn((): string | null => null));
const spawnSync = vi.hoisted(() => vi.fn());
const temporary = useAutoCleanupTempDirTracker(afterEach);

vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  spawnSync,
}));

vi.mock("../infra/windows-encoding.js", async () => {
  const actual = await vi.importActual<typeof import("../infra/windows-encoding.js")>(
    "../infra/windows-encoding.js",
  );
  return {
    ...actual,
    resolveWindowsOemCodePage: () => 437,
    resolveWindowsOemEncoding: () => resolveWindowsOemEncodingMock(),
  };
});

beforeEach(() => {
  spawnSync.mockReset();
  resolveWindowsOemEncodingMock.mockReset();
  resolveWindowsOemEncodingMock.mockReturnValue(null);
});

afterEach(() => vi.restoreAllMocks());

const inspectionError = "Effective Scheduled Task service command could not be inspected.";
type RegisteredAction = { type: number; path: string; arguments: string; workingDirectory: string };
function taskAction(pathname: string, args = "", workingDirectory = ""): RegisteredAction {
  return { type: 0, path: pathname, arguments: args, workingDirectory };
}
function mockRegisteredTask(
  actions: RegisteredAction[],
  taskPath = "\\OpenClaw Gateway",
  state = 4,
) {
  spawnSync.mockReturnValue({ status: 0, stdout: JSON.stringify({ taskPath, state, actions }) });
}
function effectiveCommand(env: Parameters<typeof readScheduledTaskCommand>[0]) {
  return readScheduledTaskCommand(env, { requireEffective: true, requireLoaded: true });
}
function mockLauncherFiles(files: Map<string, string | Buffer>, fallback?: string) {
  return vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
    if (typeof pathname !== "string") {
      throw new TypeError("Test launcher paths must be strings");
    }
    const content = files.get(pathname) ?? fallback;
    if (content === undefined) {
      throw Object.assign(new Error("Missing test launcher"), { code: "ENOENT" });
    }
    return Buffer.from(content);
  });
}
const backupArguments = [
  "C:\\Node\\node.exe",
  "C:\\OtherInstall\\openclaw.mjs",
  "gateway",
  "--port",
  "19789",
];
const backupCommand = '"C:\\Node\\node.exe" "C:\\OtherInstall\\openclaw.mjs" gateway --port 19789';

describe("readScheduledTaskCommand", () => {
  it("reads a direct registered executable without inventing a launcher", async () => {
    const action = {
      path: "C:\\OpenClaw\\openclaw.exe",
      arguments: 'gateway run --label "literal ^! label"',
    };
    const taskName = "\\Custom\\Gateway";
    mockRegisteredTask([taskAction(action.path, action.arguments, "C:\\OpenClaw")], taskName);
    const env = { USERPROFILE: "C:\\Users\\test", OPENCLAW_WINDOWS_TASK_NAME: taskName };
    const readFile = vi.spyOn(fs, "readFile");
    const onEffectiveExecutable = vi.fn();
    await expect(
      readScheduledTaskCommand(env, {
        requireEffective: true,
        requireLoaded: true,
        onEffectiveExecutable,
      }),
    ).resolves.toEqual({
      programArguments: [action.path, "gateway", "run", "--label", "literal ^! label"],
      workingDirectory: "C:\\OpenClaw",
    });
    expect(onEffectiveExecutable).toHaveBeenCalledExactlyOnceWith(action.path);
    await expect(readScheduledTaskRuntime(env, { requireLoaded: true })).resolves.toMatchObject({
      status: "unknown",
      state: "Running",
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it.each(["environment expansion", "ambiguous quotes"] as const)(
    "does not report a direct executable command with %s",
    async (kind) => {
      const action = taskAction(
        "C:\\Node\\node.exe",
        kind === "environment expansion"
          ? '"%OPENCLAW_HOME%\\openclaw.mjs" gateway'
          : '"C:\\OpenClaw\\openclaw.mjs gateway',
      );
      mockRegisteredTask([action], "\\Custom\\Gateway");
      await expect(
        readScheduledTaskCommand(
          { OPENCLAW_WINDOWS_TASK_NAME: "\\Custom\\Gateway" },
          { requireLoaded: true },
        ),
      ).rejects.toThrow(inspectionError);
    },
  );

  const relativeVbs = buildHiddenLauncherScript({ scriptPath: "g.cmd", taskSupervisor: true });
  const targetHint = "Keep any WScript launcher marker in place. Change only the Run target";
  const bodyHint =
    "Keep any WScript launcher marker in place. Restore the generated VBS wrapper structure. Remove extra statements";
  const incompleteVbs = relativeVbs.slice(0, relativeVbs.indexOf("WScript.Quit"));
  it.each([
    ["C:\\gateway.vbs", "Unrecognized Scheduled Task VBS wrapper"],
    [
      "C:\\extra.vbs",
      "Unrecognized Scheduled Task VBS wrapper",
      "",
      buildHiddenLauncherScript({ scriptPath: "C:\\gateway.cmd", taskSupervisor: true }) +
        'WScript.Echo "extra"\r\n',
    ],
    ["C:\\relative.vbs", "Scheduled Task VBS target is not absolute and literal", "", relativeVbs],
    ['"C:\\gateway.vbs"', "Scheduled Task launcher path is not absolute and literal"],
    ["C:\\gateway.ps1", "Unsupported Scheduled Task action"],
    ["C:\\node.exe", "Scheduled Task working directory is not absolute and literal", "relative"],
  ])("explains %s", async (file, reason, cwd = "", body = incompleteVbs) => {
    const name = "\\Custom\\Gateway";
    mockRegisteredTask([taskAction(file, "", cwd)], name);
    mockLauncherFiles(new Map([[file, body]]));
    const result = effectiveCommand({ OPENCLAW_WINDOWS_TASK_NAME: name });
    await expect(
      result.catch((error: unknown) => {
        throw sanitizeServiceInspectionError(error);
      }),
    ).rejects.toThrow(
      reason.includes("VBS")
        ? `${reason}. ${body === relativeVbs ? targetHint : bodyHint}`
        : `${inspectionError} The task action was refused: ${reason}. Accepted Scheduled Task action shapes: one executable action: a native .exe; Program (paste the absolute path printed by PowerShell: Join-Path $env:SystemRoot System32\\cmd.exe) with Arguments /d /s /c ""<launcher>.cmd""; wscript.exe with Arguments "<launcher>.vbs".`,
    );
  });

  it.each(["cmd", "vbs", "relative"] as const)(
    "explains direct and fallback Startup %s refusals",
    async (ext) => {
      const env = { APPDATA: "C:\\Users\\test\\AppData\\Roaming" };
      const startupEntry = resolveStartupEntryPath(env, ext === "cmd" ? "cmd" : "vbs");
      const hint =
        ext === "cmd"
          ? 'Unrecognized Startup launcher. Accepted Startup entry shapes: start "" /min cmd.exe /d /c "<launcher>.cmd".'
          : ext === "relative"
            ? `VBS Startup target is not absolute and literal. ${targetHint}`
            : `Unrecognized VBS Startup launcher. ${bodyHint}`;
      const body = ext === "relative" ? relativeVbs : "invalid";
      mockLauncherFiles(new Map([[startupEntry, body]]));
      spawnSync.mockReturnValue({ status: 1, stdout: "-2147024894" });
      const guidance = "The startup entry was refused: " + hint;
      await expect(readStartupEntryCommand(startupEntry)).rejects.toThrow(
        "Startup service command could not be inspected. " + guidance,
      );
      await expect(readScheduledTaskCommand(env, { requireLoaded: true })).rejects.toThrow(
        inspectionError + " " + guidance,
      );
    },
  );

  it.each([
    "cmd",
    "cmd executable",
    "alternate root",
    "wscript executable",
    "current vbs",
    "published vbs",
    "legacy vbs",
  ] as const)(
    "reads the registered custom task action instead of the canonical launcher (%s)",
    async (kind) => {
      const cmdAction = kind === "cmd executable" || kind === "alternate root";
      const SystemRoot = kind === "alternate root" ? "D:\\Windows" : "C:\\Windows";
      const taskName = "\\OpenClaw Gateway Backup";
      const scriptPath = "C:\\Services\\Backup\\gateway.cmd";
      const launcherPath =
        kind === "cmd"
          ? scriptPath
          : cmdAction
            ? SystemRoot + "\\System32\\cmd.exe"
            : "C:\\Services\\Backup\\gateway.vbs";
      mockRegisteredTask(
        [
          taskAction(
            kind === "wscript executable" ? "C:\\Windows\\System32\\wscript.exe" : launcherPath,
            cmdAction
              ? `/d /s /c ""${scriptPath}""`
              : kind === "wscript executable"
                ? `"${launcherPath}"`
                : "",
            "C:\\Services\\Backup",
          ),
        ],
        taskName,
        3,
      );
      const files = new Map<string, string>([
        [
          scriptPath,
          [
            "@echo off",
            'set "OPENCLAW_PROFILE=default"',
            'set "OPENCLAW_WINDOWS_TASK_NAME=OpenClaw Gateway Backup"',
            'set "OPENCLAW_STATE_DIR=C:\\Services\\Backup"',
            'set "OPENCLAW_CONFIG_PATH=C:\\Services\\Backup\\openclaw.json"',
            'cd /d "C:\\Services\\Backup"',
            `${backupCommand} < NUL`,
          ].join("\r\n"),
        ],
      ]);
      if (kind !== "cmd") {
        files.set(
          launcherPath,
          kind === "current vbs"
            ? buildHiddenLauncherScript({ scriptPath, taskSupervisor: true })
            : kind === "published vbs"
              ? `WScript.Quit CreateObject("WScript.Shell").Run("""${scriptPath}""", 0, True)\r\n`
              : `CreateObject("WScript.Shell").Run """${scriptPath}""", 0, False\r\n`,
        );
      }
      const readFile = mockLauncherFiles(
        files,
        '@echo off\r\n"C:\\Node\\node.exe" "C:\\DefaultInstall\\openclaw.mjs" gateway --port 18789\r\n',
      );
      const captured: string[] = [];
      const onEffectiveExecutable = vi.fn();
      await expect(
        readScheduledTaskCommand(
          { SystemRoot, USERPROFILE: "C:\\Users\\test", OPENCLAW_WINDOWS_TASK_NAME: taskName },
          {
            requireEffective: true,
            requireLoaded: true,
            onLauncherContent: (content) => captured.push(content),
            onEffectiveExecutable,
          },
        ),
      ).resolves.toMatchObject({
        programArguments: backupArguments,
        workingDirectory: "C:\\Services\\Backup",
        sourcePath: scriptPath,
        environment: {
          OPENCLAW_PROFILE: "default",
          OPENCLAW_STATE_DIR: "C:\\Services\\Backup",
          OPENCLAW_CONFIG_PATH: "C:\\Services\\Backup\\openclaw.json",
        },
      });
      expect(readFile).toHaveBeenCalledWith(scriptPath);
      expect(onEffectiveExecutable).toHaveBeenCalledExactlyOnceWith(backupArguments[0]);
      expect(captured).toHaveLength(kind === "cmd" || cmdAction ? 1 : 2);
      expect(captured.at(-1)).toContain("OtherInstall");
    },
  );

  it.each([
    ["canonical inherited cwd", "C:\\Services\\Gateway", false],
    ["canonical cwd spelling", "c:/services/gateway", false],
    ["authored script cd", "C:\\Services\\Gateway", false, "D:\\Agent Workspace"],
    ["operator inherited cwd", "D:\\Operator", true],
    ["legacy action with native cwd", "C:\\Services\\Gateway", true, undefined, true],
  ] satisfies [string, string, boolean, string?, boolean?][])(
    "keeps runtime pins bound to the script with %s",
    async (_label, nativeCwd, overridden, scriptCwd?: string, directScript?: boolean) => {
      const scriptPath = "C:\\Services\\Gateway\\gateway.cmd";
      const env = { OPENCLAW_TASK_SCRIPT: scriptPath };
      const action = taskAction(
        directScript ? scriptPath : "C:\\Windows\\System32\\cmd.exe",
        directScript ? "" : `/d /s /c ""${scriptPath}""`,
        nativeCwd,
      );
      mockRegisteredTask([action]);
      const script = [
        "@echo off",
        ...(scriptCwd ? [`cd /d "${scriptCwd}"`] : []),
        '"C:\\Node\\node.exe" "C:\\OpenClaw\\openclaw.mjs" gateway --port 18789 < NUL',
      ].join("\r\n");
      const files = new Map([[scriptPath, script]]);
      mockLauncherFiles(files);
      const authored = await readScheduledTaskCommand(env, { requireEffective: true });
      expect(authored).not.toBeNull();
      if (!authored) {
        throw new Error("Missing authored task command");
      }
      const effective = await effectiveCommand(env);
      expect(effective?.workingDirectory).toBe(scriptCwd ?? nativeCwd);
      expect(() => assertDaemonRuntimePinDefinition(authored, effective)).not.toThrow();
      expect(hasGatewayServiceLauncherOverride(effective)).toBe(overridden);
      if (scriptCwd) {
        files.set(scriptPath, script.replace(scriptCwd, "D:\\Changed Workspace"));
        const changed = await effectiveCommand(env);
        expect(() => assertDaemonRuntimePinDefinition(authored, changed)).toThrow(
          "readback differs",
        );
      }
    },
  );

  async function writeScheduledTaskScript(lines: string[], encoding: "utf8" | "gbk" = "utf8") {
    const tmpDir = temporary.make("openclaw-schtasks-test-");
    const env = {
      USERPROFILE: tmpDir,
      OPENCLAW_PROFILE: "default",
    };
    const scriptPath = resolveTaskScriptPath(env);
    const script = ["@echo off", ...lines].join("\r\n");
    await fs.mkdir(path.dirname(scriptPath), { recursive: true });
    let scriptBytes: Buffer = Buffer.from(script, "utf8");
    if (encoding === "gbk") {
      resolveWindowsOemEncodingMock.mockReturnValueOnce("gbk");
      scriptBytes = encodeWindowsLauncherScript({ format: "cmd", content: script });
    }
    await fs.writeFile(scriptPath, scriptBytes);
    return env;
  }

  it("reads back GBK launchers whose bytes are also valid UTF-8 (隆) without corruption", async () => {
    const env = await writeScheduledTaskScript(
      ['cd /d "C:\\Users\\隆\\.openclaw"', "node gateway.js"],
      "gbk",
    );
    expect(await readScheduledTaskCommand(env)).toEqual({
      programArguments: ["node", "gateway.js"],
      workingDirectory: "C:\\Users\\隆\\.openclaw",
      sourcePath: resolveTaskScriptPath(env),
    });
  });

  it("inspects a generated launcher with a trailing-backslash cwd and argument", async () => {
    const workingDirectory = "C:\\Program Files\\OpenClaw\\";
    const programArguments = ["node.exe", "gateway.js", workingDirectory, "SENTINEL-NEXT", ""];
    const env = await writeScheduledTaskScript([
      buildTaskScript({ workingDirectory, programArguments }),
    ]);
    await expect(readScheduledTaskCommand(env, { requireEffective: true })).resolves.toMatchObject({
      workingDirectory,
      programArguments,
    });
  });

  it.each([
    "node gateway.js & node another.js",
    'node gateway.js --msg "a\\" >b" >out',
    'node gateway.js >> "C:\\Logs\\gateway.log"2>&1',
    '"%NODE_EXE%" gateway.js < NUL',
    "node gateway.js !WORKSPACE! < NUL",
    'cd /d "%WORKSPACE%"\r\nnode gateway.js < NUL',
  ])("rejects an ambiguous effective launcher body: %s", async (body) => {
    const env = await writeScheduledTaskScript([body]);
    await expect(readScheduledTaskCommand(env, { requireEffective: true })).rejects.toThrow(
      inspectionError,
    );
  });

  function mockWindowsLauncherFiles() {
    const env = { USERPROFILE: "C:\\Users\\test", OPENCLAW_PROFILE: "default" };
    const files = new Map<string, string | Buffer>([
      [resolveTaskScriptPath(env), "@echo off\r\nnode gateway.js\r\n"],
    ]);
    mockLauncherFiles(files);
    return { env, files };
  }

  it.each([false, true])(
    "uses Startup fallback only after proven registration absence (installed: %s)",
    async (startup) => {
      const { env, files } = mockWindowsLauncherFiles();
      if (startup) {
        const startupPath = resolveStartupEntryPaths(env)[0]!;
        files.set(
          startupPath,
          buildStartupLauncherScript({ scriptPath: resolveTaskScriptPath(env) }),
        );
      }
      spawnSync.mockReturnValue({ status: 1, stdout: "-2147024894", stderr: "" });
      const result = await effectiveCommand(env);
      if (startup) {
        expect(result).toMatchObject({
          programArguments: ["node", "gateway.js"],
          sourcePath: resolveTaskScriptPath(env),
        });
      } else {
        expect(result).toBeNull();
      }
      spawnSync.mockReturnValue({ status: 2, stdout: "-2147024891", stderr: "" });
      await expect(effectiveCommand(env)).rejects.toThrow(inspectionError);
    },
  );

  it.each(["legacy vbs", "conflicting wrappers"] as const)(
    "reads the actual generated Startup target (%s)",
    async (kind) => {
      const { env, files } = mockWindowsLauncherFiles();
      files.set(resolveTaskScriptPath(env), "@echo off\r\nnode stale-canonical.js\r\n");
      const scriptPath = "C:\\Services\\Backup\\gateway.cmd";
      const otherPath = "C:\\Services\\Other\\gateway.cmd";
      const startupPaths = resolveStartupEntryPaths(env);
      const writeLauncher = (extension: "cmd" | "vbs", target: string) => {
        const startupPath = startupPaths.find((pathname) => pathname.endsWith(`.${extension}`))!;
        const content =
          extension === "cmd"
            ? buildStartupLauncherScript({ scriptPath: target })
            : kind === "legacy vbs"
              ? `CreateObject("WScript.Shell").Run """${target}""", 0, False\r\n`
              : buildHiddenLauncherScript({ scriptPath: target });
        files.set(startupPath, encodeWindowsLauncherScript({ format: extension, content }));
      };
      if (kind === "conflicting wrappers") {
        writeLauncher("cmd", scriptPath);
      }
      writeLauncher("vbs", kind === "conflicting wrappers" ? otherPath : scriptPath);
      spawnSync.mockReturnValue({ status: 1, stdout: "-2147024894", stderr: "" });
      for (const pathname of [scriptPath, otherPath]) {
        files.set(pathname, `@echo off\r\n${backupCommand}\r\n`);
      }
      const result = effectiveCommand(env);
      if (kind === "conflicting wrappers") {
        await expect(result).rejects.toThrow(
          "Startup launchers select different Gateway scripts. Verify the intended Gateway script and point both the CMD and VBS Startup entries to it.",
        );
      } else {
        await expect(result).resolves.toMatchObject({
          sourcePath: scriptPath,
          programArguments: backupArguments,
        });
      }
    },
  );

  it.each([
    "multiple actions",
    "action arguments",
    "root-relative action (backslash)",
    "saved name changed",
    "unrecognized vbs",
  ] as const)("rejects strict registered command inspection when %s", async (kind) => {
    const scriptPath = "C:\\Services\\Backup\\gateway.cmd";
    const action = taskAction(
      kind === "unrecognized vbs"
        ? "C:\\Services\\Backup\\gateway.vbs"
        : kind === "root-relative action (backslash)"
          ? "\\gateway.cmd"
          : scriptPath,
      kind === "action arguments" ? "extra" : "",
    );
    mockRegisteredTask(
      kind === "multiple actions" ? [action, action] : [action],
      "\\OpenClaw Gateway Backup",
      3,
    );

    vi.spyOn(fs, "readFile").mockResolvedValue(
      Buffer.from(
        kind === "unrecognized vbs"
          ? `${buildHiddenLauncherScript({ scriptPath })}WScript.Echo "extra executable statement"\r\n`
          : [
              "@echo off",
              `set "OPENCLAW_WINDOWS_TASK_NAME=${kind === "saved name changed" ? "Other Task" : "OpenClaw Gateway Backup"}"`,
              'set "OPENCLAW_PROFILE=default"',
              "node gateway.js",
            ].join("\r\n"),
      ),
    );
    await expect(
      effectiveCommand({
        USERPROFILE: "C:\\Users\\test",
        OPENCLAW_PROFILE: "default",
        OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Gateway Backup",
      }),
    ).rejects.toThrow(inspectionError);
  });

  it.each([
    'gateway.js>>"C:\\Logs\\out log" 2>&1<NUL',
    'gateway.js < NUL >> "%USERPROFILE%\\.openclaw\\logs\\gateway-stdout.log" 2>&1',
  ])("preserves arguments beside quoted or attached operators: %s", async (line) => {
    const env = await writeScheduledTaskScript([`node ${line}`]);
    const result = await readScheduledTaskCommand(env, { requireEffective: true });
    expect(result?.programArguments).toEqual(["node", "gateway.js"]);
  });

  it("preserves unquoted redirect expansion boundaries", async () => {
    const target = "%OPENCLAW_TEST_LOG_PATH%";
    const env = await writeScheduledTaskScript([
      'set "OPENCLAW_TEST_LOG_PATH=C:\\Logs\\gateway output.log"',
      `node gateway.js --port 18789 < NUL >> ${target} 2>&1`,
    ]);
    const result = await readScheduledTaskCommand(env);
    expect(result?.programArguments).toEqual([
      "node",
      "gateway.js",
      "--port",
      "18789",
      "<",
      "NUL",
      ">>",
      target,
      "2>&1",
    ]);
    await expect(readScheduledTaskCommand(env, { requireEffective: true })).rejects.toThrow(
      inspectionError,
    );
  });

  it.each([
    [">out 2>&", [">out", "2>&"]],
    ['--msg "a >b', ["--msg", "a >b"]],
    [">out >>>next", [">out", ">>>next"]],
    [">out 2>&12", [">out", "2>&12"]],
    ['--msg "a\\" >b" >out', ["--msg", 'a" >b', ">out"]],
    ["--port 18789>out", ["--port", "18789>out"]],
  ])("keeps the whole ambiguous launcher command: %s", async (tail, args) => {
    const env = await writeScheduledTaskScript([`node gateway.js ${tail}`]);
    expect((await readScheduledTaskCommand(env))?.programArguments).toEqual([
      "node",
      "gateway.js",
      ...args,
    ]);
  });
});

it("refuses to infer enable policy from a stopped task", async () => {
  spawnSync.mockReturnValue({
    status: 0,
    stdout: JSON.stringify({ state: 3, enabled: "false" }),
    stderr: "",
  });
  await expect(isScheduledTaskEnabled({ env: {} })).rejects.toThrow("enable policy");
});
