import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { captureCliUncaughtExceptionListener } from "../cli/failure-output.test-support.js";
import * as oneShotExit from "../cli/one-shot-exit.js";
import { registerUpdateCli } from "../cli/update-cli.js";
import * as immutableUpdate from "../cli/update-cli/update-command-immutable.js";
import { updateCommand } from "../cli/update-cli/update-command.js";
import { SystemdServiceAccountRefusalError } from "../daemon/service-inspection-error.js";
import * as installSource from "../infra/install-source-utils.js";
import type { PackagePostInstallVerifier } from "../infra/package-update-verification-step.js";
import type * as registryTarget from "../infra/update-check-package-target.js";
import type { ResolvedGlobalInstallTarget } from "../infra/update-global.js";
import { enableConsoleCapture } from "../logging/console.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import {
  captureConsoleSnapshot,
  restoreConsoleSnapshot,
} from "../logging/test-helpers/console-snapshot.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { VERSION } from "../version.js";
import type * as targetModule from "./target.js";

const native = vi.hoisted(() => ({
  scope: vi.fn(),
  command: vi.fn(),
  probe: vi.fn(),
  restart: vi.fn(),
  active: vi.fn(),
  unit: vi.fn(),
  gatewayStarted: true,
  started: vi.fn(),
  install: vi.fn(),
  lookup: vi.fn(),
  target: vi.fn<typeof targetModule.resolveTarget>(),
  metadata: vi.fn(),
  npmOwner: undefined as ResolvedGlobalInstallTarget["npmOwner"],
  root: "",
  engine: ">=24.0.0",
}));
vi.mock("../infra/postgres-sync/pool.js", async (original) => ({
  ...(await original<typeof import("../infra/postgres-sync/pool.js")>()),
  preparePostgresPoolForUpdate: async () => {
    throw new Error("root reached state setup");
  },
}));
vi.mock("../infra/openclaw-root.js", async (original) => ({
  ...(await original<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => native.root,
}));
vi.mock("../daemon/systemd-scope.js", async (original) => ({
  ...(await original<typeof import("../daemon/systemd-scope.js")>()),
  findInstalledSystemdGatewayScope: native.scope,
}));
vi.mock("../daemon/systemd-service-files.js", async (original) => ({
  ...(await original<typeof import("../daemon/systemd-service-files.js")>()),
  readSystemdServiceExecStart: native.command,
}));
vi.mock("../daemon/systemd-service-account-command.js", async (original) => ({
  ...(await original<typeof import("../daemon/systemd-service-account-command.js")>()),
  findRootOwnedRunuser: async () => "/usr/sbin/runuser",
}));
vi.mock("../daemon/exec-file.js", async (original) => {
  const actual = await original<typeof import("../daemon/exec-file.js")>();
  return {
    ...actual,
    execFileUtf8: (...args: Parameters<typeof actual.execFileUtf8>) =>
      args[0] === "/usr/bin/getent" ? native.lookup(...args) : actual.execFileUtf8(...args),
  };
});
vi.mock("../process/exec.js", async (original) => {
  const actual = await original<typeof import("../process/exec.js")>();
  return {
    ...actual,
    runCommandWithTimeout: (...args: Parameters<typeof actual.runCommandWithTimeout>) =>
      args[0][0] === "/usr/sbin/runuser"
        ? native.probe(...args)
        : actual.runCommandWithTimeout(...args),
  };
});
vi.mock("../daemon/systemd-exec.js", async (original) => ({
  ...(await original<typeof import("../daemon/systemd-exec.js")>()),
  execSystemctl: async (args: string[], env: NodeJS.ProcessEnv) =>
    args.includes("restart")
      ? native.restart()
      : args.includes("--property=ActiveState,MainPID,NRestarts")
        ? native.unit()
        : args.includes("show")
          ? native.started(args, env)
          : native.active(),
}));
vi.mock("../infra/package-update-steps.js", async (original) => ({
  ...(await original<typeof import("../infra/package-update-steps.js")>()),
  runGlobalPackageUpdateSteps: native.install,
}));
vi.mock("../infra/update-global.js", async (original) => ({
  ...(await original<typeof import("../infra/update-global.js")>()),
  detectGlobalInstallManagerForRoot: async () => "npm",
  resolveGlobalInstallTarget: async () => ({
    manager: "npm",
    command: "npm",
    npmOwner: native.npmOwner,
    packageRoot: native.root,
  }),
}));
vi.mock("../infra/update-check-package-target.js", async (original) => ({
  ...(await original<typeof registryTarget>()),
  fetchNpmPackageTargetStatus: native.metadata,
}));
vi.mock("./target.js", async (original) => ({
  ...(await original<typeof targetModule>()),
  resolveTarget: native.target,
}));

let home: TempHomeEnv;
let callerState: string;
let serviceState: string;
let gateway: http.Server;
let gatewayPort: number;
const serviceNode = "/usr/bin/node";
const unit = {
  scope: "system",
  unitName: "openclaw-gateway.service",
  unitPath: "/etc/systemd/system/openclaw-gateway.service",
};

function serviceAccountMismatch(account = "openclaw") {
  return new SystemdServiceAccountRefusalError({
    ...unit,
    serviceUser: account,
    programArguments: [serviceNode, path.join(native.root, "dist", "index.js"), "gateway"],
    workingDirectory: "/",
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  home = await createTempHomeEnv("root-package-only-");
  callerState = path.join(home.home, ".openclaw");
  await fs.rmdir(callerState);
  serviceState = path.join(home.home, "service-state");
  native.root = path.join(home.home, "prefix", "lib", "node_modules", "openclaw");
  await fs.mkdir(path.join(native.root, "dist"), { recursive: true });
  await fs.writeFile(path.join(native.root, "dist", "index.js"), "");
  await fs.writeFile(
    path.join(native.root, "package.json"),
    '{"name":"openclaw","version":"2026.11.28"}',
  );
  await fs.mkdir(serviceState);
  await fs.writeFile(
    path.join(serviceState, "openclaw.json"),
    "not valid JSON; root must not read it",
  );
  vi.spyOn(process, "geteuid").mockReturnValue(0);
  mockProcessPlatform("linux");
  vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => {});
  native.lookup.mockResolvedValue({
    code: 0,
    termination: "exit",
    stdout: "openclaw:x:1001:1001::/var/lib/openclaw:/bin/sh\n",
    stderr: "",
  });
  native.scope.mockResolvedValue(unit);
  native.command.mockRejectedValue(serviceAccountMismatch());
  native.engine = ">=24.0.0";
  native.npmOwner = { version: "11.21.3", lifecyclePolicy: "allow-scripts-advisory" };
  native.target.mockImplementation(async () => ({
    kind: "package",
    spec: "openclaw@2026.11.29",
    version: "2026.11.29",
    engines: { node: native.engine },
  }));
  native.metadata.mockResolvedValue({ version: "2026.11.29", nodeEngine: ">=24.0.0" });
  native.probe.mockResolvedValue({ code: 0, stdout: "v24.22.1\n", stderr: "" });
  native.install.mockImplementation(
    async ({ postVerifyStep }: { postVerifyStep?: PackagePostInstallVerifier }) => {
      const manifest = path.join(native.root, "package.json");
      const previous = await fs.readFile(manifest, "utf8");
      await fs.writeFile(manifest, '{"name":"openclaw","version":"2026.11.29"}');
      const started = await postVerifyStep?.(native.root, []);
      if (started?.exitCode) {
        await fs.writeFile(manifest, previous);
        return {
          steps: [started],
          failedStep: started,
          afterVersion: "2026.11.28",
          recovery: {
            serviceRestartSafe: false,
            reason: "runtime-verification-failed",
            packageRollbackVerified: true,
          },
        };
      }
      return {
        steps: started ? [started] : [],
        failedStep: null,
        afterVersion: "2026.11.29",
        recovery: { serviceRestartSafe: true },
      };
    },
  );
  native.restart.mockResolvedValue({ code: 0, stdout: "", stderr: "" });
  native.active.mockResolvedValue({ code: 0, stdout: "active", stderr: "" });
  native.unit.mockResolvedValue({
    code: 0,
    stdout: "ActiveState=active\nMainPID=4242\nNRestarts=0\n",
    stderr: "",
  });
  native.gatewayStarted = true;
  gateway = http.createServer((req, res) =>
    res.end(
      JSON.stringify({
        ok: true,
        status: req.url === "/startupz" && native.gatewayStarted ? "started" : "starting",
      }),
    ),
  );
  await new Promise<void>((resolve) => {
    gateway.listen(0, "127.0.0.1", resolve);
  });
  gatewayPort = (gateway.address() as AddressInfo).port;
  const { readFile, readdir, readlink } = fs;
  vi.spyOn(fs, "readFile").mockImplementation(((file: string, ...rest: unknown[]) =>
    file === "/proc/net/tcp"
      ? Promise.resolve(
          `sl local rem st\n0: 0100007F:${gatewayPort.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 0:0 0:0 0 1001 0 777\n`,
        )
      : file === "/proc/net/tcp6" || file === "/proc/4242/task/4242/children"
        ? Promise.resolve("")
        : // @ts-expect-error forwarding the original overloads
          readFile(file, ...rest)) as typeof fs.readFile);
  vi.spyOn(fs, "readdir").mockImplementation(((dir: string) =>
    dir === "/proc/4242/fd" ? Promise.resolve(["30"]) : readdir(dir)) as typeof fs.readdir);
  vi.spyOn(fs, "readlink").mockImplementation(((file: string, ...rest: unknown[]) =>
    file === "/proc/4242/fd/30"
      ? Promise.resolve("socket:[777]")
      : // @ts-expect-error forwarding the original overloads
        readlink(file, ...rest)) as typeof fs.readlink);
  native.started.mockReset().mockResolvedValue({
    code: 0,
    stdout: new Date(Date.now() + 10_000).toISOString(),
    stderr: "",
  });
  process.exitCode = undefined;
});
afterEach(async () => {
  await new Promise((resolve) => {
    gateway.close(resolve);
  });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  await home.restore();
});

it("previews the system unit's package replacement without opening either account's state", async () => {
  native.target.mockRejectedValue(new Error("registry offline"));
  const program = new Command();
  registerUpdateCli(program);
  await program.parseAsync(["update", "--dry-run", "--json", "--tag", "2026.11.29"], {
    from: "user",
  });
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      dryRun: true,
      targetVersion: "2026.11.29",
      actions: [
        expect.stringMatching(/replace.*global.*openclaw@2026\.11\.29/i),
        expect.stringContaining("Restart openclaw-gateway.service"),
      ],
    }),
  );
  expect(native.probe).not.toHaveBeenCalled();
  expect(native.metadata).not.toHaveBeenCalled();
  expect(native.install).not.toHaveBeenCalled();
  expect(native.restart).not.toHaveBeenCalled();
  expect(await fs.stat(callerState).catch(() => null)).toBeNull();
  expect(await fs.readdir(serviceState)).toEqual(["openclaw.json"]);
});

