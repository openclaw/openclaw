import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as gatewayLockLegacy from "../infra/gateway-lock-legacy.js";
import * as gatewayLockProcess from "../infra/gateway-lock-process.js";
import * as gatewayOwnerLease from "../infra/gateway-owner-lease.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import type { ExecResult } from "./exec-file.js";
import { ServiceOwnershipRefusalError } from "./service-inspection-error.js";
import {
  buildSystemdManagerPropertyOutput as serviceProperties,
  buildSystemdUnitPropertyOutput as serializeSystemdUnitProperties,
  pathLikeToString,
  type SystemdManagerSnapshotFixture,
} from "./service.test-helpers.js";
import { nativeExit } from "./systemd-exec.test-support.js";
import {
  captureOutput,
  environmentSnapshot,
  expectFiles,
  legacyGatewayUnit,
  writeUnit,
} from "./systemd-files.test-support.js";

type ExecFileMock = typeof import("./exec-file.js").execFileUtf8;
const execFileMock = vi.hoisted(() => vi.fn<ExecFileMock>());
const versionFixture = vi.hoisted(() => ({
  useScenarioResponse: false,
  useLegacyStateResponse: false,
  useManagerEnvironmentResponse: false,
  useLegacyStopScopeResponse: false,
  useLegacyShutdownResponse: false,
  useLegacyManagerVersionResponse: false,
  useStateIdentityResponse: false,
}));
const existsSync = vi.hoisted(() => vi.fn<typeof import("node:fs").existsSync>(() => false));
const systemOwnership = vi.hoisted(() =>
  vi.fn<(unitName: string, timeoutMs?: number) => Promise<void>>(async () => {}),
);
const findSystemGatewayServicesMock = vi.hoisted(() =>
  vi.fn<typeof import("./inspect.js").findSystemGatewayServices>(async () => []),
);

vi.mock("./inspect.js", () => ({
  findSystemGatewayServices: () => findSystemGatewayServicesMock(),
}));

vi.mock("./systemd-system.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./systemd-system.js")>()),
  assertNoSystemSystemdOwnership: (unitName: string, timeoutMs?: number) =>
    timeoutMs === undefined ? systemOwnership(unitName) : systemOwnership(unitName, timeoutMs),
}));

vi.mock("node:fs", async () => {
  const { mockSystemdFs } = await import("./systemd-filesystem.test-support.js");
  return mockSystemdFs(existsSync);
});

// mock-isolation: Native manager commands must use fixture responses, never the host service manager.
vi.mock("./exec-file.js", async () => {
  const { createSystemdExecFixture } = await import("./systemd-exec.test-support.js");
  return {
    execFileUtf8: createSystemdExecFixture(execFileMock, versionFixture),
  };
});

import { detectGatewayCommandMarker } from "./inspect-markers.js";
import * as systemdExec from "./systemd-exec.js";
import { isSystemdServiceAbsent } from "./systemd-scope.js";
import * as systemdServiceFiles from "./systemd-service-files.js";
import { resolveSystemdUnitPath } from "./systemd-service-files.js";
import { buildSystemdUnit } from "./systemd-unit.js";
import { hasSudoToRootSystemdUserManagerMismatch } from "./systemd-user-transport.js";
import {
  findInstalledSystemdGatewayScope,
  findSystemdGatewayInstallation,
  formatDuelingScopesWarning,
  installSystemdService,
  isSystemdServiceEnabled,
  isSystemdUnitActive,
  isSystemdUserServiceAvailable,
  readSystemdServiceRuntime as readRuntime,
  readSystemdServiceExecStart as readServiceCommand,
  refreshLegacySystemdServiceMetadata as refreshMetadata,
  restartSystemdService,
  resolveSystemdUserServiceAccount,
  startSystemdService,
  stageSystemdService,
  stopSystemdService,
  uninstallLegacySystemdUnits,
  uninstallSystemdService,
  isSystemUnitActiveAndEnabled,
  uninstallUserSystemdGatewayUnit,
} from "./systemd.js";

const access = fs.access.bind(fs);
const originalReadFile = fs.readFile.bind(fs);
const readSystemdServiceExecStartNative = systemdServiceFiles.readSystemdServiceExecStart;
const SERVICE_HOME = "/home/test";
const MANAGED_HOME = "/tmp/openclaw-test-home";
const GATEWAY_SERVICE = "openclaw-gateway.service";
const NODE_SERVICE = "openclaw-node.service";
const serviceEnv = { HOME: SERVICE_HOME };
const strict = { requireEffective: true };
const gatewayArguments = ["/usr/bin/openclaw", "gateway", "run"];
const gatewayUnitPath = `${SERVICE_HOME}/.config/systemd/user/${GATEWAY_SERVICE}`;
const operatorDropIn = `${gatewayUnitPath}.d/operator.conf`;

function gatewayUnit(...directives: string[]) {
  return ["[Service]", "ExecStart=/usr/bin/openclaw gateway run", ...directives];
}

const legacyGatewayArguments = [
  process.execPath,
  fileURLToPath(new URL("../../openclaw.mjs", import.meta.url)),
  "gateway",
];

function legacyCleanupUnit(...directives: string[]): string {
  return legacyGatewayUnit(
    "2026.6.35",
    ...(directives.some((line) => line.startsWith("ExecStart="))
      ? []
      : [
          `ExecStart=${JSON.stringify(process.execPath)} ${JSON.stringify(fileURLToPath(new URL("../../openclaw.mjs", import.meta.url)))} gateway`,
        ]),
    ...directives,
  );
}

function mockMissingBase() {
  return vi
    .spyOn(fs, "readFile")
    .mockRejectedValue(Object.assign(new Error("missing base"), { code: "ENOENT" }));
}

function mockUninstalledManager() {
  vi.spyOn(systemdExec, "execBusctlUser").mockImplementation(async (env, args) => {
    if (args.includes("Version")) {
      return nativeExit(JSON.stringify({ type: "s", data: "252.39" }));
    }
    if (args.includes("org.freedesktop.systemd1.Manager") && args.at(-1) === "Environment") {
      return nativeExit(JSON.stringify({ type: "as", data: [] }));
    }
    if (args.includes("ExecStopPost")) {
      return nativeExit(
        Array.from({ length: 2 }, () => JSON.stringify({ type: "a(sasbttttuii)", data: [] })).join(
          "\n",
        ),
      );
    }
    if (args.includes("RequiredBy")) {
      return nativeExit(
        args
          .slice(args.indexOf("org.freedesktop.systemd1.Unit") + 1)
          .map((name) =>
            JSON.stringify(
              name.endsWith("Action") ? { type: "s", data: "none" } : { type: "as", data: [] },
            ),
          )
          .join("\n"),
      );
    }
    if (
      args.includes("LoadUnit") &&
      [GATEWAY_SERVICE, "clawdbot-gateway.service"].includes(args.at(-1) ?? "")
    ) {
      return nativeExit(
        JSON.stringify({
          type: "o",
          data: [
            `/org/freedesktop/systemd1/unit/${args.at(-1) === GATEWAY_SERVICE ? "openclaw" : "clawdbot"}_2dgateway_2eservice`,
          ],
        }),
      );
    }
    const selected =
      args.includes("GetUnit") || args.includes("LoadUnit")
        ? args.at(-1)
        : env.OPENCLAW_SYSTEMD_UNIT;
    const name = selected ?? "openclaw-gateway-work";
    const unit = name.endsWith(".service") ? name : `${name}.service`;
    return {
      code: 1,
      termination: "exit",
      stdout: "",
      stderr: `Call failed: Unit ${unit} not found.`,
    };
  });
}

function readCommand(options?: Parameters<typeof readServiceCommand>[1]) {
  return readServiceCommand(serviceEnv, options);
}

type ServiceArgs = Parameters<typeof stageSystemdService>[0];
type ServiceOverrides = Omit<
  ServiceArgs,
  "env" | "stdout" | "programArguments" | "workingDirectory"
>;

function serviceArgs(
  env: ServiceArgs["env"],
  kind: "gateway" | "node",
  overrides: ServiceOverrides = {},
): ServiceArgs {
  return {
    env,
    stdout: captureOutput().stdout,
    programArguments: ["/usr/bin/openclaw", kind, "run"],
    workingDirectory: "/tmp",
    ...(kind === "node" ? { environment: { OPENCLAW_SYSTEMD_UNIT: "openclaw-node" } } : {}),
    ...overrides,
  };
}

async function fixture(kind: "gateway" | "node" | "user") {
  const home = tempDirs.make("openclaw-systemd-");
  const stateDir = path.join(home, ".openclaw");
  const env: Record<string, string> = { HOME: home };
  if (kind !== "user") {
    env.OPENCLAW_STATE_DIR = stateDir;
    env.OPENCLAW_SYSTEMD_UNIT = kind === "node" ? "openclaw-node" : "openclaw-gateway-stage-test";
  }
  if (kind === "node") {
    env.OPENCLAW_SERVICE_KIND = kind;
  }
  const unitPath = resolveSystemdUnitPath(env);
  if (kind === "user") {
    await fs.mkdir(path.dirname(unitPath), { recursive: true, mode: 0o755 });
  } else {
    await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  }
  return {
    env,
    stateDir,
    unitPath,
    envFilePath: path.join(stateDir, "gateway.systemd.env"),
    nodeEnvFilePath: path.join(stateDir, "node.systemd.env"),
    stage: (overrides: ServiceOverrides) => {
      queueUserCommands(["status"], ["daemon-reload"]);
      return stageSystemdService(serviceArgs(env, kind === "node" ? kind : "gateway", overrides));
    },
    install: (overrides: ServiceOverrides = {}) =>
      installSystemdService(serviceArgs(env, kind === "node" ? kind : "gateway", overrides)),
  };
}

function requireFirstWrite(write: ReturnType<typeof vi.fn>): string {
  return String(expectDefined(write.mock.calls[0]?.[0], "expected systemd status write"));
}

function expectActions(...actions: string[]) {
  expect(execFileMock.mock.calls.map(([, args]) => args[1])).toEqual(actions);
}

function expectUserCommand(args: string[], ...command: string[]) {
  expect(args).toEqual(["--user", ...command]);
}

function expectMachineCommand(args: string[], user: string, ...command: string[]) {
  expect(args).toEqual(["--machine", `${user}@`, "--user", ...command]);
}

const userCommand = (...command: string[]): ExecFileMock => userResult(nativeExit(), ...command);

function machineCommand(user: string, ...command: string[]): ExecFileMock {
  return nativeResult(["--machine", `${user}@`, "--user", ...command]);
}

function userResult(output: ExecResult, ...command: string[]): ExecFileMock {
  return nativeResult(["--user", ...command], output);
}

function nativeResult(command: string[], output: ExecResult = nativeExit()): ExecFileMock {
  return async (_cmd, args) => {
    expect(args).toEqual(command);
    return output;
  };
}

function userFailure(detail: string, ...command: string[]): ExecFileMock {
  return userResult(failure(detail), ...command);
}

function queueUserCommands(...commands: string[][]) {
  for (const command of commands) {
    execFileMock.mockImplementationOnce(userCommand(...command));
  }
}

function failure(stderr: string, fields: Partial<Omit<ExecResult, "stderr">> = {}): ExecResult {
  return { ...nativeExit("", stderr, 1), ...fields };
}

function mockSystemMarker(name = "openclaw") {
  const sourcePath = `/etc/systemd/system/${name}.service`;
  findSystemGatewayServicesMock.mockResolvedValueOnce([
    {
      platform: "linux",
      label: `${name}.service`,
      detail: `unit: ${sourcePath}`,
      sourcePath,
      scope: "system",
      marker: "openclaw",
    },
  ]);
}

function mockNodeInstallNoMediumFailure(): void {
  queueUserCommands(["status"], ["daemon-reload"]);
  for (const action of ["enable", "disable"]) {
    execFileMock.mockImplementationOnce(
      userFailure("Failed to connect to bus: No medium found", action, NODE_SERVICE),
    );
  }
}

let machineFixtureId = 0;
function mockMachineManager(user: string): NodeJS.ProcessEnv {
  versionFixture.useScenarioResponse = true;
  const runtime = `/fixture/systemd-machine-${++machineFixtureId}`;
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.spyOn(process, "geteuid").mockReturnValue(process.getuid?.() ?? 1000);
  const readFile = fs.readFile.bind(fs);
  vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("/proc/self/fdinfo/")) {
      return "mnt_id: 1\n";
    }
    if (args[0] === "/proc/self/mountinfo") {
      return "1 0 0:1 / / rw - tmpfs tmpfs rw\n";
    }
    return await readFile(...args);
  });
  execFileMock.mockReset().mockImplementation(async (_command, args) => {
    if (args.includes("Version") && !args.includes("--machine")) {
      return failure("Failed to connect to bus: No medium found");
    }
    expect(args.slice(0, 3)).toEqual(["--machine", `${user}@`, "--user"]);
    return nativeExit(args.includes("Version") ? 's "252.39"' : "");
  });
  return {
    USER: user,
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtime}/bus`,
  };
}

function mockEffectiveUid(uid: number) {
  vi.spyOn(process, "geteuid").mockReturnValue(uid);
}

function mockUnit(unitLines: string[], extraFiles: Record<string, string | Error> = {}) {
  return vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
    const pathValue = pathLikeToString(pathname);
    if (pathValue.endsWith(`/${GATEWAY_SERVICE}`)) {
      return unitLines.join("\n");
    }
    const extraFile = extraFiles[pathValue];
    if (typeof extraFile === "string") {
      return extraFile;
    }
    if (extraFile instanceof Error) {
      throw extraFile;
    }
    throw new Error(`unexpected readFile path: ${pathValue}`);
  });
}

function unitProperties(
  params: Pick<
    SystemdManagerSnapshotFixture,
    "fragmentPath" | "dropInPaths" | "needDaemonReload" | "loadState"
  >,
): string {
  return serializeSystemdUnitProperties({
    ...params,
    fragmentPath: params.fragmentPath ?? gatewayUnitPath,
  });
}

function mockProperties(
  output: string | Error,
  unitOutput: string | Error = unitProperties({}),
): void {
  vi.spyOn(systemdExec, "execBusctlUser").mockRestore();
  execFileMock.mockReset();
  execFileMock.mockImplementation(async (_command, args) => {
    const propertyOutput =
      args.includes("LoadUnit") || args.includes("GetUnit")
        ? JSON.stringify({
            type: "o",
            data: ["/org/freedesktop/systemd1/unit/openclaw_2dgateway_2eservice"],
          })
        : args.includes("org.freedesktop.systemd1.Unit")
          ? unitOutput
          : output;
    return propertyOutput instanceof Error
      ? failure(propertyOutput.message)
      : nativeExit(propertyOutput);
  });
}

function mockManager(overrides: Partial<SystemdManagerSnapshotFixture>): void {
  const snapshot = { programArguments: gatewayArguments, ...overrides };
  mockProperties(serviceProperties(snapshot), unitProperties(snapshot));
}

function mockNodeManager(unitPath: string, dropInPaths: string[] = [], inspect = () => {}) {
  mockManager({
    programArguments: ["/usr/bin/openclaw", "node", "run"],
    workingDirectory: "/tmp",
    environment: ["OPENCLAW_SYSTEMD_UNIT=openclaw-node"],
    fragmentPath: unitPath,
    dropInPaths,
  });
  const query = expectDefined(execFileMock.getMockImplementation(), "manager fixture");
  let activated = false;
  execFileMock.mockImplementation(async (command, args, options) => {
    if (command === "systemctl") {
      activated ||= args.includes("restart");
      return nativeExit(args.includes("is-enabled") ? "enabled\n" : "");
    }
    if (activated) {
      inspect();
    }
    return await query(command, args, options);
  });
}

const assertRestartSuccess = async (env: NodeJS.ProcessEnv) => {
  const { write, stdout } = captureOutput();
  await restartSystemdService({ stdout, env });
  expect(write).toHaveBeenCalledTimes(1);
  expect(requireFirstWrite(write)).toContain("Restarted systemd service");
};

let testFixtureId = 0;
beforeEach(() => {
  vi.restoreAllMocks();
  execFileMock.mockReset();
  vi.spyOn(fs, "access").mockImplementation(async (pathname, mode) => {
    if (/^\/(?:etc|usr\/lib|lib)\/systemd\/system\//.test(pathLikeToString(pathname))) {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }
    return access(pathname, mode);
  });
  findSystemGatewayServicesMock.mockReset().mockResolvedValue([]);
  const runtime = `/fixture/systemd-test-${++testFixtureId}`;
  vi.stubEnv("XDG_RUNTIME_DIR", runtime);
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", `unix:path=${runtime}/bus`);
  versionFixture.useScenarioResponse = false;
  versionFixture.useLegacyStateResponse = false;
  versionFixture.useManagerEnvironmentResponse = false;
  versionFixture.useLegacyStopScopeResponse = false;
  versionFixture.useLegacyShutdownResponse = false;
  versionFixture.useLegacyManagerVersionResponse = false;
  versionFixture.useStateIdentityResponse = false;
  existsSync.mockReset();
  existsSync.mockReturnValue(false);
  systemOwnership.mockReset().mockResolvedValue();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("discovers the default private runtime directory from the effective UID", async () => {
  versionFixture.useScenarioResponse = true;
  mockEffectiveUid(1002);
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  const runtimeDir = "/run/user/1002";
  existsSync.mockImplementation((file) => file === `${runtimeDir}/systemd/private`);
  vi.spyOn(await import("./systemd-peer-native.js"), "openSystemdUserManager").mockResolvedValue({
    query: async (args) => {
      expect(args.at(-1)).toBe("Version");
      return ["252.39"];
    },
    close: async () => {},
    verify: () => {},
  });
  execFileMock.mockImplementation(async (_cmd, args, opts) => {
    if (args.includes("Version")) {
      expect(args).toContain("--auto-start=no");
      return failure("Failed to connect to bus");
    }
    expectUserCommand(args, "status");
    expect(opts?.env).toMatchObject({
      XDG_RUNTIME_DIR: runtimeDir,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${runtimeDir}/systemd/private`,
    });
    return nativeExit();
  });
  await expect(
    isSystemdUserServiceAvailable({
      USER: "debian",
      XDG_RUNTIME_DIR: undefined,
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus-stale",
    }),
  ).resolves.toBe(true);
});

