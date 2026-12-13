import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createCrabboxNodeEnrollmentSetup } from "./crabbox-worker-node-enrollment.js";
import { createNodeBootstrapFixture } from "./crabbox-worker-node-enrollment.test-support.js";
import { createCrabboxNodeResumeScript } from "./crabbox-worker-node-process.js";

const require = createRequire(import.meta.url);
const leaseId = "cbx_replay_fixture";
// Slowest identity probe (lsof) measured on a CPU-starved macOS host; native inspection is heavier.
const LOADED_HOST_PROBE_MS = 27_042;
const processResult = (stdout = "", status: number | null = 0) => ({ status, stdout });
type ResumeProbe = {
  initial?: string;
  file?: "cmdline" | "environ" | "cwd";
  code?: string;
  confirmation?: string;
};

async function replay(
  platform: "linux" | "darwin",
  failure?: string | ResumeProbe,
  desktop = false,
  displayName = "Replay fixture",
  home = "/Users/worker",
  launch?: "ready" | "waiter-exit",
  interrupted?: "before-receipt" | "dangling-runtime" | "receipt-only",
) {
  const probe = typeof failure === "object" ? failure : undefined;
  const probeError = (code: string) => Object.assign(new Error(code), { code });
  const readProc = (file: string) => {
    if (probe?.file && file === `/proc/123/${probe.file}`) {
      throw probeError(probe.code!);
    }
  };
  const stateDir = path.join(home, ".openclaw", "cloud-workers", leaseId);
  const runtimeDir = path.join(home, ".openclaw-worker", "node-runtimes", "a".repeat(64));
  const cli = path.join(runtimeDir, "node_modules", "openclaw", "openclaw.mjs");
  const interruptedPath = interrupted
    ? path.join(stateDir, interrupted === "receipt-only" ? "node-launch.json" : "runtime")
    : undefined;
  const nodeStart = desktop ? "1788998400:123456" : "Wed Sep 9 12:00:00 2026";
  const hostStart = "1788998399:654321";
  const setup = createCrabboxNodeEnrollmentSetup({
    leaseId,
    ...(desktop ? { desktop: true, target: "macos" as const } : {}),
    enrollment: {
      mode: "connect",
      setupCode: "synthetic-code",
      setupId: "synthetic-setup",
      openclawVersion: "2026.8.1",
      nodeBootstrap: createNodeBootstrapFixture(),
      displayName,
      waitForDeviceId: async () => "synthetic-device",
    },
  });
  const command =
    failure === "argv"
      ? "unrelated-process"
      : failure === "original-argv"
        ? `/usr/bin/node ${cli} connect --ephemeral`
        : "openclaw-connect";
  const environment = `PATH=/usr/bin OPENCLAW_STATE_DIR=${stateDir}${failure === "state" ? "-other" : ""}`;
  const output: string[] = [];
  let launched = false;
  let probes = 0;
  const waiter = Object.assign(new EventEmitter(), {
    pid: 777,
    exitCode: launch === "waiter-exit" ? 0 : null,
    signalCode: null,
    unref: vi.fn(),
    send: (_message: unknown, callback: () => void) => {
      callback();
      queueMicrotask(() =>
        waiter.emit("message", {
          type: "openclaw.node.resume-committed",
          deviceId: "synthetic-device",
        }),
      );
    },
  });
  const spawn = vi.fn(() => {
    if (!launch && !probe) {
      throw new Error("Replay must not spawn another node");
    }
    queueMicrotask(() => {
      launched = true;
      waiter.emit("spawn");
      if (probe) {
        waiter.emit("message", {
          type: "openclaw.node.resume-ready",
          deviceId: "synthetic-device",
        });
      }
    });
    return waiter;
  });
  const processFixture = {
    platform,
    execPath: "/usr/bin/node",
    getuid: () => 501,
    env: { ...setup.forwardedEnv, LC_ALL: "fr_FR.UTF-8" },
    umask: vi.fn(),
    kill: vi.fn(() => {
      const code = probes++ === 0 ? probe?.initial : probe?.confirmation;
      if (code) {
        throw probeError(code);
      }
    }),
    exitCode: 0,
  };
  const fs = {
    mkdirSync: vi.fn(),
    chmodSync: vi.fn(),
    symlinkSync: vi.fn(),
    unlinkSync: vi.fn(),
    writeFileSync: vi.fn<(...args: unknown[]) => void>(),
    renameSync: vi.fn(),
    rmSync: vi.fn(),
    openSync: vi.fn(() => 11),
    closeSync: vi.fn(),
    lstatSync: (file: string) => {
      if (file === runtimeDir || (probe && file === stateDir)) {
        return { isDirectory: () => true };
      }
      if (probe && file === path.join(stateDir, "runtime")) {
        return { isSymbolicLink: () => true };
      }
      if (file === interruptedPath) {
        return { isSymbolicLink: () => file.endsWith("/runtime") };
      }
      throw Object.assign(new Error("Missing runtime pointer"), { code: "ENOENT" });
    },
    existsSync: (file: string) =>
      file === runtimeDir ||
      (file === interruptedPath && interrupted !== "dangling-runtime") ||
      (file === path.join(stateDir, "node.pid") &&
        !interrupted &&
        (!launch || (launched && launch === "ready"))),
    readFileSync: (file: string) => {
      readProc(file);
      if (file === path.join(runtimeDir, "node_modules", "openclaw", "package.json")) {
        return JSON.stringify({ name: "openclaw", version: "2026.8.1" });
      }
      if (file === path.join(stateDir, "node.pid")) {
        return "123\n";
      }
      if (file === path.join(stateDir, "node-launch.json")) {
        if (failure === "missing-record" || launch === "waiter-exit") {
          throw new Error("ENOENT");
        }
        if (failure === "invalid-record") {
          return "invalid";
        }
        return JSON.stringify({
          pid: failure === "pid" ? 124 : 123,
          startTime: failure === "pid-reuse" ? "other-generation" : nodeStart,
          runtimeDir: runtimeDir + (failure === "runtime-record" ? "-other" : ""),
          stateDir: stateDir + (failure === "state" ? "-other" : ""),
          cli: cli + (failure === "cli-record" ? "-other" : ""),
          ...(desktop
            ? {
                hostPid: 456,
                hostStartTime: failure === "host-pid-reuse" ? "other-generation" : hostStart,
              }
            : {}),
        });
      }
      if (platform !== "linux") {
        throw new Error("macOS has no /proc filesystem");
      }
      if (failure === "unavailable") {
        throw new Error("Unreadable process identity");
      }
      if (file === "/proc/123/cmdline") {
        return failure === "original-argv" ? `/usr/bin/node\0${cli}\0connect\0` : command + "\0";
      }
      if (file === "/proc/123/environ") {
        return environment.replaceAll(" ", "\0");
      }
      throw new Error("Unexpected file read");
    },
    realpathSync: (file: string) => {
      readProc(file);
      return file === "/proc/123/cwd" || (probe && file === path.join(stateDir, "runtime"))
        ? runtimeDir + (failure === "cwd" ? "-other" : "")
        : file;
    },
    statSync: (file: string) => {
      if (file !== runtimeDir) {
        throw new Error("Unexpected directory identity read");
      }
      return { dev: -2147483647n, ino: 42n };
    },
  };
  const hostArguments = [
    "/Applications/OpenClawCloudWorker.app/Contents/MacOS/OpenClaw",
    "--cloud-worker-host",
    ...Object.entries({
      "--node-executable": "/usr/bin/node",
      "--runtime-dir": runtimeDir,
      "--state-dir": stateDir,
      "--desktop-dir": `/var/db/crabbox/openclaw-workers/${leaseId}`,
      "--lease-id": leaseId,
      "--display-name": displayName,
      "--enrollment-mode": "connect",
    }).flat(),
  ];
  const spawnSync = vi.fn((binary: string, args: string[], options?: { timeout?: number }) => {
    if (binary === "/usr/bin/node") {
      if (args[0] !== cli) {
        throw new Error("Unexpected runtime executable");
      }
      return processResult(args[1] === "--version" ? "OpenClaw 2026.8.1" : "");
    }
    if (failure === "unavailable") {
      return processResult("", 1);
    }
    if (
      failure === "loaded-host" &&
      (binary === "ps" || binary.endsWith("lsof") || binary === hostArguments[0]) &&
      (options?.timeout ?? Infinity) <= LOADED_HOST_PROBE_MS
    ) {
      // spawnSync's watchdog kills an overrun probe and reports ETIMEDOUT without a status.
      return {
        ...processResult("", null),
        error: Object.assign(new Error(`spawnSync ${binary} ETIMEDOUT`), { code: "ETIMEDOUT" }),
      };
    }
    if (binary === hostArguments[0]) {
      if (
        args[0] !== "--cloud-worker-inspect-process" ||
        args[1] !== "456" ||
        (args[2] !== "123" && !(launch && args.length === 2))
      ) {
        throw new Error("Unexpected native process inspection");
      }
      if (failure === "host-inspect-unavailable") {
        return processResult("", 1);
      }
      const cwd = { device: "2147483649", inode: "42" };
      const inspection =
        failure === "dead-host"
          ? { state: "gone" }
          : {
              state: "active",
              host: {
                pid: 456,
                uid: failure === "host-uid" ? 0 : 501,
                startTime: hostStart,
                arguments: failure === "host-command" ? ["unrelated-host"] : hostArguments,
                cwd: failure === "host-cwd" ? { ...cwd, inode: "43" } : cwd,
              },
              node: {
                pid: 123,
                uid: failure === "node-uid" ? 0 : 501,
                parentPid: failure === "other-parent" ? 789 : 456,
                startTime: nodeStart,
                executablePath: "/usr/bin/node",
                arguments:
                  failure === "original-argv"
                    ? ["/usr/bin/node", cli, "connect", "--ephemeral"]
                    : [command],
                cwd: failure === "cwd" ? { ...cwd, inode: "43" } : cwd,
              },
            };
      return processResult(
        failure === "host-argv-invalid-json" ? "invalid" : JSON.stringify(inspection),
      );
    }
    if (binary.endsWith("lsof")) {
      if (failure === "lsof" || (failure === "lsof-fallback" && binary === "lsof")) {
        return processResult("", 1);
      }
      return processResult(
        `p123\nfcwd\nn${runtimeDir.replace(/[^\x20-\x7e]/gu, "?")}${failure === "cwd" ? "-other" : ""}\n`,
      );
    }
    if (binary === "ps") {
      if (args.includes("lstart=")) {
        return processResult(failure === "missing-start" ? "" : "Wed Sep  9 12:00:00 2026\n");
      }
      if (args.includes("-E") || args.includes("eww")) {
        throw new Error("Must not inspect macOS process environment");
      }
      return processResult(command + "\n");
    }
    throw new Error("Unexpected process probe");
  });
  const commandScript = probe
    ? createCrabboxNodeResumeScript(
        {
          leaseId,
          deviceId: "synthetic-device",
          nodeBootstrapSha256: "a".repeat(64),
          openclawVersion: "2026.8.1",
          platform: "linux",
          profile: {},
          signal: new AbortController().signal,
          assertCurrent() {},
        },
        "launch",
      )
    : setup.command;
  const delimiter = probe ? "CRABBOX_NODE_RESUME_LAUNCH_SCRIPT" : "CRABBOX_NODE_ENROLLMENT_SCRIPT";
  const script = commandScript.split(`${delimiter}'\n`)[1]!.split(`\n${delimiter}`)[0]!;
  await runInNewContext(script, {
    AbortController,
    require: (name: string) =>
      name === "node:fs"
        ? fs
        : name === "node:os"
          ? { homedir: () => home }
          : name === "node:child_process"
            ? { spawn, spawnSync }
            : name === "node:perf_hooks"
              ? { performance: { now: () => 0 } }
              : require(name),
    process: processFixture,
    console: { error: (line: string) => output.push(line) },
  });
  if (launch) {
    const logPath = path.join(stateDir, "node.log");
    expect(spawn, output.join("\n")).toHaveBeenCalledExactlyOnceWith(
      "/bin/bash",
      [
        "-c",
        expect.any(String),
        "openclaw-gui",
        ..."/usr/bin/open -n -g -W -a /Applications/OpenClawCloudWorker.app --stdin /dev/null --stdout".split(
          " ",
        ),
        logPath,
        "--stderr",
        logPath,
        "--args",
        ...hostArguments.slice(1),
      ],
      expect.objectContaining({ cwd: runtimeDir, detached: true, stdio: ["ignore", 11, 11] }),
    );
    expect(fs.openSync).toHaveBeenCalledWith(logPath, "a", 0o600);
    expect(fs.closeSync).toHaveBeenCalledWith(11);
    const writtenFiles = fs.writeFileSync.mock.calls.map((call) => call[0]);
    expect(writtenFiles).not.toContain(path.join(stateDir, "node.pid"));
    expect(writtenFiles).not.toContain(path.join(stateDir, "node-launch.json"));
    expect(processFixture.kill).not.toHaveBeenCalled();
  } else if (!probe) {
    expect(spawn).not.toHaveBeenCalled();
  }
  if (interrupted) {
    expect(fs.unlinkSync).not.toHaveBeenCalled();
    expect(fs.symlinkSync).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(processFixture.kill).not.toHaveBeenCalled();
  }
  return {
    code: processFixture.exitCode,
    output: output.join("\n"),
    ...(probe ? { launched, probes } : {}),
  };
}