it.each([{ tag: "beta" }, { channel: "beta" }])(
  "keeps the selected system service target %j when the registry is offline",
  async (selector) => {
    native.target.mockRejectedValue(new Error("registry offline"));
    native.metadata.mockResolvedValue({ version: null, error: "registry offline" });
    await updateCommand({ dryRun: true, json: true, ...selector });
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        dryRun: true,
        tag: "openclaw@beta",
        targetVersion: null,
        targetVersionReason: "The package target version could not be resolved.",
        downgradeRisk: null,
      }),
    );
    expect(native.install).not.toHaveBeenCalled();
    await expect(updateCommand({ yes: true, ...selector })).rejects.toThrow("registry offline");
    expect(native.install).not.toHaveBeenCalled();
  },
);

it("previews the same beta channel as apply when the override is openclaw@latest", async () => {
  vi.stubEnv("OPENCLAW_UPDATE_PACKAGE_SPEC", "openclaw@latest");
  native.metadata.mockImplementation(async ({ target }: { target: string }) => ({
    version: target === "beta" ? "2026.12.12-beta.3" : "2026.12.11",
    nodeEngine: native.engine,
  }));
  const actual = await vi.importActual<typeof targetModule>("./target.js");
  const applied = await actual.resolveTarget({ kind: "package", channel: "beta" });
  expect(applied).toMatchObject({ spec: "openclaw@2026.12.12-beta.3" });
  await updateCommand({ dryRun: true, json: true, channel: "beta" });
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({ tag: "openclaw@2026.12.12-beta.3", targetVersion: applied.version }),
  );
  expect(native.install).not.toHaveBeenCalled();
});