it.each(["access-denied", "missing-file", "manager-denied", "not-found"] as const)(
  "distinguishes absence from failed enablement inspection: %s",
  async (scenario) => {
    let env: NodeJS.ProcessEnv = { HOME: MANAGED_HOME };
    if (scenario === "missing-file") {
      vi.spyOn(fs, "access").mockRejectedValueOnce(
        Object.assign(new Error("missing unit"), { code: "ENOENT" }),
      );
    } else {
      vi.spyOn(fs, "access").mockResolvedValue(undefined);
    }
    if (scenario === "access-denied") {
      execFileMock.mockResolvedValue(
        failure("spawn systemctl EACCES", { errorCode: "EACCES", termination: "error" }),
      );
    } else if (scenario === "manager-denied") {
      env = { ...env, ...mockMachineManager("debian") };
      const probe = expectDefined(execFileMock.getMockImplementation(), "manager fixture");
      execFileMock.mockImplementation(async (command, args, options) => {
        if (args.includes("Version")) {
          return await probe(command, args, options);
        }
        expectMachineCommand(args, "debian", "is-enabled", GATEWAY_SERVICE);
        return failure("permission denied");
      });
    } else if (scenario === "not-found") {
      env = { ...env, OPENCLAW_PROFILE: "work", OPENCLAW_SYSTEMD_UNIT: " custom-unit.service " };
      execFileMock.mockImplementationOnce(
        userResult(
          failure("Command failed: systemctl --user is-enabled custom-unit.service", {
            code: 4,
            stdout: "not-found\n",
          }),
          "is-enabled",
          "custom-unit.service",
        ),
      );
    }
    const enabled = isSystemdServiceEnabled({ env });
    if (scenario === "access-denied") {
      await expect(enabled).rejects.toMatchObject({ reason: "service-manager-access-denied" });
    } else if (scenario === "manager-denied") {
      await expect(enabled).rejects.toThrow(
        "systemctl --user is-enabled: exit 1; permission denied",
      );
    } else {
      await expect(enabled).resolves.toBe(false);
      if (scenario === "missing-file") {
        expect(execFileMock).not.toHaveBeenCalled();
      } else {
        expect(fs.access).toHaveBeenCalledWith(
          `${MANAGED_HOME}/.config/systemd/user/custom-unit.service`,
        );
      }
    }
  },
);
describe("system-scope gateway unit detection (openclaw#87577)", () => {
  function mockUnitFileLayout(layout: { user?: boolean; system?: string | false }) {
    vi.spyOn(fs, "access").mockImplementation(async (target) => {
      const p = pathLikeToString(target);
      if ((layout.user && p.includes("/.config/systemd/user/")) || p === layout.system) {
        return;
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
  }

  it("does not treat a custom marker-owned system gateway as dueling with the user unit", async () => {
    mockUnitFileLayout({ user: true, system: false });
    mockSystemMarker("openclaw-rescue");
    const installation = await findSystemdGatewayInstallation({ HOME: MANAGED_HOME });
    expect(installation.kind).toBe("user");
    expect(formatDuelingScopesWarning(installation, 18789)).toBeNull();
  });

  it("formatDuelingScopesWarning renders remediation only for the dueling state", () => {
    const warning = formatDuelingScopesWarning(
      {
        kind: "dueling",
        user: {
          scope: "user",
          unitName: GATEWAY_SERVICE,
          unitPath: `${MANAGED_HOME}/.config/systemd/user/${GATEWAY_SERVICE}`,
        },
        system: {
          scope: "system",
          unitName: GATEWAY_SERVICE,
          unitPath: "/etc/systemd/system/openclaw-gateway.service",
        },
      },
      18789,
    );
    expect(warning).toContain("/.config/systemd/user/openclaw-gateway.service");
    expect(warning).toContain("/etc/systemd/system/openclaw-gateway.service");
    expect(warning).toContain("18789");
    expect(warning).toContain(
      "Run `openclaw doctor` interactively to inspect both scopes and review supported cleanup.",
    );
    expect(warning).not.toContain("rm ");
    expect(warning).not.toContain("disable --now");
  });

  it("does not adopt a system Gateway while inspecting the node service", async () => {
    mockUnitFileLayout({ system: false });
    mockSystemMarker();
    await expect(
      findInstalledSystemdGatewayScope({
        HOME: MANAGED_HOME,
        OPENCLAW_SERVICE_KIND: "node",
        OPENCLAW_SYSTEMD_UNIT: "openclaw-node",
      }),
    ).resolves.toBeNull();
  });

  it("isSystemdServiceEnabled queries the marker-owned custom system unit name", async () => {
    mockUnitFileLayout({ system: false });
    mockSystemMarker();
    execFileMock.mockImplementationOnce(
      nativeResult(["is-enabled", "openclaw.service"], nativeExit("enabled\n")),
    );
    await expect(isSystemdServiceEnabled({ env: { HOME: MANAGED_HOME } })).resolves.toBe(true);
  });

  it.each([false, true])("restarts system-scope units only as root (root=%s)", async (root) => {
    mockUnitFileLayout({ system: root ? "/etc/systemd/system/openclaw-gateway.service" : false });
    if (!root) {
      mockSystemMarker();
    }
    mockEffectiveUid(root ? 0 : 1000);
    if (root) {
      for (const action of ["reset-failed", "restart"]) {
        execFileMock.mockImplementationOnce(nativeResult([action, GATEWAY_SERVICE]));
      }
    }
    const { stdout, write } = captureOutput();
    const operation = restartSystemdService({ stdout, env: { HOME: MANAGED_HOME } });
    if (root) {
      await expect(operation).resolves.toEqual({ outcome: "completed" });
      expect(requireFirstWrite(write)).toContain("Restarted systemd service");
    } else {
      await expect(operation).rejects.toThrow(
        /openclaw\.service is a system-scope unit; run `sudo systemctl restart openclaw\.service` to restart it \(\/etc\/systemd\/system\/openclaw\.service\)/,
      );
      expect(execFileMock).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    }
  });
});

describe("readSystemdServiceRuntime", () => {
  beforeEach(() => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  });

  it.each(["availability", "command", "recorded-command"] as const)(
    "preserves unsettled native cleanup from runtime %s inspection",
    async (source) => {
      const error = new CommandProcessCleanupError();
      if (source === "command") {
        mockMissingBase();
      }
      execFileMock.mockImplementation(async (_command, args) => {
        if (source === "availability" || !args.includes("status")) {
          throw error;
        }
        return nativeExit();
      });

      await expect(
        readRuntime(
          { HOME: MANAGED_HOME },
          source === "availability"
            ? {
                systemdReadTarget: {
                  scope: "user",
                  unitName: GATEWAY_SERVICE,
                  unitPath: "/unused/openclaw-gateway.service",
                },
              }
            : source === "recorded-command"
              ? { commandInspection: { kind: "unavailable", error } }
              : undefined,
        ),
      ).rejects.toBe(error);
    },
  );

  it("does not hide a native ownership refusal as unknown runtime status", async () => {
    const error = new ServiceOwnershipRefusalError("systemd-manager-changed");
    versionFixture.useScenarioResponse = true;
    existsSync.mockImplementation((file) => pathLikeToString(file).endsWith("/systemd/private"));
    execFileMock.mockResolvedValue(failure("manager unavailable"));
    vi.spyOn(await import("./systemd-peer-native.js"), "openSystemdUserManager").mockRejectedValue(
      error,
    );

    await expect(
      readRuntime(
        { HOME: MANAGED_HOME },
        {
          systemdReadTarget: {
            scope: "user",
            unitName: GATEWAY_SERVICE,
            unitPath: "/unused/openclaw-gateway.service",
          },
        },
      ),
    ).rejects.toBe(error);
  });

  async function readRuntimeFromShowOutput(output: string) {
    execFileMock
      .mockReset()
      .mockImplementationOnce(userCommand("status"))
      .mockResolvedValueOnce(nativeExit(`LoadState=loaded\n${output}`));
    return await readRuntime({ HOME: MANAGED_HOME }, { commandInspection: { kind: "present" } });
  }

  it.each([
    {
      name: "activating/auto-restart is not stopped",
      output: "ActiveState=activating\nSubState=auto-restart\nMainPID=0",
      expected: { status: "unknown", state: "activating", subState: "auto-restart" },
    },
    {
      name: "inactive state rejects malformed numeric metrics",
      output:
        "ActiveState=inactive\nSubState=dead\nMainPID=42abc\nExecMainStatus=2ms\nExecMainCode=exited\nTasksCurrent=42abc\nMemoryCurrent=11GB",
      expected: {
        status: "stopped",
        pid: undefined,
        lastExitStatus: undefined,
        lastExitReason: "exited",
        systemd: { tasksCurrent: undefined, memoryCurrent: undefined },
      },
    },
  ])("reads native runtime state: $name", async ({ output, expected }) => {
    expect(await readRuntimeFromShowOutput(output)).toMatchObject(expected);
  });

  it.each(["absent", "unavailable"] as const)(
    "uses the recorded %s definition verdict without a competing show classification",
    async (kind) => {
      execFileMock.mockReset().mockImplementationOnce(userCommand("status"));
      const runtime = await readRuntime(
        { HOME: MANAGED_HOME },
        {
          commandInspection:
            kind === "absent"
              ? { kind }
              : { kind, error: new Error("definition-inspection-secret-canary") },
        },
      );
      if (kind === "absent") {
        expect(runtime).toEqual({
          status: "stopped",
          missingUnit: true,
          systemd: {
            transport: {
              kind: "session-bus",
              address: process.env.DBUS_SESSION_BUS_ADDRESS,
              runtimeDir: process.env.XDG_RUNTIME_DIR,
            },
          },
        });
      } else {
        expect(runtime).toMatchObject({
          status: "unknown",
          inspectionFailure: {
            detail: "SERVICE_DEFINITION_UNKNOWN: Service definition cannot be safely inspected.",
          },
        });
        expect(JSON.stringify(runtime)).not.toContain("secret-canary");
        expect(runtime.missingUnit).not.toBe(true);
      }
      expect(execFileMock).toHaveBeenCalledOnce();
    },
  );

  it("keeps unexpected systemctl failures visible", async () => {
    const detail = "Permission denied while reading systemd state";
    execFileMock
      .mockImplementationOnce(userCommand("status"))
      .mockResolvedValueOnce(failure(detail));

    await expect(
      readRuntime({ HOME: MANAGED_HOME }, { commandInspection: { kind: "present" } }),
    ).resolves.toMatchObject({
      status: "unknown",
      inspectionReason: undefined,
      inspectionFailure: {
        detail: expect.stringContaining(`systemctl --user show: exit 1; ${detail}`),
      },
      missingUnit: false,
    });
  });

  it("does not call an installed unit missing when systemd reports not-found", async () => {
    vi.spyOn(fs, "access").mockImplementation(async (target) => {
      if (target !== "/etc/systemd/system/openclaw-gateway.service") {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
    });
    execFileMock.mockResolvedValueOnce(
      nativeExit("LoadState=not-found\nActiveState=inactive\nSubState=dead"),
    );
    await expect(
      readRuntime({ HOME: MANAGED_HOME }, { commandInspection: { kind: "present" } }),
    ).resolves.toMatchObject({
      status: "unknown",
      missingUnit: false,
    });
  });
});

describe("readSystemdServiceExecStart", () => {
  it("preserves unsettled cleanup instead of returning a managed command fallback", async () => {
    mockUnit(gatewayUnit());
    const error = new CommandProcessCleanupError();
    execFileMock.mockImplementationOnce(() => {
      throw error;
    });

    await expect(readCommand()).rejects.toBe(error);
  });

  it.each(["uid", "revoked-before", "revoked-load", "manager-change"] as const)(
    "reads a collected definition only with current recovery ownership (%s)",
    async (fault) => {
      mockUnit(gatewayUnit());
      let loaded = false;
      let owners = 0;
      const assertCurrent = vi.fn(() => {
        if (fault === "revoked-before" || (fault === "revoked-load" && loaded)) {
          throw new Error("source/executor revoked");
        }
      });
      execFileMock.mockImplementation(async (_command, args) => {
        let output: string;
        if (args.includes("GetUnit")) {
          const detail = `Call failed: Unit ${GATEWAY_SERVICE} not loaded.`;
          return failure(detail);
        }
        if (args.includes("GetNameOwner")) {
          output = JSON.stringify({
            type: "s",
            data: [++owners > 1 && fault === "manager-change" ? ":1.99" : ":1.42"],
          });
        } else if (args.includes("GetConnectionUnixUser")) {
          output = JSON.stringify({ type: "u", data: [2001] });
        } else if (args.includes("LoadUnit")) {
          loaded = true;
          output = JSON.stringify({
            type: "o",
            data: ["/org/freedesktop/systemd1/unit/openclaw_2dgateway_2eservice"],
          });
        } else if (args.includes("org.freedesktop.systemd1.Unit")) {
          output = unitProperties({});
        } else {
          output = serviceProperties({ programArguments: gatewayArguments });
        }
        return nativeExit(output);
      });
      const observed = readCommand({
        requireEffective: true,
        requireLoaded: true,
        loadForInspection: { managerUid: fault === "uid" ? 2002 : 2001, assertCurrent },
      });
      await expect(observed).rejects.toThrow();
      expect(loaded).toBe(!["uid", "revoked-before"].includes(fault));
      expect(assertCurrent).toHaveBeenCalled();
      expect(
        execFileMock.mock.calls.every(
          (call) =>
            (!call[1].includes("--json=short") || call[1].includes("--auto-start=no")) &&
            !call[1].some((arg) => /^(Start|Restart|Enable|Stop)Unit/.test(arg)),
        ),
      ).toBe(true);
    },
  );

  it("does not activate an unloaded global definition", async () => {
    execFileMock.mockReset();
    mockMissingBase();
    execFileMock.mockImplementation(async (_command, args) => {
      if (args.includes("GetUnitFileState")) {
        return nativeExit(JSON.stringify({ type: "s", data: ["disabled"] }));
      }
      const message = `Call failed: Unit ${GATEWAY_SERVICE} not loaded.`;
      return failure(message);
    });
    await expect(readCommand({ ...strict, requireLoaded: true })).rejects.toThrow(
      "could not be inspected",
    );
    expect(
      execFileMock.mock.calls.every(
        (call) => call[1].includes("GetUnit") || call[1].includes("GetUnitFileState"),
      ),
    ).toBe(true);
    expect(execFileMock.mock.calls.some((call) => call[1].includes("GetUnitFileState"))).toBe(true);
  });

  it("strictly distinguishes a missing base unit from an unreadable existing unit", async () => {
    execFileMock.mockResolvedValue(failure(`Call failed: Unit ${GATEWAY_SERVICE} not found.`));
    vi.spyOn(fs, "readFile").mockRejectedValueOnce(
      Object.assign(new Error("missing service"), { code: "ENOENT" }),
    );
    await expect(readCommand(strict)).resolves.toBeNull();
    expect(execFileMock).toHaveBeenCalledWith(
      "busctl",
      expect.arrayContaining(["LoadUnit", GATEWAY_SERVICE]),
      expect.anything(),
    );

    vi.mocked(fs.readFile).mockRejectedValueOnce(
      Object.assign(new Error("unreadable-service-secret-canary"), { code: "EACCES" }),
    );
    await expect(readCommand(strict)).rejects.toThrow(
      `${SERVICE_HOME}/.config/systemd/user/${GATEWAY_SERVICE}`,
    );
  });

  it("reads a global user fragment instead of the local managed base", async () => {
    const fragmentPath = `/etc/systemd/user/${GATEWAY_SERVICE}`;
    const dropInPaths = [`/etc/systemd/user/${GATEWAY_SERVICE}.d/10-operator.conf`];
    vi.spyOn(fs, "readFile").mockImplementation(async (file) => {
      if (file === "/etc/systemd/user/gateway.env") {
        return "OWNER=global\n";
      }
      return "[Service]\nExecStart=/usr/bin/managed gateway\n";
    });
    mockManager({
      programArguments: ["/opt/operator/openclaw", "gateway", "run"],
      fragmentPath,
      dropInPaths,
      environmentFiles: [["/etc/systemd/user/gateway.env", false]],
      needDaemonReload: true,
    });

    await expect(readCommand(strict)).resolves.toEqual({
      programArguments: ["/opt/operator/openclaw", "gateway", "run"],
      ...environmentSnapshot({ OWNER: ["global", "file"] }),
      sourcePath: fragmentPath,
      definitionPaths: [fragmentPath, ...dropInPaths],
      reloadPending: true,
    });
  });

  it("accepts manager LoadState=not-found before reading service properties", async () => {
    mockUnit(gatewayUnit());
    mockProperties(
      new Error("must not inspect a missing service"),
      unitProperties({ fragmentPath: "", loadState: "not-found" }),
    );
    await expect(readCommand(strict)).resolves.toBeNull();
  });

  it.each([
    { name: "wrong property types", output: JSON.stringify({ type: "s", data: "bad" }) },
    { name: "malformed LoadUnit", loaded: JSON.stringify({ type: "o", data: [] }) },
  ])("strictly rejects $name with a missing local base", async ({ output, loaded }) => {
    mockMissingBase();
    mockProperties(
      output ?? serviceProperties({ programArguments: ["/usr/bin/openclaw", "gateway"] }),
    );
    if (loaded) {
      execFileMock.mockResolvedValueOnce(nativeExit(loaded));
    }
    await expect(readCommand(strict)).rejects.toThrow();
    if (output) {
      await expect(readCommand()).resolves.toBeNull();
    }
  });

  it("enforces only active EnvironmentFile inputs (EACCES)", async () => {
    const inactive = `${SERVICE_HOME}/.openclaw/retired.env`;
    const active = `${SERVICE_HOME}/.openclaw/current.env`;
    const dropIn = `${SERVICE_HOME}/.config/systemd/user/${GATEWAY_SERVICE}.d/environment.conf`;
    mockUnit(gatewayUnit(`EnvironmentFile=${inactive}`), {
      [inactive]: Object.assign(new Error("retired environment unavailable"), { code: "EACCES" }),
      [active]: "ACTIVE_VALUE=current\n",
      [dropIn]: `[Service]\nEnvironmentFile=\nEnvironmentFile=${active}\n`,
    });
    mockManager({
      environmentFiles: [
        [active, false],
        [inactive, true],
      ],
      dropInPaths: [dropIn],
    });
    await expect(readCommand(strict)).resolves.toMatchObject({
      environment: { ACTIVE_VALUE: "current" },
      sourcePath: gatewayUnitPath,
      definitionPaths: [gatewayUnitPath, dropIn],
      managedOverrides: { environment: { keys: ["ACTIVE_VALUE"], resetFiles: true } },
    });
    mockManager({
      environmentFiles: [[inactive, false]],
    });
    await expect(readCommand(strict)).rejects.toThrow("retired environment unavailable");
  });

  it("reports one manager-effective command snapshot while retaining the managed base definition", async () => {
    const effectiveArguments = ["/opt/operator/openclaw", "gateway", "run"];
    const managedEnvironmentFile = `${SERVICE_HOME}/.openclaw/managed.env`;
    const effectiveEnvironmentFile = `${SERVICE_HOME}/.openclaw/operator.env`;
    const dropInPath = operatorDropIn;
    mockUnit(
      gatewayUnit(
        "WorkingDirectory=/srv/managed-openclaw",
        "Environment=BASE_INLINE=base BASE_SHARED=inline",
        `EnvironmentFile=${managedEnvironmentFile}`,
      ),
      {
        [managedEnvironmentFile]: "BASE_SHARED=file\nBASE_FILE=base\n",
        [dropInPath]: [
          "[Unit]",
          "WorkingDirectory=/ignored-unit-section",
          "[Service]",
          "ExecStart=",
          "ExecStart=/opt/operator/openclaw gateway run",
          "WorkingDirectory=/srv/operator-openclaw",
          "Environment=",
          "Environment=INLINE=inline \\",
          " SHARED=inline REMOVE_NAME=inline REMOVE_EXACT=inline",
          "EnvironmentFile=",
          `EnvironmentFile=${effectiveEnvironmentFile}`,
          "UnsetEnvironment=REMOVE_NAME REMOVE_EXACT=matching KEEP_EXACT=wrong",
        ].join("\n"),
        [effectiveEnvironmentFile]: [
          "SHARED=file",
          "FILE_ONLY=file",
          "REMOVE_NAME=file",
          "REMOVE_EXACT=matching",
          "KEEP_EXACT=actual",
        ].join("\n"),
      },
    );
    mockManager({
      programArguments: effectiveArguments,
      workingDirectory: "!/srv/operator-openclaw",
      environment: ["INLINE=inline", "SHARED=inline", "REMOVE_NAME=inline", "REMOVE_EXACT=inline"],
      environmentFiles: [[effectiveEnvironmentFile, false]],
      unsetEnvironment: ["REMOVE_NAME", "REMOVE_EXACT=matching", "KEEP_EXACT=wrong"],
      dropInPaths: [dropInPath],
    });
    let elapsed = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const execute = expectDefined(execFileMock.getMockImplementation(), "manager command fixture");
    let calls = 0;
    execFileMock.mockImplementation((...args) => {
      const response = execute(...args);
      elapsed += [100, 300, 0][calls++] ?? 0;
      return response;
    });

    const command = await readCommand({ timeoutMs: 1200, ...strict, requireLoaded: true });

    expect(command).toMatchObject({
      programArguments: effectiveArguments,
      workingDirectory: "/srv/operator-openclaw",
      ...environmentSnapshot({
        INLINE: ["inline", "inline"],
        SHARED: ["file", "inline-and-file"],
        FILE_ONLY: ["file", "file"],
        KEEP_EXACT: ["actual", "file"],
      }),
      managedDefinition: {
        programArguments: gatewayArguments,
        workingDirectory: "/srv/managed-openclaw",
        ...environmentSnapshot({
          BASE_INLINE: ["base", "inline"],
          BASE_SHARED: ["file", "inline-and-file"],
          BASE_FILE: ["base", "file"],
        }),
      },
      managedOverrides: {
        launcher: "command",
        environment: {
          keys: ["INLINE", "SHARED", "REMOVE_NAME", "REMOVE_EXACT", "FILE_ONLY", "KEEP_EXACT"],
          resetInline: true,
          resetFiles: true,
        },
      },
      sourcePath: gatewayUnitPath,
    });
    expect(execFileMock.mock.calls.map((call) => call[2]?.timeout)).toEqual([400, 550, 800]);
    expect(execFileMock.mock.calls.some((call) => call[1].includes("LoadUnit"))).toBe(false);
  });

  it("reports a working-directory override without a pending manager reload", async () => {
    const dropInPath = operatorDropIn;
    mockUnit(gatewayUnit(), {
      [dropInPath]: "[Service]\nWorkingDirectory=/srv/operator-openclaw",
    });
    mockManager({
      workingDirectory: "/srv/operator-openclaw",
      dropInPaths: [dropInPath],
      needDaemonReload: false,
    });

    const command = await readCommand();

    expect(command?.reloadPending).toBeUndefined();
    expect(command?.managedOverrides).toEqual({ launcher: "working-directory" });
  });

  it("retains loaded drop-in ownership after a backslash comment even when values equal the base", async () => {
    const comment = "# operator note \\";
    const dropInPath = operatorDropIn;
    mockUnit(
      gatewayUnit(
        "WorkingDirectory=/srv/openclaw",
        "Environment=OPENCLAW_GATEWAY_TOKEN=shared NODE_COMPILE_CACHE=/tmp/cache",
      ),
      {
        [dropInPath]: [
          "[Service]",
          comment,
          "ExecStart=",
          comment,
          "ExecStart=/usr/bin/openclaw gateway run",
          comment,
          "WorkingDirectory=/srv/openclaw",
          comment,
          "Environment=OPENCLAW_GATEWAY_TOKEN=shared NODE_COMPILE_CACHE=/tmp/cache",
        ].join("\n"),
      },
    );
    mockManager({
      workingDirectory: "/srv/openclaw",
      environment: ["OPENCLAW_GATEWAY_TOKEN=shared", "NODE_COMPILE_CACHE=/tmp/cache"],
      dropInPaths: [dropInPath],
    });

    const command = await readCommand();

    expect(command).toMatchObject({
      managedDefinition: { environment: { OPENCLAW_GATEWAY_TOKEN: "shared" } },
      managedOverrides: {
        launcher: "command",
        environment: { keys: ["OPENCLAW_GATEWAY_TOKEN", "NODE_COMPILE_CACHE"] },
      },
    });
  });

  it("preserves managed removals while clearing superseded drop-in ownership in directive order", async () => {
    const firstDropIn = `${SERVICE_HOME}/.config/systemd/user/${GATEWAY_SERVICE}.d/10-file.conf`;
    const resetDropIn = `${SERVICE_HOME}/.config/systemd/user/${GATEWAY_SERVICE}.d/20-reset.conf`;
    const operatorEnv = `${SERVICE_HOME}/.openclaw/operator.env`;
    mockUnit(gatewayUnit("Environment=FOO=base BAR=base", "UnsetEnvironment=BAR"), {
      [firstDropIn]: `[Service]\nEnvironmentFile=${operatorEnv}\n`,
      [resetDropIn]: "[Service]\nEnvironmentFile=\nUnsetEnvironment=FOO\nUnsetEnvironment=\n",
      [operatorEnv]: "FOO=operator\n",
    });
    mockManager({
      environment: ["FOO=base", "BAR=base"],
      dropInPaths: [firstDropIn, resetDropIn],
    });

    const command = await readCommand();

    expect(command).toMatchObject({
      programArguments: gatewayArguments,
      ...environmentSnapshot({ FOO: ["base", "inline"], BAR: ["base", "inline"] }),
      managedDefinition: { environment: { FOO: "base" } },
      managedOverrides: { environment: { keys: ["BAR"], resetFiles: true } },
      sourcePath: gatewayUnitPath,
    });
  });

  it("falls back to the coherent managed snapshot when pending reload state is malformed", async () => {
    const properties = unitProperties({}).replace(
      JSON.stringify({ type: "b", data: false }),
      JSON.stringify({ type: "b", data: "false" }),
    );
    mockUnit(
      gatewayUnit("WorkingDirectory=/srv/managed-openclaw", "Environment=MANAGED_VALUE=base"),
    );
    mockProperties(
      serviceProperties({
        programArguments: ["/opt/operator/openclaw", "gateway", "run"],
        environment: ["OPERATOR_VALUE=effective"],
      }),
      properties,
    );

    await expect(readCommand(strict)).rejects.toThrow();
    expect(execFileMock.mock.calls[0]?.[2]?.timeout).toBeLessThanOrEqual(Math.floor(5_000 / 3));
    const managedDefinition = {
      programArguments: gatewayArguments,
      workingDirectory: "/srv/managed-openclaw",
      ...environmentSnapshot({ MANAGED_VALUE: ["base", "inline"] }),
    };
    await expect(readCommand()).resolves.toMatchObject({
      ...managedDefinition,
      managedDefinition,
      managedOverrides: { launcher: "command", environment: true },
    });
  });

  it("applies managed directive resets before ordered environment assignments and removals", async () => {
    const staleFile = `${SERVICE_HOME}/.openclaw/stale.env`;
    const readFileSpy = mockUnit(
      gatewayUnit(
        "Environment=STALE_INLINE=discarded",
        "Environment=",
        'Environment=PLAIN=first "QUOTED=value with spaces" REPEATED=first \\',
        "  # ignored continuation comment",
        "  CONTINUED=second-line",
        "Environment='REPEATED=last value' INLINE_FILE=inline REMOVE_NAME=inline REMOVE_EXACT=inline KEEP_MISMATCH=inline",
        `EnvironmentFile=${staleFile}`,
        "EnvironmentFile=",
        "EnvironmentFile=-%h/.openclaw/optional-missing.env",
        "EnvironmentFile=%h/.openclaw/required-missing.env",
        "EnvironmentFile=%h/.openclaw/first.env",
        "EnvironmentFile=%h/.openclaw/.env",
        "EnvironmentFile=%h/.openclaw/second env.env",
        "UnsetEnvironment=PLAIN",
        "UnsetEnvironment=",
        "UnsetEnvironment=REMOVE_NAME",
        'UnsetEnvironment="REMOVE_EXACT=final value" KEEP_MISMATCH=wrong-value',
      ),
      {
        [staleFile]: "STALE_FILE=discarded\n",
        [`${SERVICE_HOME}/.openclaw/first.env`]: "FILE_ONLY=overridden\n",
        [`${SERVICE_HOME}/.openclaw/.env`]: [
          "INLINE_FILE=file",
          "FILE_ONLY=from-file",
          "REMOVE_NAME=file",
          "REMOVE_EXACT=final value",
          "KEEP_MISMATCH=file",
        ].join("\n"),
        [`${SERVICE_HOME}/.openclaw/second env.env`]: [
          "# comment",
          "; another comment",
          'SYMBOLS="symbol \\" \\\\ \\$ \\`"',
          'MIXED_API_KEY="55\\"55" "FIVE" cinco',
          'UNQUOTED_QUOTES_API_KEY=foo"bar"',
        ].join("\n"),
      },
    );
    mockProperties(new Error("systemd manager unavailable"));

    const command = await readCommand();

    const expected = environmentSnapshot({
      PLAIN: ["first", "inline"],
      QUOTED: ["value with spaces", "inline"],
      CONTINUED: ["second-line", "inline"],
      REPEATED: ["last value", "inline"],
      INLINE_FILE: ["file", "inline-and-file"],
      FILE_ONLY: ["from-file", "file"],
      KEEP_MISMATCH: ["file", "inline-and-file"],
      SYMBOLS: ['symbol " \\ $ `', "file"],
      MIXED_API_KEY: ['55"55FIVEcinco', "file"],
      UNQUOTED_QUOTES_API_KEY: ['foo"bar"', "file"],
    });
    expect(command?.environment).toEqual(expected.environment);
    expect(command?.environmentValueSources).toEqual(expected.environmentValueSources);
    expect(readFileSpy).not.toHaveBeenCalledWith(staleFile, "utf8");
  });
});

describe("stageSystemdService", () => {
  beforeEach(mockUninstalledManager);

  it.skipIf(process.platform === "win32")("publishes the unit in XDG_CONFIG_HOME", async () => {
    const { env, stateDir, stage } = await fixture("gateway");
    env.XDG_CONFIG_HOME = path.join(stateDir, ".xdg-config");

    await stage({});

    const unit = path.join(env.XDG_CONFIG_HOME, "systemd/user/openclaw-gateway-stage-test.service");
    expect(await fs.readFile(unit, "utf8")).toContain("ExecStart=/usr/bin/openclaw gateway run");
  });

  it("removes legacy gateway version metadata after a backslash comment without restarting", async () => {
    const comment = "# operator note \\";
    const { env, unitPath } = await fixture("gateway");
    await writeUnit(
      unitPath,
      [
        "[Unit]",
        "Description=OpenClaw Gateway (v2026.7.1-2)",
        "",
        "[Service]",
        comment,
        "ExecStart=/usr/bin/openclaw gateway run",
        "Environment=OPENCLAW_SERVICE_MARKER=openclaw \\",
        "  # managed stamps span physical lines",
        "  OPENCLAW_SERVICE_KIND=gateway",
        'Environment=OPENCLAW_SERVICE_VERSION=2026.7.1-2 "OTHER_SETTING=kept value %h/%%h"',
        "Environment=OPENCLAW_GATEWAY_PORT=18789",
        "",
      ].join("\n"),
    );
    execFileMock.mockImplementationOnce(userCommand("daemon-reload"));

    await expect(refreshMetadata(env, 5_000)).resolves.toBe(true);

    const unit = await fs.readFile(unitPath, "utf8");
    expect(unit).toContain("Description=OpenClaw Gateway\n");
    expect(unit).toContain('Environment="OTHER_SETTING=kept value %h/%%h"');
    expect(unit).toContain("Environment=OPENCLAW_GATEWAY_PORT=18789");
    expect(unit).not.toContain("OPENCLAW_SERVICE_VERSION");
    expect(unit.split("\n")).toContain("ExecStart=/usr/bin/openclaw gateway run");
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("leaves an unsafe legacy unit intact for full installer regeneration", async () => {
    const { env, unitPath } = await fixture("gateway");
    const previous = legacyGatewayUnit("2026.6.35", "ExecStart=/usr/bin/openclaw gateway");
    await writeUnit(unitPath, previous);
    await fs.chmod(unitPath, 0o664);

    await expect(refreshMetadata(env, 5_000)).resolves.toBe(false);

    await expectFiles({ [unitPath]: { contents: previous, mode: 0o664 } });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each([
    ["reset managed markers", true, undefined],
    ["ownership refused before publication", false, 0],
    ["ownership refused after publication", false, 2],
  ] as const)("preserves legacy metadata: %s", async (_name, reset, admitted) => {
    const { env, unitPath } = await fixture("gateway");
    const previous = legacyGatewayUnit("2026.7.1-2", ...(reset ? ["Environment="] : []));
    await writeUnit(unitPath, previous);
    if (admitted !== undefined) {
      for (let index = 0; index < admitted; index++) {
        systemOwnership.mockResolvedValueOnce();
      }
      systemOwnership.mockRejectedValueOnce(new Error("system ownership"));
      await expect(refreshMetadata(env, 5_000)).rejects.toThrow("system ownership");
    } else {
      await expect(refreshMetadata(env, 5_000)).resolves.toBe(false);
      expect(systemOwnership).not.toHaveBeenCalled();
    }
    await expect(fs.readFile(unitPath, "utf8")).resolves.toBe(previous);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each([
    [0, "unit", "system scope owns openclaw-gateway-stage-test.service"],
    [1, "none", "system ownership appeared"],
    [2, "both", "system ownership appeared"],
    [3, "none", "system ownership appeared before activation"],
  ] as const)(
    "preserves prior files when system ownership refuses publication at checkpoint %s",
    async (checkpoint, existing, error) => {
      const { env, unitPath, envFilePath } = await fixture("gateway");
      const previous = "[Unit]\nDescription=Previous gateway\n";
      const previousEnv = "OPENCLAW_GATEWAY_TOKEN=previous-token\n";
      if (existing !== "none") {
        await writeUnit(unitPath, previous, existing === "both" ? 0o400 : 0o644);
      }
      if (existing === "both") {
        await fs.writeFile(envFilePath, previousEnv, { encoding: "utf8", mode: 0o400 });
        await Promise.all([fs.chmod(unitPath, 0o400), fs.chmod(envFilePath, 0o400)]);
      }
      queueUserCommands(["status"]);
      for (let index = 0; index < checkpoint; index++) {
        systemOwnership.mockResolvedValueOnce();
      }
      if (checkpoint === 3) {
        systemOwnership.mockRejectedValue(new Error(error));
      } else {
        systemOwnership.mockRejectedValueOnce(new Error(error));
      }
      const withToken = checkpoint === 1 || checkpoint === 2;
      const args = serviceArgs(env, "gateway", {
        environment: {
          OPENCLAW_GATEWAY_PORT: "18789",
          ...(withToken ? { OPENCLAW_GATEWAY_TOKEN: "new-token" } : {}),
        },
        ...(withToken ? { environmentValueSources: { OPENCLAW_GATEWAY_TOKEN: "file" } } : {}),
      });
      await expect(
        (checkpoint === 3 ? installSystemdService : stageSystemdService)(args),
      ).rejects.toThrow(error);
      if (existing === "none") {
        await expectFiles({ [unitPath]: null });
      } else {
        await expectFiles({ [unitPath]: previous });
      }
      if (existing === "both") {
        await expectFiles({
          [unitPath]: { contents: previous, mode: 0o400 },
          [envFilePath]: { contents: previousEnv, mode: 0o400 },
        });
      } else if (checkpoint < 2) {
        await expectFiles({ [envFilePath]: null });
      }
      if (checkpoint === 0) {
        await expectFiles({ [`${unitPath}.bak`]: null });
        expect(systemOwnership).toHaveBeenCalledWith("openclaw-gateway-stage-test.service");
      }
      if (checkpoint === 3) {
        expect(execFileMock).toHaveBeenCalledTimes(1);
      }
    },
  );

  it("round-trips file-backed secrets without adopting operator overrides", async () => {
    const { stage, env, unitPath, envFilePath } = await fixture("gateway");
    const dropInPath = `${unitPath}.d/operator.conf`;
    await writeUnit(dropInPath, "[Service]\nEnvironment=OPERATOR=kept\n");
    await stage({
      environment: {
        OPENAI_API_KEY: "file-backed-key",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "OPENAI_API_KEY",
      },
      environmentValueSources: { OPENAI_API_KEY: "file" },
    });
    await expectFiles({ [envFilePath]: "OPENAI_API_KEY=file-backed-key\n" });
    expect(await fs.readFile(unitPath, "utf8")).not.toContain("file-backed-key");
    mockManager({
      fragmentPath: unitPath,
      dropInPaths: [dropInPath],
      environment: ["OPENCLAW_SERVICE_MANAGED_ENV_KEYS=OPENAI_API_KEY", "OPERATOR=kept"],
      environmentFiles: [[envFilePath, false]],
    });
    const command = await readServiceCommand(env, strict);
    expect(command).toMatchObject({
      ...environmentSnapshot({
        OPENAI_API_KEY: ["file-backed-key", "file"],
        OPERATOR: ["kept", "inline"],
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: ["OPENAI_API_KEY", "inline"],
      }),
      managedDefinition: { environment: { OPENAI_API_KEY: "file-backed-key" } },
      managedOverrides: { environment: { keys: ["OPERATOR"] } },
    });
    expect(command?.managedDefinition?.environment?.OPERATOR).toBeUndefined();
  });

  it("stages node values and reloads metadata without activating the unit", async () => {
    const { env, unitPath, envFilePath, nodeEnvFilePath } = await fixture("gateway");
    const legacyGatewayEnvFile = "OPENCLAW_GATEWAY_TOKEN=stale-token\n";
    await fs.writeFile(envFilePath, legacyGatewayEnvFile, { encoding: "utf8", mode: 0o600 });
    await writeUnit(nodeEnvFilePath, "OPENCLAW_GATEWAY_TOKEN=stale-node-token\n", 0o600);
    queueUserCommands(["status"], ["daemon-reload"]);
    await stageSystemdService(
      serviceArgs(env, "node", {
        environment: { OPENCLAW_GATEWAY_PORT: "18789", OPENCLAW_SERVICE_KIND: "node" },
        environmentValueSources: { OPENCLAW_GATEWAY_TOKEN: "file" },
      }),
    );
    expectActions("status", "daemon-reload");
    const unit = await fs.readFile(unitPath, "utf8");
    expect(unit).not.toContain("EnvironmentFile=");
    await expectFiles({ [nodeEnvFilePath]: "", [envFilePath]: legacyGatewayEnvFile });
  });

  it("protects tokenless gateway units and backups from legacy credentials", async () => {
    const { stage, unitPath } = await fixture("gateway");
    await writeUnit(
      unitPath,
      [
        "[Service]",
        "# operator note \\",
        "ExecStart=/opt/operator/openclaw gateway run --operator-flag",
        "# operator note \\",
        "Environment=OPENCLAW_GATEWAY_TOKEN=legacy-token CUSTOM_SETTING=kept \\",
        "  # legacy installer note",
        "  OPENCLAW_GATEWAY_PASSWORD=legacy-password",
        "Environment=OPENCLAW_GATEWAY_TOKEN=token-only-line",
        "Environment='OPENCLAW_GATEWAY_TOKEN=single-quoted-token' FROM_SINGLE=kept",
        "Environment=",
        "Environment=FILE_ONLY_SECRET=old-file-value",
      ].join("\n"),
    );
    await fs.chmod(unitPath, 0o644);
    await stage({
      environment: { OPENCLAW_GATEWAY_PORT: "18789", FILE_ONLY_SECRET: "fresh-file-value" },
      environmentValueSources: { FILE_ONLY_SECRET: "file" },
    });

    const [unit, backup, unitStat, backupStat] = await Promise.all([
      fs.readFile(unitPath, "utf8"),
      fs.readFile(`${unitPath}.bak`, "utf8"),
      fs.stat(unitPath),
      fs.stat(`${unitPath}.bak`),
    ]);
    for (const contents of [unit, backup]) {
      expect(contents).not.toContain("OPENCLAW_GATEWAY_TOKEN");
      expect(contents).not.toContain("OPENCLAW_GATEWAY_PASSWORD");
    }
    expect(backup.split("\n")).toContain(
      "ExecStart=/opt/operator/openclaw gateway run --operator-flag",
    );
    expect(backup).toContain("CUSTOM_SETTING=kept");
    expect(backup.split("\n")).toContain("Environment=FROM_SINGLE=kept");
    expect(backup.split("\n")).toContain("Environment=");
    expect(backup).not.toContain("FILE_ONLY_SECRET");
    expect(unit).not.toContain("fresh-file-value");
    expect(unitStat.mode & 0o777).toBe(0o600);
    expect(backupStat.mode & 0o777).toBe(0o600);
  });

  it("restores an orphan backup when later staging fails", async () => {
    const { stage, unitPath } = await fixture("gateway");
    const backupPath = `${unitPath}.bak`;
    const previous =
      "[Service]\nEnvironment=OPENCLAW_GATEWAY_TOKEN=legacy-token CUSTOM_SETTING=kept\n";
    await writeUnit(backupPath, previous, 0o640);
    await fs.chmod(backupPath, 0o640);
    await expect(
      stage({
        environment: {
          OPENCLAW_GATEWAY_PORT: "18789",
          OPENCLAW_GATEWAY_TOKEN: "invalid\nmultiline",
        },
        environmentValueSources: { OPENCLAW_GATEWAY_TOKEN: "file" },
      }),
    ).rejects.toThrow("systemd EnvironmentFile values must be single-line");

    await expectFiles({ [backupPath]: { contents: previous, mode: 0o640 }, [unitPath]: null });
  });

  it("clears stale inline-managed keys from env file on re-stage (#76860)", async () => {
    const { stage, stateDir, unitPath, envFilePath } = await fixture("gateway");
    await writeUnit(
      unitPath,
      "[Service]\nExecStart=/usr/bin/openclaw gateway run\nEnvironment=OPENCLAW_SERVICE_MANAGED_ENV_KEYS=STALE_MANAGED_KEY\n",
    );
    await writeUnit(
      envFilePath,
      [
        "OPENCLAW_GATEWAY_TOKEN=stale-gateway-token",
        "OPENROUTER_API_KEY=or-operator-key",
        "NODE_OPTIONS=--require=/tmp/stale-preload.cjs",
        "STALE_MANAGED_KEY=stale-managed",
      ].join("\n") + "\n",
      0o600,
    );

    await writeUnit(
      path.join(stateDir, ".env"),
      "LLM_API_KEY=dotenv-key\nOPENCLAW_GATEWAY_TOKEN=stale-token\ntoString=dotenv-string\n",
      0o600,
    );

    await stage({
      environment: {
        OPENCLAW_GATEWAY_TOKEN: "fresh-gateway-token",
        LLM_API_KEY: "dotenv-key",
        constructor: "inline-constructor",
        toString: "dotenv-string",
        OPENROUTER_API_KEY: "or-operator-key",
        NODE_OPTIONS: "",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "OPENCLAW_GATEWAY_TOKEN",
      },
      environmentValueSources: {
        OPENCLAW_GATEWAY_TOKEN: "inline-and-file",
        LLM_API_KEY: "inline",
        OPENROUTER_API_KEY: "file",
        NODE_OPTIONS: "inline",
        OPENCLAW_SERVICE_MANAGED_ENV_KEYS: "inline",
      },
    });

    const [unit, envFile] = await Promise.all([
      fs.readFile(unitPath, "utf8"),
      fs.readFile(envFilePath, "utf8"),
    ]);
    expect(envFile).toContain("OPENROUTER_API_KEY=or-operator-key");
    for (const key of [
      "OPENCLAW_GATEWAY_TOKEN",
      "NODE_OPTIONS",
      "STALE_MANAGED_KEY",
      "LLM_API_KEY",
    ]) {
      expect(envFile).not.toContain(key);
    }
    expect(unit).toContain("Environment=NODE_OPTIONS=\n");
    expect(unit).toContain("Environment=OPENCLAW_GATEWAY_TOKEN=fresh-gateway-token");
    expect(unit).toContain("Environment=constructor=inline-constructor");
    expect(unit).not.toContain("Environment=toString=dotenv-string");
    expect(unit).not.toContain("Environment=OPENROUTER_API_KEY=or-operator-key");
    expect(unit).not.toContain("Environment=LLM_API_KEY=dotenv-key");
  });

  it("keeps an operator secret that merely shares a name absent from state-dir .env (#88274)", async () => {
    const { stage, stateDir, unitPath, envFilePath } = await fixture("gateway");
    await writeUnit(
      envFilePath,
      [
        "ANTHROPIC_API_KEY=sk-ant-operator-secret",
        "LOWERCASE_LITERAL_API_KEY=$ecret123",
        "LLM_API_KEY=$SECRET_FROM_SHELL",
        "STALE_ABSENT_KEY=$SECRET_FROM_SHELL",
        "UNRESOLVED_INLINE_KEY=$SECRET_FROM_SHELL",
        "ESCAPED_LITERAL_API_KEY=\\$SECRET_FROM_SHELL",
        "SINGLE_QUOTED_LITERAL_API_KEY='$SECRET_FROM_SHELL'",
        'DOUBLE_QUOTED_LITERAL_API_KEY="$SECRET_FROM_SHELL"',
      ].join("\n") + "\n",
      0o600,
    );

    await writeUnit(path.join(stateDir, ".env"), "LLM_API_KEY=${UNRESOLVED}\n", 0o600);

    await stage({
      environment: {
        OPENCLAW_GATEWAY_PORT: "18789",
        UNRESOLVED_INLINE_KEY: "$SECRET_FROM_SHELL",
      },
      environmentValueSources: { UNRESOLVED_INLINE_KEY: "inline-and-file" },
    });

    const envFile = await fs.readFile(envFilePath, "utf8");
    expect(envFile).toContain("ANTHROPIC_API_KEY=sk-ant-operator-secret");
    expect(envFile).toContain('LOWERCASE_LITERAL_API_KEY="\\$ecret123"');
    for (const key of ["ESCAPED_LITERAL", "SINGLE_QUOTED_LITERAL", "DOUBLE_QUOTED_LITERAL"]) {
      expect(envFile).toContain(`${key}_API_KEY="\\$SECRET_FROM_SHELL"`);
    }
    for (const key of ["LLM_API_KEY", "STALE_ABSENT_KEY", "UNRESOLVED_INLINE_KEY"]) {
      expect(envFile).not.toContain(key);
    }
    expect(await fs.readFile(unitPath, "utf8")).not.toContain("UNRESOLVED_INLINE_KEY");
  });
});

describe("systemd service install and uninstall", () => {
  beforeEach(mockUninstalledManager);

  it("preserves disabled autostart when installing a node unit", async () => {
    const { install, unitPath } = await fixture("node");
    queueUserCommands(["status"], ["daemon-reload"], ["restart", NODE_SERVICE]);

    await install({ preserveAutoStart: true, description: "OpenClaw Node Host" });

    const unit = await fs.readFile(unitPath, "utf8");
    expect(unitPath).toMatch(/openclaw-node\.service$/);
    expect(unit).toContain("Description=OpenClaw Node Host");
    expect(unit).toContain("openclaw node run");
    expect(unit).not.toContain("OPENCLAW_SERVICE_VERSION");
  });

  it.each([
    ["an equal-valued launcher override", "ExecStart=/usr/bin/openclaw node run", true],
    ["an environment-only override", "Environment=NODE_COMPILE_CACHE=/tmp/cache", false],
  ] as const)(
    "warns after installation only when %s controls the effective launcher",
    async (_name, directive, shouldWarn) => {
      const { install, unitPath } = await fixture("node");
      const dropInPath = path.join(`${unitPath}.d`, "operator.conf");
      await writeUnit(dropInPath, `[Service]\n${directive}\n`);
      await writeUnit(unitPath, "[Service]\nExecStart=/usr/bin/openclaw node run\n");
      mockNodeManager(unitPath, [dropInPath]);
      const warn = vi.fn();

      await install({ warn });

      if (shouldWarn) {
        expect(warn).toHaveBeenCalledWith(
          "Systemd drop-in overrides the managed service command or working directory; inspect, update, or remove the drop-in because reinstalling the base unit does not change the effective launcher.",
        );
      } else {
        expect(warn).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["ordinary", "cleanup"] as const)(
    "keeps post-install inspection failures distinct: %s",
    async (kind) => {
      const { env, unitPath } = await fixture("node");
      await writeUnit(unitPath, "[Service]\nExecStart=/usr/bin/openclaw node run\n");
      const inspectionError =
        kind === "cleanup"
          ? new CommandProcessCleanupError()
          : new Error("fixture optional inspection failure");
      let failed = false;
      mockNodeManager(unitPath, [], () => {
        failed = true;
        throw inspectionError;
      });
      const { write, stdout } = captureOutput();
      const operation = installSystemdService({
        ...serviceArgs(env, "node", { warn: vi.fn() }),
        stdout,
      });

      if (kind === "ordinary") {
        await expect(operation).resolves.toEqual({ unitPath });
        expect(write).toHaveBeenCalled();
      } else {
        await expect(operation).rejects.toBe(inspectionError);
        expect(write).not.toHaveBeenCalled();
      }
      expect(failed).toBe(true);
    },
  );

  it("retries enable after reloading again when systemd cannot see the written unit yet", async () => {
    const { install } = await fixture("node");
    queueUserCommands(["status"], ["daemon-reload"]);
    execFileMock.mockImplementationOnce(
      userResult(
        failure("Unit file openclaw-node.service does not exist."),
        "enable",
        NODE_SERVICE,
      ),
    );
    queueUserCommands(["daemon-reload"], ["enable", NODE_SERVICE], ["restart", NODE_SERVICE]);
    await install();
  });

  it("does not retry an interrupted restart reporting a missing unit (signal)", async () => {
    const { install } = await fixture("node");
    execFileMock.mockResolvedValue(nativeExit());
    queueUserCommands(["status"], ["daemon-reload"], ["enable", NODE_SERVICE]);
    execFileMock.mockImplementationOnce(
      userResult(
        failure("Unit file openclaw-node.service does not exist.", { termination: "signal" }),
        "restart",
        NODE_SERVICE,
      ),
    );

    await expect(install()).rejects.toThrow("systemctl restart failed:");
    expectActions(
      "status",
      "daemon-reload",
      "enable",
      "restart",
      "daemon-reload",
      "disable",
      "stop",
    );
  });

  it("surfaces install activation user-bus failures as systemd unavailable errors", async () => {
    const { install } = await fixture("node");
    vi.spyOn(os, "userInfo").mockImplementation(() => {
      throw new Error("no user info");
    });
    mockNodeInstallNoMediumFailure();

    await expect(install()).rejects.toThrow(
      "systemctl --user unavailable: Failed to connect to bus: No medium found",
    );

    expect(execFileMock.mock.calls.map(([, args]) => args)).toEqual([
      ["--user", "status"],
      ["--user", "daemon-reload"],
      ["--user", "enable", NODE_SERVICE],
      ["--user", "daemon-reload"],
    ]);
  });

  it("preserves a pending legacy launcher change before current-unit reload", async () => {
    const { env, unitPath } = await fixture("user");
    const legacy = path.join(path.dirname(unitPath), "clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(unitPath, "[Service]\n");
    await writeUnit(legacy, definition);
    let reloadPending = true;
    const originalReadCommand = readSystemdServiceExecStartNative;
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockImplementation(
      async (readEnv, options) =>
        readEnv.OPENCLAW_SYSTEMD_UNIT === "clawdbot-gateway.service"
          ? {
              programArguments: legacyGatewayArguments,
              sourcePath: legacy,
              ...(reloadPending ? { reloadPending: true as const } : {}),
            }
          : readEnv.OPENCLAW_SYSTEMD_UNIT === GATEWAY_SERVICE
            ? { programArguments: gatewayArguments, sourcePath: unitPath }
            : originalReadCommand(readEnv, options),
    );
    execFileMock.mockImplementation(async (_command, args) => {
      if (args.includes("disable") && args.includes(GATEWAY_SERVICE)) {
        reloadPending = false;
      }
      return nativeExit();
    });

    await expect(uninstallSystemdService({ env, stdout: captureOutput().stdout })).rejects.toThrow(
      "retry uninstall before deleting Gateway data",
    );

    await expectFiles({ [unitPath]: "[Service]\n", [legacy]: definition });
    expect(execFileMock).not.toHaveBeenCalledWith(
      "systemctl",
      ["--user", "--root=/", "disable", "--no-reload", "clawdbot-gateway.service"],
      expect.anything(),
    );
  });

  it.each([true, false])(
    "removes clawdbot-gateway with current unit present: %s",
    async (current) => {
      const { env, unitPath } = await fixture("user");
      const name = "clawdbot-gateway.service";
      const legacy = path.join(path.dirname(unitPath), name);
      await writeUnit(legacy, legacyCleanupUnit());
      const originalReadCommand = readSystemdServiceExecStartNative;
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockImplementation(
        async (readEnv, options) =>
          readEnv.OPENCLAW_SYSTEMD_UNIT === name
            ? { programArguments: legacyGatewayArguments, sourcePath: legacy }
            : readEnv.OPENCLAW_SYSTEMD_UNIT === GATEWAY_SERVICE
              ? { programArguments: gatewayArguments, sourcePath: unitPath }
              : originalReadCommand(readEnv, options),
      );
      if (current) {
        await writeUnit(unitPath, "[Service]\n");
      }
      execFileMock.mockImplementation(async (_command, args) =>
        !current && args.includes("GetUnit") && args.at(-1) === GATEWAY_SERVICE
          ? failure(`Call failed: Unit ${GATEWAY_SERVICE} not loaded.`)
          : nativeExit(),
      );

      await uninstallSystemdService({ env, stdout: captureOutput().stdout });

      const disable = ["--user", "--root=/", "disable", "--no-reload", name];
      expect(execFileMock).toHaveBeenCalledWith("systemctl", disable, expect.anything());
      await expectFiles({ [unitPath]: null, [legacy]: null });
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["definition", "drop-in", "transitive", "specifier", "plain"])(
    "preserves a foreign legacy companion during current-unit uninstall (%s)",
    async (source) => {
      const { env, unitPath } = await fixture("user");
      const unitDir = path.dirname(unitPath);
      const legacy = path.join(unitDir, "clawdbot-gateway.service");
      const loginLink = path.join(unitDir, "default.target.wants/clawdbot-gateway.service");
      const foreign = "[Service]\nExecStart=/usr/bin/sleep infinity\n";
      const dropIn = `${unitPath}.d/companion.conf`;
      const companion = `[Install]\nAlso=${source === "transitive" ? "bridge.service" : source === "specifier" ? "clawdbot-%j.service" : "clawdbot-gateway.service"}\n`;
      const definition = `[Service]\nExecStart=/usr/bin/openclaw gateway run\n${source !== "drop-in" && source !== "plain" ? companion : ""}`;
      await writeUnit(unitPath, definition);
      await writeUnit(legacy, foreign);
      await fs.mkdir(path.dirname(loginLink), { recursive: true });
      await fs.symlink("../clawdbot-gateway.service", loginLink);
      if (source === "drop-in") {
        await writeUnit(dropIn, companion);
      }
      if (source === "transitive") {
        await writeUnit(
          path.join(unitDir, "bridge.service"),
          "[Install]\nAlso=clawdbot-gateway.service\n",
        );
      }
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: gatewayArguments,
        sourcePath: unitPath,
        definitionPaths: source === "drop-in" ? [unitPath, dropIn] : [unitPath],
      });
      execFileMock.mockImplementation(async (_command, args) => {
        if (source !== "plain" && args.includes("disable") && args.includes(GATEWAY_SERVICE)) {
          await fs.unlink(loginLink);
        }
        return nativeExit();
      });

      const removal = uninstallSystemdService({ env, stdout: captureOutput().stdout });
      if (source === "plain") {
        await expect(removal).resolves.toBeUndefined();
      } else {
        await expect(removal).rejects.toThrow("while preserving other services");
      }
      await expectFiles({ [unitPath]: source === "plain" ? null : definition, [legacy]: foreign });
      await expect(fs.readlink(loginLink)).resolves.toBe("../clawdbot-gateway.service");
    },
  );

  it("retains an unloaded shared companion before any current-unit mutation", async () => {
    const { env, stateDir, unitPath } = await fixture("user");
    const foreign = path.join(stateDir, "shared/clawdbot-gateway.service");
    const link = path.join(
      path.dirname(unitPath),
      "inactive.target.wants/clawdbot-gateway.service",
    );
    const definition =
      "[Service]\nExecStart=/usr/bin/openclaw gateway run\n[Install]\nAlso=clawdbot-gateway.service\n";
    await writeUnit(unitPath, definition);
    await writeUnit(foreign, "[Service]\nExecStart=/usr/bin/sleep infinity\n");
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(foreign, link);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: gatewayArguments,
      sourcePath: unitPath,
      definitionPaths: [unitPath],
    });
    execFileMock.mockImplementation(async (_command, args) => {
      if (args.includes("disable")) {
        await fs.unlink(link);
      }
      return nativeExit();
    });

    await expect(uninstallSystemdService({ env, stdout: captureOutput().stdout })).rejects.toThrow(
      "Also=",
    );

    await expectFiles({ [unitPath]: definition });
    await expect(fs.readlink(link)).resolves.toBe(foreign);
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("stop") || args.includes("disable")),
    ).toBe(false);
  });

  it
    .skipIf(process.platform === "win32")
    .each([
      "ExecStop",
      "ExecStopPost",
      "RequiredBy",
      "FailureAction",
      "StopWhenUnneeded",
      "owned-legacy",
      "safe",
    ])("preflights all current-unit removal effects (%s)", async (effect) => {
    const { env, stateDir, unitPath } = await fixture("user");
    const safe = effect === "safe";
    const ownedLegacy = effect === "owned-legacy";
    const unitDir = path.dirname(unitPath);
    const legacy = path.join(unitDir, "clawdbot-gateway.service");
    const foreign = ownedLegacy ? path.join(unitDir, "foreign.service") : legacy;
    const foreignName = path.basename(foreign);
    const link = path.join(unitDir, "default.target.wants", foreignName);
    const data = path.join(stateDir, "workspace/retained.txt");
    const foreignDefinition = "[Service]\nExecStart=/usr/bin/sleep infinity\n";
    const legacyDefinition = ownedLegacy ? legacyCleanupUnit() : foreignDefinition;
    const currentObject = "/org/freedesktop/systemd1/unit/openclaw_2dgateway_2eservice";
    const dependency = safe ? "network-online.target" : foreignName;
    const hook = ownedLegacy ? "ExecStopPost" : effect;
    const definition = buildSystemdUnit({ programArguments: gatewayArguments }).replace(
      "[Service]\n",
      "[Service]\nUnsetEnvironment=NODE_COMPILE_CACHE OPENCLAW_NO_RESPAWN\n" +
        (hook === "ExecStop" || hook === "ExecStopPost"
          ? hook + "=/usr/bin/systemctl --user disable " + foreignName + "\n"
          : ""),
    );
    await writeUnit(unitPath, definition);
    await writeUnit(legacy, legacyDefinition);
    await writeUnit(legacy + ".bak", "retained recovery bytes");
    if (ownedLegacy) {
      await writeUnit(foreign, foreignDefinition);
    }
    await writeUnit(data, "retained workspace bytes");
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink("../" + foreignName, link);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockImplementation(
      async (readEnv) =>
        readEnv.OPENCLAW_SYSTEMD_UNIT === "clawdbot-gateway.service"
          ? { programArguments: legacyGatewayArguments, sourcePath: legacy }
          : {
              programArguments: gatewayArguments,
              sourcePath: unitPath,
              definitionPaths: [unitPath],
            },
    );
    const manager = vi.mocked(systemdExec.execBusctlUser);
    const query = expectDefined(manager.getMockImplementation(), "manager fixture");
    manager.mockImplementation(async (readEnv, args, ...rest) => {
      if (args.includes(currentObject) && args.includes("ExecStopPost")) {
        return nativeExit(
          ["ExecStop", "ExecStopPost"]
            .map((name) =>
              JSON.stringify({
                type: "a(sasbttttuii)",
                data:
                  name === hook
                    ? [
                        [
                          "/usr/bin/systemctl",
                          ["systemctl", "--user", "disable", foreignName],
                          false,
                          0,
                          0,
                          0,
                          0,
                          0,
                          0,
                          0,
                        ],
                      ]
                    : [],
              }),
            )
            .join("\n"),
        );
      }
      if (args.includes(currentObject) && args.includes("RequiredBy")) {
        return nativeExit(
          args
            .slice(args.indexOf("org.freedesktop.systemd1.Unit") + 1)
            .map((name) =>
              JSON.stringify({
                type: name.endsWith("Action") ? "s" : "as",
                data: name.endsWith("Action")
                  ? name === effect
                    ? "exit"
                    : "none"
                  : name === effect || ((effect === "StopWhenUnneeded" || safe) && name === "Wants")
                    ? [dependency]
                    : [],
              }),
            )
            .join("\n"),
        );
      }
      if (
        args.includes("GetUnit") &&
        args.at(-1) === dependency &&
        (safe || effect === "StopWhenUnneeded")
      ) {
        return nativeExit(
          JSON.stringify({ type: "o", data: ["/org/freedesktop/systemd1/unit/dependency"] }),
        );
      }
      if (args.includes("GetUnitProcesses") && args.at(-1) === dependency) {
        return nativeExit(JSON.stringify({ type: "a(sus)", data: [[]] }));
      }
      if (args.includes("StopWhenUnneeded")) {
        return nativeExit(JSON.stringify({ type: "b", data: !safe }));
      }
      return await query(readEnv, args, ...rest);
    });
    execFileMock.mockImplementation(async (_command, args) => {
      if (!safe && args.includes("stop") && args.includes(GATEWAY_SERVICE)) {
        await fs.unlink(link);
      }
      return nativeExit();
    });

    const removal = uninstallSystemdService({ env, stdout: captureOutput().stdout });
    if (safe) {
      await expect(removal).resolves.toBeUndefined();
    } else {
      await expect(removal).rejects.toThrow("while preserving other services");
    }
    await expectFiles({
      [unitPath]: safe ? null : definition,
      [legacy]: legacyDefinition,
      [legacy + ".bak"]: "retained recovery bytes",
      [foreign]: foreignDefinition,
      [data]: "retained workspace bytes",
    });
    await expect(fs.readlink(link)).resolves.toBe("../" + foreignName);
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("stop") || args.includes("disable")),
    ).toBe(safe);
  });

  it.skipIf(process.platform === "win32").each(["foreign-link", "foreign-directory"])(
    "retains an unbounded default current-unit effect (%s)",
    async (kind) => {
      const { env, stateDir, unitPath } = await fixture("user");
      const shared = path.join(stateDir, "other/systemd/user", GATEWAY_SERVICE);
      const selected = kind === "foreign-directory" ? shared : unitPath;
      const link = path.join(path.dirname(unitPath), "default.target.wants", GATEWAY_SERVICE);
      const definition = "[Service]\nExecStart=/usr/bin/openclaw gateway run\n";
      await writeUnit(unitPath, definition);
      await writeUnit(shared, definition);
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(shared, link);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: gatewayArguments,
        sourcePath: selected,
        definitionPaths: [selected],
      });
      execFileMock.mockImplementation(async (_command, args) => {
        if (args.includes("disable")) {
          await fs.unlink(link);
        }
        return nativeExit(args.includes("--property=FragmentPath") ? selected : "");
      });

      await expect(
        uninstallSystemdService({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow("enablement links could affect another service");

      await expectFiles({ [unitPath]: definition, [shared]: definition });
      await expect(fs.readlink(link)).resolves.toBe(shared);
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("stop") || args.includes("disable"),
        ),
      ).toBe(false);
    },
  );

  it.each(["explicit", "named", "node"])(
    "keeps explicitly selected uninstall behavior unchanged (%s)",
    async (selection) => {
      const { env } = await fixture("user");
      if (selection === "named") {
        env.OPENCLAW_PROFILE = "work";
      } else {
        env.OPENCLAW_SYSTEMD_UNIT = selection === "node" ? "openclaw-node" : "custom-gateway";
      }
      if (selection === "node") {
        env.OPENCLAW_SERVICE_KIND = "node";
      }
      const unitPath = resolveSystemdUnitPath(env);
      const legacy = path.join(path.dirname(unitPath), "clawdbot-gateway.service");
      const foreign = "[Service]\nExecStart=/usr/bin/sleep infinity\n";
      await writeUnit(unitPath, "[Install]\nAlso=clawdbot-gateway.service\n");
      await writeUnit(legacy, foreign);
      execFileMock.mockResolvedValue(nativeExit());

      await uninstallSystemdService({ env, stdout: captureOutput().stdout });

      await expectFiles({ [unitPath]: null, [legacy]: foreign });
      expect(execFileMock).toHaveBeenCalledWith(
        "systemctl",
        ["--user", "disable", "--now", path.basename(unitPath)],
        expect.anything(),
      );
    },
  );

  it("disables and removes the installed legacy profile unit", async () => {
    const { env, unitPath } = await fixture("user");
    env.OPENCLAW_PROFILE = "work";
    const name = "openclaw-work.service";
    const installed = path.join(path.dirname(unitPath), name);
    const legacy = path.join(path.dirname(unitPath), "clawdbot-gateway.service");
    await writeUnit(legacy, "[Service]\n");
    await writeUnit(installed, legacyGatewayUnit("2026.6.35"));
    execFileMock.mockResolvedValue(nativeExit());

    await uninstallSystemdService({ env, stdout: captureOutput().stdout });

    const disable = ["--user", "disable", "--now", name];
    expect(execFileMock).toHaveBeenCalledWith("systemctl", disable, expect.anything());
    await expectFiles({ [installed]: null, [legacy]: "[Service]\n" });
  });

  it("removes an explicitly selected manager-reported unit rather than a stale shell-path unit", async () => {
    const { env, stateDir, unitPath } = await fixture("user");
    env.OPENCLAW_SYSTEMD_UNIT = GATEWAY_SERVICE;
    const installed = path.join(stateDir, "custom config/systemd/user", GATEWAY_SERVICE);
    await writeUnit(installed, "[Service]\nExecStart=/usr/bin/sleep infinity\n");
    await writeUnit(`${installed}.bak`, "previous definition");
    await writeUnit(unitPath, "stale shell-path definition");
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(args.includes("--property=FragmentPath") ? `${installed}\n` : ""),
    );

    await uninstallSystemdService({ env, stdout: captureOutput().stdout });

    await expectFiles({ [installed]: null, [`${installed}.bak`]: null });
    await expect(fs.readFile(unitPath, "utf8")).resolves.toBe("stale shell-path definition");
    expect(execFileMock).toHaveBeenCalledWith(
      "systemctl",
      ["--user", "disable", "--now", GATEWAY_SERVICE],
      expect.anything(),
    );
    expect(execFileMock.mock.calls.some(([, args]) => args[1] === "stop")).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "removes an authored mask without deleting /dev/null",
    async () => {
      const { env, unitPath } = await fixture("user");
      await fs.symlink("/dev/null", unitPath);
      execFileMock.mockImplementation(async (_command, args) =>
        nativeExit(args.includes("--property=FragmentPath") ? "/dev/null\n" : ""),
      );

      await uninstallSystemdService({ env, stdout: captureOutput().stdout });

      await expect(fs.lstat(unitPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await fs.stat("/dev/null")).isCharacterDevice()).toBe(true);
    },
  );

  it("keeps a shared template when uninstalling one instance", async () => {
    const { env, unitPath } = await fixture("user");
    env.OPENCLAW_SYSTEMD_UNIT = "openclaw@prod";
    const template = path.join(path.dirname(unitPath), "openclaw@.service");
    await writeUnit(template, "shared template");
    await writeUnit(`${template}.bak`, "previous shared template");
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(args.includes("--property=FragmentPath") ? `${template}\n` : ""),
    );

    await uninstallSystemdService({ env, stdout: captureOutput().stdout });

    await expect(fs.readFile(template, "utf8")).resolves.toBe("shared template");
    await expect(fs.readFile(`${template}.bak`, "utf8")).resolves.toBe("previous shared template");
  });

  it("does not suppress an unconfirmed bare missing-unit error for node", async () => {
    const { env, unitPath } = await fixture("node");
    const unitName = NODE_SERVICE;
    const backup = legacyGatewayUnit("2026.6.35");
    await writeUnit(`${unitPath}.bak`, backup);
    execFileMock.mockImplementation(async (_command, args) =>
      args.includes("disable")
        ? failure(`Failed to disable unit: Unit ${unitName} does not exist.`)
        : args[1] === "stop"
          ? failure("stop job failed")
          : nativeExit(),
    );

    await expect(uninstallSystemdService({ env, stdout: captureOutput().stdout })).rejects.toThrow(
      "systemctl disable failed:",
    );
    await expectFiles({ [`${unitPath}.bak`]: backup });
    expect(execFileMock.mock.calls.some(([, args]) => args[1] === "stop")).toBe(false);
  });

  it.each(["absent", "quiescent", "active", "pending-job", "lingering-process", "unavailable"])(
    "preserves a missing default unit and its backup when manager state is %s",
    async (state) => {
      const { env, unitPath } = await fixture("user");
      const backup = "unverified previous definition";
      await writeUnit(`${unitPath}.bak`, backup);
      vi.spyOn(systemdExec, "execBusctlUser").mockRestore();
      execFileMock.mockImplementation(async (_command, args) => {
        if (args.includes("GetUnit") && args.at(-1) === GATEWAY_SERVICE) {
          return state === "absent"
            ? failure(`Call failed: Unit ${GATEWAY_SERVICE} not loaded.`)
            : state === "unavailable"
              ? failure("Access denied")
              : nativeExit(
                  JSON.stringify({
                    type: "o",
                    data: ["/org/freedesktop/systemd1/unit/openclaw_2dgateway_2eservice"],
                  }),
                );
        }
        if (args.includes("--property=LoadState,ActiveState,MainPID,Job")) {
          return nativeExit(
            `LoadState=not-found\nActiveState=${state === "active" ? "active" : "inactive"}\nMainPID=${state === "active" ? "123" : "0"}\nJob=${state === "pending-job" ? "7" : ""}\n`,
          );
        }
        if (args.includes("GetUnitProcesses")) {
          return nativeExit(
            JSON.stringify({
              type: "a(sus)",
              data: [state === "lingering-process" ? [["/fixture", 321, "worker"]] : []],
            }),
          );
        }
        return nativeExit();
      });
      const removal = uninstallSystemdService({ env, stdout: captureOutput().stdout });
      if (state === "absent" || state === "quiescent") {
        await expect(removal).resolves.toBeUndefined();
      } else {
        await expect(removal).rejects.toThrow();
      }
      await expectFiles({ [unitPath]: null, [`${unitPath}.bak`]: backup });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(false);
    },
  );

  it("refuses to remove the unit when systemctl disable fails", async () => {
    const detail =
      "Failed to disable unit: Access denied.\nUnit openclaw-node.service is not active.";
    const { env, unitPath, nodeEnvFilePath } = await fixture("node");
    await writeUnit(unitPath, "[Unit]\nDescription=OpenClaw Node\n");
    await writeUnit(nodeEnvFilePath, "OPENCLAW_GATEWAY_TOKEN=preserved-token\n", 0o600);
    execFileMock
      .mockImplementationOnce(userCommand("status"))
      .mockImplementationOnce(
        userCommand("show", "--property=FragmentPath", "--value", NODE_SERVICE),
      )
      .mockImplementationOnce(userFailure(detail, "disable", "--now", NODE_SERVICE));

    const { stdout } = captureOutput();

    await expect(uninstallSystemdService({ env, stdout })).rejects.toThrow(
      `systemctl disable failed: ${detail}`,
    );
    await expect(fs.readFile(unitPath, "utf8")).resolves.toContain("OpenClaw Node");
    await expect(fs.readFile(nodeEnvFilePath, "utf8")).resolves.toContain("preserved-token");
  });

  it("keeps missing or inactive systemd unit removal idempotent", async () => {
    const detail = "Failed to stop openclaw-node.service: Unit openclaw-node.service not loaded.";
    const { env } = await fixture("node");
    execFileMock
      .mockImplementationOnce(userCommand("status"))
      .mockImplementationOnce(
        userCommand("show", "--property=FragmentPath", "--value", NODE_SERVICE),
      )
      .mockImplementationOnce(userFailure(detail, "disable", "--now", NODE_SERVICE));

    const { write, stdout } = captureOutput();

    await expect(uninstallSystemdService({ env, stdout })).resolves.toBeUndefined();
    expect(requireFirstWrite(write)).toContain("Systemd service not found");
  });

  it.each([
    "operator-values",
    "password-only",
    "unlink-refused",
    "read-refused",
    "reload-failed",
  ] as const)(
    "uninstalls the selected node unit and cleans credentials only after removal: %s",
    async (scenario) => {
      const { env, unitPath, nodeEnvFilePath } = await fixture("node");
      await writeUnit(unitPath, "[Unit]\nDescription=OpenClaw Node\n");
      if (scenario !== "password-only") {
        await writeUnit(`${unitPath}.bak`, "[Unit]\nDescription=Previous OpenClaw Node\n");
      }
      const retained =
        ["OPENROUTER_API_KEY=operator-key", 'LITERAL_API_KEY="\\$SECRET_FROM_SHELL"'].join("\n") +
        "\n";
      const previous =
        scenario === "password-only"
          ? "OPENCLAW_GATEWAY_PASSWORD=stale-password\n"
          : scenario === "unlink-refused"
            ? "OPENCLAW_GATEWAY_TOKEN=stale-node-token\nOPENROUTER_API_KEY=operator-key\n"
            : [
                "OPENCLAW_GATEWAY_TOKEN=stale-node-token",
                "OPENCLAW_GATEWAY_PASSWORD=stale-password",
                "OPENROUTER_API_KEY=operator-key",
                "LLM_API_KEY=$SECRET_FROM_SHELL",
                "LITERAL_API_KEY=\\$SECRET_FROM_SHELL",
              ].join("\n") + "\n";
      if (scenario === "read-refused") {
        await fs.mkdir(nodeEnvFilePath);
      } else {
        await fs.writeFile(nodeEnvFilePath, previous, { encoding: "utf8", mode: 0o600 });
      }
      queueUserCommands(
        ["status"],
        ["show", "--property=FragmentPath", "--value", NODE_SERVICE],
        ["disable", "--now", NODE_SERVICE],
      );
      if (scenario === "unlink-refused") {
        vi.spyOn(fs, "unlink").mockRejectedValueOnce(
          Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
        );
      } else {
        execFileMock.mockImplementationOnce(
          userResult(
            scenario === "reload-failed" ? failure("Bus unavailable") : nativeExit(),
            "daemon-reload",
          ),
        );
      }
      const { write, stdout } = captureOutput();
      const operation = uninstallSystemdService({ env, stdout });
      if (scenario === "reload-failed") {
        await expect(operation).rejects.toThrow("systemctl daemon-reload failed: Bus unavailable");
        await expect(fs.access(unitPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(fs.readFile(nodeEnvFilePath, "utf8")).resolves.toBe(retained);
      } else if (scenario === "unlink-refused") {
        await expect(operation).rejects.toThrow("EACCES: permission denied");
        await expect(fs.readFile(unitPath, "utf8")).resolves.toContain("OpenClaw Node");
        await expect(fs.readFile(`${unitPath}.bak`, "utf8")).resolves.toContain(
          "Previous OpenClaw Node",
        );
        await expect(fs.readFile(nodeEnvFilePath, "utf8")).resolves.toBe(previous);
      } else if (scenario === "read-refused") {
        await expect(operation).rejects.toMatchObject({ code: "EISDIR" });
        await expectFiles({ [unitPath]: null, [`${unitPath}.bak`]: null });
        expect((await fs.stat(nodeEnvFilePath)).isDirectory()).toBe(true);
        expect(write).not.toHaveBeenCalled();
      } else {
        await operation;
        await expectFiles({ [unitPath]: null, [`${unitPath}.bak`]: null });
        if (scenario === "password-only") {
          await expect(fs.access(nodeEnvFilePath)).rejects.toThrow();
        } else {
          await expect(fs.readFile(nodeEnvFilePath, "utf8")).resolves.toBe(retained);
          expect(requireFirstWrite(write)).toContain("Removed systemd service");
        }
      }
      expect(execFileMock).toHaveBeenCalledTimes(
        scenario === "unlink-refused" || scenario === "read-refused" ? 3 : 4,
      );
      if (scenario !== "unlink-refused" && scenario !== "read-refused") {
        expectActions("status", "show", "disable", "daemon-reload");
      }
    },
  );
});

describe("isSystemUnitActiveAndEnabled", () => {
  it("keeps failed user activity probes distinguishable from inactivity", async () => {
    const detail = "Failed to connect to bus: Permission denied";
    execFileMock.mockResolvedValue(failure(detail));
    await expect(
      isSystemdUnitActive({ HOME: MANAGED_HOME }, GATEWAY_SERVICE, "user"),
    ).resolves.toEqual({ ok: false, error: detail });
  });

  it.each([
    ["inactive", 3, null, "enabled"],
    ["disabled", null, 1, ""],
    ["runtime-only enablement", null, null, "enabled-runtime"],
  ] as const)(
    "authorizes system-unit adoption only with persistent availability: %s",
    async (_name, active, enabled, state) => {
      execFileMock.mockImplementationOnce(
        nativeResult(
          ["is-active", "--quiet", GATEWAY_SERVICE],
          active ? failure("inactive or interrupted", { code: active }) : nativeExit(),
        ),
      );
      if (!active) {
        execFileMock.mockImplementationOnce(
          nativeResult(
            ["is-enabled", GATEWAY_SERVICE],
            enabled
              ? failure("disabled", { code: enabled, stdout: `${state}\n` })
              : nativeExit(`${state}\n`),
          ),
        );
      }
      await expect(isSystemUnitActiveAndEnabled({}, GATEWAY_SERVICE)).resolves.toBe(false);
      expect(execFileMock).toHaveBeenCalledTimes(active ? 1 : 2);
    },
  );
});

describe("uninstallLegacySystemdUnits", () => {
  it.each(["owned", "foreign-name", "foreign-alias", "dangling"])(
    "bounds native disable to verified enablement links (%s)",
    async (kind) => {
      const env = { HOME: tempDirs.make("openclaw-legacy-links-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      const shared = path.join(env.HOME, "shared/clawdbot-gateway.service");
      const link = path.join(
        path.dirname(unitPath),
        "default.target.wants",
        kind === "foreign-alias" ? "alias.service" : path.basename(unitPath),
      );
      const destination = kind === "owned" ? unitPath : shared;
      await writeUnit(unitPath, definition);
      if (kind !== "dangling") {
        await writeUnit(shared, "[Service]\nExecStart=/usr/bin/sleep infinity\n");
      }
      await fs.mkdir(path.dirname(link), { recursive: true });
      await fs.symlink(destination, link);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      execFileMock.mockImplementation(async (_command, args, options) => {
        if (args.includes("disable")) {
          expect(options?.env).toMatchObject({
            SYSTEMD_UNIT_PATH: path.dirname(unitPath),
            XDG_CONFIG_HOME: path.join(env.HOME, ".config"),
          });
          await fs.unlink(link);
        }
        return nativeExit();
      });

      const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
      if (kind === "owned") {
        await expect(removal).resolves.toEqual([
          { kind: "unit", name: "clawdbot-gateway", unitPath },
        ]);
        await expect(fs.lstat(link)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        await expect(removal).rejects.toThrow("enablement links could affect another service");
        await expect(fs.readlink(link)).resolves.toBe(destination);
        await expectFiles({ [unitPath]: definition });
        expect(
          execFileMock.mock.calls.some(
            ([, args]) => args.includes("disable") || args.includes("stop"),
          ),
        ).toBe(false);
      }
    },
  );

  it.each(["orphan", "adjacent"])("retains a symlinked recovery backup (%s)", async (kind) => {
    const env = { HOME: tempDirs.make("openclaw-legacy-backup-link-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const backupPath = `${unitPath}.bak`;
    const referent = path.join(env.HOME, "operator-recovery.service");
    const definition = legacyCleanupUnit();
    await writeUnit(referent, definition);
    await fs.mkdir(path.dirname(unitPath), { recursive: true });
    await fs.symlink(referent, backupPath);
    if (kind === "adjacent") {
      await writeUnit(unitPath, definition);
    }
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    execFileMock.mockResolvedValue(nativeExit());
    const { stdout, write } = captureOutput();

    await expect(uninstallLegacySystemdUnits({ env, stdout })).resolves.toHaveLength(
      kind === "adjacent" ? 1 : 0,
    );

    await expect(fs.readlink(backupPath)).resolves.toBe(referent);
    await expectFiles({ [referent]: definition });
    expect(write.mock.calls.flat().join(" ")).toContain(backupPath);
  });

  it.each([
    ["orphan", "writable"],
    ["adjacent", "writable"],
    ["orphan", "foreign-owner"],
    ["adjacent", "foreign-owner"],
  ])("retains an unsafe regular backup (%s, %s)", async (kind, unsafe) => {
    const env = { HOME: tempDirs.make("openclaw-legacy-backup-mode-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(`${unitPath}.bak`, definition);
    if (unsafe === "writable") {
      await fs.chmod(`${unitPath}.bak`, 0o666);
    } else {
      const lstat = fs.lstat.bind(fs);
      vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
        const stat = await lstat(...args);
        if (pathLikeToString(args[0]) === `${unitPath}.bak`) {
          const uid = (process.geteuid?.() ?? 0) + 1;
          Object.defineProperty(stat, "uid", {
            value: typeof stat.uid === "bigint" ? BigInt(uid) : uid,
          });
        }
        return stat;
      });
    }
    if (kind === "adjacent") {
      await writeUnit(unitPath, definition);
    }
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    execFileMock.mockResolvedValue(nativeExit());

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toHaveLength(kind === "adjacent" ? 1 : 0);
    await expectFiles({ [`${unitPath}.bak`]: definition });
  });

  it.each(["orphan", "adjacent"])(
    "retains Bun definitions with implicit dotenv selectors (%s)",
    async (kind) => {
      const env = { HOME: tempDirs.make("openclaw-legacy-bun-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const cwd = path.join(env.HOME, "operator-workspace");
      const definition = legacyCleanupUnit(
        `ExecStart=/usr/bin/bun ${legacyGatewayArguments[1]} gateway`,
        `WorkingDirectory=${cwd}`,
      );
      await writeUnit(path.join(cwd, ".env"), "OPENCLAW_STATE_DIR=/separate/state\n");
      await writeUnit(`${unitPath}.bak`, definition);
      if (kind === "adjacent") {
        await writeUnit(unitPath, definition);
      }
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toEqual([]);
      await expectFiles({
        [unitPath]: kind === "adjacent" ? definition : null,
        [`${unitPath}.bak`]: definition,
      });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(false);
    },
  );

  it.each([
    ["BindPaths=/separate/state:/selected/state", true],
    ["RootDirectory=/separate/root", false],
    ["ProtectHome=tmpfs", true],
    ["PrivateTmp=yes", false],
    ["ProtectHome=read-only\nPrivateTmp=no", true],
  ] as const)("checks backup namespace identity (%s, orphan=%s)", async (directive, orphan) => {
    const env = { HOME: tempDirs.make("openclaw-backup-namespace-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    const backup = definition.replace("[Service]", `[Service]\n${directive}`);
    const safe = directive.startsWith("ProtectHome=read-only");
    if (!orphan) {
      await writeUnit(unitPath, definition);
    }
    await writeUnit(`${unitPath}.bak`, backup);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    execFileMock.mockImplementation(async () => nativeExit());
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([
      ...(!orphan ? [{ kind: "unit", name: "clawdbot-gateway", unitPath }] : []),
      ...(safe
        ? [{ kind: "backup", name: "clawdbot-gateway", unitPath, backupPath: `${unitPath}.bak` }]
        : []),
    ]);
    await expectFiles({ [unitPath]: null, [`${unitPath}.bak`]: safe ? null : backup });
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(!orphan);
  });

  it.each([
    [249, "fragment"],
    [250, "drop-in"],
    [250, "unreadable"],
    [248, "unsupported"],
    [250, "plain"],
  ] as const)("preserves unverified Upholds on manager %s (%s)", async (major, source) => {
    const env = { HOME: tempDirs.make("openclaw-old-upholds-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const dropInPath = `${unitPath}.d/upholds.conf`;
    const definition = `${source === "fragment" || source === "unsupported" ? "[Unit]\nUpholds=foreign.service\n" : ""}${legacyCleanupUnit()}`;
    await writeUnit(unitPath, definition);
    if (source === "drop-in") {
      await writeUnit(dropInPath, "[Unit]\nUpholds=foreign.service\n");
    }
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
      definitionPaths:
        source === "drop-in" || source === "unreadable" ? [unitPath, dropInPath] : [unitPath],
    });
    versionFixture.useLegacyManagerVersionResponse = true;
    execFileMock.mockImplementation(async (_command, args) =>
      args.includes("Version")
        ? nativeExit(JSON.stringify({ type: "s", data: String(major) }))
        : nativeExit(),
    );
    const safe = source === "unsupported" || source === "plain";
    const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
    if (safe) {
      await expect(removal).resolves.toEqual([
        { kind: "unit", name: "clawdbot-gateway", unitPath },
      ]);
    } else {
      await expect(removal).rejects.toThrow(
        source === "unreadable" ? "ENOENT" : "retry uninstall before deleting Gateway data",
      );
    }
    await expectFiles({ [unitPath]: safe ? null : definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("Upholds"))).toBe(false);
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(safe);
  });

  it.each(["backup-unlink", "reload"])(
    "keeps completed artifact receipts when %s fails",
    async (stage) => {
      const env = { HOME: tempDirs.make("openclaw-partial-removal-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const backupPath = `${unitPath}.bak`;
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      await writeUnit(backupPath, definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      const unlink = fs.unlink.bind(fs);
      if (stage === "backup-unlink") {
        vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
          if (file === backupPath) {
            throw Object.assign(new Error("backup unlink denied"), { code: "EACCES" });
          }
          await unlink(file);
        });
      }
      execFileMock.mockImplementation(async (_command, args) =>
        stage === "reload" && args.includes("daemon-reload")
          ? failure("Reload unavailable")
          : nativeExit(),
      );
      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).rejects.toMatchObject({
        name: "LegacySystemdCleanupError",
        message: expect.stringContaining(
          stage === "reload" ? "Reload unavailable" : "backup unlink denied",
        ),
        removedUnits: [
          { kind: "unit", name: "clawdbot-gateway", unitPath },
          ...(stage === "reload"
            ? [{ kind: "backup", name: "clawdbot-gateway", unitPath, backupPath }]
            : []),
        ],
      });
      await expectFiles({ [unitPath]: null, [backupPath]: stage === "reload" ? null : definition });
    },
  );

  it.each(["plain", "bind-mounted", "unknown-version"])(
    "inspects the host state identity of an inactive user unit: %s",
    async (kind) => {
      const env = { HOME: tempDirs.make("openclaw-legacy-namespace-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      await writeUnit(`${unitPath}.bak`, definition);
      mockManager({ fragmentPath: unitPath, programArguments: legacyGatewayArguments });
      versionFixture.useStateIdentityResponse = true;
      versionFixture.useLegacyManagerVersionResponse = kind === "unknown-version";
      versionFixture.useLegacyStateResponse = true;
      const query = expectDefined(execFileMock.getMockImplementation(), "manager fixture");
      execFileMock.mockImplementation(async (command, args, options) => {
        if (
          args.includes("Version") &&
          kind === "unknown-version" &&
          args.includes("--json=short")
        ) {
          return nativeExit(JSON.stringify({ type: "s", data: "unknown" }));
        }
        if (args.includes("PAMName")) {
          return nativeExit(
            [
              ["s", ""],
              ["s", ""],
              ["s", ""],
              [
                "a(ssbt)",
                kind === "bind-mounted"
                  ? [["/separate/state", `${env.HOME}/.openclaw`, false, 0]]
                  : [],
              ],
              ["a(ssbt)", []],
              ["a(ss)", []],
              ["a(ssba(ss))", []],
              ["a(sba(ss))", []],
              ["as", []],
              ["b", false],
              ["s", "no"],
              ["as", []],
            ]
              .map(([type, data]) => JSON.stringify({ type, data }))
              .join("\n"),
          );
        }
        if (args.includes("--property=LoadState,ActiveState,MainPID,Job")) {
          return nativeExit("LoadState=loaded\nActiveState=inactive\nMainPID=0\nJob=\n");
        }
        if (args.includes("GetUnitProcesses")) {
          return nativeExit(JSON.stringify({ type: "a(sus)", data: [[]] }));
        }
        return command === "systemctl" ? nativeExit() : query(command, args, options);
      });
      const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
      if (kind === "plain") {
        await expect(removal).resolves.toEqual([
          { kind: "unit", name: "clawdbot-gateway", unitPath },
          { kind: "backup", name: "clawdbot-gateway", unitPath, backupPath: `${unitPath}.bak` },
        ]);
      } else {
        await expect(removal).rejects.toThrow("retry uninstall before deleting Gateway data");
      }
      await expectFiles({
        [unitPath]: kind === "plain" ? null : definition,
        [`${unitPath}.bak`]: kind === "plain" ? null : definition,
      });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(kind === "plain");
    },
  );

  it.each([
    "Requires",
    "Requisite",
    "Wants",
    "BindsTo",
    "Upholds",
    "network-online.target",
    "unreadable",
  ])("checks forward dependencies for unneeded-stop effects: %s", async (kind) => {
    const env = { HOME: tempDirs.make("openclaw-unneeded-stop-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    versionFixture.useLegacyStopScopeResponse = true;
    const safe = kind === "network-online.target";
    const dependency = safe ? kind : "foreign.service";
    execFileMock.mockImplementation(async (_command, args) => {
      if (args.includes("RequiredBy")) {
        return nativeExit(
          args
            .slice(args.indexOf("org.freedesktop.systemd1.Unit") + 1)
            .map((name) =>
              JSON.stringify({
                type: name.endsWith("Action") ? "s" : "as",
                data: name.endsWith("Action")
                  ? "none"
                  : name === (safe || kind === "unreadable" ? "Wants" : kind)
                    ? [dependency]
                    : [],
              }),
            )
            .join("\n"),
        );
      }
      if (args.includes("GetUnit") && args.at(-1) === dependency) {
        return nativeExit(
          JSON.stringify({ type: "o", data: ["/org/freedesktop/systemd1/unit/foreign_2eservice"] }),
        );
      }
      if (args.includes("StopWhenUnneeded")) {
        return kind === "unreadable"
          ? failure("Unneeded-stop inspection unavailable")
          : nativeExit(JSON.stringify({ type: "b", data: !safe }));
      }
      return nativeExit();
    });
    const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
    if (safe) {
      await expect(removal).resolves.toHaveLength(2);
    } else {
      await expect(removal).rejects.toThrow(
        kind === "unreadable"
          ? "Unneeded-stop inspection unavailable"
          : "retry uninstall before deleting Gateway data",
      );
    }
    await expectFiles({
      [unitPath]: safe ? null : definition,
      [`${unitPath}.bak`]: safe ? null : definition,
    });
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(safe);
  });

  it.each(["unit", "backup", "both"])(
    "reports only artifacts actually unlinked when %s disappeared",
    async (missing) => {
      const env = { HOME: tempDirs.make("openclaw-unlinked-artifacts-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const backupPath = `${unitPath}.bak`;
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      await writeUnit(backupPath, definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      const unlink = fs.unlink.bind(fs);
      execFileMock.mockImplementation(async (_command, args) => {
        if (args.includes("stop")) {
          if (missing !== "backup") {
            await unlink(unitPath);
          }
          if (missing !== "unit") {
            await unlink(backupPath);
          }
        }
        return nativeExit();
      });
      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toEqual(
        missing === "both"
          ? []
          : missing === "unit"
            ? [{ kind: "backup", name: "clawdbot-gateway", unitPath, backupPath }]
            : [{ kind: "unit", name: "clawdbot-gateway", unitPath }],
      );
      await expectFiles({ [unitPath]: null, [backupPath]: null });
    },
  );

  it.skipIf(process.platform === "win32").each([
    ["private", false],
    ["private", true],
    ["shared-config", false],
    ["shared-config", true],
    ["shared-user", false],
    ["shared-user", true],
    ["shared-system", false],
    ["shared-system", true],
  ] as const)(
    "checks the resolved mutation directory (%s, backup=%s)",
    async (kind, backupOnly) => {
      const root = tempDirs.make("openclaw-legacy-directory-");
      const home = path.join(root, "home");
      const sharedRoot = path.join(root, "shared");
      const realDirectory = path.join(sharedRoot, "systemd/user");
      const env = {
        HOME: home,
        ...(kind === "shared-config" ? { XDG_CONFIG_DIRS: sharedRoot } : {}),
      };
      const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      await fs.mkdir(realDirectory, { recursive: true, mode: 0o700 });
      await fs.mkdir(path.dirname(path.dirname(unitPath)), { recursive: true });
      await fs.symlink(realDirectory, path.dirname(unitPath));
      await writeUnit(`${unitPath}.bak`, definition);
      if (!backupOnly) {
        await writeUnit(unitPath, definition);
      }
      if (kind === "shared-user" || kind === "shared-system") {
        const realpath = fs.realpath.bind(fs);
        vi.spyOn(fs, "realpath").mockImplementation(async (pathname, options) =>
          pathLikeToString(pathname) === path.dirname(unitPath)
            ? `/etc/systemd/${kind === "shared-user" ? "user" : "system"}`
            : realpath(pathname, options),
        );
      }
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      execFileMock.mockResolvedValue(nativeExit());
      const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
      if (kind === "private") {
        await expect(removal).resolves.toEqual([
          ...(!backupOnly ? [{ kind: "unit", name: "clawdbot-gateway", unitPath }] : []),
          { kind: "backup", name: "clawdbot-gateway", unitPath, backupPath: `${unitPath}.bak` },
        ]);
      } else {
        await expect(removal).rejects.toThrow("retry uninstall before deleting Gateway data");
      }
      await expectFiles({
        [unitPath]: kind === "private" || backupOnly ? null : definition,
        [`${unitPath}.bak`]: kind === "private" ? null : definition,
      });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(kind === "private" && !backupOnly);
    },
  );

  it("does not treat an ignored Clawdbot selector as modern OpenClaw identity", async () => {
    const home = tempDirs.make("openclaw-ignored-legacy-selector-");
    const env = { HOME: home, OPENCLAW_CONFIG_PATH: path.join(home, "selected/openclaw.json") };
    const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit(
      `Environment=CLAWDBOT_CONFIG_PATH=${env.OPENCLAW_CONFIG_PATH}`,
    );
    await writeUnit(unitPath, definition);
    await writeUnit(unitPath + ".bak", definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      environment: { CLAWDBOT_CONFIG_PATH: env.OPENCLAW_CONFIG_PATH },
      sourcePath: unitPath,
    });
    vi.spyOn(gatewayLockProcess, "readGatewayLockProcessCmdline").mockReturnValue(
      legacyGatewayArguments,
    );
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname, options) =>
      pathLikeToString(pathname) === "/proc/321/environ"
        ? `CLAWDBOT_CONFIG_PATH=${env.OPENCLAW_CONFIG_PATH}\0`
        : originalReadFile(pathname, options),
    );
    versionFixture.useLegacyStateResponse = true;
    let stopped = false;
    execFileMock.mockImplementation(async (_command, args) => {
      stopped ||= args.includes("stop");
      return nativeExit(
        args.includes("--property=LoadState,ActiveState,MainPID,Job")
          ? `LoadState=loaded\nActiveState=${stopped ? "inactive" : "active"}\nMainPID=${stopped ? 0 : 321}\nJob=\n`
          : args.includes("GetUnitProcesses")
            ? JSON.stringify({ type: "a(sus)", data: [[]] })
            : args.includes("GetUnit") || args.includes("LoadUnit")
              ? JSON.stringify({
                  type: "o",
                  data: ["/org/freedesktop/systemd1/unit/legacy_2eservice"],
                })
              : "",
      );
    });
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("retry uninstall before deleting Gateway data");
    await expectFiles({ [unitPath]: definition, [unitPath + ".bak"]: definition });
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(false);
  });

  it.each(["direct", "runtime-dotenv-other-state", "managed-child", "unrelated-child"])(
    "corroborates the running Gateway after runtime environment loading: %s",
    async (kind) => {
      const env = { HOME: tempDirs.make("openclaw-runtime-owner-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      await writeUnit(unitPath + ".bak", definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        workingDirectory: env.HOME,
        sourcePath: unitPath,
      });
      vi.spyOn(gatewayLockProcess, "readGatewayLockProcessCmdline").mockReturnValue(
        legacyGatewayArguments,
      );
      const child = kind === "managed-child" || kind === "unrelated-child";
      vi.spyOn(gatewayOwnerLease, "readGatewayOwnerLeaseAsync").mockResolvedValue(
        child
          ? {
              pid: 654,
              host: "test-host",
              startedAt: 123,
              owner: "test-owner",
              port: 18789,
              mode: "supervised",
              supervisor: { kind: "systemd", name: "clawdbot-gateway.service" },
              state: "live",
              expired: false,
            }
          : undefined,
      );
      const lock = vi
        .spyOn(gatewayLockLegacy, "hasLinuxGatewayServiceLockIdentity")
        .mockImplementation(
          async (identity, pid) =>
            identity.OPENCLAW_STATE_DIR === path.join(env.HOME, ".openclaw") &&
            identity.OPENCLAW_CONFIG_PATH === path.join(env.HOME, ".openclaw/openclaw.json") &&
            pid === (child ? 654 : 321) &&
            !kind.startsWith("runtime-"),
        );
      const realpath = fs.realpath.bind(fs);
      vi.spyOn(fs, "realpath").mockImplementation(async (pathname, options) =>
        pathLikeToString(pathname) === "/proc/321/cwd" ? env.HOME : realpath(pathname, options),
      );
      vi.spyOn(fs, "readFile").mockImplementation(async (pathname, options) =>
        pathLikeToString(pathname) === "/proc/321/environ"
          ? ""
          : pathLikeToString(pathname) === "/proc/654/status"
            ? `PPid:\t${kind === "unrelated-child" ? 999 : 321}\n`
            : originalReadFile(pathname, options),
      );
      versionFixture.useLegacyStateResponse = true;
      let stopped = false;
      execFileMock.mockImplementation(async (_command, args) => {
        stopped ||= args.includes("stop");
        return nativeExit(
          args.includes("GetUnitProcesses")
            ? JSON.stringify({
                type: "a(sus)",
                data: [stopped ? [] : [["/test-unit", 654, "openclaw"]]],
              })
            : args.includes("GetUnit") || args.includes("LoadUnit")
              ? JSON.stringify({
                  type: "o",
                  data: ["/org/freedesktop/systemd1/unit/legacy_2eservice"],
                })
              : args.includes("--property=LoadState,ActiveState,MainPID,Job")
                ? `LoadState=loaded\nActiveState=${stopped ? "inactive" : "active"}\nMainPID=${stopped ? 0 : 321}\nJob=\n`
                : "",
        );
      });
      const owned = kind === "direct" || kind === "managed-child";
      const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
      if (owned) {
        await expect(removal).resolves.toHaveLength(2);
        expect(lock).toHaveBeenCalled();
      } else {
        await expect(removal).rejects.toThrow("retry uninstall before deleting Gateway data");
      }
      await expectFiles({
        [unitPath]: owned ? null : definition,
        [unitPath + ".bak"]: owned ? null : definition,
      });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(owned);
    },
  );

  it.each(["ExecStop", "ExecStopPost", "unreadable"])(
    "preserves unverified effective shutdown hooks: %s",
    async (hook) => {
      const env = { HOME: tempDirs.make("openclaw-stop-hooks-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      await writeUnit(unitPath + ".bak", definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      versionFixture.useLegacyShutdownResponse = true;
      execFileMock.mockImplementation(async (_command, args) =>
        !args.includes("ExecStopPost")
          ? nativeExit()
          : hook === "unreadable"
            ? failure("Shutdown inspection unavailable")
            : nativeExit(
                ["ExecStop", "ExecStopPost"]
                  .map((name) =>
                    JSON.stringify({
                      type: "a(sasbttttuii)",
                      data:
                        name === hook
                          ? [
                              [
                                "/usr/bin/systemctl",
                                ["systemctl", "--user", "stop", "foreign.service"],
                                false,
                                0,
                                0,
                                0,
                                0,
                                0,
                                0,
                                0,
                              ],
                            ]
                          : [],
                    }),
                  )
                  .join("\n"),
              ),
      );
      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow(
        hook === "unreadable"
          ? "Shutdown inspection unavailable"
          : "retry uninstall before deleting Gateway data",
      );
      await expectFiles({ [unitPath]: definition, [unitPath + ".bak"]: definition });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(false);
    },
  );

  it("does not activate a pending companion dependency before stopping the verified legacy unit", async () => {
    const env = { HOME: tempDirs.make("openclaw-pending-companion-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    await writeUnit(unitPath, legacyCleanupUnit());
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    let pendingApplied = false;
    let stopped = false;
    let companionStopped = false;
    execFileMock.mockImplementation(async (_command, args) => {
      if (args.includes("disable") && !args.includes("--no-reload")) {
        pendingApplied = true;
      }
      if (args.includes("stop")) {
        stopped = true;
        companionStopped = pendingApplied;
      }
      if (args.includes("daemon-reload")) {
        expect(stopped).toBe(true);
        await expect(fs.access(unitPath)).rejects.toThrow();
        pendingApplied = true;
      }
      return nativeExit();
    });
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toHaveLength(1);
    expect(stopped).toBe(true);
    expect(pendingApplied).toBe(true);
    expect(companionStopped).toBe(false);
  });

  it.each(["$GATEWAY_ARGS", "${GATEWAY_ARGS}"])(
    "preserves an unresolved effective ExecStart expansion: %s",
    async (argument) => {
      const env = { HOME: tempDirs.make("openclaw-expanded-legacy-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      await writeUnit(unitPath + ".bak", definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: [...legacyGatewayArguments, "run", argument],
        environment: { GATEWAY_ARGS: "--profile work" },
        sourcePath: unitPath,
      });
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow("retry uninstall before deleting Gateway data");
      await expectFiles({ [unitPath]: definition, [unitPath + ".bak"]: definition });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(false);
    },
  );

  it.each(["profile", "state", "specifier"])(
    "uses effective identity after recognizable %s preflight",
    async (kind) => {
      const home = tempDirs.make("openclaw-effective-selected-");
      const env = { HOME: home };
      const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
      const packageRoot = path.join(home, "literal%package");
      const entry = path.join(packageRoot, "openclaw.mjs");
      await writeUnit(entry, "");
      await writeUnit(path.join(packageRoot, "package.json"), JSON.stringify({ name: "openclaw" }));
      const definition =
        kind === "specifier"
          ? legacyCleanupUnit(
              `ExecStart=${process.execPath} %h/literal%%package/openclaw.mjs gateway`,
            )
          : legacyCleanupUnit(
              kind === "profile"
                ? "Environment=OPENCLAW_PROFILE=work"
                : "Environment=OPENCLAW_STATE_DIR=/previous/state",
            );
      await writeUnit(unitPath, definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments:
          kind === "specifier" ? [process.execPath, entry, "gateway"] : legacyGatewayArguments,
        sourcePath: unitPath,
      });
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toHaveLength(1);
      await expectFiles({ [unitPath]: null });
    },
  );

  it.each([
    "RequiredBy",
    "RequisiteOf",
    "BoundBy",
    "ConsistsOf",
    "PropagatesStopTo",
    "OnFailure",
    "OnSuccess",
    "unreadable",
  ])("preserves effective stop-propagation scope: %s", async (relationship) => {
    const env = { HOME: tempDirs.make("openclaw-stop-propagation-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(unitPath, definition);
    await writeUnit(unitPath + ".bak", definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    versionFixture.useLegacyStopScopeResponse = true;
    execFileMock.mockImplementation(async (_command, args) => {
      if (!args.includes("PropagatesStopTo")) {
        return nativeExit();
      }
      return relationship === "unreadable"
        ? failure("Dependency inspection unavailable")
        : nativeExit(
            args
              .slice(args.indexOf("org.freedesktop.systemd1.Unit") + 1)
              .map((name) =>
                JSON.stringify({
                  type: name.endsWith("Action") ? "s" : "as",
                  data: name.endsWith("Action")
                    ? "none"
                    : name === relationship
                      ? ["foreign.service"]
                      : [],
                }),
              )
              .join("\n"),
          );
    });

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow(
      relationship === "unreadable"
        ? "Dependency inspection unavailable"
        : "retry uninstall before deleting Gateway data",
    );
    await expectFiles({ [unitPath]: definition, [unitPath + ".bak"]: definition });
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(false);
  });

  it.each(["SuccessAction", "FailureAction", "JobTimeoutAction", "unreadable", "malformed"])(
    "preserves effective manager-exit actions: %s",
    async (action) => {
      const env = { HOME: tempDirs.make("openclaw-exit-actions-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      await writeUnit(unitPath + ".bak", definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      versionFixture.useLegacyStopScopeResponse = true;
      execFileMock.mockImplementation(async (_command, args) => {
        if (!args.includes("RequiredBy")) {
          return nativeExit();
        }
        return action === "unreadable"
          ? failure("Action inspection unavailable")
          : nativeExit(
              args
                .slice(args.indexOf("org.freedesktop.systemd1.Unit") + 1)
                .map((name) =>
                  JSON.stringify(
                    name.endsWith("Action")
                      ? {
                          type: "s",
                          data: action === "malformed" ? null : name === action ? "exit" : "none",
                        }
                      : { type: "as", data: [] },
                  ),
                )
                .join("\n"),
            );
      });
      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow(
        action === "unreadable"
          ? "Action inspection unavailable"
          : "retry uninstall before deleting Gateway data",
      );
      await expectFiles({ [unitPath]: definition, [unitPath + ".bak"]: definition });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(false);
    },
  );

  it.each([
    "json",
    "legacy-text",
    "older-dependency",
    "older-transition",
    "unreadable",
    "malformed",
  ])("negotiates older manager stop relationships: %s", async (kind) => {
    const env = { HOME: tempDirs.make("openclaw-older-manager-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(unitPath, definition);
    await writeUnit(unitPath + ".bak", definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    versionFixture.useLegacyManagerVersionResponse = true;
    versionFixture.useLegacyStopScopeResponse = true;
    versionFixture.useLegacyShutdownResponse = kind === "legacy-text";
    versionFixture.useLegacyStateResponse = kind === "legacy-text";
    const nativeBus = systemdExec.execBusctlUser;
    const bus = vi.spyOn(systemdExec, "execBusctlUser");
    if (kind === "legacy-text") {
      bus.mockImplementation(async (managerEnv, args, ...rest) => {
        if (args.includes("--json=short")) {
          return failure("busctl: unrecognized option '--json=short'");
        }
        if (args.includes("LoadUnit") || args.includes("GetUnit")) {
          return nativeExit('o "/org/freedesktop/systemd1/unit/legacy_2eservice"');
        }
        if (args.includes("GetUnitProcesses")) {
          return nativeExit("a(sus) 0");
        }
        if (args.includes("Version")) {
          return nativeExit('s "247.3-7+deb11u6"');
        }
        if (args.includes("RequiredBy")) {
          return nativeExit(
            'as 0\nas 0\nas 0\nas 0\nas 0\ns "none"\ns "none"\ns "none"\nas 0\nas 0\nas 0\nas 0',
          );
        }
        if (args.includes("ExecStopPost")) {
          return nativeExit("a(sasbttttuii) 0\na(sasbttttuii) 0");
        }
        if (args.at(-1) === "Environment") {
          return nativeExit("as 0");
        }
        return await nativeBus(managerEnv, args, ...rest);
      });
    }
    execFileMock.mockImplementation(async (_command, args) => {
      if (args.includes("--property=LoadState,ActiveState,MainPID,Job")) {
        return nativeExit("LoadState=loaded\nActiveState=inactive\nMainPID=0\nJob=\n");
      }
      if (args.includes("Version")) {
        return kind === "unreadable"
          ? failure("Manager capability unavailable")
          : nativeExit(
              JSON.stringify({ type: "s", data: kind === "malformed" ? "unknown" : "247.3" }),
            );
      }
      if (args.includes("PropagatesStopTo")) {
        return failure("Unknown property PropagatesStopTo");
      }
      return nativeExit(
        args.includes("RequiredBy")
          ? args
              .slice(args.indexOf("org.freedesktop.systemd1.Unit") + 1)
              .map((name) =>
                JSON.stringify(
                  name.endsWith("Action")
                    ? { type: "s", data: "none" }
                    : {
                        type: "as",
                        data:
                          (kind === "older-dependency" && name === "RequiredBy") ||
                          (kind === "older-transition" && name === "OnFailure")
                            ? ["foreign.service"]
                            : [],
                      },
                ),
              )
              .join("\n")
          : "",
      );
    });
    const removable = kind === "json" || kind === "legacy-text";
    const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
    if (removable) {
      await expect(removal).resolves.toHaveLength(2);
    } else {
      await expect(removal).rejects.toThrow(
        kind === "unreadable"
          ? "Manager capability unavailable"
          : "retry uninstall before deleting Gateway data",
      );
    }
    await expectFiles({
      [unitPath]: removable ? null : definition,
      [unitPath + ".bak"]: removable ? null : definition,
    });
    expect(bus.mock.calls.some(([, args]) => args.includes("PropagatesStopTo"))).toBe(false);
    expect(
      bus.mock.calls.some(([, args]) => args.includes("OnSuccess") || args.includes("Upholds")),
    ).toBe(false);
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(removable);
  });

  it.each(["--container work", "--container=work"])(
    "preserves a container-routed Gateway: %s",
    async (selector) => {
      const env = { HOME: tempDirs.make("openclaw-container-legacy-") };
      const entry = fileURLToPath(new URL("../../openclaw.mjs", import.meta.url));
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit(
        `ExecStart=${process.execPath} ${entry} ${selector} gateway run`,
      );
      await writeUnit(unitPath, definition);
      await writeUnit(`${unitPath}.bak`, definition);
      execFileMock.mockResolvedValue(nativeExit());
      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toEqual([]);
      await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
    },
  );

  it("preserves an inactive Gateway routed through an env carrier", async () => {
    const env = { HOME: tempDirs.make("openclaw-container-carrier-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const programArguments = ["/usr/bin/env", "OPENCLAW_CONTAINER=work", ...legacyGatewayArguments];
    const definition = legacyCleanupUnit(`ExecStart=${programArguments.join(" ")}`);
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    mockManager({ fragmentPath: unitPath, programArguments });
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(false);
  });

  it.each(["home", "escaped", "unknown", "raw-match", "exported-home"])(
    "retains unresolved backup specifiers before ownership: %s",
    async (kind) => {
      const env = { HOME: tempDirs.make("openclaw-backup-specifier-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const backupPath = `${unitPath}.bak`;
      const selected =
        kind === "raw-match"
          ? { ...env, OPENCLAW_STATE_DIR: `${env.HOME}/%n/state` }
          : kind === "escaped"
            ? { ...env, OPENCLAW_STATE_DIR: `${env.HOME}/literal%state` }
            : env;
      const state =
        kind === "home" || kind === "exported-home"
          ? "%h/.openclaw"
          : kind === "escaped"
            ? `${env.HOME}/literal%%state`
            : `${env.HOME}/%n/state`;
      const definition = legacyCleanupUnit(
        `Environment=HOME=${env.HOME}`,
        `Environment=OPENCLAW_STATE_DIR=${state}`,
      );
      await writeUnit(backupPath, definition);
      versionFixture.useManagerEnvironmentResponse = kind === "exported-home";
      execFileMock.mockImplementation(async (_command, args) =>
        nativeExit(
          kind === "exported-home" &&
            args.includes("org.freedesktop.systemd1.Manager") &&
            args.at(-1) === "Environment"
            ? JSON.stringify({ type: "as", data: [`HOME=${env.HOME}`] })
            : "",
        ),
      );
      const removable = kind === "escaped";
      await expect(
        uninstallLegacySystemdUnits({ env: selected, stdout: captureOutput().stdout }),
      ).resolves.toHaveLength(removable ? 1 : 0);
      await expectFiles({ [backupPath]: removable ? null : definition });
    },
  );

  it("does not classify an incomplete effective snapshot as a foreign inactive unit", async () => {
    const env = { HOME: tempDirs.make("openclaw-incomplete-effective-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(unitPath, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: ["/usr/bin/sleep", "infinity"],
      environment: { OPENCLAW_STATE_DIR: "/separate/state" },
      stateIdentityUnverified: true,
      sourcePath: unitPath,
    });
    execFileMock.mockResolvedValue(nativeExit());
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("retry uninstall before deleting Gateway data");
    await expectFiles({ [unitPath]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it("preserves a Gateway with unresolved multiline environment-file identity", async () => {
    const home = tempDirs.make("openclaw-multiline-identity-");
    const env = { HOME: home };
    const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
    const environmentFile = path.join(home, "gateway.env");
    const definition = legacyCleanupUnit(`EnvironmentFile=${environmentFile}`);
    await writeUnit(environmentFile, `OPENCLAW_STATE_DIR=\\\n${path.join(home, "separate")}\n`);
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    mockManager({
      fragmentPath: unitPath,
      programArguments: legacyGatewayArguments,
      environmentFiles: [[environmentFile, false]],
    });
    versionFixture.useLegacyStateResponse = true;
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("retry uninstall before deleting Gateway data");
    await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it("preserves a unit that removes an inherited state selector", async () => {
    const home = tempDirs.make("openclaw-inherited-unset-");
    const env = { HOME: home, OPENCLAW_STATE_DIR: path.join(home, "selected") };
    const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit("UnsetEnvironment=OPENCLAW_STATE_DIR");
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
      definitionPaths: [unitPath],
    });
    versionFixture.useManagerEnvironmentResponse = true;
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(
        args.includes("org.freedesktop.systemd1.Manager") && args.at(-1) === "Environment"
          ? JSON.stringify({ type: "as", data: [`OPENCLAW_STATE_DIR=${env.OPENCLAW_STATE_DIR}`] })
          : "",
      ),
    );

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("retry uninstall before deleting Gateway data");
    await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it.each([true, false])(
    "preserves a missing-launcher backup beside an owned unit: %s",
    async (adjacent) => {
      const env = { HOME: tempDirs.make("openclaw-missing-backup-launcher-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const backup = legacyCleanupUnit(
        `ExecStart=${path.join(env.HOME, "bin/openclaw")} gateway run`,
      );
      if (adjacent) {
        await writeUnit(unitPath, legacyCleanupUnit());
      }
      await writeUnit(`${unitPath}.bak`, backup);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toHaveLength(adjacent ? 1 : 0);
      await expectFiles({ [unitPath]: null, [`${unitPath}.bak`]: backup });
    },
  );

  it.each([
    "CLAWDBOT_PROFILE=work",
    "OPENCLAW_STATE_DIR=./separate",
    "CLAWDBOT_STATE_DIR=./separate",
    "OPENCLAW_CONFIG_PATH=./separate.json",
    "CLAWDBOT_CONFIG_PATH=./separate.json",
    "OPENCLAW_HOME=/different-home",
  ])("preserves a separate default-name instance and its backups: %s", async (assignment) => {
    const env = { HOME: tempDirs.make("openclaw-separate-instance-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit(`Environment=${assignment}`);
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    const separator = assignment.indexOf("=");
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      environment: { [assignment.slice(0, separator)]: assignment.slice(separator + 1) },
      sourcePath: unitPath,
    });
    execFileMock.mockResolvedValue(nativeExit());

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
    await fs.unlink(unitPath);
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    await expectFiles({ [`${unitPath}.bak`]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it.each([".openclaw/openclaw.json", ".clawdbot/clawdbot.json"])(
    "removes the selected default instance using historical paths: %s",
    async (config) => {
      const env = { HOME: tempDirs.make("openclaw-historical-instance-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const entry = path.join(env.HOME, "clawdbot/dist/index.js");
      await writeUnit(entry, "");
      await writeUnit(path.join(env.HOME, "clawdbot/package.json"), '{"name":"clawdbot"}');
      const programArguments = [process.execPath, entry, "gateway", "run"];
      const environment = {
        CLAWDBOT_STATE_DIR: path.dirname(path.join(env.HOME, config)),
        CLAWDBOT_CONFIG_PATH: path.join(env.HOME, config),
      };
      const definition = legacyCleanupUnit(
        `ExecStart=${programArguments.join(" ")}`,
        ...Object.entries(environment).map(([key, value]) => `Environment=${key}=${value}`),
      );
      const backup = legacyCleanupUnit(
        `ExecStart=${programArguments.join(" ")}`,
        "Environment=CLAWDBOT_CONFIG_PATH=/separate/config.json",
      );
      await writeUnit(unitPath, definition);
      await writeUnit(`${unitPath}.bak`, backup);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments,
        environment,
        sourcePath: unitPath,
      });
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toHaveLength(1);
      await expectFiles({ [unitPath]: null, [`${unitPath}.bak`]: backup });
    },
  );

  it("does not inherit the uninstall caller's custom state into a legacy definition", async () => {
    const home = tempDirs.make("openclaw-selected-instance-");
    const env = { HOME: home, OPENCLAW_STATE_DIR: path.join(home, "selected") };
    const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(unitPath, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    execFileMock.mockResolvedValue(nativeExit());
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    await expectFiles({ [unitPath]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it("removes selected custom state supplied only by an environment file", async () => {
    const home = tempDirs.make("openclaw-file-selected-instance-");
    const env = { HOME: home, OPENCLAW_STATE_DIR: path.join(home, "selected") };
    const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
    const environmentFile = path.join(home, "gateway.env");
    const definition = legacyCleanupUnit(`EnvironmentFile=${environmentFile}`);
    await writeUnit(environmentFile, `OPENCLAW_STATE_DIR=${env.OPENCLAW_STATE_DIR}\n`);
    await writeUnit(unitPath, definition);
    mockManager({
      fragmentPath: unitPath,
      programArguments: legacyGatewayArguments,
      environmentFiles: [[environmentFile, false]],
    });
    versionFixture.useLegacyStateResponse = true;
    const query = expectDefined(execFileMock.getMockImplementation(), "manager fixture");
    execFileMock.mockImplementation(async (command, args, options) => {
      if (args.includes("--property=LoadState,ActiveState,MainPID,Job")) {
        return nativeExit("LoadState=loaded\nActiveState=inactive\nMainPID=0\nJob=\n");
      }
      if (args.includes("GetUnitProcesses")) {
        return nativeExit(JSON.stringify({ type: "a(sus)", data: [[]] }));
      }
      return command === "systemctl" ? nativeExit() : query(command, args, options);
    });

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toHaveLength(1);
    await expectFiles({
      [unitPath]: null,
      [environmentFile]: `OPENCLAW_STATE_DIR=${env.OPENCLAW_STATE_DIR}\n`,
    });
  });

  it.each(["orphan", "adjacent"])(
    "preserves an unverifiable UnsetEnvironment backup: %s",
    async (kind) => {
      const home = tempDirs.make("openclaw-unset-backup-");
      const env = { HOME: home, OPENCLAW_STATE_DIR: path.join(home, "selected") };
      const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit(
        `Environment=OPENCLAW_STATE_DIR=${env.OPENCLAW_STATE_DIR}`,
      );
      const backup = legacyCleanupUnit(
        `Environment=OPENCLAW_STATE_DIR=${env.OPENCLAW_STATE_DIR}`,
        "UnsetEnvironment=OPENCLAW_STATE_DIR",
      );
      await writeUnit(`${unitPath}.bak`, backup);
      if (kind === "adjacent") {
        await writeUnit(unitPath, definition);
        vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
          programArguments: legacyGatewayArguments,
          environment: env,
          sourcePath: unitPath,
        });
      }
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toHaveLength(kind === "adjacent" ? 1 : 0);
      await expectFiles({ [unitPath]: null, [`${unitPath}.bak`]: backup });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(
        kind === "adjacent",
      );
    },
  );

  it.each(["openclaw", "clawdbot", "openclaw.mjs", "clawdbot.mjs"])(
    "preserves an existing unverified direct launcher: %s",
    async (name) => {
      const env = { HOME: tempDirs.make("openclaw-direct-identity-") };
      const entry = path.join(env.HOME, "bin", name);
      await writeUnit(entry, '#!/bin/sh\nexec openclaw --profile work "$@"\n', 0o755);
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit(`ExecStart=${entry} gateway run`);
      await writeUnit(unitPath, definition);
      await writeUnit(`${unitPath}.bak`, definition);
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toEqual([]);
      await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
    },
  );

  it.each([
    "NODE_OPTIONS=--require=/profile.cjs",
    "-S 'NODE_OPTIONS=--import=/profile.mjs /usr/bin/clawdbot gateway run'",
    "--unset=OPENCLAW_PROFILE",
  ])("preserves unresolved env launcher state: %s", async (carrier) => {
    const env = { HOME: tempDirs.make("openclaw-carrier-identity-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const command = carrier.startsWith("-S") ? carrier : `${carrier} /usr/bin/clawdbot gateway run`;
    const definition = legacyCleanupUnit(`ExecStart=/usr/bin/env ${command}`);
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    execFileMock.mockResolvedValue(nativeExit());

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it.each([
    "default",
    "work",
    "legacy-work",
    "separate-state",
    "separate-config",
    "preload",
    "unreadable",
    "openclaw",
    "clawdbot",
    "openclaw-gateway",
    "clawdbot-gateway",
    "foreign-executable",
    "foreign-owner",
    "unknown-start",
    "unrecorded-launch",
    "reloaded-launch",
    "title-separate-state",
    "relative-state-reloaded-cwd",
    "relative-config-reloaded-cwd",
    "relative-state-unreadable-cwd",
  ])("uses the running process identity when the manager environment changed: %s", async (kind) => {
    const env = { HOME: tempDirs.make("openclaw-live-profile-") };
    const entry = path.join(env.HOME, "clawdbot/dist/index.js");
    await writeUnit(entry, "");
    await writeUnit(path.join(env.HOME, "clawdbot/package.json"), '{"name":"clawdbot"}');
    const programArguments = [process.execPath, entry, "gateway", "run"];
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit(`ExecStart=${programArguments.join(" ")}`);
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments,
      workingDirectory: env.HOME,
      sourcePath: unitPath,
    });
    const titleOnly = ![
      "default",
      "work",
      "legacy-work",
      "separate-state",
      "separate-config",
      "preload",
      "unreadable",
      "relative-state-reloaded-cwd",
      "relative-config-reloaded-cwd",
      "relative-state-unreadable-cwd",
    ].includes(kind);
    vi.spyOn(gatewayOwnerLease, "readGatewayOwnerLeaseAsync").mockResolvedValue(undefined);
    vi.spyOn(gatewayLockLegacy, "hasLinuxGatewayServiceLockIdentity").mockResolvedValue(true);
    const owned =
      kind === "default" ||
      ["openclaw", "clawdbot", "openclaw-gateway", "clawdbot-gateway"].includes(kind);
    vi.spyOn(gatewayLockProcess, "readGatewayLockProcessCmdline").mockReturnValue(
      titleOnly ? [owned ? kind : "openclaw"] : programArguments,
    );
    vi.spyOn(gatewayLockProcess, "readGatewayLockProcessStartTime").mockReturnValue(
      kind === "unknown-start" ? null : 123,
    );
    const originalRealpath = fs.realpath.bind(fs);
    vi.spyOn(fs, "realpath").mockImplementation(async (pathname, options) => {
      const filename = pathLikeToString(pathname);
      if (filename === "/proc/321/cwd") {
        if (kind === "relative-state-unreadable-cwd") {
          throw Object.assign(new Error("unreadable process cwd"), { code: "EACCES" });
        }
        return path.join(env.HOME, "separate");
      }
      return filename === "/proc/321/exe"
        ? kind === "foreign-executable"
          ? "/usr/bin/sleep"
          : originalRealpath(process.execPath, options)
        : originalRealpath(pathname, options);
    });
    const originalStat = fs.stat.bind(fs);
    vi.spyOn(fs, "stat").mockImplementation(async (pathname, options) => {
      if (pathLikeToString(pathname) === "/proc/321") {
        const stat = await originalStat(env.HOME);
        stat.uid = kind === "foreign-owner" ? 999_999 : (process.getuid?.() ?? 0);
        return stat;
      }
      return originalStat(pathname, options);
    });
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname, options) => {
      if (pathLikeToString(pathname) === "/proc/321/environ") {
        if (kind === "unreadable") {
          throw Object.assign(new Error("unreadable process environment"), { code: "EACCES" });
        }
        if (kind.startsWith("relative-state-")) {
          return "OPENCLAW_STATE_DIR=./.openclaw\0";
        }
        if (kind === "relative-config-reloaded-cwd") {
          return "CLAWDBOT_CONFIG_PATH=./.openclaw/openclaw.json\0";
        }
        return kind === "work"
          ? "OPENCLAW_PROFILE=work\0"
          : kind === "legacy-work"
            ? "CLAWDBOT_PROFILE=work\0"
            : kind === "separate-state" || kind === "title-separate-state"
              ? "CLAWDBOT_STATE_DIR=/separate/state\0"
              : kind === "separate-config"
                ? "OPENCLAW_CONFIG_PATH=/separate/config.json\0"
                : kind === "preload"
                  ? "NODE_OPTIONS=--require=/profile.cjs\0"
                  : "";
      }
      return originalReadFile(pathname, options);
    });
    versionFixture.useLegacyStateResponse = true;
    let stopped = false;
    execFileMock.mockImplementation(async (_command, args) => {
      stopped ||= args.includes("stop");
      return nativeExit(
        args.includes("ExecStart")
          ? JSON.stringify({
              type: "a(sasbttttuii)",
              data: [
                [
                  process.execPath,
                  kind === "reloaded-launch" ? [process.execPath, "/foreign.js"] : programArguments,
                  false,
                  1,
                  1,
                  0,
                  0,
                  kind === "unrecorded-launch" ? 0 : 321,
                  0,
                  0,
                ],
              ],
            })
          : args.includes("GetUnit") || args.includes("LoadUnit")
            ? JSON.stringify({
                type: "o",
                data: ["/org/freedesktop/systemd1/unit/legacy_2eservice"],
              })
            : args.includes("GetUnitProcesses")
              ? JSON.stringify({ type: "a(sus)", data: [[]] })
              : args.includes("--property=LoadState,ActiveState,MainPID,Job")
                ? `LoadState=loaded\nActiveState=${stopped ? "inactive" : "active"}\nMainPID=${stopped ? "0" : "321"}\nJob=\n`
                : "",
      );
    });

    const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
    if (owned) {
      await expect(removal).resolves.toHaveLength(2);
    } else {
      await expect(removal).rejects.toThrow("retry uninstall before deleting Gateway data");
    }
    await expectFiles({
      [unitPath]: owned ? null : definition,
      [`${unitPath}.bak`]: owned ? null : definition,
    });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(owned);
  });

  it.each(["definition", "drop-in"])(
    "preserves companion unit enablement from %s",
    async (source) => {
      const env = { HOME: tempDirs.make("openclaw-legacy-companion-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const dropInPath = `${unitPath}.d/companion.conf`;
      const companion = "[Install]\nAlso=openclaw-node.service openclaw-gateway-work.service\n";
      const definition = legacyCleanupUnit() + (source === "definition" ? companion : "");
      await writeUnit(unitPath, definition);
      await writeUnit(`${unitPath}.bak`, definition);
      if (source === "drop-in") {
        await writeUnit(dropInPath, companion);
      }
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
        definitionPaths: source === "drop-in" ? [unitPath, dropInPath] : [unitPath],
      });
      execFileMock.mockResolvedValue(nativeExit());

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow("retry uninstall before deleting Gateway data");
      await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
    },
  );

  it.each([
    [[], undefined, "openclaw"],
    [["--env-file=/profile.env"], undefined, null],
    [["--env-file-if-exists", "/profile.env"], undefined, null],
    [["--import", "/profile.mjs"], undefined, null],
    [[], "--env-file=/profile.env", null],
    [[], "--require /profile.cjs", null],
    [[], "--max-old-space-size=2048", "openclaw"],
  ] as const)("checks runtime profile sources: %j / %s", async (options, nodeOptions, marker) => {
    await expect(
      detectGatewayCommandMarker(
        [process.execPath, ...options, legacyGatewayArguments[1]!, "gateway", "run"],
        { NODE_OPTIONS: nodeOptions },
      ),
    ).resolves.toBe(marker);
  });

  it.each(["OPENCLAW_PROFILE=work", "NODE_OPTIONS=--env-file=/profile.env"])(
    "preserves manager-inherited profile uncertainty: %s",
    async (assignment) => {
      const env = { HOME: tempDirs.make("openclaw-manager-profile-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      await writeUnit(unitPath, definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: legacyGatewayArguments,
        sourcePath: unitPath,
      });
      versionFixture.useManagerEnvironmentResponse = true;
      versionFixture.useLegacyStateResponse = true;
      execFileMock.mockImplementation(async (_command, args) =>
        nativeExit(
          args.includes("org.freedesktop.systemd1.Manager") && args.at(-1) === "Environment"
            ? JSON.stringify({ type: "as", data: [assignment] })
            : args.includes("GetUnit")
              ? JSON.stringify({
                  type: "o",
                  data: ["/org/freedesktop/systemd1/unit/legacy_2eservice"],
                })
              : args.includes("--property=LoadState,ActiveState,MainPID,Job")
                ? "LoadState=loaded\nActiveState=active\nMainPID=123\nJob=\n"
                : "",
        ),
      );

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow("retry uninstall before deleting Gateway data");
      await expectFiles({ [unitPath]: definition });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
    },
  );

  it.each(["managed", "custom"])("verifies the resident Gateway launcher: %s", async (kind) => {
    const home = tempDirs.make("openclaw-resident-legacy-");
    const env = { HOME: home, OPENCLAW_STATE_DIR: path.join(home, "state") };
    const prefix = path.join(env.OPENCLAW_STATE_DIR, "git-install");
    const release = path.join(prefix, "releases/current/openclaw");
    await writeUnit(path.join(release, "dist/index.js"), "");
    await writeUnit(path.join(release, "package.json"), JSON.stringify({ name: "openclaw" }));
    await fs.symlink(release, path.join(prefix, "openclaw"), "junction");
    const { writeLauncher } = await import("../update/launcher.js");
    const launcher = await writeLauncher(prefix);
    if (kind === "custom") {
      await fs.writeFile(launcher, "process.exit(0)\n");
    }
    const unitPath = path.join(home, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit(
      `Environment=OPENCLAW_STATE_DIR=${env.OPENCLAW_STATE_DIR}`,
      `ExecStart=${process.execPath} ${launcher} gateway run`,
    );
    await writeUnit(unitPath, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: [process.execPath, launcher, "gateway", "run"],
      environment: env,
      sourcePath: unitPath,
    });
    execFileMock.mockResolvedValue(nativeExit());

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toHaveLength(kind === "managed" ? 1 : 0);
    await expectFiles({ [unitPath]: kind === "managed" ? null : definition });
  });

  it.each(["recognized-legacy", "missing-legacy", "missing-custom", "foreign"])(
    "respects packaged command identity: %s",
    async (kind) => {
      const env = { HOME: tempDirs.make("openclaw-package-identity-") };
      const packageRoot = path.join(env.HOME, kind === "foreign" ? "openclaw" : "clawdbot");
      const entry =
        kind === "missing-custom"
          ? path.join(env.HOME, "bin/clawdbot")
          : path.join(packageRoot, "dist/index.js");
      if (kind === "foreign" || kind === "recognized-legacy") {
        await writeUnit(entry, "");
        await writeUnit(
          path.join(packageRoot, "package.json"),
          JSON.stringify({ name: kind === "foreign" ? "foreign" : "clawdbot" }),
        );
      }
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit(`ExecStart=${process.execPath} ${entry} gateway run`);
      await writeUnit(unitPath, definition);
      await writeUnit(unitPath + ".bak", definition);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: [process.execPath, entry, "gateway", "run"],
        sourcePath: unitPath,
      });
      execFileMock.mockResolvedValue(nativeExit());

      const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
      if (kind.startsWith("missing-")) {
        await expect(removal).rejects.toThrow("retry uninstall before deleting Gateway data");
      } else {
        await expect(removal).resolves.toEqual(
          kind === "recognized-legacy"
            ? [
                { kind: "unit", name: "clawdbot-gateway", unitPath },
                {
                  kind: "backup",
                  name: "clawdbot-gateway",
                  unitPath,
                  backupPath: unitPath + ".bak",
                },
              ]
            : [],
        );
      }
      await expectFiles({
        [unitPath]: kind === "recognized-legacy" ? null : definition,
        [unitPath + ".bak"]: kind === "recognized-legacy" ? null : definition,
      });
      expect(
        execFileMock.mock.calls.some(
          ([, args]) => args.includes("disable") || args.includes("stop"),
        ),
      ).toBe(kind === "recognized-legacy");
    },
  );

  it("preserves a node command with retained Gateway markers", async () => {
    const env = { HOME: tempDirs.make("openclaw-marked-node-legacy-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit("ExecStart=/usr/bin/openclaw node run");
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    versionFixture.useLegacyStateResponse = true;
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: ["/usr/bin/openclaw", "node", "run"],
      sourcePath: unitPath,
    });
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(
        args.includes("GetUnit")
          ? JSON.stringify({ type: "o", data: ["/org/freedesktop/systemd1/unit/node_2eservice"] })
          : args.includes("--property=LoadState,ActiveState,MainPID,Job")
            ? "LoadState=loaded\nActiveState=active\nMainPID=123\nJob=\n"
            : "",
      ),
    );

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("retry uninstall before deleting Gateway data");
    await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it.each([
    "argv",
    "environment",
    "environment-file",
    "shell",
    "env-split",
    "nested-shell",
    "login-shell",
  ])("preserves an effective named profile from %s", async (source) => {
    const env = { HOME: tempDirs.make("openclaw-profile-legacy-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition =
      source === "environment-file"
        ? legacyCleanupUnit("EnvironmentFile=/home/test/profile.env")
        : legacyCleanupUnit();
    await writeUnit(unitPath, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments:
        source === "argv"
          ? [...legacyGatewayArguments.slice(0, 2), "--profile", "work", "gateway", "run"]
          : source === "shell"
            ? ["/bin/sh", "-c", "OPENCLAW_PROFILE=work exec /usr/bin/openclaw gateway run"]
            : source === "env-split"
              ? [
                  "/usr/bin/env",
                  "-S",
                  "NODE_ENV=production OPENCLAW_PROFILE=work /usr/bin/openclaw gateway run",
                ]
              : source === "login-shell"
                ? ["/bin/bash", "-lc", "exec /usr/bin/openclaw gateway run"]
                : source === "nested-shell"
                  ? [
                      "/bin/sh",
                      "-c",
                      "/bin/sh -c 'OPENCLAW_PROFILE=work exec /usr/bin/openclaw gateway run'",
                    ]
                  : [...legacyGatewayArguments, "run"],
      environment: {
        OPENCLAW_SERVICE_MARKER: "openclaw",
        OPENCLAW_SERVICE_KIND: "gateway",
        ...(source === "environment" || source === "environment-file"
          ? { OPENCLAW_PROFILE: "work" }
          : {}),
      },
      sourcePath: unitPath,
    });
    versionFixture.useLegacyStateResponse = true;
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(
        args.includes("GetUnit")
          ? JSON.stringify({
              type: "o",
              data: ["/org/freedesktop/systemd1/unit/clawdbot_2dgateway_2eservice"],
            })
          : args.includes("--property=LoadState,ActiveState,MainPID,Job")
            ? "LoadState=loaded\nActiveState=active\nMainPID=123\nJob=\n"
            : "",
      ),
    );

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("retry uninstall before deleting Gateway data");
    await expectFiles({ [unitPath]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it.each([
    ["argv", "[Service]\nExecStart=/usr/bin/clawdbot --profile work gateway run\n"],
    ["environment", legacyCleanupUnit("Environment=OPENCLAW_PROFILE=work")],
    ["environment-file", legacyCleanupUnit("EnvironmentFile=/home/test/profile.env")],
    [
      "shell",
      legacyGatewayUnit(
        "2026.6.35",
        "ExecStart=/bin/sh -c 'OPENCLAW_PROFILE=work exec /usr/bin/openclaw gateway run'",
      ),
    ],
  ])("preserves an orphaned named-profile backup: %s", async (_source, backup) => {
    const env = { HOME: tempDirs.make("openclaw-profile-backup-") };
    const backupPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service.bak");
    await writeUnit(backupPath, backup);
    execFileMock.mockResolvedValue(nativeExit());

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    await expectFiles({ [backupPath]: backup });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it.each(["", ".bak"])("does not skip managerless legacy artifacts: %s", async (suffix) => {
    const env = { HOME: tempDirs.make("openclaw-managerless-legacy-") };
    const unitPath = path.join(env.HOME, `.config/systemd/user/clawdbot-gateway.service${suffix}`);
    await writeUnit(unitPath, legacyCleanupUnit());
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (pathname, options) => {
      if (pathLikeToString(pathname) === unitPath) {
        return lstat(pathname, options);
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    await expect(isSystemdServiceAbsent(env)).resolves.toBe(false);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("preserves a quiescent legacy mask", async () => {
    const env = { HOME: tempDirs.make("openclaw-masked-legacy-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    await fs.mkdir(path.dirname(unitPath), { recursive: true });
    await fs.symlink("/dev/null", unitPath);
    versionFixture.useLegacyStateResponse = true;
    const inspect = vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart");
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(
        args.includes("GetUnit")
          ? JSON.stringify({ type: "o", data: ["/org/freedesktop/systemd1/unit/masked_2eservice"] })
          : args.includes("GetUnitProcesses")
            ? JSON.stringify({ type: "a(sus)", data: [[]] })
            : args.includes("--property=LoadState,ActiveState,MainPID,Job")
              ? "LoadState=masked\nActiveState=inactive\nMainPID=0\nJob=\n"
              : "",
      ),
    );

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    expect((await fs.lstat(unitPath)).isSymbolicLink()).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
  });

  it.each([
    "absent",
    "quiescent",
    "not-found-active",
    "alias-active",
    "pending-job",
    "lingering-process",
    "unavailable",
  ])("checks exact fileless legacy runtime without loading it: %s", async (kind) => {
    const env = { HOME: tempDirs.make("openclaw-manager-only-legacy-") };
    versionFixture.useLegacyStateResponse = true;
    const inspect = vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart");
    execFileMock.mockImplementation(async (_command, args) => {
      if (kind === "unavailable") {
        return failure("Failed to connect to bus");
      }
      if (args.includes("GetUnit")) {
        return kind === "absent"
          ? failure("Call failed: Unit clawdbot-gateway.service not loaded.")
          : nativeExit(
              JSON.stringify({
                type: "o",
                data: ["/org/freedesktop/systemd1/unit/foreign_2eservice"],
              }),
            );
      }
      if (args.includes("GetUnitProcesses")) {
        return nativeExit(
          JSON.stringify({
            type: "a(sus)",
            data: [kind === "lingering-process" ? [["/fixture", 321, "worker"]] : []],
          }),
        );
      }
      return nativeExit(
        kind === "not-found-active" || kind === "alias-active"
          ? "LoadState=not-found\nActiveState=active\nMainPID=123\nJob=\n"
          : `LoadState=not-found\nActiveState=inactive\nMainPID=0\nJob=${kind === "pending-job" ? "7" : ""}\n`,
      );
    });

    const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
    if (kind === "absent" || kind === "quiescent") {
      await expect(removal).resolves.toEqual([]);
    } else if (kind === "unavailable") {
      await expect(removal).rejects.toThrow();
    } else {
      await expect(removal).rejects.toThrow("retry uninstall before deleting Gateway data");
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(
      execFileMock.mock.calls.some(([, args]) => args.includes("disable") || args.includes("stop")),
    ).toBe(false);
  });

  it("keeps owned definitions when disable succeeds but stop fails", async () => {
    const env = { HOME: tempDirs.make("openclaw-stop-failed-legacy-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = legacyCleanupUnit();
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: legacyGatewayArguments,
      sourcePath: unitPath,
    });
    execFileMock.mockImplementation(async (_command, args) =>
      args[1] === "stop" ? failure("stop job failed") : nativeExit(),
    );

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("systemctl stop failed: stop job failed");

    await expectFiles({ [unitPath]: definition, [`${unitPath}.bak`]: definition });
  });

  it.each([
    "ExecStart=/opt/chat-bridge/bin/bridge gateway --config /home/test/.clawdbot/bridge.json",
    "ExecStart=/usr/bin/clawdbot gateway\nExecStart=\nExecStart=/usr/bin/sleep infinity",
    "ExecStart=/bin/sh -c 'openclaw gateway run & exec /usr/local/bin/bridge'",
    "ExecStart=/bin/sh -c 'exec /usr/bin/openclaw gateway run'",
    "ExecStart=/usr/bin/clawdbot gateway status",
    "ExecStart=/bin/bash -lc 'exec /usr/bin/openclaw gateway run'",
  ])("preserves an unowned definition and orphan backup: %s", async (command) => {
    const env = { HOME: tempDirs.make("openclaw-unowned-command-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = `[Service]\n${command}\n`;
    await writeUnit(unitPath, definition);
    await writeUnit(`${unitPath}.bak`, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: ["/usr/bin/sleep", "infinity"],
      sourcePath: unitPath,
    });
    execFileMock.mockResolvedValue(nativeExit());

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);
    await fs.unlink(unitPath);
    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).resolves.toEqual([]);

    await expectFiles({ [`${unitPath}.bak`]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it("refuses cleanup when a foreign disk definition still has a loaded Gateway", async () => {
    const env = { HOME: tempDirs.make("openclaw-replaced-legacy-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const definition = "[Service]\nExecStart=/usr/bin/sleep infinity\n";
    await writeUnit(unitPath, definition);
    vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
      programArguments: ["/usr/bin/openclaw", "gateway", "run"],
      sourcePath: unitPath,
    });
    versionFixture.useLegacyStateResponse = true;
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(
        args.includes("GetUnit")
          ? JSON.stringify({
              type: "o",
              data: ["/org/freedesktop/systemd1/unit/foreign_2eservice"],
            })
          : args.includes("--property=LoadState,ActiveState,MainPID,Job")
            ? "LoadState=loaded\nActiveState=active\nMainPID=123\nJob=\n"
            : "",
      ),
    );

    await expect(
      uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
    ).rejects.toThrow("retry uninstall before deleting Gateway data");

    await expectFiles({ [unitPath]: definition });
    expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
  });

  it.each(["fragment", "launcher", "reload", "foreign", "owned"])(
    "preserves unowned effective state or backup: %s",
    async (kind) => {
      const env = { HOME: tempDirs.make("openclaw-effective-legacy-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = legacyCleanupUnit();
      const backup = "[Service]\nExecStart=/usr/bin/sleep infinity\n";
      await writeUnit(unitPath, definition);
      await writeUnit(`${unitPath}.bak`, backup);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments:
          kind === "foreign" ? ["/usr/bin/sleep", "infinity"] : legacyGatewayArguments,
        sourcePath: kind === "fragment" ? `/other/clawdbot-gateway.service` : unitPath,
        ...(kind === "launcher" ? { managedOverrides: { launcher: "command" as const } } : {}),
        ...(kind === "reload" ? { reloadPending: true as const } : {}),
      });
      execFileMock.mockResolvedValue(nativeExit());

      const removal = uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout });
      if (kind === "owned") {
        await expect(removal).resolves.toHaveLength(1);
      } else {
        await expect(removal).rejects.toThrow("retry uninstall before deleting Gateway data");
      }
      await expectFiles({
        [unitPath]: kind === "owned" ? null : definition,
        [`${unitPath}.bak`]: backup,
      });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(
        kind === "owned",
      );
    },
  );

  it.each([true, false])(
    "preserves a same-name non-Gateway with definition present: %s",
    async (present) => {
      const env = { HOME: tempDirs.make("openclaw-foreign-unit-") };
      const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
      const definition = "[Service]\nExecStart=/usr/bin/sleep infinity\n";
      const backup = present ? legacyCleanupUnit() : definition;
      if (present) {
        await writeUnit(unitPath, definition);
      }
      await writeUnit(`${unitPath}.bak`, backup);
      vi.spyOn(systemdServiceFiles, "readSystemdServiceExecStart").mockResolvedValue({
        programArguments: ["/usr/bin/sleep", "infinity"],
        sourcePath: unitPath,
      });
      execFileMock.mockResolvedValue(nativeExit("enabled"));

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).resolves.toEqual([]);

      await expectFiles({ [unitPath]: present ? definition : null, [`${unitPath}.bak`]: backup });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
    },
  );

  it.each([
    ["", "EACCES"],
    [".bak", "EIO"],
  ])("reports legacy %s inspection failure %s before cleanup", async (suffix, code) => {
    const env = { HOME: tempDirs.make("openclaw-legacy-inspection-") };
    const unitPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service");
    const inspectedPath = `${unitPath}${suffix}`;
    const definition = "[Unit]\nDescription=Legacy inspection fixture\n";
    await writeUnit(inspectedPath, definition);
    const inspectionError = Object.assign(new Error("legacy inspection failed"), { code });
    if (suffix === ".bak") {
      const lstat = fs.lstat.bind(fs);
      vi.spyOn(fs, "lstat").mockImplementation(async (...args) => {
        if (pathLikeToString(args[0]) === inspectedPath) {
          throw inspectionError;
        }
        return lstat(...args);
      });
    }
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname, options) => {
      if (suffix === "" && pathLikeToString(pathname) === inspectedPath) {
        throw inspectionError;
      }
      return originalReadFile(pathname, options);
    });
    execFileMock.mockImplementation(async (_command, args) =>
      args[0] === "--version"
        ? nativeExit("systemd 252")
        : failure("disabled", { stdout: "disabled" }),
    );
    const { write, stdout } = captureOutput();

    await expect(uninstallLegacySystemdUnits({ env, stdout })).rejects.toBe(inspectionError);
    await expect(originalReadFile(inspectedPath, "utf8")).resolves.toBe(definition);
    expect(write).not.toHaveBeenCalled();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each(["loaded", "unavailable", "pending-job", "pid", "inspection-failed"])(
    "preserves an owned backup when the manager is %s",
    async (manager) => {
      versionFixture.useLegacyStateResponse = true;
      const env = { HOME: tempDirs.make("openclaw-loaded-foreign-") };
      const backupPath = path.join(env.HOME, ".config/systemd/user/clawdbot-gateway.service.bak");
      const backup = legacyCleanupUnit();
      await writeUnit(backupPath, backup);
      execFileMock.mockImplementation(async (_command, args) => {
        if (manager === "unavailable") {
          return failure("spawn systemctl ENOENT", { errorCode: "ENOENT" });
        }
        if (!args.includes("--property=LoadState,ActiveState,MainPID,Job")) {
          return nativeExit();
        }
        if (manager === "inspection-failed") {
          return failure("Failed to connect to bus");
        }
        return nativeExit(
          manager === "loaded"
            ? "LoadState=loaded\nActiveState=active\nMainPID=123\nJob=\n"
            : `LoadState=not-found\nActiveState=inactive\nMainPID=${manager === "pid" ? "123" : "0"}\nJob=${manager === "pending-job" ? "7" : ""}\n`,
        );
      });

      await expect(
        uninstallLegacySystemdUnits({ env, stdout: captureOutput().stdout }),
      ).rejects.toThrow("retry uninstall before deleting Gateway data");
      await expectFiles({ [backupPath]: backup });
      expect(execFileMock.mock.calls.some(([, args]) => args.includes("disable"))).toBe(false);
    },
  );

  it.each([
    "none",
    "profile",
    "prefix",
    "shared",
    "data-home",
    "unreadable",
    "custom-path",
    "unrelated",
  ])("checks surviving drop-ins before removing an orphaned legacy backup (%s)", async (dropIn) => {
    const tempHomeRoot = tempDirs.make("openclaw-legacy-backup-");
    const env: { HOME: string; SYSTEMD_UNIT_PATH?: string } = {
      HOME: path.join(tempHomeRoot, "home"),
    };
    const backupPath = path.join(
      env.HOME,
      ".config",
      "systemd",
      "user",
      "clawdbot-gateway.service.bak",
    );
    const unitPath = backupPath.slice(0, -".bak".length);
    const backup = legacyCleanupUnit();
    await writeUnit(backupPath, backup, 0o600);
    const dropInDirectory =
      dropIn === "prefix"
        ? path.join(path.dirname(unitPath), "clawdbot-.service.d")
        : dropIn === "shared"
          ? path.join(path.dirname(unitPath), "service.d")
          : dropIn === "data-home"
            ? path.join(env.HOME, ".local/share/systemd/user/clawdbot-gateway.service.d")
            : dropIn === "unrelated"
              ? path.join(path.dirname(unitPath), "openclaw-node.service.d")
              : `${unitPath}.d`;
    const dropInPath = path.join(dropInDirectory, "profile.conf");
    const profile = "[Service]\nEnvironment=OPENCLAW_PROFILE=work\n";
    if (!["none", "unreadable", "custom-path"].includes(dropIn)) {
      await writeUnit(dropInPath, profile);
    }
    if (dropIn === "unreadable") {
      const readdir = fs.readdir.bind(fs);
      vi.spyOn(fs, "readdir").mockImplementation(async (...args: Parameters<typeof fs.readdir>) => {
        if (pathLikeToString(args[0]) === dropInDirectory) {
          throw Object.assign(new Error("drop-ins unavailable"), { code: "EACCES" });
        }
        return readdir(...args);
      });
    }
    if (dropIn === "custom-path") {
      env.SYSTEMD_UNIT_PATH = path.dirname(unitPath);
    }
    execFileMock.mockImplementation(async (_command, args) =>
      nativeExit(
        args.includes("--property=LoadState,ActiveState,MainPID,Job")
          ? "LoadState=not-found\nActiveState=inactive\nMainPID=0\nJob=\n"
          : "",
      ),
    );

    const units = await uninstallLegacySystemdUnits({
      env,
      stdout: captureOutput().stdout,
    });

    const removed = dropIn === "none" || dropIn === "unrelated";
    expect(units).toEqual(
      removed
        ? [
            {
              kind: "backup",
              name: "clawdbot-gateway",
              unitPath,
              backupPath,
            },
          ]
        : [],
    );
    await expectFiles({ [unitPath]: null, [backupPath]: removed ? null : backup });
    if (!["none", "unreadable", "custom-path"].includes(dropIn)) {
      await expectFiles({ [dropInPath]: profile });
    }
    expect(
      execFileMock.mock.calls.some(
        ([, args]) =>
          args.includes("disable") || args.includes("LoadUnit") || args.includes("start"),
      ),
    ).toBe(false);
  });
});

it.each(["absent", "reload-failed"] as const)(
  "removes only safely disabled user units: %s",
  async (scenario) => {
    const { env, unitPath } = await fixture("user");
    const unitName = GATEWAY_SERVICE;
    if (scenario !== "absent") {
      await writeUnit(unitPath, "[Unit]\nDescription=OpenClaw Gateway\n");
    }
    if (scenario === "absent") {
      await writeUnit(
        `${unitPath}.bak`,
        "Environment=OPENCLAW_GATEWAY_TOKEN=orphaned-token\n",
        0o600,
      );
    }
    execFileMock
      .mockImplementationOnce(nativeResult(["--version"]))
      .mockImplementationOnce(userCommand("disable", "--now", unitName));
    if (scenario === "reload-failed") {
      execFileMock.mockImplementationOnce(userResult(failure("Bus unavailable"), "daemon-reload"));
    }
    const { write, stdout } = captureOutput();
    const operation = uninstallUserSystemdGatewayUnit({ env, stdout });
    if (scenario === "reload-failed") {
      await expect(operation).rejects.toThrow("systemctl daemon-reload failed: Bus unavailable");
    } else {
      expect(await operation).toMatchObject({
        unitName,
        unitPath,
        removed: scenario !== "absent",
        disabled: true,
      });
    }
    await expectFiles({ [unitPath]: null });
    if (scenario === "absent") {
      await expectFiles({ [`${unitPath}.bak`]: null });
    }
    if (scenario === "absent") {
      expect(requireFirstWrite(write)).toContain("User-scope systemd unit not found");
    }
  },
);
describe("systemd service control", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    systemOwnership.mockReset();
    systemOwnership.mockResolvedValue();
    vi.spyOn(fs, "access").mockRejectedValue(
      Object.assign(new Error("missing fixture unit"), { code: "ENOENT" }),
    );
  });

  it("checks system ownership for the selected legacy user unit", async () => {
    vi.spyOn(fs, "access").mockImplementation(async (target) => {
      const p = pathLikeToString(target);
      if (p.includes("/.config/systemd/user/") && p.endsWith("/openclaw-lisa.service")) {
        return;
      }
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    });
    systemOwnership.mockRejectedValueOnce(new Error("same-name system ownership"));
    execFileMock.mockResolvedValueOnce(nativeExit());

    await expect(
      startSystemdService({
        stdout: captureOutput().stdout,
        env: { HOME: MANAGED_HOME, OPENCLAW_PROFILE: "lisa" },
      }),
    ).rejects.toThrow("same-name system ownership");

    expect(systemOwnership).toHaveBeenCalledWith("openclaw-lisa.service");
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("reports the start mutation before output despite observer failure", async () => {
    const sequence: string[] = [];
    execFileMock.mockResolvedValueOnce(nativeExit());
    execFileMock.mockImplementationOnce(async (_cmd, args) => {
      expectUserCommand(args, "reset-failed", GATEWAY_SERVICE);
      sequence.push(args[1] ?? "");
      return failure(`Unit ${GATEWAY_SERVICE} not loaded.`);
    });
    execFileMock.mockImplementationOnce(async (_cmd, args) => {
      expectUserCommand(args, "start", GATEWAY_SERVICE);
      sequence.push(args[1] ?? "");
      return nativeExit();
    });
    const write = vi.fn();
    const onMutation = vi.fn(() => {
      throw new Error("audit failed");
    });
    const operation = startSystemdService({
      stdout: captureOutput(write).stdout,
      env: { HOME: MANAGED_HOME },
      onMutation,
    });
    await expect(operation).resolves.toBeUndefined();
    expect(sequence).toEqual(["reset-failed", "start"]);
    expect(
      expectDefined(onMutation.mock.invocationCallOrder[0], "start audit call order"),
    ).toBeLessThan(expectDefined(write.mock.invocationCallOrder[0], "start output call order"));
    expect(requireFirstWrite(write)).toContain("Started systemd service");
    expect(onMutation).toHaveBeenCalledWith({ mode: "systemctl-start" });
  });

  it("surfaces unavailable user-manager stop failures", async () => {
    vi.spyOn(os, "userInfo").mockImplementationOnce(() => {
      throw new Error("no user info");
    });
    execFileMock.mockResolvedValue(failure("Failed to connect to bus"));
    const operation = stopSystemdService({
      stdout: captureOutput().stdout,
      env: { HOME: MANAGED_HOME, USER: "", LOGNAME: "" },
    });
    await expect(operation).rejects.toMatchObject({ reason: "systemd-user-bus-unavailable" });
  });

  it.each([false, true])(
    "restarts the sudo caller unless a root manager is explicit (%s)",
    async (rootManager) => {
      mockEffectiveUid(0);
      const env = rootManager
        ? {
            HOME: "/root",
            USER: "root",
            LOGNAME: "root",
            SUDO_USER: "debian",
            XDG_RUNTIME_DIR: "/run/user/0",
            DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/0/bus",
          }
        : {
            HOME: MANAGED_HOME,
            SUDO_USER: "debian",
            USER: "root-env-stale",
            LOGNAME: "root-env-stale",
          };
      if (rootManager) {
        vi.spyOn(os, "userInfo").mockReturnValue({
          username: "root",
          uid: 0,
          gid: 0,
          shell: "/bin/bash",
          homedir: "/root",
        });
      }
      const success = (...args: string[]) =>
        rootManager ? userCommand(...args) : machineCommand("debian", ...args);
      execFileMock
        .mockImplementationOnce(success("status"))
        .mockImplementationOnce(success("reset-failed", GATEWAY_SERVICE))
        .mockImplementationOnce(success("restart", GATEWAY_SERVICE));
      expect(resolveSystemdUserServiceAccount(env)).toBe(rootManager ? "root" : "debian");
      expect(hasSudoToRootSystemdUserManagerMismatch(env)).toBe(!rootManager);
      await assertRestartSuccess(env);
    },
  );
});
