import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forwardToReleaseLauncher } from "../../release-launcher-forward.mjs";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveProfileLauncher } from "../cli/profile-launcher.js";
import * as native from "../daemon/exec-file.js";
import type * as RuntimePinState from "../daemon/runtime-pin-state.js";
import type { DaemonRuntimePinSnapshot } from "../daemon/runtime-pin-types.js";
import { SystemdServiceAccountRefusalError } from "../daemon/service-inspection-error.js";
import type * as ServiceLayout from "../daemon/service-layout.js";
import type * as ServiceReconciliation from "../daemon/service-reconciliation.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import type * as Service from "../daemon/service.js";
import { resolveGatewayService } from "../daemon/service.js";
import * as systemd from "../daemon/systemd-scope.js";
import * as executables from "../infra/executable-path.js";
import { writePackageRoot } from "../infra/package-update-steps.test-support.js";
import * as globalInstall from "../infra/update-global.js";
import { restoreMocksAndEnvs } from "../test-utils/mock-cleanup.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";

const mocks = vi.hoisted(() => {
  const pin: Pick<DaemonRuntimePinSnapshot, "pin"> = { pin: undefined };
  return {
    readCommand:
      vi.fn<
        (
          env: unknown,
          opts?: { requireHostLauncher?: boolean },
        ) => Promise<GatewayServiceCommandConfig | null>
      >(),
    stage: vi.fn(),
    matches: vi.fn(),
    reconcile: vi.fn(),
    pin,
    task: vi.fn<() => boolean | null>(() => true),
    capability: vi.fn(),
  };
});
vi.mock("../daemon/schtasks-state-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/schtasks-state-probe.js")>()),
  probeScheduledTaskExists: mocks.task,
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Service>()),
  resolveGatewayService: vi.fn(() => ({
    readCommand: mocks.readCommand,
    stage: mocks.stage,
    readDefinitionMutationCapability: mocks.capability,
  })),
}));
vi.mock("../daemon/runtime-pin-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimePinState>()),
  withDaemonRuntimePinMigration: async (_env: unknown, run: () => unknown) => run(),
  readDaemonRuntimePinForInstall: () => mocks.pin,
}));
vi.mock("../daemon/service-layout.js", async (original) => ({
  ...(await original<typeof ServiceLayout>()),
  gatewayServiceCommandMatchesRoot: mocks.matches,
}));
vi.mock("../daemon/service-reconciliation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof ServiceReconciliation>()),
  reconcileGatewayServiceDefinition: mocks.reconcile,
}));
import { attachLauncher } from "./attach-launcher.js";
import { stageReleaseService } from "./convert-service.js";
import { resolveInstalledPackageFrontend } from "./installation-identity.js";
import { resolvePrefix, switchLink } from "./store.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(restoreMocksAndEnvs);

const command: GatewayServiceCommandConfig = {
  programArguments: [
    "/runtime/node",
    "--max-old-space-size=2048",
    "/global/openclaw/dist/index.js",
    "gateway",
    "--port",
    "19999",
  ],
  workingDirectory: "/gateway",
  environment: { OPENCLAW_STATE_DIR: "/private/state", CUSTOM: "retained" },
  sourcePath: "/home/user/.config/systemd/user/openclaw-gateway.service",
};
const params = {
  runningRoot: "/global/openclaw",
  launcher: "/private/state/git-install/openclaw-launcher.mjs",
  env: { HOME: "/home/user" },
  warn: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readCommand.mockResolvedValue(command);
  mocks.matches.mockResolvedValue(true);
  mocks.capability.mockResolvedValue({ kind: "writable" });
  mocks.reconcile.mockImplementation(async (options) => {
    await options.install({ preservePolicy: ["Restart"] });
  });
});

it("stages the launcher through the backup owner without restarting, preserving service arguments and environment", async () => {
  await stageReleaseService(params);
  expect(mocks.reconcile).toHaveBeenCalledWith(
    expect.objectContaining({ command, root: "/global/openclaw" }),
  );
  expect(mocks.stage).toHaveBeenCalledWith(
    expect.objectContaining({
      programArguments: [
        "/runtime/node",
        "--max-old-space-size=2048",
        "/private/state/git-install/openclaw-launcher.mjs",
        "gateway",
        "--port",
        "19999",
      ],
      workingDirectory: "/gateway",
      environment: command.environment,
      preserveAutoStart: true,
      runtimePinUpdate: { expected: mocks.pin, pin: undefined, requireDefinitionMatch: true },
      definitionTransaction: { preservePolicy: ["Restart"] },
    }),
  );
});

