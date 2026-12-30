import type { SpawnSyncOptions } from "node:child_process";
import fs from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveConfigPath } from "../config/paths.js";
import type { GatewayOwnerLeaseIdentity } from "../infra/gateway-owner-lease.types.js";
import {
  getWindowsCmdExePath,
  getWindowsPowerShellExePath,
} from "../infra/windows-install-roots.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import "./test-helpers/schtasks-base-mocks.js";
import { restartScheduledTask, stopScheduledTask } from "./schtasks-control.js";
import { installScheduledTask } from "./schtasks-install.js";
import {
  buildStartupLauncherScript,
  resolveStartupEntryPath,
  resolveTaskScriptPath,
} from "./schtasks-layout.js";
import {
  launchFallbackTaskScript,
  resolveFallbackRuntime,
  restartStartupEntry,
  SCHEDULED_TASK_FALLBACK_TIMEOUT_MS,
  stopStartupEntry,
} from "./schtasks-runtime.js";
import { parseScheduledTaskXmlEnabled } from "./schtasks-xml-enabled.js";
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

const callGatewayCli = vi.hoisted(() => vi.fn());
vi.mock("../gateway/call.js", () => ({ callGatewayCli }));
const readGatewayOwnerLeaseAsync = vi.hoisted(() =>
  vi.fn<() => Promise<GatewayOwnerLeaseIdentity | undefined>>(),
);
vi.mock("../infra/gateway-owner-lease.js", async (original) => ({
  ...(await original<typeof import("../infra/gateway-owner-lease.js")>()),
  readGatewayOwnerLeaseAsync,
}));
const readWindowsProcessStartTimeSync = vi.hoisted(() => vi.fn<(pid: number) => number | null>());
vi.mock("../infra/windows-process-start.js", async (original) => ({
  ...(await original<typeof import("../infra/windows-process-start.js")>()),
  readWindowsProcessStartTimeSync,
}));
const readProcessAncestry = vi.hoisted(() => vi.fn());
vi.mock("@openclaw/proc-safe/identity", async (original) => ({
  ...(await original<typeof import("@openclaw/proc-safe/identity")>()),
  readProcessAncestry,
}));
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
  callGatewayCli.mockReset().mockRejectedValue(new Error("connection refused"));
  readGatewayOwnerLeaseAsync.mockReset().mockResolvedValue(undefined);
  readWindowsProcessStartTimeSync.mockReset().mockReturnValue(null);
  childUnref.mockReset();
  spawn.mockReset().mockImplementation(() => createSpawnChild(childUnref));
  spawnSync.mockReset().mockImplementation(() => makeSpawnSyncResult());
});
afterEach(restoreMocksAndEnvs);

