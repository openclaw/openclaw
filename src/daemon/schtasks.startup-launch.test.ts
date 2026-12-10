import type { SpawnSyncOptions } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getWindowsCmdExePath,
  getWindowsPowerShellExePath,
} from "../infra/windows-install-roots.js";
import "./test-helpers/schtasks-base-mocks.js";
import { installScheduledTask } from "./schtasks-install.js";
import { resolveStartupEntryPath, resolveTaskScriptPath } from "./schtasks-layout.js";
import {
  launchFallbackTaskScript,
  resolveFallbackRuntime,
  restartStartupEntry,
  stopStartupEntry,
} from "./schtasks-runtime.js";
import {
  createSpawnChild,
  inspectPortUsageMock,
  makeSpawnSyncResult,
  resetSchtasksBaseMocks,
  schtasksRegistration,
  schtasksResponses,
  withWindowsEnv,
  writeGatewayScript,
  type SpawnSyncResult,
} from "./test-helpers/schtasks-fixtures.js";

const childUnref = vi.hoisted(() => vi.fn());
const spawn = vi.hoisted(() => vi.fn());
const spawnSync = vi.hoisted(() =>
  vi.fn<
    (command: string, args?: readonly string[], options?: SpawnSyncOptions) => SpawnSyncResult
  >(),
);
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn,
  spawnSync,
}));
beforeEach(() => {
  resetSchtasksBaseMocks();
  vi.stubEnv("BOUNDARY_PARENT_ONLY", "synthetic");
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  childUnref.mockReset();
  spawn.mockReset().mockImplementation(() => createSpawnChild(childUnref));
  spawnSync.mockReset().mockImplementation(() => makeSpawnSyncResult());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function writeCmdScript(env: Record<string, string | undefined>) {
  const scriptPath = resolveTaskScriptPath(env);
  await fs.mkdir(path.dirname(scriptPath), { recursive: true });
  await fs.writeFile(scriptPath, "@echo off\r\nrem no parsed command\r\n", "utf8");
  return scriptPath;
}
describe("Windows Startup launcher", () => {
  it.each(["cmd", "bat"])("launches an installed .%s wrapper through cmd.exe", async (ext) => {
    await withWindowsEnv("openclaw-win-wrapper-", async ({ env, tmpDir }) => {
      const wrapper = path.join(tmpDir, `openclaw wrapper.${ext}`);
      spawn.mockImplementation((command: string) => {
        if (/\.(?:cmd|bat)$/iu.test(command)) {
          throw Object.assign(new Error("spawn EINVAL"), { code: "EINVAL" });
        }
        return createSpawnChild(childUnref);
      });
      await expect(
        launchFallbackTaskScript(env, {
          programArguments: [wrapper, "node", "run", "--display-name", "Headless node"],
          environment: { OPENCLAW_SERVICE_KIND: "node" },
        }),
      ).resolves.toBeUndefined();
      expect(spawn).toHaveBeenCalledWith(
        getWindowsCmdExePath(),
        ["/d", "/s", "/c", `""${wrapper}" "node" "run" "--display-name" "Headless node""`],
        expect.objectContaining({
          windowsVerbatimArguments: true,
          shell: false,
          env: expect.objectContaining({ BOUNDARY_PARENT_ONLY: "synthetic" }),
        }),
      );
      expect(childUnref).toHaveBeenCalledOnce();
    });
  });

  it.each(["spawn", "access"])("rejects %s failure without detaching", async (failure) => {
    await withWindowsEnv("openclaw-win-startup-", async ({ env, tmpDir }) => {
      env.OPENCLAW_STATE_DIR = path.join(tmpDir, "state & %USERPROFILE%");
      const scriptPath = await writeCmdScript(env);
      const error = Object.assign(new Error("spawn cmd ENOENT"), { code: "ENOENT" });
      if (failure === "access") {
        spawnSync.mockReturnValueOnce(makeSpawnSyncResult({ status: 1 }));
      } else {
        spawn.mockImplementationOnce(() => createSpawnChild(childUnref, error));
      }
      await expect(
        launchFallbackTaskScript(env, failure === "access" ? null : undefined),
      ).rejects.toMatchObject(
        failure === "access" ? { code: "EACCES" } : { code: "ENOENT", message: "spawn cmd ENOENT" },
      );
      expect(childUnref).not.toHaveBeenCalled();
      if (failure === "access") {
        expect(spawnSync.mock.calls[0]?.[2]?.env).not.toHaveProperty("BOUNDARY_PARENT_ONLY");
        expect(spawn).not.toHaveBeenCalled();
        expect(spawnSync).toHaveBeenCalledWith(
          getWindowsPowerShellExePath(),
          expect.arrayContaining(["-EncodedCommand"]),
          expect.objectContaining({
            env: expect.objectContaining({ OPENCLAW_TASK_SCRIPT: scriptPath }),
            stdio: "ignore",
            windowsHide: true,
          }),
        );
      }
    });
  });

  it.each(["supervisor", "cmd"])("detaches the %s launcher only after admission", async (kind) => {
    await withWindowsEnv("openclaw-win-startup-", async ({ env, tmpDir }) => {
      env.OPENCLAW_STATE_DIR = path.join(tmpDir, "state & %USERPROFILE% !");
      const scriptPath = resolveTaskScriptPath(env);
      if (kind === "cmd") {
        await writeCmdScript(env);
      }
      await expect(
        launchFallbackTaskScript(
          env,
          kind === "supervisor"
            ? {
                programArguments: ["C:\\Program Files\\nodejs\\node.exe", "gateway.js"],
                environment: { OPENCLAW_SERVICE_KIND: "gateway" },
              }
            : undefined,
        ),
      ).resolves.toBeUndefined();
      expect(spawn.mock.calls.at(-1)).toEqual([
        kind === "cmd" ? getWindowsCmdExePath() : "C:\\Program Files\\nodejs\\node.exe",
        kind === "cmd"
          ? ["/d", "/s", "/v:off", "/c", '""%OPENCLAW_TASK_SCRIPT%""']
          : ["gateway.js", "--task-supervisor"],
        expect.objectContaining({
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          ...(kind === "cmd" ? { windowsVerbatimArguments: true } : {}),
          env: expect.objectContaining({
            BOUNDARY_PARENT_ONLY: "synthetic",
            ...(kind === "cmd" ? { OPENCLAW_TASK_SCRIPT: scriptPath } : {}),
          }),
        }),
      ]);
      if (kind === "cmd") {
        expect(spawnSync).toHaveBeenCalledOnce();
        expect(spawnSync.mock.calls[0]?.[2]?.env).toMatchObject({
          OPENCLAW_TASK_SCRIPT: scriptPath,
        });
        expect(spawnSync.mock.calls[0]?.[2]?.env).not.toHaveProperty("BOUNDARY_PARENT_ONLY");
      }
      expect(childUnref).toHaveBeenCalledOnce();
    });
  });

  it.each(["generated", "customized", "customized pair"] as const)(
    "preserves a %s Windows login item on reinstall",
    async (kind) => {
      await withWindowsEnv("openclaw-win-legacy-", async ({ env }) => {
        await writeGatewayScript(env);
        const cmd = resolveStartupEntryPath(env, "cmd");
        const scriptPath = resolveTaskScriptPath(env);
        const entry = [
          "@echo off",
          "rem OpenClaw Gateway (v2026.4.21)",
          `start "" /min cmd.exe /d /c ${scriptPath}`,
          ...(kind === "generated" ? [] : ["rem Operator-owned startup action"]),
          "",
        ].join("\r\n");
        await fs.mkdir(path.dirname(cmd), { recursive: true });
        await fs.writeFile(cmd, entry);
        const hidden = resolveStartupEntryPath(env, "vbs");
        const existingVbs = "' operator-owned login item\r\n";
        if (kind === "customized pair") {
          await fs.writeFile(hidden, existingVbs);
        }
        schtasksRegistration.response = { code: 1, stdout: "", stderr: "Task not found" };
        spawnSync.mockImplementation((_exe, args) =>
          args?.includes("-EncodedCommand")
            ? makeSpawnSyncResult({ status: 1, stdout: "-2147024894" })
            : makeSpawnSyncResult({
                stdout: JSON.stringify([{ ProcessId: 1, Name: "other.exe" }]),
              }),
        );
        inspectPortUsageMock.mockResolvedValue({
          port: 18789,
          status: "free",
          listeners: [],
          hints: [],
        });
        schtasksResponses.push({ code: 1, stdout: "", stderr: "Access is denied." });
        await installScheduledTask({
          env,
          stdout: new PassThrough(),
          programArguments: ["C:\\node.exe", "gateway", "--port", "18789"],
          environment: {
            OPENCLAW_SERVICE_KIND: "gateway",
            OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER: "1",
          },
        });
        expect(await fs.readFile(cmd, "utf8")).toBe(entry);
        if (kind === "generated") {
          await expect(fs.access(hidden)).rejects.toMatchObject({ code: "ENOENT" });
        } else if (kind === "customized") {
          expect(await fs.readFile(hidden, "utf16le")).toContain(scriptPath);
        } else {
          expect(await fs.readFile(hidden, "utf8")).toBe(existingVbs);
        }
      });
    },
  );

  it.each(["stop", "restart", "reinstall"] as const)(
    "%s extinguishes the installed supervisor tree without touching another checkout",
    async (action) => {
      await withWindowsEnv("openclaw-win-supervisor-stop-", async ({ env }) => {
        const command = '"C:\\node.exe" "C:\\openclaw\\dist\\index.js" gateway --port 18789';
        const scriptPath = resolveTaskScriptPath(env);
        await fs.mkdir(path.dirname(scriptPath), { recursive: true });
        await fs.writeFile(
          scriptPath,
          [
            "@echo off",
            'set "OPENCLAW_SERVICE_KIND=gateway"',
            'set "OPENCLAW_GATEWAY_PORT=18789"',
            command,
            "",
          ].join("\r\n"),
        );
        const processes = [
          {
            ProcessId: 6161,
            CommandLine: command.replace("openclaw", "other") + " --task-supervisor",
          },
          { ProcessId: 4242, CommandLine: command + " --task-supervisor-child=305419896" },
          { ProcessId: 5151, CommandLine: command + " --task-supervisor" },
        ];
        const alive = new Set(processes.map(({ ProcessId }) => ProcessId));
        spawnSync.mockImplementation((executable, args) => {
          if (args?.some((arg) => arg.includes("Win32_Process"))) {
            return makeSpawnSyncResult({
              stdout: JSON.stringify(processes.filter(({ ProcessId }) => alive.has(ProcessId))),
            });
          }
          if (args?.includes("-EncodedCommand")) {
            return makeSpawnSyncResult({ status: 1, stdout: "-2147024894" });
          }
          if (executable.endsWith("taskkill.exe")) {
            const pid = Number(args?.[(args?.indexOf("/PID") ?? -1) + 1]);
            alive.delete(pid);
            if (pid === 5151 && args?.includes("/T")) {
              alive.delete(4242);
            }
          }
          return makeSpawnSyncResult();
        });
        // Inspection continues to identify the serving child, not its restart owner.
        await expect(resolveFallbackRuntime(env)).resolves.toMatchObject({ pid: 4242 });
        await expect(resolveFallbackRuntime(env, undefined, "control")).resolves.toMatchObject({
          pid: 4242,
        });

        if (action === "reinstall") {
          const startup = resolveStartupEntryPath(env);
          await fs.mkdir(path.dirname(startup), { recursive: true });
          await fs.writeFile(startup, "@echo off\r\n");
          schtasksRegistration.response = { code: 1, stdout: "", stderr: "Task not found" };
          schtasksResponses.push({ code: 1, stdout: "", stderr: "Access is denied." });
          inspectPortUsageMock.mockResolvedValue({
            port: 18790,
            status: "free",
            listeners: [],
            hints: [],
          });
          await installScheduledTask({
            env,
            stdout: new PassThrough(),
            programArguments: [
              "C:\\node.exe",
              "C:\\openclaw\\dist\\index.js",
              "gateway",
              "--port",
              "18790",
            ],
            environment: { OPENCLAW_SERVICE_KIND: "gateway", OPENCLAW_GATEWAY_PORT: "18790" },
          });
          expect(spawn.mock.calls[0]?.[1]).toContain("18790");
          await fs.access(startup);
        } else {
          await (action === "stop" ? stopStartupEntry : restartStartupEntry)(
            env,
            new PassThrough(),
          );
        }

        expect(alive).toEqual(new Set([6161]));
        expect(spawn).toHaveBeenCalledTimes(action === "stop" ? 0 : 1);
      });
    },
  );

  it.each(["cmd", "vbs"] as const)(
    "restores the prior .%s Startup entry and task script on a rejected spawn",
    async (extension) => {
      await withWindowsEnv("openclaw-win-reinstall-", async ({ env }) => {
        schtasksRegistration.response = { code: 1, stdout: "", stderr: "Task not found" };
        spawnSync.mockImplementation((_exe, args) =>
          args?.includes("-EncodedCommand")
            ? makeSpawnSyncResult({ status: 1, stdout: "-2147024894" })
            : makeSpawnSyncResult({
                stdout: JSON.stringify([{ ProcessId: 1, Name: "other.exe" }]),
              }),
        );
        inspectPortUsageMock.mockResolvedValue({
          port: 18790,
          status: "free",
          listeners: [],
          hints: [],
        });
        const install = (port: string, hidden: boolean) => {
          schtasksResponses.push({ code: 1, stdout: "", stderr: "Access is denied." });
          return installScheduledTask({
            env,
            stdout: new PassThrough(),
            programArguments: [
              "C:\\node.exe",
              "C:\\openclaw\\dist\\index.js",
              "gateway",
              "--port",
              port,
            ],
            environment: {
              OPENCLAW_SERVICE_KIND: "gateway",
              OPENCLAW_GATEWAY_PORT: port,
              OPENCLAW_WINDOWS_TASK_HIDDEN_LAUNCHER: hidden ? "1" : "0",
            },
          });
        };
        const { scriptPath } = await install("18789", extension === "vbs");
        const entry = resolveStartupEntryPath(env, extension);
        if (extension === "vbs") {
          // The single-line launcher shipped before the hidden supervisor launcher.
          await fs.writeFile(
            entry,
            Buffer.from(
              `\uFEFFWScript.Quit CreateObject("WScript.Shell").Run("""${scriptPath}""", 0, True)\r\n`,
              "utf16le",
            ),
          );
        }
        const originalEntry = await fs.readFile(entry);
        const original = await fs.readFile(scriptPath);
        spawn.mockImplementationOnce(() =>
          createSpawnChild(childUnref, new Error("spawn UNKNOWN")),
        );
        await expect(install("18790", true)).rejects.toThrow("spawn UNKNOWN");
        expect(await fs.readFile(scriptPath)).toEqual(original);
        expect(await fs.readdir(path.dirname(entry))).toEqual([path.basename(entry)]);
        expect(await fs.readFile(entry)).toEqual(originalEntry);
      });
    },
  );
});
