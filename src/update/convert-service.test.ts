import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as native from "../daemon/exec-file.js";
import type * as RuntimePinState from "../daemon/runtime-pin-state.js";
import type * as ServiceLayout from "../daemon/service-layout.js";
import type * as ServiceReconciliation from "../daemon/service-reconciliation.js";
import type { GatewayServiceCommandConfig } from "../daemon/service-types.js";
import type * as Service from "../daemon/service.js";
import { resolveGatewayService } from "../daemon/service.js";
import * as systemd from "../daemon/systemd-scope.js";
import { writePackageRoot } from "../infra/package-update-steps.test-support.js";
import * as globalInstall from "../infra/update-global.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";

const mocks = vi.hoisted(() => ({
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
  resolveGatewayService: vi.fn(() => ({ readCommand: mocks.readCommand, stage: mocks.stage })),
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
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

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
    vi.spyOn(systemd, "readSystemdUserGatewayCommand").mockResolvedValue({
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