it.each([
  { label: "healthy", probe: {}, outcome: "reused", probes: 1 },
  { label: "dead PID", probe: { initial: "ESRCH" }, outcome: "relaunched", probes: 1 },
  ...["EPERM", "EACCES"].map((initial) => ({
    label: `liveness ${initial}`,
    probe: { initial },
    outcome: "refused",
    probes: 1,
  })),
  ...(["cmdline", "environ", "cwd"] as const).flatMap((file) =>
    ["ENOENT", "ESRCH"].map((code) => ({
      label: `${file} ${code}, confirmed gone`,
      probe: { file, code, confirmation: "ESRCH" },
      outcome: "relaunched",
      probes: 2,
    })),
  ),
  ...[undefined, "EPERM", "EACCES"].map((confirmation) => ({
    label: `deleted cwd, confirmation ${confirmation ?? "alive"}`,
    probe: { file: "cwd" as const, code: "ENOENT", confirmation },
    outcome: "refused",
    probes: 2,
  })),
  {
    label: "unreadable environment",
    probe: { file: "environ" as const, code: "EACCES" },
    outcome: "refused",
    probes: 1,
  },
])("Linux resume probe: $label", async ({ probe, outcome, probes }) => {
  const result = await replay("linux", probe);
  expect(result).toMatchObject({
    code: outcome === "refused" ? 1 : 0,
    launched: outcome === "relaunched",
    probes,
  });
  if (outcome === "refused") {
    expectRefusal(result);
  }
});