it("rejects a system service invoking the global CLI link even when it belongs to the package", async () => {
  const link = path.join(home.home, "prefix", "bin", "openclaw");
  const entry = path.join(native.root, "openclaw.mjs");
  await fs.mkdir(path.dirname(link), { recursive: true });
  await fs.writeFile(entry, "");
  await fs.symlink(entry, link);
  const mismatch = serviceAccountMismatch();
  mismatch.mismatch.programArguments = [link, "gateway", "run"];
  native.command.mockRejectedValue(mismatch);
  for (const dryRun of [true, false]) {
    await expect(updateCommand({ dryRun, yes: true, tag: "2026.11.29" })).rejects.toThrow(
      "not an absolute Node/Bun runtime",
    );
  }
  expect(native.probe).not.toHaveBeenCalled();
  expect(native.install).not.toHaveBeenCalled();
  expect(native.restart).not.toHaveBeenCalled();
  expect(defaultRuntime.log).not.toHaveBeenCalledWith(expect.stringContaining("Replace only"));
});

it("refuses the main shorthand before a system service preview can query npm", async () => {
  const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
  await expect(updateCommand({ dryRun: true, json: true, tag: "openclaw@MAIN" })).rejects.toEqual(
    new ExitError(1),
  );
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({ status: "error", reason: "unsupported-package-target" }),
  );
  expect(error).toHaveBeenCalledWith(expect.stringContaining("published package version or tag"));
  expect(error).toHaveBeenCalledWith(expect.stringContaining("openclaw update --tag latest"));
  expect(error).not.toHaveBeenCalledWith(expect.stringContaining("--channel dev"));
  expect(native.target).not.toHaveBeenCalled();
  expect(native.metadata).not.toHaveBeenCalled();
  expect(native.install).not.toHaveBeenCalled();
  expect(await fs.stat(callerState).catch(() => null)).toBeNull();
});

