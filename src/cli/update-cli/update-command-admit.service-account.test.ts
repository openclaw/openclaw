import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  SystemdServiceAccountRefusalError,
  type SystemdServiceAccountMismatch,
} from "../../daemon/service-inspection-error.js";
import type { SystemdServiceReadTarget } from "../../daemon/service-types.js";
import {
  isUpdateAdmissionAuthorityEnvKey,
  type UpdateAdmissionContext,
} from "../../infra/update-admission-contract.js";
import {
  parseUpdateAdmissionVerdict,
  type UpdateAdmissionVerdict,
} from "../../infra/update-run-schema.js";
import { writeFixtureJsonSync } from "../cli-fixtures.test-support.js";
import { updateAdmitCommand } from "./update-command-admit.js";
import { snapshotUpdateFixtureFiles } from "./update-command-filesystem-snapshot.test-support.js";
import { stopHeldServiceUnit } from "./update-command-restart-hold.js";
import { updateCommand } from "./update-command.js";

// Unit selection, the bus read, NSS, runuser and procfs have their own owner tests; these
// fakes answer as those natives would, and the admission entry point is real.
const native = vi.hoisted(() => ({
  findScope:
    vi.fn<
      (
        env: NodeJS.ProcessEnv,
        options?: { onAccountMismatch?: (mismatch: SystemdServiceAccountMismatch) => void },
      ) => Promise<SystemdServiceReadTarget | null>
    >(),
  readCommand: vi.fn<(env: NodeJS.ProcessEnv) => Promise<unknown>>(),
  readAsRoot: vi.fn<() => Promise<unknown>>(),
  runuser: "/usr/sbin/runuser" as string | undefined,
  getent: { code: 0, stdout: "openclaw:x:997:997::/var/lib/openclaw:/usr/sbin/nologin\n" },
  probe: { code: 0, stdout: "v24.20.0\n" },
  schedule: { code: 0, stderr: "" },
  restart: "no",
  holdActive: true,
  existingHold: false,
  stopCode: 0,
  forced: "",
  calls: [] as string[][],
}));
vi.mock("../../daemon/systemd-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-scope.js")>()),
  findInstalledSystemdGatewayScope: native.findScope,
}));
vi.mock("../../daemon/systemd-service-files.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-service-files.js")>()),
  readSystemdServiceExecStart: native.readCommand,
  readSystemdServiceExecStartAsRoot: native.readAsRoot,
}));
vi.mock("../../daemon/systemd-service-account-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-service-account-command.js")>()),
  findRootOwnedRunuser: async () => native.runuser,
}));
vi.mock("../../daemon/exec-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../daemon/exec-file.js")>();
  return {
    ...actual,
    execFileUtf8: async (command: string, args: string[], ...rest: unknown[]) => {
      if (command !== "/usr/bin/getent" && command !== "systemd-run") {
        return await actual.execFileUtf8(command, args, ...(rest as []));
      }
      native.calls.push([command, ...args]);
      const answer = command === "systemd-run" ? native.schedule : native.getent;
      return { stdout: "", stderr: "", termination: "exit", ...answer };
    },
  };
});
vi.mock("../../daemon/systemd-exec.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/systemd-exec.js")>()),
  execSystemctl: async (args: string[]) => {
    native.calls.push(["systemctl", ...args]);
    const dropIn = `/run/systemd/system/${args[1]}.d/zz-openclaw-update-hold.conf`;
    const stdout =
      args[0] !== "show"
        ? ""
        : args.includes("Environment")
          ? "LANG=C OPENCLAW_UPDATE_HELD_UNIT=openclaw-gateway.service\n"
          : `Restart=${native.restart}\nRestartForceExitStatus=${native.forced}\nDropInPaths=/etc/systemd/system/x.d/a.conf ${dropIn}\n`;
    const held =
      native.holdActive &&
      (native.existingHold || native.calls.some((call) => call[0] === "systemd-run"));
    const code = args[0] === "is-active" && !held ? 3 : args[0] === "stop" ? native.stopCode : 0;
    return { stdout, stderr: "", code, termination: "exit" };
  },
}));
vi.mock("../../process/exec.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../process/exec.js")>();
  return {
    ...actual,
    runCommandWithTimeout: async (
      ...args: Parameters<typeof actual.runCommandWithTimeout>
    ): ReturnType<typeof actual.runCommandWithTimeout> => {
      if (args[0][0] !== native.runuser) {
        return await actual.runCommandWithTimeout(...args);
      }
      native.calls.push([...args[0]]);
      return { stderr: "", signal: null, killed: false, termination: "exit", ...native.probe };
    },
  };
});
vi.mock("../../shared/pid-alive.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/pid-alive.js")>()),
  readLinuxProcessStat: (pid: number) =>
    pid === process.ppid ? { parentPid: 1, startedAt: 4242 } : null,
}));