function expectRefusal(
  result: Awaited<ReturnType<typeof replay>>,
  message = "release and reprovision the worker",
) {
  expect(result).toMatchObject({ code: 1, output: expect.stringContaining(message) });
}

describe.each(["linux", "darwin"] as const)("%s node enrollment replay", (platform) => {
  it("refuses an interrupted launch with a published runtime but no PID", async () => {
    expect(
      await replay(platform, undefined, false, undefined, undefined, undefined, "before-receipt"),
    ).toMatchObject({ code: 1, output: expect.stringContaining("launch is incomplete") });
  });
  it.each([undefined, "original-argv"])("reuses verified live invocation (%s)", async (variant) => {
    expect(await replay(platform, variant)).toEqual({
      code: 0,
      output:
        "CRABBOX_PHASE:openclaw-bootstrap-preparation\nCRABBOX_TIMING:openclaw-bootstrap-preparation:0\nCRABBOX_PHASE:openclaw-bootstrap-complete",
    });
  });
  it.each(["argv", "cwd", "state", "unavailable"])(
    "refuses %s mismatch or missing identity",
    async (failure) => {
      expectRefusal(await replay(platform, failure));
    },
  );
});

it.each([
  "missing-record",
  "invalid-record",
  "pid",
  "pid-reuse",
  "runtime-record",
  "cli-record",
  "missing-start",
  "lsof",
])("fails closed when macOS cannot report %s", async (failure) => {
  expectRefusal(await replay("darwin", failure));
});
it.each(["lsof-fallback", "loaded-host"])(
  "verifies macOS identity with %s probes",
  async (variant) => {
    expect(await replay("darwin", variant)).toMatchObject({ code: 0 });
  },
);