it.each([null, "unparseable"])(
  "refuses a system package preview when the owning npm version is %s",
  async (version) => {
    native.npmOwner = { version, lifecyclePolicy: null };
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    await expect(updateCommand({ dryRun: true, json: true, tag: "beta" })).rejects.toEqual(
      new ExitError(1),
    );
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({ status: "error", reason: "npm-lifecycle-policy-preflight" }),
    );
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Unable to determine the owning npm version"),
    );
    expect(native.metadata).not.toHaveBeenCalled();
    expect(native.install).not.toHaveBeenCalled();
    expect(native.restart).not.toHaveBeenCalled();
    expect(await fs.stat(callerState).catch(() => null)).toBeNull();
  },
);

it("shows the installed version and downgrade confirmation in a system service preview", async () => {
  const program = new Command();
  registerUpdateCli(program);
  await program.parseAsync(["update", "--dry-run", "--tag", "2026.11.29"], { from: "user" });

  const output = vi.mocked(defaultRuntime.log).mock.calls.flat().join("\n");
  expect(output).toContain("Current version:");
  expect(output).toContain(VERSION);
  expect(output).toContain("Target version:");
  expect(output).toContain("2026.11.29");
  expect(output).toContain("Downgrade confirmation would be required in a real run.");
  expect(native.install).not.toHaveBeenCalled();
  expect(native.restart).not.toHaveBeenCalled();
});

it("previews a system service artifact without packing it or promising a restart", async () => {
  await updateCommand({ dryRun: true, tag: "file:/opt/candidate.tgz", restart: false });
  expect(defaultRuntime.log).toHaveBeenCalledWith(
    expect.stringContaining("file:/opt/candidate.tgz"),
  );
  expect(defaultRuntime.log).toHaveBeenCalledWith(expect.stringContaining("Skip restart"));
  expect(native.target).not.toHaveBeenCalled();
  expect(native.install).not.toHaveBeenCalled();
});

