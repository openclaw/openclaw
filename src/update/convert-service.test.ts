import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as native from "../daemon/exec-file.js";
import type * as RuntimePinState from "../daemon/runtime-pin-state.js";
import {
  ServiceOwnershipRefusalError,
  SystemdServiceAccountRefusalError,
} from "../daemon/service-inspection-error.js";
import type * as ServiceLayout from "../daemon/service-layout.js";
import type * as ServiceReconciliation from "../daemon/service-reconciliation.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import type * as Service from "../daemon/service.js";
import * as systemdExec from "../daemon/systemd-exec.js";
import { nativeExit } from "../daemon/systemd-exec.test-support.js";
import { isPathInside } from "../infra/path-guards.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";

const mocks = vi.hoisted(() => ({
  service: vi.fn(),
  readCommand: vi.fn<() => Promise<GatewayServiceCommandConfig | null>>(),
  stage: vi.fn(),
  matches: vi.fn(),
  reconcile: vi.fn(),
  pin: { pin: undefined },
  task: vi.fn<() => boolean | null>(() => true),
}));
vi.mock("../daemon/schtasks-state-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/schtasks-state-probe.js")>()),
  probeScheduledTaskExists: mocks.task,
}));
vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof Service>()),
  resolveGatewayService: mocks.service,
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
import { writeLauncher } from "./launcher.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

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
  mocks.service
    .mockReset()
    .mockImplementation(() => ({ readCommand: mocks.readCommand, stage: mocks.stage }));
  mocks.readCommand.mockResolvedValue(command);
  mocks.matches.mockResolvedValue(true);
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
    mocks.service.mockReturnValueOnce(actual.resolveGatewayService());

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

const systemUnitName = "openclaw-gateway.service";
const systemUnitPath = `/etc/systemd/system/${systemUnitName}`;
const baseServiceProperties = [
  "ExecStart",
  "WorkingDirectory",
  "Environment",
  "EnvironmentFiles",
  "UnsetEnvironment",
  "User",
];

async function writePackage(root: string) {
  const entrypoint = path.join(root, "dist", "index.js");
  await fs.mkdir(path.dirname(entrypoint), { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), '{"name":"openclaw","version":"1.0.0"}');
  await fs.writeFile(entrypoint, "");
  return entrypoint;
}