describe("macOS desktop host enrollment replay", () => {
  it.each(["dangling-runtime", "receipt-only"] as const)(
    "preserves an interrupted host launch instead of launching another: %s",
    async (interrupted) => {
      expect(
        await replay("darwin", undefined, true, undefined, undefined, undefined, interrupted),
      ).toMatchObject({ code: 1, output: expect.stringContaining("launch is incomplete") });
    },
  );
  it.each([
    { launch: "ready" as const, failure: undefined, code: 0, message: "bootstrap-complete" },
    {
      launch: "waiter-exit" as const,
      failure: undefined,
      code: 1,
      message: "lease teardown is required",
    },
    {
      launch: "ready" as const,
      failure: "host-pid-reuse",
      code: 1,
      message: "mismatched process receipt",
    },
  ])(
    "launches through LaunchServices and requires the host receipt: $launch / $failure",
    async ({ launch, failure, code, message }) => {
      expect(
        await replay(
          "darwin",
          failure,
          true,
          "Cloud worker Développement 👨‍👩‍👧‍👦",
          "/Users/worker",
          launch,
        ),
      ).toMatchObject({ code, output: expect.stringContaining(message) });
    },
  );

  it("verifies the native host and node with loaded-host probes", async () => {
    expect(await replay("darwin", "loaded-host", true)).toMatchObject({ code: 0 });
  });

  it("binds the runtime directory and original Node argv under a Unicode path", async () => {
    expect(
      await replay(
        "darwin",
        "original-argv",
        true,
        "Cloud worker Développement 👨‍👩‍👧‍👦\tline\n",
        "/Users/Développement 👨‍👩‍👧‍👦\tline\n",
      ),
    ).toMatchObject({ code: 0 });
  });

  it.each([
    "dead-host",
    "host-pid-reuse",
    "host-command",
    "host-cwd",
    "other-parent",
    "host-uid",
    "node-uid",
    "cwd",
    "host-inspect-unavailable",
    "host-argv-invalid-json",
  ])("rejects %s even when the Node process still looks healthy", async (failure) => {
    expectRefusal(await replay("darwin", failure, true));
  });
});
