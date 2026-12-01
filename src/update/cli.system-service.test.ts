import assert from "node:assert/strict";
import fs from "node:fs/promises";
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
import { withSystemdRuntimeFilesystem } from "../daemon/systemd-runtime-filesystem.js";
import { readSystemdServiceRuntimeEnvironment } from "../daemon/systemd-service-account-command.js";
import * as installSource from "../infra/install-source-utils.js";
import type * as registryTarget from "../infra/update-check-package-target.js";
import { enableConsoleCapture } from "../logging/console.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { loggingState } from "../logging/state.js";
import {
  captureConsoleSnapshot,
  restoreConsoleSnapshot,
} from "../logging/test-helpers/console-snapshot.js";
import { defaultRuntime } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import type * as targetModule from "./target.js";

const native = vi.hoisted(() => ({
  scope: vi.fn(),
  command: vi.fn(),
  probe: vi.fn(),
  property: vi.fn(),
  restart: vi.fn(),
  active: vi.fn(),
  install: vi.fn(),
  lookup: vi.fn(),
  target: vi.fn<typeof targetModule.resolveTarget>(),
  metadata: vi.fn(),
  root: "",
  engine: ">=24.0.0",
}));
// Native service inspection and package replacement have independent owner tests.
// Exercise the real CLI branch; the forbidden state boundary throws on the base.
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
    runCommandBuffered: (...args: Parameters<typeof actual.runCommandBuffered>) =>
      args[0][0] === "/usr/bin/busctl"
        ? native.property(...args)
        : actual.runCommandBuffered(...args),
    runCommandWithTimeout: (...args: Parameters<typeof actual.runCommandWithTimeout>) =>
      args[0][0] === "/usr/sbin/runuser"
        ? native.probe(...args)
        : actual.runCommandWithTimeout(...args),
  };
});
vi.mock("../daemon/systemd-exec.js", async (original) => ({
  ...(await original<typeof import("../daemon/systemd-exec.js")>()),
  execSystemctl: async (args: string[]) =>
    args.includes("restart") ? native.restart() : native.active(),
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
const serviceNode = "/usr/bin/node";
const unit = {
  scope: "system",
  unitName: "openclaw-gateway.service",
  unitPath: "/etc/systemd/system/openclaw-gateway.service",
};

function runtimeReport(version = "24.22.3", sqliteVersion = "3.54.1") {
  return JSON.stringify({
    nodeVersion: version,
    bunVersion: null,
    sqliteVersion,
    sqliteProbe: { available: true, version: sqliteVersion, text: true, blob: true, json: true },
  });
}

function serviceAccountMismatch(account = "openclaw") {
  return new SystemdServiceAccountRefusalError({
    ...unit,
    serviceUser: account,
    programArguments: [
      serviceNode,
      "--max-old-space-size=256",
      path.join(native.root, "dist", "index.js"),
      "gateway",
    ],
    workingDirectory: "/srv/openclaw",
    withRuntimeFilesystem: (_options, probe) => probe(),
    readEnvironment: async () => ({
      NODE_OPTIONS: "--require=./loader.cjs",
      LD_LIBRARY_PATH: "/srv/lib",
      SERVICE_TOKEN: "not-for-probe",
    }),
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
  native.target.mockImplementation(async () => ({
    kind: "package",
    spec: "openclaw@2026.11.29",
    version: "2026.11.29",
    engines: { node: native.engine },
  }));
  native.metadata.mockResolvedValue({ version: "2026.11.29", nodeEngine: ">=24.0.0" });
  native.probe.mockResolvedValue({ code: 0, stdout: runtimeReport(), stderr: "" });
  native.install.mockImplementation(async () => {
    await fs.writeFile(
      path.join(native.root, "package.json"),
      '{"name":"openclaw","version":"2026.11.29"}',
    );
    return {
      steps: [],
      failedStep: null,
      afterVersion: "2026.11.29",
      recovery: { serviceRestartSafe: true },
    };
  });
  native.restart.mockResolvedValue({ code: 0, stdout: "", stderr: "" });
  native.active.mockResolvedValue({ code: 0, stdout: "active", stderr: "" });
  process.exitCode = undefined;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  await home.restore();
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
      [
        "/usr/sbin/runuser",
        "-u",
        "openclaw",
        "--",
        "/bin/sh",
        "-s",
        "--",
        serviceNode,
        "--max-old-space-size=256",
        path.join(native.root, "dist/infra/daemon-runtime-probe.entry.js"),
        "node",
      ],
      expect.objectContaining({
        baseEnv: {},
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
        cwd: "/",
        input: expect.stringContaining(
          "cd /srv/openclaw || exit 1\nexport LD_LIBRARY_PATH=/srv/lib\nexport NODE_OPTIONS=--require=./loader.cjs\n",
        ),
      }),
    );
    expect(JSON.stringify(native.probe.mock.calls)).not.toContain("not-for-probe");
    expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("readiness not verified") }),
    );
    expect(process.exitCode).toBe(0);
    expect(await fs.readdir(serviceState)).toEqual(["openclaw.json"]);
    expect(await fs.readFile(path.join(serviceState, "openclaw.json"), "utf8")).toBe(
      "not valid JSON; root must not read it",
    );
    expect(await fs.stat(callerState).catch(() => null)).toBeNull();
  },
);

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
    // Load the executable only after argv and its process-exit boundary are isolated.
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
      native.active.mockResolvedValue({ code: 3, stdout: "inactive", stderr: "" });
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
  expect(native.active).not.toHaveBeenCalled();
  completed.resolve();
  await updating;
  expect(native.active).toHaveBeenCalledOnce();
});