describe("attaching a launcher with a foreign system unit", () => {
  let home: string;
  let runningRoot: string;
  let prefix: string;
  let marker: string;
  let entrypoint: string;
  let unreadable: boolean;
  let bindPaths: [string, string, boolean, number][];
  let mode: number | undefined;
  let uid = 1001;
  let restoreGeteuid: (() => void) | undefined;
  let actualLayout: typeof ServiceLayout;

  const args = () => ["/usr/bin/node", entrypoint, "gateway"];
  const attach = () =>
    attachLauncher({
      prefix,
      runningRoot,
      convertService: true,
      env: { HOME: home, OPENCLAW_PROFILE: undefined, OPENCLAW_SYSTEMD_UNIT: undefined },
      warn: vi.fn(),
    });
  const expectNoMarker = () =>
    expect(fs.readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });

  beforeEach(async () => {
    home = await fs.realpath(dirs.make("openclaw-convert-system-account-"));
    runningRoot = path.join(home, "caller", "openclaw");
    prefix = path.join(home, "caller-state", "git-install");
    marker = path.join(runningRoot, ".openclaw-launcher");
    await writePackage(runningRoot);
    entrypoint = await writePackage(path.join(home, "foreign", ".npm-global", "openclaw"));
    await fs.mkdir(prefix, { recursive: true });
    await fs.symlink(runningRoot, path.join(prefix, "openclaw"), "junction");
    unreadable = false;
    bindPaths = [];
    mode = undefined;
    uid = 1001;

    mockProcessPlatform("linux");
    const originalGeteuid = Object.getOwnPropertyDescriptor(process, "geteuid");
    if (typeof process.geteuid !== "function") {
      Object.defineProperty(process, "geteuid", {
        configurable: true,
        writable: true,
        value: () => 1001,
      });
    }
    const geteuid = vi.spyOn(process, "geteuid").mockImplementation(() => uid);
    restoreGeteuid = () => {
      geteuid.mockRestore();
      if (originalGeteuid) {
        Object.defineProperty(process, "geteuid", originalGeteuid);
      } else {
        Reflect.deleteProperty(process, "geteuid");
      }
    };
    vi.spyOn(os, "userInfo").mockReturnValue({
      username: "caller",
      uid: 1001,
      gid: 1001,
      homedir: home,
      shell: "/bin/sh",
    });

    const actual = await vi.importActual<typeof Service>("../daemon/service.js");
    actualLayout = await vi.importActual<typeof ServiceLayout>("../daemon/service-layout.js");
    const service = { ...actual.resolveGatewayService(), stage: mocks.stage };
    mocks.service.mockImplementation(() => service);
    mocks.matches.mockImplementation(actualLayout.gatewayServiceCommandMatchesRoot);

    const access = fs.access;
    vi.spyOn(fs, "access").mockImplementation(async (file, flags) => {
      if (file === systemUnitPath) {
        return;
      }
      if (/^\/(?:etc|usr\/lib|lib)\/systemd\/system\//u.test(String(file))) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return access(file, flags);
    });
    const readFile = fs.readFile;
    vi.spyOn(fs, "readFile").mockImplementation(async (file, ...options) => {
      if (file === systemUnitPath) {
        return `[Service]\nUser=openclaw\nExecStart=${args().join(" ")}\n`;
      }
      if (unreadable && file === entrypoint) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return readFile(file, ...options);
    });
    const realpath = fs.realpath;
    vi.spyOn(fs, "realpath").mockImplementation(async (file, ...options) => {
      if (unreadable && file === entrypoint) {
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }
      return realpath(file, ...options);
    });
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation(async (file, ...options) => {
      const stat = await lstat(file, ...options);
      if (mode !== undefined && typeof file === "string" && typeof stat?.uid === "number") {
        if (file === runningRoot || (mode === 0o040755 && isPathInside(file, runningRoot))) {
          stat.uid = 1001;
          stat.mode = mode;
        }
      }
      return stat;
    });

    vi.spyOn(systemdExec, "execBusctlUser").mockRejectedValue(
      new Error("Unexpected user bus query"),
    );
    vi.spyOn(systemdExec, "execBusctlSystem").mockImplementation(async (query) => {
      const property = (type: string, data: unknown) => ({ type, data });
      const reply = (type: string, data: unknown) =>
        nativeExit(JSON.stringify(property(type, data)));
      if (query.includes("GetNameOwner")) {
        return reply("s", [":1.42"]);
      }
      if (query.includes("GetConnectionUnixUser")) {
        return reply("u", [0]);
      }
      if (query.includes("LoadUnit") || query.includes("GetUnit")) {
        expect(query.at(-1)).toBe(systemUnitName);
        return reply("o", ["/org/freedesktop/systemd1/unit/openclaw_2dgateway_2eservice"]);
      }

      const iface = query.findIndex((arg) => /\.(?:Unit|Service)$/u.test(arg));
      if (iface < 0 || !query.includes(":1.42")) {
        throw new Error(`Unexpected system bus query: ${query.join(" ")}`);
      }
      const mappings: Record<string, { type: string; data: unknown }> = {
        RootDirectory: property("s", ""),
        RootImage: property("s", ""),
        BindPaths: property("a(ssbt)", bindPaths),
        BindReadOnlyPaths: property("a(ssbt)", []),
        TemporaryFileSystem: property("a(ss)", []),
        MountImages: property("a(ssba(ss))", []),
        ExtensionImages: property("a(sba(ss))", []),
        ExtensionDirectories: property("as", []),
      };
      const properties: Record<string, unknown> = {
        Id: property("s", systemUnitName),
        FragmentPath: property("s", systemUnitPath),
        DropInPaths: property("as", []),
        NeedDaemonReload: property("b", false),
        LoadState: property("s", "loaded"),
        UnitFileState: property("s", "enabled"),
        ActiveState: property("s", "active"),
        CanStart: property("b", true),
        RefuseManualStart: property("b", false),
        ExecStart: property("a(sasbttttuii)", [
          ["/usr/bin/node", args(), false, 0, 0, 0, 0, 0, 0, 0],
        ]),
        WorkingDirectory: property("s", home),
        Environment: property("as", []),
        EnvironmentFiles: property("a(sb)", []),
        UnsetEnvironment: property("as", []),
        User: property("s", "openclaw"),
        ...mappings,
      };
      const names = query.slice(iface + 1);
      if (query[iface]?.endsWith(".Service")) {
        expect(names).toEqual(
          names.length === baseServiceProperties.length
            ? baseServiceProperties
            : [...baseServiceProperties, ...Object.keys(mappings)],
        );
      }
      return nativeExit(names.map((name) => JSON.stringify(properties[name])).join("\n"));
    });
  });

  afterEach(() => {
    restoreGeteuid?.();
    expect(systemdExec.execBusctlUser).not.toHaveBeenCalled();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
  });

  it.each([
    ["T1a attaches with a readable foreign installation", false],
    ["T1b attaches with an unreadable entry and a private root", true],
  ] as const)("%s", async (_title, privateRoot) => {
    if (privateRoot) {
      unreadable = true;
      mode = 0o040700;
    }
    const { launcher } = await attach().catch(async (error: unknown) => {
      if (error instanceof SystemdServiceAccountRefusalError) {
        await expectNoMarker();
        throw new Error("SystemdServiceAccountRefusalError before forwarding marker creation", {
          cause: error,
        });
      }
      throw error;
    });
    expect(await fs.readFile(marker, "utf8")).toBe(`${launcher}\n`);
  });

  it("T1c-1 refuses a foreign unit using the same installation", async () => {
    entrypoint = path.join(runningRoot, "dist", "index.js");
    await expect(attach()).rejects.toBeInstanceOf(SystemdServiceAccountRefusalError);
    await expectNoMarker();
  });

  it("T1c-2 refuses an unreadable alias with a shared root", async () => {
    const alias = path.join(home, "foreign", "alias");
    await fs.symlink(runningRoot, alias, "junction");
    entrypoint = path.join(alias, "dist", "index.js");
    unreadable = true;
    mode = 0o040755;
    await expect(attach()).rejects.toBeInstanceOf(SystemdServiceAccountRefusalError);
    await expectNoMarker();
  });

  it("T1c-3 refuses a foreign unit with BindPaths", async () => {
    bindPaths = [["/source", "/target", false, 0]];
    await expect(attach()).rejects.toBeInstanceOf(SystemdServiceAccountRefusalError);
    await expectNoMarker();
  });

  it("T1c-4 preserves the same installation's existing forwarding marker", async () => {
    const foreignPrefix = path.join(home, "foreign-state", "git-install");
    const release = path.join(foreignPrefix, "releases", "1", "openclaw");
    await writePackage(release);
    await fs.symlink(release, path.join(foreignPrefix, "openclaw"), "junction");
    const original = Buffer.from(`${await writeLauncher(foreignPrefix)}\n`);
    await fs.writeFile(path.join(runningRoot, "release-launcher-forward.mjs"), "");
    await fs.writeFile(marker, original);
    entrypoint = path.join(runningRoot, "dist", "index.js");
    await expect(
      actualLayout.gatewayServiceCommandMatchesRoot(release, {
        programArguments: args(),
        workingDirectory: home,
      }),
    ).resolves.toBe(true);
    await expect(attach()).rejects.toBeInstanceOf(SystemdServiceAccountRefusalError);
    expect(await fs.readFile(marker)).toEqual(original);
  });

  it("T1d refuses a readable wrapper with no OpenClaw package", async () => {
    entrypoint = path.join(home, "wrapper.mjs");
    await fs.writeFile(entrypoint, "export {};\n");
    await expect(
      actualLayout.gatewayServiceCommandMatchesRoot(runningRoot, {
        programArguments: args(),
        workingDirectory: home,
      }),
    ).resolves.toBeNull();
    await expect(attach()).rejects.toBeInstanceOf(SystemdServiceAccountRefusalError);
    await expectNoMarker();
  });

  it("T1d refuses a foreign unit when the caller is root", async () => {
    uid = 0;
    await expect(attach()).rejects.toBeInstanceOf(SystemdServiceAccountRefusalError);
    await expectNoMarker();
  });
});

it("T2 preserves the user manager ownership refusal", async () => {
  const error = new ServiceOwnershipRefusalError("systemd-manager-changed");
  mocks.readCommand.mockRejectedValueOnce(error);
  await expect(stageReleaseService(params)).rejects.toBe(error);
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});