it.each([
  [false, "openclaw"],
  [true, "openclaw"],
  [false, "1001"],
] as const)(
  "sudo updates a User= unit without state writes (explicit service state=%s, account=%s)",
  async (explicitState, account) => {
    native.command.mockRejectedValue(serviceAccountMismatch(account));
    if (explicitState) {
      vi.stubEnv("OPENCLAW_STATE_DIR", serviceState);
    }
    await updateCommand({ yes: true, json: true });
    expect(
      JSON.parse(await fs.readFile(path.join(native.root, "package.json"), "utf8")).version,
    ).toBe("2026.11.29");
    expect(native.restart).toHaveBeenCalledOnce();
    expect(native.probe).toHaveBeenCalledWith(
      ["/usr/sbin/runuser", "-u", "openclaw", "--", serviceNode, "--version"],
      expect.objectContaining({
        baseEnv: {},
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
        cwd: "/",
      }),
    );
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          `openclaw-gateway.service serves a started Gateway on port ${gatewayPort}.`,
        ),
      }),
    );
    expect(process.exitCode).toBe(0);
    expect(await fs.readdir(serviceState)).toEqual(["openclaw.json"]);
    expect(await fs.readFile(path.join(serviceState, "openclaw.json"), "utf8")).toBe(
      "not valid JSON; root must not read it",
    );
    expect(await fs.stat(callerState).catch(() => null)).toBeNull();
  },
);

it.each([
  { name: "active after package publication", active: true, offsetMs: 10_000, restart: false },
  { name: "inactive", active: false, offsetMs: 10_000, restart: true },
  { name: "active before package publication", active: true, offsetMs: -10_000, restart: true },
  { name: "unreadable start time", active: true, offsetMs: null, restart: true },
])("recovers an already-current package with a unit that is $name", async (row) => {
  native.install.mockResolvedValueOnce({
    reason: "already-current",
    steps: [],
    failedStep: null,
    afterVersion: "2026.11.28",
    recovery: { serviceRestartSafe: true },
  });
  native.active.mockResolvedValueOnce({
    code: row.active ? 0 : 3,
    stdout: row.active ? "active" : "inactive",
    stderr: "",
  });
  const installedAt = (await fs.lstat(native.root)).ctimeMs;
  native.started.mockImplementationOnce((args: string[], env: NodeJS.ProcessEnv) => {
    const utc = args.includes("--timestamp=us+utc") && env.LC_ALL === "C";
    const start = new Date(installedAt + (row.offsetMs ?? 0) + (utc ? 0 : 19_800_000));
    const timestamp = `${start.toUTCString().slice(0, 3)} ${start
      .toISOString()
      .replace("T", " ")
      .replace("Z", utc ? "000 UTC" : "000 IST")}`;
    return { code: 0, stdout: row.offsetMs === null ? "n/a" : timestamp, stderr: "" };
  });

  await updateCommand({ yes: true, json: true });

  expect(native.restart).toHaveBeenCalledTimes(row.restart ? 1 : 0);
  expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining(
        row.restart ? `serves a started Gateway on port ${gatewayPort}.` : "Unit not restarted",
      ),
    }),
  );
  expect(await fs.stat(callerState).catch(() => null)).toBeNull();
});