it.each(["LD_LIBRARY_PATH", "LD_PRELOAD", "PAMName"])(
  "refuses an unverifiable %s before probing or replacing the package",
  async (key) => {
    const pam = key === "PAMName";
    native.property.mockResolvedValue({
      stdout: Buffer.from(pam ? 's "private-pam-profile"' : 's ""'),
      stderr: Buffer.alloc(0),
      code: 0,
      termination: "exit",
    });
    const mismatch = serviceAccountMismatch();
    mismatch.mismatch.readEnvironment = (timeoutMs) =>
      readSystemdServiceRuntimeEnvironment({
        destination: ":1.42",
        unitPath: "/org/freedesktop/systemd1/unit/test",
        user: "only-a-test-account",
        passed: pam ? [] : [key],
        unset: [key + "=/private/fixture"],
        inlineEnvironment: {
          HOME: "/srv/test",
          PATH: "/bin",
          ...(pam ? { NODE_OPTIONS: "--trace-warnings" } : {}),
        },
        fileSpecs: [],
        timeoutMs,
      });
    native.command.mockRejectedValue(mismatch);
    const update = updateCommand({ yes: true });
    await expect(update).rejects.toThrow(
      pam
        ? "Cannot verify the service runtime because PAMName="
        : "Cannot verify " + key + " inherited through PassEnvironment=",
    );
    await expect(update).rejects.not.toThrow("/private/fixture");
    await expect(update).rejects.not.toThrow("private-pam-profile");
    expect(native.property).toHaveBeenCalledTimes(1);
    expect(native.probe).not.toHaveBeenCalled();
    expect(native.install).not.toHaveBeenCalled();
    expect(native.restart).not.toHaveBeenCalled();
  },
);

it("does not trust a main PID without a launcher or executor handoff", async () => {
  const refused = serviceAccountMismatch();
  const property = (stdout: string) => ({
    code: 0,
    termination: "exit",
    stdout: Buffer.from(stdout),
    stderr: Buffer.alloc(0),
  });
  native.property
    .mockResolvedValueOnce(
      property('u 42\ns "/system.slice/test.service"\na(ssbt) 0\na(ssbt) 0\ns ""\ns ""'),
    )
    .mockResolvedValueOnce(property("u 42\nt 0"));
  refused.mismatch.withRuntimeFilesystem = (options, probe) =>
    withSystemdRuntimeFilesystem(
      {
        ...options,
        destination: ":1.5",
        unitPath: "/org/freedesktop/systemd1/unit/test",
        launchPid: 0,
        executable: serviceNode,
      },
      probe,
    );
  native.command.mockRejectedValue(refused);
  await expect(updateCommand({ yes: true })).rejects.toThrow("filesystem view");
  expect(native.property).toHaveBeenCalledTimes(2);
  expect(native.probe).not.toHaveBeenCalled();
  expect(native.install).not.toHaveBeenCalled();
  expect(native.restart).not.toHaveBeenCalled();
});

it("refuses a future-major service runtime with affected SQLite before replacement or restart", async () => {
  const nightly = "27.0.0-nightly2026091922ab7d77f1";
  native.probe.mockImplementation(async (argv: string[]) => ({
    code: 0,
    stderr: "",
    stdout: argv.includes("--version") ? nightly : runtimeReport(nightly, "3.53.4"),
  }));
  await expect(updateCommand({ yes: true })).rejects.toThrow("SQLite 3.53.4");
  expect(native.install).not.toHaveBeenCalled();
  expect(native.restart).not.toHaveBeenCalled();
});

it.each(["exit", "spawn", "output"])(
  "refuses before replacement without echoing private %s diagnostics",
  async (failure) => {
    const privateDetail = "synthetic-private-loader-diagnostic";
    if (failure === "spawn") {
      native.probe.mockRejectedValue(Object.assign(new Error(privateDetail), { code: "EACCES" }));
    } else {
      native.probe.mockResolvedValue({
        code: failure === "exit" ? 126 : 0,
        stdout: privateDetail,
        stderr: privateDetail,
      });
    }
    const updating = updateCommand({ yes: true });
    await expect(updating).rejects.toThrow("Select a compatible runtime");
    await expect(updating).rejects.not.toThrow(privateDetail);
    await expect(updating).rejects.toThrow(
      failure === "spawn" ? "EACCES" : failure === "exit" ? "not executable" : "invalid output",
    );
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
    return { code: 0, stdout: runtimeReport(), stderr: "" };
  });
  await expect(updateCommand({ yes: true, timeout: "1" })).rejects.toThrow("timed out");
  expect(native.install).not.toHaveBeenCalled();
});