async function mockLoginItemGateway(env: Record<string, string>, onPoll: (pid: number) => void) {
  await writeGatewayScript(env);
  const script = await fs.readFile(resolveTaskScriptPath(env), "utf8");
  const command = script.split("\r\n").find((line) => line.startsWith('"'));
  const processes = [
    { ProcessId: 5151, CommandLine: `${command} --task-supervisor` },
    { ProcessId: 4242, CommandLine: `${command} --task-supervisor-child=305419896` },
    { ProcessId: 6161, CommandLine: `${command} --task-supervisor` },
  ];
  const started = new Map([
    [5151, 90],
    [4242, 100],
  ]);
  const parents = new Map([[4242, 5151]]);
  const taskkilled = new Set<number>();
  const lease: GatewayOwnerLeaseIdentity = {
    owner: "gateway-owner-1",
    pid: 4242,
    host: hostname(),
    startedAt: 100,
    port: 18789,
    mode: "supervised",
    supervisor: { kind: "schtasks", name: "OpenClaw Gateway" },
    state: "live",
    expired: false,
  };
  readGatewayOwnerLeaseAsync.mockResolvedValue(lease);
  readWindowsProcessStartTimeSync.mockImplementation((pid) => started.get(pid) ?? null);
  readProcessAncestry.mockImplementation((pid, { throughPid }) => ({
    stoppedBy: parents.get(pid) === throughPid ? "through-pid" : "missing-parent",
  }));
  spawnSync.mockImplementation((executable, args) => {
    if (args?.some((arg) => arg.includes("Win32_Process"))) {
      return makeSpawnSyncResult({
        stdout: JSON.stringify(processes.filter(({ ProcessId }) => started.has(ProcessId))),
      });
    }
    if (executable.endsWith("tasklist.exe")) {
      const pid = Number(args?.[1]?.split(" ").at(-1));
      onPoll(pid);
      return makeSpawnSyncResult({ stdout: started.has(pid) ? `"node.exe","${pid}",` : "" });
    }
    if (executable.endsWith("taskkill.exe")) {
      const root = Number(args?.at(-1));
      taskkilled.add(root);
      for (const pid of started.keys()) {
        if (pid === root || parents.get(pid) === root) {
          started.delete(pid);
        }
      }
    }
    return makeSpawnSyncResult();
  });
  return { started, parents, taskkilled, lease };
}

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

  it.each([
    "stop",
    "restart",
    "reinstall",
    "takeover",
    "stopped",
    "orphaned",
    "rejected",
    "queued",
    "pending",
  ])(
    "%s preserves unrelated processes and retires Startup only after Task Scheduler takes over",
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
        let queued = false;
        let now = performance.now();
        const unsettled = action === "pending";
        spawnSync.mockImplementation((executable, args) => {
          if (args?.some((arg) => arg.includes("Win32_Process"))) {
            return makeSpawnSyncResult({
              stdout: JSON.stringify(processes.filter(({ ProcessId }) => alive.has(ProcessId))),
            });
          }
          if (args?.includes("-EncodedCommand")) {
            if (schtasksRegistration.response?.code === 0) {
              const enabled = parseScheduledTaskXmlEnabled(schtasksRegistration.response.stdout);
              if (queued && (enabled || unsettled)) {
                now += SCHEDULED_TASK_FALLBACK_TIMEOUT_MS;
                return makeSpawnSyncResult({ stdout: JSON.stringify({ state: 2, enabled }) });
              }
              return makeSpawnSyncResult({
                stdout: JSON.stringify({ state: enabled ? 4 : 1, enabled }),
              });
            }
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
        await expect(resolveFallbackRuntime(env)).resolves.toMatchObject({ pid: 4242 });
        await expect(resolveFallbackRuntime(env, undefined, "control")).resolves.toMatchObject({
          pid: 4242,
        });

        const stopped = action === "stopped" || action === "orphaned";
        const rollback = action === "rejected" || action === "queued";
        const startReplacement = () => {
          processes.push({ ProcessId: 7272, CommandLine: command + " --task-supervisor" });
          alive.add(7272);
        };
        if (rollback || unsettled) {
          let runs = 0;
          schtasksRegistration.onCommand = ([operation], response) => {
            if (operation !== "/Run" || ++runs !== 2) {
              return;
            }
            if (action === "rejected") {
              response.code = 1;
              response.stderr = "Restart rejected";
            } else {
              queued = true;
              vi.spyOn(performance, "now").mockImplementation(() => now);
            }
          };
          spawn.mockImplementationOnce(() => {
            expect(schtasksRegistration.response?.code).toBe(1);
            startReplacement();
            return createSpawnChild(childUnref);
          });
        }
        if (stopped) {
          alive.delete(4242);
          alive.delete(5151);
          schtasksRegistration.onCommand = ([operation]) => {
            if (operation === "/Run") {
              startReplacement();
              delete schtasksRegistration.onCommand;
            }
          };
        }
        if (action !== "stop" && action !== "restart") {
          const port = action === "reinstall" || action === "takeover" ? "18790" : "18789";
          const startup = resolveStartupEntryPath(env);
          await fs.mkdir(path.dirname(startup), { recursive: true });
          if (action === "orphaned") {
            await fs.unlink(scriptPath);
            await fs.writeFile(
              startup,
              buildStartupLauncherScript({ description: "OpenClaw Gateway", scriptPath }),
            );
          } else {
            await fs.writeFile(startup, "@echo off\r\n");
          }
          schtasksRegistration.response = { code: 1, stdout: "", stderr: "Task not found" };
          if (action === "reinstall") {
            schtasksResponses.push({ code: 1, stdout: "", stderr: "Access is denied." });
          }
          inspectPortUsageMock.mockResolvedValue({
            port: Number(port),
            status: "free",
            listeners: [],
            hints: [],
          });
          const installation = installScheduledTask({
            env,
            stdout: new PassThrough(),
            programArguments: [
              "C:\\node.exe",
              "C:\\openclaw\\dist\\index.js",
              "gateway",
              "--port",
              port,
            ],
            environment: { OPENCLAW_SERVICE_KIND: "gateway", OPENCLAW_GATEWAY_PORT: port },
          });
          if (unsettled) {
            await expect(installation).rejects.toThrow("could not be restored");
            expect(schtasksRegistration.response.code).toBe(0);
          } else if (rollback) {
            await expect(installation).rejects.toThrow(
              action === "rejected" ? "Restart rejected" : "did not produce running evidence",
            );
            expect(schtasksRegistration.response.code).toBe(1);
          } else {
            await installation;
          }
          if (action === "reinstall" || rollback || unsettled) {
            if (!unsettled) {
              expect(spawn.mock.calls[0]?.[1]).toContain(port);
            }
            await fs.access(startup);
          } else {
            await expect(fs.access(startup)).rejects.toMatchObject({ code: "ENOENT" });
          }
        } else {
          await (action === "stop" ? stopStartupEntry : restartStartupEntry)(
            env,
            new PassThrough(),
          );
        }

        expect(alive).toEqual(new Set(stopped || rollback ? [6161, 7272] : [6161]));
        expect(spawn).toHaveBeenCalledTimes(
          action === "restart" || action === "reinstall" || rollback ? 1 : 0,
        );
      });
    },
  );

  it.each([
    { action: "stop", owner: "own", request: "both exit", killed: [] },
    { action: "restart", owner: "own", request: "both exit", killed: [] },
    { action: "stop", owner: "own", request: "supervisor pid reused", killed: [] },
    { action: "restart", owner: "own", request: "supervisor stays", killed: [5151] },
    { action: "stop", owner: "own", request: "supervisor unreadable", killed: [] },
    { action: "restart", owner: "own", request: "supervisor unreadable", killed: [] },
    { action: "restart", owner: "own", request: "supervisor unreadable, then exits", killed: [] },
    { action: "stop", owner: "own", request: "refused", killed: [5151] },
    { action: "restart", owner: "own", request: "refused, supervisor unreadable", killed: [5151] },
    { action: "restart", owner: "unreadable", request: "none", killed: [5151] },
    { action: "stop", owner: "foreground", request: "none", killed: [5151] },
    { action: "restart", owner: "own, start time unreadable", request: "none", killed: [5151] },
    { action: "stop", owner: "another launch", request: "none", killed: [5151] },
    { action: "stop", owner: "own, ancestry unreadable", request: "none", killed: [5151] },
    { action: "stop", owner: "own", request: "authority lost", killed: [] },
  ])(
    "$action waits for its own Gateway before ending what is left (owner=$owner, request=$request)",
    async ({ action, owner, request, killed }) => {
      await withWindowsEnv("openclaw-win-startup-graceful-", async ({ env }) => {
        let pollsUntilExit = Number.POSITIVE_INFINITY;
        let supervisorPolls = 0;
        const { started, parents, taskkilled, lease } = await mockLoginItemGateway(env, (pid) => {
          if (pid === 4242 && --pollsUntilExit === 0) {
            started.delete(4242);
            if (request === "both exit" || request === "supervisor pid reused") {
              started.delete(5151);
            }
            if (request === "supervisor pid reused") {
              started.set(5151, 900);
            }
          }
          if (pid === 5151 && request === "supervisor unreadable, then exits") {
            if (++supervisorPolls === 2) {
              started.delete(5151);
            }
          } else if (pid === 5151) {
            vi.spyOn(performance, "now").mockReturnValue(performance.now() + 15_000);
          }
        });
        let unreadable = owner === "own, start time unreadable";
        readWindowsProcessStartTimeSync.mockImplementation((pid) =>
          unreadable && pid === 5151 ? null : (started.get(pid) ?? null),
        );
        if (owner === "own, ancestry unreadable") {
          readProcessAncestry.mockImplementation(() => {
            throw new Error("access denied");
          });
        } else if (owner === "another launch") {
          started.set(6161, 95);
          parents.set(4242, 6161);
        }
        if (owner === "unreadable") {
          readGatewayOwnerLeaseAsync.mockRejectedValue(
            new Error("database disk image is malformed"),
          );
        } else if (owner === "foreground") {
          readGatewayOwnerLeaseAsync.mockResolvedValue({
            ...lease,
            pid: 6262,
            mode: "foreground",
            supervisor: null,
          });
        }
        callGatewayCli.mockImplementation(async (options) => {
          unreadable = request.includes("supervisor unreadable");
          if (request.startsWith("refused")) {
            throw new Error("connection refused");
          }
          await options.prepareDispatchCurrent();
          options.assertDispatchCurrent();
          pollsUntilExit = 3;
        });

        const result = (action === "stop" ? stopStartupEntry : restartStartupEntry)(
          env,
          new PassThrough(),
          undefined,
          () => {
            if (request === "authority lost") {
              throw new Error("update authority lost");
            }
          },
        );
        const failure = {
          "authority lost": "update authority lost",
          "supervisor unreadable": "Run `openclaw gateway stop`",
        }[request];
        if (failure) {
          await expect(result).rejects.toThrow(failure);
        } else {
          await result;
        }

        expect(
          callGatewayCli.mock.calls.map(([{ method, params }]) => [method, params.target]),
        ).toEqual(
          owner === "own"
            ? [["gateway.stop.request", { pid: 4242, ownerId: "gateway-owner-1", port: 18789 }]]
            : [],
        );
        expect([...taskkilled]).toEqual(killed);
        expect(started.has(4242)).toBe(request === "authority lost" || owner === "another launch");
        expect(started.has(6161)).toBe(owner === "another launch");
        expect(spawn).toHaveBeenCalledTimes(action === "restart" && !failure ? 1 : 0);
      });
    },
  );

  it.each([
    { action: "stop", source: "default", waitsMs: 330_000 },
    { action: "restart", source: "config", timeouts: 5_000, waitsMs: 5_000 },
    { action: "stop", source: "config", timeouts: 600_000, waitsMs: 600_000 },
    { action: "stop", source: "config", timeouts: 0, waitsMs: 330_000 },
    { action: "stop", source: "env", timeouts: 5_000, waitsMs: 5_000 },
  ])(
    "$action ends a Gateway that accepted and hangs after $waitsMs ms (setting=$timeouts from $source)",
    async ({ action, source, timeouts, waitsMs }) => {
      await withWindowsEnv("openclaw-win-startup-wait-", async ({ env }) => {
        let now = performance.now();
        vi.spyOn(performance, "now").mockImplementation(() => now);
        const { taskkilled } = await mockLoginItemGateway(env, (pid) => {
          now += pid === 4242 ? waitsMs / 5 : 0;
        });
        if (timeouts !== undefined) {
          const settings = { "gateway.service-stop": timeouts };
          if (source === "env") {
            vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify(settings));
          } else {
            await fs.writeFile(resolveConfigPath(env), JSON.stringify({ timeouts: settings }));
          }
        }
        let acceptedAt = Number.NaN;
        callGatewayCli.mockImplementation(async (options) => {
          await options.prepareDispatchCurrent();
          options.assertDispatchCurrent();
          acceptedAt = now;
        });

        await (action === "stop" ? stopStartupEntry : restartStartupEntry)(env, new PassThrough());

        expect(callGatewayCli).toHaveBeenCalledOnce();
        expect([...taskkilled]).toEqual([5151]);
        expect(now - acceptedAt).toBeGreaterThanOrEqual(waitsMs);
        expect(now - acceptedAt).toBeLessThan(waitsMs * 1.5);
        expect(spawn).toHaveBeenCalledTimes(action === "restart" ? 1 : 0);
      });
    },
  );

  it.each([
    { action: "stop", limitMs: 600_000, gateway: "exits", askedForMs: 10_000, waitsMs: 90_000 },
    { action: "restart", limitMs: 600_000, gateway: "exits", askedForMs: 10_000, waitsMs: 90_000 },
    { action: "stop", limitMs: 60_000, gateway: "hangs", askedForMs: 10_000, waitsMs: 45_000 },
    { action: "restart", limitMs: 60_000, gateway: "hangs", askedForMs: 10_000, waitsMs: 45_000 },
    { action: "stop", limitMs: 600_000, gateway: "hangs", askedForMs: 10_000, waitsMs: 330_000 },
    { action: "stop", limitMs: 18_000, gateway: "hangs", askedForMs: 3_000, waitsMs: 3_000 },
    {
      action: "stop",
      limitMs: 600_000,
      gateway: "hangs",
      cancelled: true,
      askedForMs: 10_000,
      waitsMs: 9_000,
    },
    { action: "stop", limitMs: 15_000, gateway: "hangs", waitsMs: 0 },
    { action: "restart", limitMs: 15_000, gateway: "hangs", waitsMs: 0 },
  ])(
    "$action leaves its caller time after the wait (limit=$limitMs, Gateway $gateway, cancelled=$cancelled)",
    async ({ action, limitMs, gateway, cancelled, askedForMs, waitsMs }) => {
      await withWindowsEnv("openclaw-win-startup-limit-", async ({ env }) => {
        let now = 1_000_000;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        const startedAt = now;
        const caller = new AbortController();
        const { started, taskkilled } = await mockLoginItemGateway(env, (pid) => {
          if (pid !== 4242 || !started.has(4242)) {
            return;
          }
          now += waitsMs / 9;
          if (now - startedAt >= waitsMs) {
            if (gateway === "exits") {
              started.clear();
            } else if (cancelled) {
              caller.abort();
            }
          }
        });
        const startup = resolveStartupEntryPath(env);
        await fs.mkdir(path.dirname(startup), { recursive: true });
        await fs.writeFile(startup, "@echo off\r\n");
        schtasksRegistration.response = { code: 1, stdout: "", stderr: "Task not found" };
        schtasksResponses.push({ code: 0, stdout: "", stderr: "" }, schtasksRegistration.response);
        callGatewayCli.mockImplementation(async (options) => {
          await options.prepareDispatchCurrent();
          options.assertDispatchCurrent();
          now += Math.min(waitsMs / 9, options.timeoutMs!);
        });
        const deadline = {
          remainingMs: () => startedAt + limitMs - now,
          signal: caller.signal,
        };

        await (action === "stop" ? stopScheduledTask : restartScheduledTask)({
          env,
          stdout: new PassThrough(),
          assertCurrent: () => {
            if (deadline.remainingMs() <= 0) {
              throw new Error("update time limit");
            }
          },
          deadline,
        });

        expect(
          callGatewayCli.mock.calls.map(([{ timeoutMs, signal }]) => [timeoutMs, signal]),
        ).toEqual(askedForMs ? [[askedForMs, caller.signal]] : []);
        expect(now - startedAt).toBeGreaterThanOrEqual(waitsMs);
        expect(now - startedAt).toBeLessThanOrEqual(waitsMs * 1.2);
        expect([...taskkilled]).toEqual(gateway === "exits" ? [] : [5151]);
        expect(spawn).toHaveBeenCalledTimes(action === "restart" ? 1 : 0);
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