it.each(["npm", "pnpm"] as const)(
  "keeps the named service on its selected release with %s",
  async (manager) => {
    mockProcessPlatform("linux");
    const home = dirs.make("openclaw-profile-forwarding-");
    vi.stubEnv("OPENCLAW_PROFILE", "x");
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw-x"));
    const prefix = resolvePrefix();
    const launcher = path.join(prefix, "openclaw-launcher.mjs");
    const root = path.join(home, "node_modules/openclaw");
    await writePackageRoot(root, "2026.11.8");
    const service = vi.spyOn(systemd, "readSystemdUserGatewayCommand").mockResolvedValue({
      unitName: "openclaw-x.service",
      command: { programArguments: ["/runtime/node", launcher, "gateway"] },
    });
    await attachLauncher({ runningRoot: root, prefix, env: process.env, convertService: false });
    await expect(fs.stat(path.join(root, ".openclaw-launcher"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const selected = path.join(prefix, "releases", "selected", "openclaw");
    const version = manager === "npm" ? "2026.11.7" : "2026.11.9";
    await writePackageRoot(selected, version);
    await switchLink(selected, prefix);
    vi.spyOn(globalInstall, "detectGlobalInstallManagerForRoot").mockResolvedValue(manager);
    await expect(resolveInstalledPackageFrontend(root)).resolves.toMatchObject({
      selectedVersion: version,
      installedTarget: undefined,
    });

    if (manager === "npm") {
      vi.stubEnv("OPENCLAW_HOME", home);
      const cli = path.join(root, "openclaw.mjs");
      const shell = vi.spyOn(executables, "resolveExecutablePath").mockReturnValue(cli);
      const argv = vi.spyOn(process, "argv", "get");
      const select = (...args: string[]) => {
        argv.mockReturnValue(["node", "openclaw", "--profile", "x", ...args]);
        return resolveProfileLauncher(root + path.sep, null);
      };
      await expect(select("--version")).resolves.toBeNull();
      await fs.writeFile(path.join(selected, "dist", "entry.js"), "");
      const installedInfo = path.join(root, "dist", "build-info.json");
      const selectedInfo = path.join(selected, "dist", "build-info.json");
      await fs.writeFile(installedInfo, '{"buildId":"installed"}');
      await fs.writeFile(selectedInfo, '{"buildId":"selected"}');
      await expect(select("--version")).resolves.toBe(launcher);
      const resolver = path.join(root, "dist", "cli", "profile-launcher.js");
      await fs.mkdir(path.dirname(resolver), { recursive: true });
      await fs.writeFile(
        resolver,
        `export { resolveProfileLauncher } from ${JSON.stringify(new URL("../cli/profile-launcher.ts", import.meta.url).href)};`,
      );
      vi.stubEnv("OPENCLAW_RELEASE_LAUNCHER_FORWARDED", undefined);
      vi.stubEnv("OPENCLAW_CONTAINER", undefined);
      const rootUrl = pathToFileURL(root + path.sep);
      const uid =
        typeof process.geteuid === "function"
          ? vi.spyOn(process, "geteuid").mockReturnValue(1000)
          : undefined;
      for (const selector of [[], ["--profile", "x"], ["--profile=x"]]) {
        argv.mockReturnValue(["node", "openclaw", ...selector, "doctor", "--fix"]);
        await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(true);
      }
      argv.mockReturnValue(["node", "openclaw", "--profile", "default", "doctor", "--fix"]);
      await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(false);
      argv.mockReturnValue(["node", "openclaw", "--container", "demo", "doctor", "--fix"]);
      await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(false);
      vi.stubEnv("OPENCLAW_CONTAINER", "demo");
      argv.mockReturnValue(["node", "openclaw", "doctor", "--fix"]);
      await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(false);
      vi.stubEnv("OPENCLAW_CONTAINER", undefined);
      const stateDir = path.join(home, ".openclaw-x");
      const profileDotEnv = path.join(stateDir, ".env");
      const workspaceDotEnv = path.join(home, ".env");
      const configPath = process.env.OPENCLAW_CONFIG_PATH;
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
      vi.stubEnv("OPENCLAW_STATE_DIR", undefined);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", undefined);
      try {
        const redirect = `OPENCLAW_STATE_DIR=${path.join(home, "other-state")}\n`;
        await fs.writeFile(profileDotEnv, redirect);
        await fs.writeFile(workspaceDotEnv, redirect);
        argv.mockReturnValue(["node", "openclaw", "doctor", "--fix"]);
        await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(false);
        expect(process.env.OPENCLAW_STATE_DIR).toBeUndefined();
        for (const args of [
          ["--profile", "x", "doctor", "--fix"],
          ["--version"],
          ["doctor", "--help"],
          ["database", "status"],
          ["agent", "exec", "--", "true"],
          ["setup", "--explain-error", "example"],
        ]) {
          argv.mockReturnValue(["node", "openclaw", ...args]);
          await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(true);
        }
        await fs.rm(profileDotEnv);
        argv.mockReturnValue(["node", "openclaw", "doctor", "--fix"]);
        await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(true);
        expect(process.env.OPENCLAW_STATE_DIR).toBeUndefined();
      } finally {
        await fs.rm(profileDotEnv, { force: true });
        await fs.rm(workspaceDotEnv, { force: true });
        vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
        vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
        cwd.mockRestore();
      }
      uid?.mockRestore();
      if (process.geteuid && process.geteuid() !== 0) {
        const entry = path.join(selected, "dist", "entry.js");
        await fs.chmod(entry, 0o000);
        try {
          await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(false);
        } finally {
          await fs.chmod(entry, 0o644);
        }
      }
      await expect(select("gateway", "restart")).resolves.toBeNull();
      shell.mockReturnValue(undefined);
      await expect(select("--version")).resolves.toBeNull();
      const selectedPackage = path.join(selected, "package.json");
      const original = await fs.readFile(selectedPackage, "utf8");
      await fs.writeFile(selectedPackage, original.replace(version, "2026.11.9"));
      const originalInfo = await fs.readFile(installedInfo, "utf8");
      await fs.copyFile(selectedInfo, installedInfo);
      for (const args of [["--version"], ["gateway", "restart"], ["gateway", "start"]]) {
        await expect(select(...args)).resolves.toBe(launcher);
      }
      const devUid =
        typeof process.geteuid === "function"
          ? vi.spyOn(process, "geteuid").mockReturnValue(1000)
          : undefined;
      vi.stubEnv("OPENCLAW_PROFILE", undefined);
      for (const [profile, args] of [
        ["dev", ["--dev", "doctor", "--fix"]],
        ["dev", ["--dev", "gateway", "start"]],
        ["x", ["pair", "x:ABCD-EFGH"]],
      ] as const) {
        argv.mockReturnValue(["node", "openclaw", ...args]);
        await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(true);
        expect(service).toHaveBeenLastCalledWith(
          expect.objectContaining({ OPENCLAW_PROFILE: profile }),
        );
      }
      argv.mockReturnValue(["node", "openclaw", "gateway", "--dev"]);
      await expect(forwardToReleaseLauncher(rootUrl, async () => true)).resolves.toBe(false);
      vi.stubEnv("OPENCLAW_PROFILE", "x");
      devUid?.mockRestore();
      for (const args of [
        ["gateway"],
        ["gateway", "run"],
        ["gateway", "status"],
        ["gateway", "install"],
        ["update"],
      ]) {
        await expect(select(...args)).resolves.toBeNull();
      }
      await fs.writeFile(installedInfo, originalInfo);
      await fs.writeFile(selectedPackage, original);
      shell.mockReturnValue(cli);
      service.mockResolvedValueOnce(null);
      await expect(select("dashboard")).resolves.toBeNull();
      await fs.copyFile(selectedInfo, installedInfo);
      service.mockClear();
      await expect(select("--version")).resolves.toBeNull();
      expect(service).not.toHaveBeenCalled();
      const shared = path.join(home, ".openclaw", "git-install", "openclaw-launcher.mjs");
      await expect(resolveProfileLauncher(root + path.sep, shared)).resolves.toBe(launcher);
      await fs.writeFile(selectedPackage, original.replace(version, "2026.11.8"));
      await expect(resolveProfileLauncher(root + path.sep, shared)).resolves.toBe(launcher);
      await fs.writeFile(selectedPackage, original);
      await fs.appendFile(launcher, "// local edit");
      await expect(resolveProfileLauncher(root + path.sep, shared)).resolves.toBeNull();
    }
  },
);

it("replaces an older per-build Bun with the given service runtime and pins it", async () => {
  mocks.readCommand.mockResolvedValue({
    ...command,
    programArguments: [
      "/state/runtime/old-build/bin/bun",
      "/global/openclaw/dist/index.js",
      "gateway",
    ],
  });
  await stageReleaseService({ ...params, runtime: "/state/runtime/service/bun" });
  expect(mocks.stage).toHaveBeenCalledWith(
    expect.objectContaining({
      programArguments: [
        "/state/runtime/service/bun",
        "/private/state/git-install/openclaw-launcher.mjs",
        "gateway",
      ],
      runtimePinUpdate: {
        expected: mocks.pin,
        pin: { runtime: "bun", path: "/state/runtime/service/bun" },
        requireDefinitionMatch: true,
      },
    }),
  );
});

it("leaves system-owned and foreign definitions on their forwarding entries", async () => {
  mocks.readCommand.mockResolvedValue({
    ...command,
    sourcePath: "/etc/systemd/system/openclaw.service",
  });
  await stageReleaseService(params);
  mocks.readCommand.mockResolvedValue(command);
  mocks.matches.mockResolvedValue(false);
  await stageReleaseService(params);
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});

it("keeps refusing a sealed named-profile user service that shares the package", async () => {
  mocks.capability.mockResolvedValue({ kind: "sealed", reason: "foreign-owner" });
  mocks.reconcile.mockRejectedValue(new Error("SERVICE_DEFINITION_UNKNOWN: sealed"));
  await expect(
    stageReleaseService({ ...params, env: { ...params.env, OPENCLAW_PROFILE: "work" } }),
  ).rejects.toThrow("SERVICE_DEFINITION_UNKNOWN");
  expect(mocks.reconcile).toHaveBeenCalledOnce();
});

const foreignMismatch = {
  unitName: "openclaw-gateway.service",
  unitPath: "/etc/systemd/system/openclaw-gateway.service",
  serviceUser: "otheraccount",
  programArguments: ["/runtime/node", "/other/openclaw/dist/index.js", "gateway"],
  workingDirectory: "/other/openclaw",
};

it("leaves another account's system unit for a different installation alone", async () => {
  mockProcessPlatform("linux");
  mocks.readCommand.mockImplementation(async () => {
    throw new SystemdServiceAccountRefusalError(foreignMismatch);
  });
  mocks.matches.mockResolvedValue(false);
  await expect(stageReleaseService(params)).resolves.toBeUndefined();
  expect(mocks.readCommand).toHaveBeenCalledWith(
    params.env,
    expect.objectContaining({ requireHostLauncher: true, requireEffective: true }),
  );
  expect(mocks.matches).toHaveBeenCalledWith(
    params.runningRoot,
    expect.objectContaining({ workingDirectory: foreignMismatch.workingDirectory }),
  );
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});

it.each([true, null])(
  "keeps refusing another account's system unit when it may serve this installation (%s)",
  async (matches) => {
    mockProcessPlatform("linux");
    mocks.readCommand.mockRejectedValue(new SystemdServiceAccountRefusalError(foreignMismatch));
    mocks.matches.mockResolvedValue(matches);
    await expect(stageReleaseService(params)).rejects.toMatchObject({
      reason: "systemd-account-refused",
    });
    expect(mocks.stage).not.toHaveBeenCalled();
  },
);

it("still fails on other service read errors", async () => {
  mockProcessPlatform("linux");
  mocks.readCommand.mockRejectedValue(new Error("unit unreadable"));
  await expect(stageReleaseService(params)).rejects.toThrow("unit unreadable");
});

it("keeps the ownership refusal when the foreign unit uses a mapped filesystem", async () => {
  mockProcessPlatform("linux");
  mocks.readCommand.mockImplementation(async (_env, opts) => {
    if (opts?.requireHostLauncher) {
      // A filesystem mapping makes the host-view read fail without the typed
      // account mismatch, so separation is unproven and the refusal stands.
      throw new Error("Effective systemd service command could not be inspected.");
    }
    throw new SystemdServiceAccountRefusalError(foreignMismatch);
  });
  mocks.matches.mockResolvedValue(false);
  await expect(stageReleaseService(params)).rejects.toMatchObject({
    reason: "systemd-account-refused",
  });
  expect(mocks.matches).not.toHaveBeenCalled();
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});

it.each([false, true])(
  "keeps the ownership refusal when the foreign unit's raw tree is the running root (relative=%s)",
  async (relative) => {
    mockProcessPlatform("linux");
    const shared = dirs.make("openclaw-convert-shared-");
    await fs.mkdir(path.join(shared, "dist"), { recursive: true });
    await fs.writeFile(path.join(shared, "dist/index.js"), "// forwarding tree\n");
    await fs.writeFile(
      path.join(shared, ".openclaw-launcher"),
      "/srv/openclaw/git-install/openclaw-launcher.mjs\n",
    );
    mocks.readCommand.mockImplementation(async () => {
      throw new SystemdServiceAccountRefusalError({
        ...foreignMismatch,
        programArguments: [
          "/runtime/node",
          relative ? "dist/index.js" : path.join(shared, "dist/index.js"),
          "gateway",
        ],
        workingDirectory: shared,
      });
    });
    // Following the marker would report a different release root; the raw
    // entrypoint still consumes the forwarding tree being updated.
    mocks.matches.mockResolvedValue(false);
    await expect(stageReleaseService({ ...params, runningRoot: shared })).rejects.toMatchObject({
      reason: "systemd-account-refused",
    });
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(shared, ".openclaw-launcher"), "utf8")).toBe(
      "/srv/openclaw/git-install/openclaw-launcher.mjs\n",
    );
  },
);

it("leaves a Windows login item without a Scheduled Task on its forwarding entry", async () => {
  mockProcessPlatform("win32");
  mocks.task.mockReturnValueOnce(false);
  await stageReleaseService(params);
  expect(mocks.reconcile).not.toHaveBeenCalled();
  mocks.task.mockReturnValueOnce(true);
  await stageReleaseService(params);
  expect(mocks.reconcile).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "converts without a user bus only when there is no installed unit (unit=%s)",
  async (installed) => {
    mockProcessPlatform("linux");
    const home = dirs.make("openclaw-convert-no-bus-");
    const env = {
      HOME: home,
      OPENCLAW_SYSTEMD_UNIT: "openclaw-gateway-no-bus",
      XDG_RUNTIME_DIR: path.join(home, "runtime"),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${home}/missing-bus`,
    };
    const unit = path.join(home, ".config/systemd/user/openclaw-gateway-no-bus.service");
    if (installed) {
      await fs.mkdir(path.dirname(unit), { recursive: true });
      await fs.writeFile(unit, "[Service]\nExecStart=/global/openclaw/dist/index.js gateway\n");
    }
    vi.spyOn(native, "execFileUtf8").mockResolvedValue({
      code: 1,
      termination: "exit",
      stdout: "",
      stderr: "Failed to connect to bus: No such file or directory",
    });
    const actual = await vi.importActual<typeof Service>("../daemon/service.js");
    vi.mocked(resolveGatewayService).mockReturnValueOnce(actual.resolveGatewayService());

    const conversion = stageReleaseService({ ...params, env });
    if (installed) {
      await expect(conversion).rejects.toMatchObject({
        reason: "systemd-user-bus-unavailable",
        message: expect.stringContaining("systemctl --user status"),
      });
      expect(await fs.readFile(unit, "utf8")).toBe(
        "[Service]\nExecStart=/global/openclaw/dist/index.js gateway\n",
      );
    } else {
      await expect(conversion).resolves.toBeUndefined();
    }
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["active", "missing", "user", "disabled", "pinned"] as const)(
  "keeps the service on its own installer runtime during launcher conversion (%s)",
  async (scenario) => {
    const home = await fs.realpath(dirs.make("openclaw-managed-node-"));
    const tools = path.join(home, ".openclaw", "tools");
    const old = path.join(scenario === "user" ? home : tools, "node-v26.15.0/bin/node");
    const current = path.join(tools, "node-v26.15.1/bin/node");
    for (const executable of [old, current]) {
      await fs.mkdir(path.dirname(executable), { recursive: true });
      await fs.writeFile(executable, "", { mode: 0o700 });
    }
    if (scenario !== "missing") {
      await fs.symlink("node-v26.15.1", path.join(tools, "node"));
    }
    vi.spyOn(process, "execPath", "get").mockReturnValue(current);
    vi.spyOn(process, "versions", "get").mockReturnValue({
      ...process.versions,
      node: "26.15.1",
      bun: undefined,
    });
    mocks.readCommand.mockResolvedValue({
      ...command,
      programArguments: [old, ...command.programArguments.slice(1)],
    });
    if (scenario === "pinned") {
      mocks.pin.pin = { runtime: "node", path: old };
    }
    try {
      await stageReleaseService({
        ...params,
        env: { HOME: home },
        preferPatchedNode: scenario !== "disabled",
      });
      expect(mocks.stage).toHaveBeenCalledWith(
        expect.objectContaining({
          programArguments: [
            scenario === "active" ? current : old,
            "--max-old-space-size=2048",
            params.launcher,
            "gateway",
            "--port",
            "19999",
          ],
        }),
      );
    } finally {
      mocks.pin.pin = undefined;
    }
  },
);