const dirs = useAutoCleanupTempDirTracker(afterEach);
const hasProcfs = fs.existsSync("/proc/self/stat");
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const previousExitCode = process.exitCode;
let home: string;
let root: string;
let stateDir: string;
let contextPath: string;
let context: UpdateAdmissionContext;
let stdout: string;
const unit: SystemdServiceReadTarget = {
  scope: "system",
  unitName: "openclaw-gateway.service",
  unitPath: "/etc/systemd/system/openclaw-gateway.service",
};
const serviceState = "/var/lib/openclaw/.openclaw";

const account = (username: string, uid: number) => ({
  username,
  uid,
  gid: uid,
  homedir: `/home/${username}`,
  shell: "/bin/sh",
});
const otherInstall = ["/usr/bin/node", "/opt/other/openclaw/dist/index.js"];

function mismatch(overrides: Partial<SystemdServiceAccountMismatch> = {}) {
  return new SystemdServiceAccountRefusalError({
    unitName: unit.unitName,
    unitPath: unit.unitPath,
    serviceUser: "openclaw",
    programArguments: ["/usr/bin/node", path.join(root, "dist", "index.js"), "gateway"],
    workingDirectory: "",
    ...overrides,
  });
}

function writeContext(overrides: Partial<UpdateAdmissionContext> = {}) {
  fs.writeFileSync(contextPath, JSON.stringify({ ...context, ...overrides }), { mode: 0o600 });
}

async function admit(): Promise<UpdateAdmissionVerdict> {
  await updateAdmitCommand(contextPath);
  const verdict = parseUpdateAdmissionVerdict(JSON.parse(stdout));
  expect(verdict).not.toBeNull();
  return verdict!;
}

const commands = () => native.calls.map((call) => call[0]);
const scheduled = () => native.calls.find((call) => call[0] === "systemd-run");