it("refuses a root update before state work for an unrecognized other-account launcher", async () => {
  const mismatch = serviceAccountMismatch();
  mismatch.mismatch.programArguments = ["/bin/bash", "/opt/gateway/start.sh"];
  native.command.mockRejectedValue(mismatch);
  const before = await fs.readFile(path.join(native.root, "package.json"), "utf8");
  const snapshot = captureConsoleSnapshot();
  const previousLogging = { ...loggingState };
  const stderr: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const finalization = vi
    .spyOn(oneShotExit, "runCliWithExitFinalization")
    .mockResolvedValue(undefined);
  vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "1");
  vi.stubEnv("OPENCLAW_RELEASE_LAUNCHER_FORWARDED", "1");
  const argv = process.argv;
  process.argv = [
    process.execPath,
    fileURLToPath(new URL("../index.ts", import.meta.url)),
    "update",
    "--json",
  ];
  setLoggerOverride({ level: "info" });
  loggingState.consolePatched = false;
  enableConsoleCapture();
  try {
    const refusal = await updateCommand({ yes: true, tag: "2026.12.1-beta.2" }).catch(
      (error: unknown) => error,
    );
    expect(refusal).toHaveProperty(
      "message",
      expect.stringContaining(
        `sudo systemctl stop ${mismatch.mismatch.unitName} && sudo npm i -g --allow-scripts=openclaw --prefix ${path.join(home.home, "prefix")} openclaw@2026.12.1-beta.2 --no-fund --no-audit --loglevel=error --min-release-age=0 && (sudo systemctl reset-failed ${mismatch.mismatch.unitName} || true) && sudo systemctl start ${mismatch.mismatch.unitName}`,
      ),
    );
    await captureCliUncaughtExceptionListener(() => import("../index.js"));
    expect(finalization).toHaveBeenCalledOnce();
    await finalization.mock.calls[0]![0].onError(refusal);
    await flushLogger();
    expect(await fs.stat(callerState).catch(() => null)).toBeNull();
    assert(refusal instanceof Error);
    const message = refusal.message;
    expect(stderr.join("")).toBe(`${message}\n`);
    expect(process.exitCode).toBe(1);
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith({
      ok: false,
      error: { type: "cli_error", message },
    });
    process.argv = process.argv.filter((arg) => arg !== "--json");
    const program = new Command();
    registerUpdateCli(program);
    await expect(
      program.parseAsync(["node", "openclaw", "update", "--yes", "--tag", "2026.12.1-beta.2"]),
    ).rejects.toMatchObject({ name: "ExpectedCliError", message });
    await flushLogger();
    expect(stderr.join("")).toBe(`${message}\n${message}\n`);
    expect(await fs.stat(callerState).catch(() => null)).toBeNull();
  } finally {
    await flushLogger();
    restoreConsoleSnapshot(snapshot);
    Object.assign(loggingState, previousLogging);
    process.argv = argv;
  }
  expect(native.target).not.toHaveBeenCalled();
  expect(native.probe).not.toHaveBeenCalled();
  expect(native.install).not.toHaveBeenCalled();
  expect(native.restart).not.toHaveBeenCalled();
  expect(await fs.readFile(path.join(native.root, "package.json"), "utf8")).toBe(before);
  expect(await fs.readFile(path.join(serviceState, "openclaw.json"), "utf8")).toBe(
    "not valid JSON; root must not read it",
  );
  expect(await fs.stat(callerState).catch(() => null)).toBeNull();
});

it.each(["inactive", "restart-failed"])(
  "does not report a %s boot as a successful update",
  async (failure) => {
    if (failure === "inactive") {
      native.unit.mockResolvedValue({ code: 0, stdout: "ActiveState=failed\n", stderr: "" });
    } else {
      native.restart.mockRejectedValue(new Error("systemctl restart failed"));
    }
    await expect(updateCommand({ yes: true })).rejects.toThrow(
      "journalctl -u openclaw-gateway.service",
    );
  },
);

it("honors --no-restart without claiming the package is serving", async () => {
  await updateCommand({ yes: true, restart: false });
  expect(native.install).toHaveBeenCalledOnce();
  expect(native.restart).not.toHaveBeenCalled();
  expect(defaultRuntime.log).toHaveBeenCalledWith(
    expect.stringContaining("Restart with: systemctl restart openclaw-gateway.service"),
  );
});

it("keeps the installed package when the service runtime cannot run the target", async () => {
  native.engine = ">=26.0.0";
  await expect(updateCommand({ yes: true })).rejects.toThrow("Select a compatible runtime");
  expect(native.install).not.toHaveBeenCalled();
  expect(native.restart).not.toHaveBeenCalled();
  expect(
    JSON.parse(await fs.readFile(path.join(native.root, "package.json"), "utf8")).version,
  ).toBe("2026.11.28");
});

it("does not inspect activity until the blocking systemctl restart completes", async () => {
  const started = createDeferredCore();
  const completed = createDeferredCore();
  native.restart.mockImplementation(async () => {
    started.resolve();
    await completed.promise;
    return { code: 0, stdout: "", stderr: "" };
  });
  const updating = updateCommand({ yes: true });
  await started.promise;
  expect(native.unit).not.toHaveBeenCalled();
  completed.resolve();
  await updating;
  expect(native.unit).toHaveBeenCalled();
});

