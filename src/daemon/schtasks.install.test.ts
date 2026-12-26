import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it as base, vi } from "vitest";
import { decodeWindowsLauncherScript } from "../infra/windows-launcher-encoding.js";
import { resolveNodeServiceIdentityEnvironment } from "./constants.js";
import {
  installScheduledTask,
  stageScheduledTask,
  uninstallScheduledTask,
} from "./schtasks-install.js";
import {
  buildStartupLauncherScript,
  readScheduledTaskCommand,
  resolveStartupEntryPath,
  resolveTaskScriptPath,
} from "./schtasks-layout.js";
import { auditGatewayServiceConfig, SERVICE_AUDIT_CODES } from "./service-audit.js";
import { buildServiceEnvironment } from "./service-env.js";

const taskProbe = vi.hoisted(() =>
  vi.fn(() => ({ status: 0, stdout: '{"state":4,"enabled":true}', stderr: "" })),
);

vi.mock("node:child_process", async () => ({
  ...(await vi.importActual<typeof import("node:child_process")>("node:child_process")),
  spawnSync: taskProbe,
}));

const resolveWindowsOemEncodingMock = vi.hoisted(() => vi.fn((): string | null => null));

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

const schtasksCalls: string[][] = [];
const schtasksResponses: { code: number; stdout: string; stderr: string }[] = [];
let registrationResponse: (typeof schtasksResponses)[number] | undefined;
let registrationChanged = false;
let registeredXml: string | undefined;
vi.mock("./schtasks-control.js", async (original) => ({
  ...(await original<typeof import("./schtasks-control.js")>()),
  stopRegisteredScheduledTask: async () => false,
}));
const xmlPayloadCaptures: Array<{ index: number; xml: string }> = [];

// mock-isolation: Registration and mutation responses belong to the synthetic Task Scheduler.
vi.mock("./schtasks-exec.js", () => {
  const execute = async (argv: string[]) => {
    const index = schtasksCalls.length;
    schtasksCalls.push(argv);
    const xmlFlagPos = argv.indexOf("/XML");
    if (xmlFlagPos !== -1) {
      const xmlPath = argv[xmlFlagPos + 1];
      if (typeof xmlPath === "string") {
        try {
          const raw = await fs.readFile(xmlPath);
          xmlPayloadCaptures.push({ index, xml: raw.slice(2).toString("utf16le") });
        } catch {}
      }
    }
    const querying = argv[0] === "/Query" && argv.includes("/XML");
    const response =
      querying && registrationResponse && !registrationChanged
        ? registrationResponse
        : (schtasksResponses.shift() ?? { code: 0, stdout: "", stderr: "" });
    if (argv[0] === "/Create") {
      registrationChanged = true;
      if (response.code === 0) {
        registeredXml = xmlPayloadCaptures.at(-1)?.xml;
      }
    }
    if (querying) {
      registrationResponse = response;
      registrationChanged = false;
    }
    if (
      argv[0] === "/Query" &&
      argv.includes("/XML") &&
      response.code !== 0 &&
      response.stderr.includes("cannot find the file")
    ) {
      taskProbe.mockReturnValueOnce({ status: 1, stdout: "-2147024894", stderr: "" });
    }
    return argv[0] === "/Query" && argv.includes("/XML") && response.code === 0 && !response.stdout
      ? {
          ...response,
          stdout:
            registeredXml ??
            "<Task><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>gateway.cmd</Command></Exec></Actions></Task>",
        }
      : response;
  };
  return {
    execSchtasks: execute,
    execScheduledTaskEnabledChange: (taskName: string, enabled: boolean) =>
      execute(["/Change", "/TN", taskName, enabled ? "/ENABLE" : "/DISABLE"]),
  };
});

beforeEach(() => {
  schtasksCalls.length = 0;
  schtasksResponses.length = 0;
  registrationResponse = undefined;
  registrationChanged = false;
  registeredXml = undefined;
  xmlPayloadCaptures.length = 0;
  taskProbe
    .mockReset()
    .mockReturnValue({ status: 0, stdout: '{"state":4,"enabled":true}', stderr: "" });
  resolveWindowsOemEncodingMock.mockReset();
  resolveWindowsOemEncodingMock.mockReturnValue(null);
});