beforeEach(() => {
  process.exitCode = undefined;
  stdout = "";
  native.calls = [];
  native.runuser = "/usr/sbin/runuser";
  native.getent = { code: 0, stdout: "openclaw:x:997:997::/var/lib/openclaw:/usr/sbin/nologin\n" };
  native.probe = { code: 0, stdout: "v24.20.0\n" };
  native.schedule = { code: 0, stderr: "" };
  native.restart = "no";
  native.holdActive = true;
  native.existingHold = false;
  native.stopCode = 0;
  native.forced = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  vi.spyOn(os, "userInfo").mockReturnValue(account("root", 0));
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  home = dirs.make("service-account-admission-");
  root = path.join(home, "prefix", "lib", "node_modules", "openclaw");
  stateDir = path.join(home, "root-state");
  fs.mkdirSync(path.join(root, "dist"), { recursive: true });
  fs.writeFileSync(path.join(root, "dist", "index.js"), "");
  fs.writeFileSync(path.join(root, "dist", "build-info.json"), '{"version":"2026.11.10"}');
  fs.mkdirSync(stateDir);
  writeFixtureJsonSync(path.join(root, "package.json"), {
    name: "openclaw",
    version: "2026.11.10",
    engines: { node: ">=24.0.0" },
  });
  // Invalid on purpose: admission must decide on the service account before reading this state.
  fs.writeFileSync(path.join(stateDir, "openclaw.json"), "{ not json");
  contextPath = path.join(home, "context.json");
  context = {
    protocol: 1,
    installation: {
      root,
      canonicalRoot: fs.realpathSync(root),
      version: "2026.11.10",
      installKind: "package",
      packageManager: "npm",
    },
    target: { spec: "openclaw@latest", version: null, source: "registry", channel: "stable" },
    request: { yes: true, noRestart: false, acceptCapabilities: false, json: false },
    run: { id: "0126eb8a-9cc4-4919-9fbf-ec1b41aad6a2" },
    // Shipped drivers launch admission themselves and report their own PID.
    supervisor: { version: "2026.11.10", host: "fixture", pid: process.ppid },
  };
  writeContext();
  for (const key of Object.keys(process.env)) {
    if (isUpdateAdmissionAuthorityEnvKey(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  for (const [key, value] of Object.entries({
    HOME: home,
    OPENCLAW_HOME: undefined,
    OPENCLAW_PROFILE: undefined,
    OPENCLAW_CONFIG_PATH: undefined,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  })) {
    vi.stubEnv(key, value);
  }
  native.findScope.mockReset().mockResolvedValue(unit);
  native.readCommand.mockReset().mockRejectedValue(mismatch());
  native.readAsRoot.mockReset().mockResolvedValue({
    programArguments: ["/usr/bin/node", path.join(root, "dist", "index.js"), "gateway"],
    environment: { HOME: "/var/lib/openclaw", OPENCLAW_STATE_DIR: serviceState },
  });
});

afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("candidate admission for a system unit run by another account", () => {
  it("holds the unit's restart until the installed updater exits, without reading state", async () => {
    const before = snapshotUpdateFixtureFiles(home);
    const verdict = await admit();

    expect(process.exitCode).toBe(0);
    expect(verdict.verdict).toBe("admit");
    expect(verdict.facts.checks).toEqual([
      expect.objectContaining({ name: "managed-service-account", status: "warn" }),
    ]);
    const message = verdict.warnings[0]?.message ?? "";
    expect(message).toContain("then restarts it on the installed package");
    expect(message).toContain("This command does not verify that restart.");
    expect(message).toContain(
      "systemctl status openclaw-gateway.service; journalctl -u openclaw-gateway.service",
    );
    // The account runs only its runtime's version, then root schedules one waiter.
    expect(native.calls[1]).toEqual([
      "/usr/sbin/runuser",
      "-u",
      "openclaw",
      "--",
      "/usr/bin/node",
      "--version",
    ]);
    expect(commands()).toEqual([
      "/usr/bin/getent",
      "/usr/sbin/runuser",
      "systemctl",
      "systemd-run",
      "systemctl",
    ]);
    const run = scheduled()!;
    expect(run).toContain(
      "--unit=openclaw-update-hold-0126eb8a-9cc4-4919-9fbf-ec1b41aad6a2.service",
    );
    expect(run.slice(-6)).toEqual([
      "openclaw-gateway.service",
      String(process.ppid),
      "4242",
      "/run/systemd/system/openclaw-gateway.service.d/zz-openclaw-update-hold.conf",
      path.join(root, "dist", "build-info.json"),
      expect.stringMatching(/^[0-9a-f]{64}$/u),
    ]);
    expect(run).toContain("--setenv=OPENCLAW_UPDATE_HELD_UNIT=openclaw-gateway.service");
    // systemd expands these in transient command lines; the waiter source must not use them.
    expect(run.some((argument) => /[$%]/u.test(argument))).toBe(false);
    expect(snapshotUpdateFixtureFiles(home)).toEqual(before);
  });

  it("says --no-restart cannot keep the old Gateway serving and starts the unit after exit", async () => {
    writeContext({ request: { ...context.request, noRestart: true } });
    const verdict = await admit();

    expect(verdict.verdict).toBe("admit");
    expect(verdict.warnings[0]?.message).toContain(
      "then starts it: no installed updater can keep the old Gateway serving",
    );
  });

  it("identifies a custom unit skipped by discovery for its account", async () => {
    native.findScope.mockImplementation(async (_env, options) => {
      options?.onAccountMismatch?.(mismatch({ unitName: "company-gateway.service" }).mismatch);
      return null;
    });
    const verdict = await admit();

    expect(verdict.verdict).toBe("admit");
    expect(verdict.warnings[0]?.message).toContain("journalctl -u company-gateway.service");
    expect(scheduled()).toContain("company-gateway.service");
  });

  it("reuses the hold a repeated admission of the same run finds, and never stops it", async () => {
    native.existingHold = true;
    expect((await admit()).verdict).toBe("admit");
    native.restart = "always";
    stdout = "";
    expect((await admit()).verdict).toBe("refuse");

    expect(commands()).not.toContain("systemd-run");
    expect(native.calls.filter((call) => ["stop", "daemon-reload"].includes(call[1]!))).toEqual([]);
  });

  it.each([
    {
      name: "the update does not run as root",
      setup: () => {
        vi.spyOn(process, "geteuid").mockReturnValue(1000);
        vi.spyOn(os, "userInfo").mockReturnValue(account("admin", 1000));
      },
      reason: "needs root",
    },
    {
      name: "another process reports itself as the updater",
      setup: () => writeContext({ supervisor: { ...context.supervisor, pid: process.pid } }),
      reason: "process, run or paths could not be identified",
    },
    {
      name: "the unit or its EnvironmentFile= cannot be read",
      setup: () => native.readAsRoot.mockRejectedValue(new Error("Permission denied")),
      reason: "EnvironmentFile= could not be read",
    },
    {
      name: "User= does not resolve",
      setup: () => (native.getent = { code: 2, stdout: "" }),
      reason: "does not resolve to an account",
    },
    {
      name: "OPENCLAW_STATE_DIR selects the service's state",
      setup: () => vi.stubEnv("OPENCLAW_STATE_DIR", path.join(serviceState, "nested")),
      reason: "OPENCLAW_STATE_DIR selects the service's state",
    },
    {
      name: "OPENCLAW_CONFIG_PATH is inside the account's home",
      setup: () => vi.stubEnv("OPENCLAW_CONFIG_PATH", "/var/lib/openclaw/.openclaw-prod/x.json"),
      reason: "OPENCLAW_CONFIG_PATH selects the service's state",
    },
    {
      name: "no root-owned runuser exists",
      setup: () => (native.runuser = undefined),
      reason: "no root-owned runuser",
    },
    {
      name: "the runtime probe fails",
      setup: () => (native.probe = { code: 1, stdout: "" }),
      reason: "cannot run this package as openclaw",
    },
    {
      name: "the service runtime is too old for the candidate",
      setup: () => (native.probe = { code: 0, stdout: "v22.12.0\n" }),
      reason: "runtime v22.12.0 cannot run this package",
    },
  ])("refuses with the procedure and schedules nothing when $name", async ({ setup, reason }) => {
    setup();
    const before = snapshotUpdateFixtureFiles(home);
    const verdict = await admit();

    expect(process.exitCode).toBe(3);
    expect(verdict.verdict).toBe("refuse");
    expect(verdict.reasons[0]?.code).toBe("service-account-mismatch");
    expect(verdict.reasons[0]?.message).toContain(reason);
    expect(verdict.reasons[0]?.nextAction).toContain(
      "#linux-system-service-run-by-another-account",
    );
    expect(commands()).not.toContain("systemd-run");
    expect(snapshotUpdateFixtureFiles(home)).toEqual(before);
  });

  it.each([
    {
      name: "the waiter cannot be scheduled",
      setup: () => (native.schedule = { code: 1, stderr: "Failed to start transient service" }),
      reason: "could not be scheduled (Failed to start transient service)",
      cleanup: [],
    },
    {
      name: "another drop-in keeps Restart=always",
      setup: () => (native.restart = "always"),
      reason: "did not take effect (effective Restart=always)",
      cleanup: [["stop"], ["daemon-reload"]],
    },
    {
      // systemd restarts on a forced exit status even under Restart=no.
      name: "another drop-in keeps a forced restart status",
      setup: () => (native.forced = "SIGUSR2 42"),
      reason: "did not take effect (effective Restart=no, RestartForceExitStatus=SIGUSR2 42)",
      cleanup: [["stop"], ["daemon-reload"]],
    },
  ])("refuses and leaves no hold when $name", async ({ setup, reason, cleanup }) => {
    setup();
    const verdict = await admit();

    expect(verdict.verdict).toBe("refuse");
    expect(verdict.reasons[0]?.message).toContain(reason);
    const after = native.calls
      .filter((call) => call[0] === "systemctl" && !["show", "is-active"].includes(call[1]!))
      .map((call) => [call[1]]);
    expect(after).toEqual(cleanup);
  });

  it.each([
    {
      name: "the unit runs another installation",
      setup: () =>
        native.readCommand.mockRejectedValue(mismatch({ programArguments: otherInstall })),
    },
    {
      name: "the unit runs as this account",
      setup: () => native.readCommand.mockResolvedValue({ programArguments: [] }),
    },
    {
      name: "a skipped custom unit runs another installation",
      setup: () =>
        native.findScope.mockImplementation(async (_env, options) => {
          options?.onAccountMismatch?.(mismatch({ programArguments: otherInstall }).mismatch);
          return null;
        }),
    },
    {
      name: "the unit could not be inspected",
      setup: () => native.readCommand.mockRejectedValue(new Error("bus unavailable")),
    },
    {
      name: "a user unit is selected",
      setup: () => native.findScope.mockResolvedValue({ ...unit, scope: "user" }),
    },
    { name: "no unit is installed", setup: () => native.findScope.mockResolvedValue(null) },
    {
      name: "the host is not Linux",
      setup: () => Object.defineProperty(process, "platform", { ...platform, value: "darwin" }),
    },
  ])("leaves the decision to the other checks when $name", async ({ setup }) => {
    setup();
    const verdict = await admit();

    // The broken fixture config is now inspected and judged on its own terms.
    const checks = verdict.facts.checks.map((check) => check.name);
    expect(checks).toContain("config");
    expect(checks).not.toContain("managed-service-account");
    expect(commands()).not.toContain("systemd-run");
  });
});

describe("Doctor and post-core children of a held run", () => {
  it("stops the held unit before the installed updater verifies the new package", async () => {
    native.existingHold = true;
    expect(await stopHeldServiceUnit(context.run.id)).toBe("stopped");
    expect(native.calls.at(-1)).toEqual(["systemctl", "stop", "openclaw-gateway.service"]);

    native.calls = [];
    native.stopCode = 1;
    expect(await stopHeldServiceUnit(context.run.id)).toBe("stop-failed");

    native.calls = [];
    native.existingHold = false;
    expect(await stopHeldServiceUnit(context.run.id)).toBe("not-held");
    expect(native.calls.map((call) => call[1])).toEqual(["is-active"]);
  });

  it("reports skipped plugin convergence without opening root's state", async () => {
    const resultPath = path.join(home, "post-core", "result.json");
    vi.stubEnv("OPENCLAW_UPDATE_POST_CORE", "1");
    vi.stubEnv("OPENCLAW_UPDATE_RUN_ID", context.run.id);
    vi.stubEnv("OPENCLAW_UPDATE_POST_CORE_RESULT_PATH", resultPath);
    native.existingHold = true;
    const before = snapshotUpdateFixtureFiles(stateDir);
    await updateCommand({ yes: true });

    expect(JSON.parse(fs.readFileSync(resultPath, "utf8"))).toMatchObject({
      status: "skipped",
      changed: false,
    });
    expect(native.calls).toEqual([
      ["systemctl", "is-active", "--quiet", `openclaw-update-hold-${context.run.id}.service`],
    ]);
    expect(snapshotUpdateFixtureFiles(stateDir)).toEqual(before);
  });
});

// The waiter runs as root in its transient unit; run it as scheduled against a stand-in
// systemctl and a live process standing in for the installed updater.
describe.runIf(hasProcfs)("restart hold waiter", () => {
  async function runWaiter(params: { swap: boolean; active: boolean; start?: string }) {
    await admit();
    const run = scheduled()!;
    const script = run[run.indexOf("-e") + 1]!;
    const dir = dirs.make("restart-hold-waiter-");
    const bin = path.join(dir, "bin");
    const log = path.join(dir, "systemctl.log");
    const dropIn = path.join(dir, "run", "openclaw-gateway.service.d", "hold.conf");
    const buildInfo = path.join(dir, "build-info.json");
    fs.mkdirSync(bin);
    fs.writeFileSync(
      path.join(bin, "systemctl"),
      `#!/bin/sh\necho "$*" >> ${log}\n[ "$1" = is-active ] && exit ${params.active ? 0 : 3}\nexit 0\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(buildInfo, '{"version":"2026.11.10"}');
    const build = run.at(-1)!;
    const updater = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    const start =
      params.start ??
      fs.readFileSync(`/proc/${updater.pid}/stat`, "utf8").split(") ").pop()!.split(" ")[19]!;
    const waiter = spawn(
      process.execPath,
      [
        "-e",
        script,
        "openclaw-gateway.service",
        String(updater.pid),
        start,
        dropIn,
        buildInfo,
        build,
      ],
      { env: { PATH: `${bin}:/usr/bin:/bin` } },
    );
    const exited = new Promise<number | null>((resolve) => {
      waiter.on("exit", resolve);
    });
    let heldWhileRunning = "";
    if (params.start === undefined) {
      await vi.waitFor(() => expect(fs.existsSync(log)).toBe(true));
      heldWhileRunning = fs.readFileSync(dropIn, "utf8");
    }
    if (params.swap) {
      // The installed updater replaces the package while it still runs.
      fs.writeFileSync(buildInfo, '{"version":"2026.12.2"}');
      await vi.waitFor(() => expect(fs.readFileSync(log, "utf8")).toContain("stop "));
    }
    updater.kill("SIGKILL");
    const code = await exited;
    return {
      code,
      heldWhileRunning,
      dropInLeft: fs.existsSync(dropIn),
      systemctl: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [],
    };
  }

  it.each([
    { name: "the package was replaced", swap: true, active: true },
    { name: "the unit is down", swap: false, active: false },
  ])("holds while the updater lives, then releases and restarts when $name", async (params) => {
    const result = await runWaiter(params);

    expect(result.heldWhileRunning).toBe("[Service]\nRestart=no\nRestartForceExitStatus=\n");
    expect(result.dropInLeft).toBe(false);
    expect(result.systemctl).toEqual([
      "daemon-reload",
      // The old Gateway stops as soon as its package is replaced, not when the updater exits.
      ...(params.swap ? ["stop openclaw-gateway.service"] : []),
      "daemon-reload",
      "is-active --quiet openclaw-gateway.service",
      "restart openclaw-gateway.service",
      "is-active openclaw-gateway.service",
    ]);
  });

  it("releases without a restart when the updater left the package and serving unit as they were", async () => {
    const result = await runWaiter({ swap: false, active: true });

    expect(result.dropInLeft).toBe(false);
    expect(result.systemctl).toEqual([
      "daemon-reload",
      "daemon-reload",
      "is-active --quiet openclaw-gateway.service",
    ]);
  });

  it("holds nothing for a recycled updater PID", async () => {
    const result = await runWaiter({ swap: false, active: true, start: "1" });

    expect(result.code).toBe(1);
    expect(result.dropInLeft).toBe(false);
    expect(result.systemctl).toEqual([]);
  });
});