it("restores the previous package when the new build does not stay up", async () => {
  native.unit
    .mockResolvedValueOnce({
      code: 0,
      stdout: "ActiveState=active\nMainPID=5000\nNRestarts=0\n",
      stderr: "",
    })
    .mockResolvedValueOnce({
      code: 0,
      stdout: "ActiveState=activating\nMainPID=0\nNRestarts=1\n",
      stderr: "",
    });
  native.gatewayStarted = false;
  native.restart.mockImplementation(async () => {
    native.gatewayStarted = native.restart.mock.calls.length > 1;
    return { code: 0, stdout: "", stderr: "" };
  });
  const updating = updateCommand({ yes: true });
  await expect(updating).rejects.toThrow("openclaw 2026.11.29 did not start");
  await expect(updating).rejects.toThrow(
    `openclaw-gateway.service serves a started Gateway on port ${gatewayPort} again.`,
  );
  expect(
    JSON.parse(await fs.readFile(path.join(native.root, "package.json"), "utf8")).version,
  ).toBe("2026.11.28");
  expect(native.restart).toHaveBeenCalledTimes(2);
});

it.each(["exit", "spawn"])(
  "refuses before replacement with the exact %s probe failure",
  async (failure) => {
    if (failure === "exit") {
      native.probe.mockResolvedValue({
        code: 126,
        stdout: "",
        stderr: "recorded runtime permission denied",
      });
    } else {
      native.probe.mockRejectedValue(new Error("recorded runtime permission denied"));
    }
    const updating = updateCommand({ yes: true });
    await expect(updating).rejects.toThrow("recorded runtime permission denied");
    await expect(updating).rejects.toThrow("Select a compatible runtime");
    expect(native.install).not.toHaveBeenCalled();
    expect(native.restart).not.toHaveBeenCalled();
  },
);

it("refuses before probing when a numeric UID has no matching NSS login", async () => {
  native.command.mockRejectedValue(serviceAccountMismatch("1001"));
  native.lookup.mockResolvedValue({
    code: 0,
    termination: "exit",
    stdout: "other:x:2001:2001::/var/lib/other:/bin/sh\n",
    stderr: "",
  });
  const updating = updateCommand({ yes: true });
  await expect(updating).rejects.toThrow("Cannot resolve service UID 1001 to a login name");
  await expect(updating).rejects.toThrow("Select a compatible runtime");
  expect(native.probe).not.toHaveBeenCalled();
  expect(native.install).not.toHaveBeenCalled();
});

it.each([">=26.0.0", null])(
  "refuses extended-stable before replacement when registry engines are %s",
  async (nodeEngine) => {
    native.target.mockResolvedValue({
      kind: "package",
      spec: "openclaw@2026.11.29",
      version: "2026.11.29",
    });
    native.metadata.mockResolvedValue({ version: "2026.11.29", nodeEngine });
    await expect(updateCommand({ yes: true, channel: "extended-stable" })).rejects.toThrow(
      nodeEngine ? "Select a compatible runtime" : "Node requirements",
    );
    expect(native.install).not.toHaveBeenCalled();
  },
);

it("routes adopted immutable --sha updates before system-package updates", async () => {
  vi.spyOn(immutableUpdate, "tryRunImmutableUpdateCommand").mockResolvedValue(true);
  await updateCommand({ yes: true, sha: "a".repeat(40) });
  expect(native.install).not.toHaveBeenCalled();
  expect(native.scope).not.toHaveBeenCalled();
});

it("accepts a package-qualified --tag without treating it as an artifact", async () => {
  const actual = await vi.importActual<typeof targetModule>("./target.js");
  native.target.mockImplementation(actual.resolveTarget);
  vi.spyOn(installSource, "packNpmSpecToArchive").mockRejectedValue(
    new Error("A registry tag must not be packed as an artifact"),
  );
  await updateCommand({ yes: true, tag: "openclaw@latest" });
  expect(native.install).toHaveBeenCalledWith(
    expect.objectContaining({ installSpec: "openclaw@2026.11.29" }),
  );
});

it("does not replace the package after the shared update deadline expires", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  native.probe.mockImplementationOnce(async () => {
    now += 1_100;
    return { code: 0, stdout: "v24.22.1\n", stderr: "" };
  });
  await expect(updateCommand({ yes: true, timeout: "1" })).rejects.toThrow("timed out");
  expect(native.install).not.toHaveBeenCalled();
});