describe("installScheduledTask", () => {
  const okSchtasksResponse = { code: 0, stdout: "", stderr: "" };
  const accessDeniedResponse = { code: 1, stdout: "", stderr: "ERROR: Access is denied." };
  const missingTaskResponse = {
    code: 1,
    stdout: "",
    stderr: "ERROR: The system cannot find the file specified.",
  };

  async function withUserProfileDir(
    run: (tmpDir: string, env: Record<string, string>) => Promise<void>,
  ) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-schtasks-install-"));
    const env = {
      USERPROFILE: tmpDir,
      OPENCLAW_PROFILE: "default",
    };
    try {
      await run(tmpDir, env);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }

  const it = base.extend<{ profile: { tmpDir: string; env: Record<string, string> } }>({
    profile: async ({ task: _task }, use) => {
      await withUserProfileDir((tmpDir, env) => use({ tmpDir, env }));
    },
  });

  function installDefaultGatewayTask(env: Record<string, string>) {
    return installScheduledTask({
      env,
      stdout: new PassThrough(),
      programArguments: ["node", "gateway.js"],
      environment: {},
    });
  }

  function expectInitialTaskQuery(taskName = "OpenClaw Gateway"): void {
    expect(schtasksCalls[0]).toEqual(["/Query", "/TN", taskName, "/XML"]);
  }

  function expectTaskRunCall(index: number, taskName = "OpenClaw Gateway"): void {
    expect(schtasksCalls[index]).toEqual(["/Run", "/TN", taskName]);
  }

  it("stages a noninteractive launcher without registering a task (#112173)", async ({
    profile: { env },
  }) => {
    const { scriptPath } = await stageScheduledTask({
      env,
      stdout: new PassThrough(),
      programArguments: ["node", "gateway.js"],
      environment: {},
    });
    expect(schtasksCalls).toEqual([]);
    const script = decodeWindowsLauncherScript({ buffer: await fs.readFile(scriptPath) });
    expect(script).toContain("node gateway.js < NUL");

    const parsed = await readScheduledTaskCommand(env);
    expect(parsed).toStrictEqual({
      programArguments: ["node", "gateway.js"],
      sourcePath: scriptPath,
    });
  });

  it("writes quoted set assignments and escapes metacharacters", async ({ profile: { env } }) => {
    const { scriptPath } = await installScheduledTask({
      env,
      stdout: new PassThrough(),
      programArguments: [
        "node",
        "gateway.js",
        "--display-name",
        "safe&whoami",
        "--percent",
        "%TEMP%",
        "--bang",
        "!token!",
      ],
      workingDirectory: "C:\\temp\\poc&calc",
      description: "OpenClaw fixture",
      environment: {
        OC_INJECT: "safe & whoami | calc",
        OC_CARET: "a^b",
        OC_PERCENT: "%TEMP%",
        OC_BANG: "!token!",
        OC_SOURCE_PATH: "C:\\OpenClaw source & ^ %USERPROFILE%!",
        OC_QUOTE: 'he said "hi"',
        OC_EMPTY: "",
        PATH: "C:\\Windows\\System32",
        NODE_OPTIONS: "",
      },
    });

    const script = decodeWindowsLauncherScript({ buffer: await fs.readFile(scriptPath) });
    expect(script).toContain('cd /d "C:\\temp\\poc&calc"');
    expect(script).toContain(
      'node gateway.js --display-name "safe&whoami" --percent "%%TEMP%%" --bang "^!token^!"',
    );
    expect(script).toContain('set "OC_INJECT=safe & whoami | calc"');
    expect(script).toContain('set "OC_CARET=a^^b"');
    expect(script).toContain('set "OC_PERCENT=%%TEMP%%"');
    expect(script).toContain('set "OC_BANG=^!token^!"');
    expect(script).toContain('set "OC_SOURCE_PATH=C:\\OpenClaw source & ^^ %%USERPROFILE%%^!"');
    expect(script).toContain('set "OC_QUOTE=he said ^"hi^""');
    expect(script).not.toContain('set "OC_EMPTY=');
    expect(script).toContain('set "NODE_OPTIONS="');
    expect(script).not.toContain("set OC_INJECT=");
    expect(script).not.toContain('set "PATH=');
    expect(script).toContain("rem OpenClaw fixture");

    const parsed = await readScheduledTaskCommand(env);
    expect(parsed).toStrictEqual({
      programArguments: [
        "node",
        "gateway.js",
        "--display-name",
        "safe&whoami",
        "--percent",
        "%TEMP%",
        "--bang",
        "!token!",
      ],
      workingDirectory: "C:\\temp\\poc&calc",
      environment: {
        OC_INJECT: "safe & whoami | calc",
        OC_CARET: "a^b",
        OC_PERCENT: "%TEMP%",
        OC_BANG: "!token!",
        OC_SOURCE_PATH: "C:\\OpenClaw source & ^ %USERPROFILE%!",
        OC_QUOTE: 'he said "hi"',
        NODE_OPTIONS: "",
      },
      environmentValueSources: {
        OC_INJECT: "inline",
        OC_CARET: "inline",
        OC_PERCENT: "inline",
        OC_BANG: "inline",
        OC_SOURCE_PATH: "inline",
        OC_QUOTE: "inline",
        NODE_OPTIONS: "inline",
      },
      sourcePath: scriptPath,
    });

    expect(schtasksCalls[0]).toEqual(["/Query", "/TN", "OpenClaw Gateway", "/XML"]);
    expect(schtasksCalls.map((call) => call[0])).not.toContain("/Change");
    expect(schtasksCalls[3]?.slice(0, 5)).toEqual([
      "/Create",
      "/F",
      "/TN",
      "OpenClaw Gateway",
      "/XML",
    ]);
    expect(schtasksCalls[5]).toEqual(["/Run", "/TN", "OpenClaw Gateway"]);
  });

  it("rejects line breaks in command arguments, env vars, and descriptions", async ({
    profile: { env },
  }) => {
    await expect(
      installScheduledTask({
        env,
        stdout: new PassThrough(),
        programArguments: ["node", "gateway.js", "bad\narg"],
        environment: {},
      }),
    ).rejects.toThrow(/Command argument cannot contain CR or LF/);

    await expect(
      installScheduledTask({
        env,
        stdout: new PassThrough(),
        programArguments: ["node", "gateway.js"],
        environment: { BAD: "line1\r\nline2" },
      }),
    ).rejects.toThrow(/Environment variable value cannot contain CR or LF/);

    await expect(
      installScheduledTask({
        env,
        stdout: new PassThrough(),
        description: "bad\ndescription",
        programArguments: ["node", "gateway.js"],
        environment: {},
      }),
    ).rejects.toThrow(/Task description cannot contain CR or LF/);
  });

  it("keeps the requested desktop launcher for node hosts", async ({
    profile: { tmpDir, env },
  }) => {
    schtasksResponses.push(okSchtasksResponse);
    const { scriptPath } = await installDefaultGatewayTask({
      ...env,
      USERPROFILE: path.join(tmpDir, "苗振"),
      USERDOMAIN: "WORKSTATION",
      USERNAME: "alice",
      OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER: "true",
      OPENCLAW_SERVICE_KIND: "node",
    });
    const launcherPath = scriptPath.replace(/\.cmd$/i, ".vbs");
    const rawLauncher = await fs.readFile(launcherPath);
    const launcher = decodeWindowsLauncherScript({ buffer: rawLauncher });

    expect(scriptPath).toContain("苗振");
    expectInitialTaskQuery();
    expect(rawLauncher.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    expect(schtasksCalls[3]?.slice(0, 5)).toEqual([
      "/Create",
      "/F",
      "/TN",
      "OpenClaw Gateway",
      "/XML",
    ]);
    expect(schtasksCalls[3]).not.toContain("/RU");
    expect(schtasksCalls[3]).not.toContain("/NP");
    const xml = xmlPayloadCaptures.find((entry) => entry.index === 3)?.xml;
    expect(xml).toContain("<UserId>WORKSTATION\\alice</UserId>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain(`<Command>${launcherPath}</Command>`);
    expect(launcher).toContain(`WScript.Quit shell.Run("""${scriptPath}""", 0, True)`);
    expectTaskRunCall(5);
  });

  it("fails the install instead of writing an unrepresentable cmd launcher", async ({
    profile: { env },
  }) => {
    resolveWindowsOemEncodingMock.mockReturnValue("gbk");
    schtasksResponses.push(missingTaskResponse);

    await expect(
      installScheduledTask({
        env,
        stdout: new PassThrough(),
        programArguments: ["node", "gateway.js"],
        environment: { OC_LABEL: "🚀" },
      }),
    ).rejects.toThrow(/cannot be represented in the Windows console code page/);
    await expect(fs.access(resolveTaskScriptPath(env))).rejects.toThrow();
  });

  it("installs Gateway services with password-free unattended boot and a batch action", async ({
    profile: { env },
  }) => {
    schtasksResponses.push(missingTaskResponse);
    const callerEnv: Record<string, string | undefined> = {
      ...env,
      HOME: env.USERPROFILE,
      USERDOMAIN: "WORKSTATION",
      USERNAME: "alice",
      OPENCLAW_WINDOWS_TASK_NAME: "OpenClaw Custom Gateway",
    };
    const gatewayEnv = buildServiceEnvironment({
      env: callerEnv,
      port: 18789,
      platform: "win32",
    });

    expect(callerEnv.OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER).toBeUndefined();
    expect(gatewayEnv.OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER).toBe("1");
    expect(gatewayEnv.OPENCLAW_WINDOWS_TASK_NAME).toBe("OpenClaw Gateway");

    const stdout = new PassThrough();
    const { scriptPath } = await installScheduledTask({
      env: callerEnv,
      stdout,
      programArguments: ["node", "gateway.js"],
      environment: {
        ...gatewayEnv,
        USERDOMAIN: "EVIL",
        USERNAME: "mallory",
      },
    });
    const launcherPath = scriptPath.replace(/\.cmd$/i, ".vbs");
    const script = decodeWindowsLauncherScript({ buffer: await fs.readFile(scriptPath) });
    await expect(fs.access(launcherPath)).rejects.toMatchObject({ code: "ENOENT" });

    expect(schtasksCalls[2]?.slice(0, 5)).toEqual([
      "/Create",
      "/F",
      "/TN",
      "OpenClaw Custom Gateway",
      "/XML",
    ]);
    expect(schtasksCalls[2]).not.toContain("/RU");
    expect(schtasksCalls[2]).not.toContain("/NP");
    const captured = xmlPayloadCaptures.find((entry) => entry.index === 2);
    expect(captured?.xml).toContain("<Command>C:\\Windows\\System32\\cmd.exe</Command>");
    expect(captured?.xml).toContain(
      `<Arguments>/d /s /c &quot;&quot;${scriptPath}&quot;&quot;</Arguments>`,
    );
    expect(captured?.xml).toContain(
      `<WorkingDirectory>${path.dirname(scriptPath)}</WorkingDirectory>`,
    );
    expect(captured?.xml).toContain("<UserId>WORKSTATION\\alice</UserId>");
    expect(captured?.xml).toContain("<LogonType>S4U</LogonType>");
    expect(captured?.xml).toContain("<BootTrigger><Enabled>true</Enabled></BootTrigger>");
    expect(captured?.xml).toContain("<LogonTrigger>");
    expect(captured?.xml).toContain(
      "<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    );
    expect(captured?.xml).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(captured?.xml).toContain("<RestartOnFailure>");
    expect(captured?.xml).toContain("<Interval>PT1M</Interval>");
    expect(captured?.xml).toContain("<Count>3</Count>");
    expect(captured?.xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(captured?.xml).not.toContain("<GroupId>S-1-5-32-545</GroupId>");
    expect(script).toContain("node gateway.js --task-supervisor < NUL");
    await expect(readScheduledTaskCommand(callerEnv)).resolves.toMatchObject({
      programArguments: ["node", "gateway.js"],
    });
    expect(script).toContain('set "OPENCLAW_WINDOWS_TASK_NAME=OpenClaw Custom Gateway"');
    expect(script).toContain(
      'if not defined OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER set "OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER=cmd"',
    );
    expect(stdout.read(stdout.readableLength)?.toString()).toContain(
      "Unattended (S4U; boot and logon; no stored password)",
    );
    expectTaskRunCall(4, "OpenClaw Custom Gateway");
  });

  it("removes a generated hidden launcher when the caller env lacks its marker", async ({
    profile: { env },
  }) => {
    schtasksResponses.push(okSchtasksResponse, missingTaskResponse);
    const scriptPath = resolveTaskScriptPath(env);
    const parsedScriptPath = path.parse(scriptPath);
    const launcherPath = path.join(parsedScriptPath.dir, `${parsedScriptPath.name}.vbs`);
    await fs.mkdir(parsedScriptPath.dir, { recursive: true });
    await fs.writeFile(scriptPath, "@echo off\n", "utf8");
    await fs.writeFile(launcherPath, 'CreateObject("WScript.Shell")\n', "utf8");
    const id = "0b5c1a52-7f3e-4d2a-9c41-6e8f2d7b3a10";
    const backups = [
      `${scriptPath}.reconcile-${id}.bak`,
      `${scriptPath}.reconcile-${id}.receipt.bak`,
      `${scriptPath}.task.xml.reconcile-${id}.bak`,
      `${launcherPath}.reconcile-${id}.bak`,
    ];
    for (const backup of backups) {
      await fs.writeFile(backup, "backup", "utf8");
    }
    await fs.writeFile(
      backups[1]!,
      JSON.stringify({
        id,
        files: [scriptPath, launcherPath].map((sourcePath) => ({
          sourcePath,
          before: null,
          after: null,
        })),
        guards: [],
        task: { beforeSha256: "0".repeat(64), afterPolicySha256: "0".repeat(64) },
      }),
    );

    await uninstallScheduledTask({
      env,
      stdout: new PassThrough(),
    });

    const remaining: string[] = [];
    for (const candidate of [scriptPath, launcherPath, ...backups]) {
      try {
        await fs.access(candidate);
        remaining.push(candidate);
      } catch {}
    }
    expect(remaining).toEqual([]);
  });

  it("allows install inspection and uninstall of a generated login item left by a full reset", async ({
    profile: { env },
  }) => {
    env.OPENCLAW_WINDOWS_TASK_NAME = "OpenClaw Custom Gateway";
    taskProbe.mockReturnValue({ status: 1, stdout: "-2147024894", stderr: "" });
    const file = resolveStartupEntryPath(env, "cmd");
    const scriptPath = resolveTaskScriptPath(env);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(
      file,
      buildStartupLauncherScript({ description: "OpenClaw Gateway", scriptPath }),
    );

    await expect(
      readScheduledTaskCommand(env, {
        requireEffective: true,
        allowMissingDefinition: true,
      }),
    ).resolves.toBeNull();
    schtasksResponses.push(okSchtasksResponse, missingTaskResponse);
    await uninstallScheduledTask({ env, stdout: new PassThrough() });
    await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.for(["gateway", "node"])(
    "requires stop verification only for Gateway Startup entries (%s)",
    async (kind, { profile: { env } }) => {
      const serviceEnv =
        kind === "node" ? { ...env, ...resolveNodeServiceIdentityEnvironment(env) } : env;
      schtasksResponses.push(okSchtasksResponse, missingTaskResponse, missingTaskResponse);
      const startupPath = resolveStartupEntryPath(serviceEnv);
      const launcher = buildStartupLauncherScript({
        scriptPath: resolveTaskScriptPath(serviceEnv),
      });
      await fs.mkdir(path.dirname(startupPath), { recursive: true });
      await fs.writeFile(startupPath, launcher);

      const uninstall = uninstallScheduledTask({ env: serviceEnv, stdout: new PassThrough() });
      if (kind === "gateway") {
        await expect(uninstall).rejects.toThrow();
        expect(await fs.readFile(startupPath, "utf8")).toBe(launcher);
      } else {
        await uninstall;
        await expect(fs.access(startupPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
    },
  );

  it("refreshes an existing Password task without discarding its stored credential or triggers", async ({
    profile: { env },
  }) => {
    const xml =
      "<Task><Principals><Principal><UserId>operator</UserId><LogonType>Password</LogonType></Principal></Principals><Triggers><BootTrigger><Delay>PT30S</Delay></BootTrigger></Triggers><Actions><Exec><Command>gateway.cmd</Command></Exec></Actions></Task>";
    schtasksResponses.push({ code: 0, stdout: xml, stderr: "" });
    const stdout = new PassThrough();
    const { scriptPath } = await installScheduledTask({
      env: { ...env, USERNAME: "operator" },
      stdout,
      programArguments: ["node", "gateway.js"],
      environment: { OPENCLAW_SERVICE_KIND: "gateway" },
    });
    expect(schtasksCalls.map((call) => call[0])).toEqual(["/Query", "/Query", "/Query", "/Run"]);
    expect(xmlPayloadCaptures).toEqual([]);
    expect(decodeWindowsLauncherScript({ buffer: await fs.readFile(scriptPath) })).toContain(
      "node gateway.js --task-supervisor < NUL",
    );
    expect(stdout.read(stdout.readableLength)?.toString()).toContain("Preserved Password task");
  });

  it("preserves task scripts when Scheduled Task deletion fails", async ({ profile: { env } }) => {
    schtasksResponses.push(okSchtasksResponse, okSchtasksResponse, accessDeniedResponse);
    const scriptPath = resolveTaskScriptPath(env);
    await fs.mkdir(path.dirname(scriptPath), { recursive: true });
    await fs.writeFile(scriptPath, "@echo off\n", "utf8");

    await expect(uninstallScheduledTask({ env, stdout: new PassThrough() })).rejects.toThrow(
      "schtasks delete failed: ERROR: Access is denied.",
    );
    await fs.access(scriptPath);
  });

  it("leaves an existing task unchanged and activates it when an ordinary policy refresh is denied", async ({
    profile: { env },
  }) => {
    schtasksResponses.push(okSchtasksResponse, accessDeniedResponse);
    const warn = vi.fn();
    await installScheduledTask({
      env: { ...env, USERNAME: "alice" },
      stdout: new PassThrough(),
      programArguments: ["node", "gateway.js"],
      warn,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /left unchanged.*Access is denied\. Windows registers a task that starts at boot only from an elevated terminal; rerun this command from a terminal opened with Run as administrator\.$/u,
      ),
    );
    expect(schtasksCalls.map((call) => call[0])).toEqual([
      "/Query",
      "/Query",
      "/Query",
      "/Create",
      "/Query",
      "/Run",
    ]);
    expectTaskRunCall(5);
  });

  it.for([
    {
      description: "with stderr",
      response: accessDeniedResponse,
      message: "schtasks run failed: ERROR: Access is denied.",
    },
    {
      description: "with no output",
      response: { code: 1, stdout: "", stderr: "" },
      message:
        "schtasks run failed: exit code 1 with no output. Check the TaskScheduler/Operational log in Event Viewer.",
    },
  ])(
    "propagates /Run failure $description after registering a new task",
    async ({ response, message }, { profile: { env } }) => {
      schtasksResponses.push(missingTaskResponse, okSchtasksResponse, okSchtasksResponse, response);
      await expect(installDefaultGatewayTask(env)).rejects.toMatchObject({
        errors: expect.arrayContaining([expect.objectContaining({ message })]),
      });
      expectInitialTaskQuery();
      expect(schtasksCalls.map((call) => call[0])).toEqual([
        "/Query",
        "/Query",
        "/Create",
        "/Query",
        "/Run",
        "/Query",
        "/Change",
        "/End",
      ]);
      expectTaskRunCall(4);
    },
  );

  it("exposes Windows task script env values as inline for managed-env drift audit", async ({
    profile: { env },
  }) => {
    const { scriptPath } = await installScheduledTask({
      env,
      stdout: new PassThrough(),
      programArguments: ["node", "gateway.js"],
      environment: {
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "TAVILY_API_KEY",
        TAVILY_API_KEY: "old-inline-value",
      },
    });

    const command = await readScheduledTaskCommand(env);
    expect(command).toStrictEqual({
      programArguments: ["node", "gateway.js"],
      environment: {
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "TAVILY_API_KEY",
        TAVILY_API_KEY: "old-inline-value",
      },
      environmentValueSources: {
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "inline",
        TAVILY_API_KEY: "inline",
      },
      sourcePath: scriptPath,
    });

    const audit = await auditGatewayServiceConfig({
      env,
      platform: "win32",
      command,
      expectedManagedServiceEnvKeys: ["TAVILY_API_KEY"],
    });
    expect(
      audit.issues.some((issue) => issue.code === SERVICE_AUDIT_CODES.gatewayManagedEnvEmbedded),
    ).toBe(true);
  });
});
