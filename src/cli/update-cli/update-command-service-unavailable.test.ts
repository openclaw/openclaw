import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { GATEWAY_SERVICE_SELECTOR_ENV_KEYS } from "../../daemon/constants.js";
import * as gatewayBindings from "../../daemon/managed-gateway-bindings.js";
import {
  ServiceInspectionError,
  type ServiceInspectionReason,
} from "../../daemon/service-inspection-error.js";
import * as service from "../../daemon/service.js";
import {
  createMockGatewayService,
  mockSystemAccountHome,
} from "../../daemon/service.test-helpers.js";
import * as pluginMigrations from "../../infra/deferred-plugin-migrations.js";
import { listDirectoryTreeStrictSync } from "../../infra/directory-walk.js";
import * as gatewayNamespace from "../../infra/gateway-lock-payload.js";
import * as processes from "../../infra/gateway-lock-process.js";
import * as gatewayLockRecovery from "../../infra/gateway-lock-recovery-namespace.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import * as packageFilesystem from "../../infra/package-update-filesystem.js";
import { writePackageRoot } from "../../infra/package-update-steps.test-support.js";
import { SqliteReadOnlyInspectionContentionError } from "../../infra/sqlite-readonly-worker-protocol.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import * as processIdentity from "../../shared/pid-alive.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { mockProcessPlatform, withMockedPlatform } from "../../test-utils/vitest-spies.js";
import * as installationIdentity from "../../update/installation-identity.js";
import { writeFixtureJsonSync } from "../cli-fixtures.test-support.js";
import { readPackageVersion } from "./shared.js";
import * as serviceAccount from "./update-command-admit-service-account.js";
import * as databaseContext from "./update-command-database-context.js";
import { createStage } from "./update-command-fresh-preview.test-support.js";
import { installFreshUpdateFixture } from "./update-command-fresh.test-support.js";
import * as packageUpdate from "./update-command-package.js";
import { UpdateCommandFailure } from "./update-command-result.js";
import { assertManagedGatewayArtifactPublication } from "./update-command-service-revalidation.js";
import { updateCommand } from "./update-command.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const hostPlatform = process.platform;
const hostNamespace = gatewayNamespace.readGatewayLockProcessNamespace();
function withHostPlatform<T>(run: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { configurable: true, value: hostPlatform });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}
beforeEach(() => {
  vi.spyOn(gatewayNamespace, "readGatewayLockProcessNamespace").mockReturnValue(hostNamespace);
  const classifyNamespace = gatewayLockRecovery.classifyGatewayLockProcessNamespace;
  vi.spyOn(gatewayLockRecovery, "classifyGatewayLockProcessNamespace").mockImplementation(
    (...args) => withHostPlatform(() => classifyNamespace(...args)),
  );
  for (const key of ["isPidAlive", "isPidDefinitelyDead"] as const) {
    const original = processIdentity[key];
    vi.spyOn(processIdentity, key).mockImplementation((pid) =>
      withHostPlatform(() => original(pid)),
    );
  }
  mockSystemAccountHome();
  for (const key of [
    ...GATEWAY_SERVICE_SELECTOR_ENV_KEYS,
    "OPENCLAW_UPDATE_RUN_HANDOFF",
    "OPENCLAW_CONTROL_PLANE_UPDATE_SENTINEL_META",
    "OPENCLAW_SUPERVISOR_MODE",
    "OPENCLAW_HOME",
  ]) {
    vi.stubEnv(key, undefined);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function unavailableService(reason: ServiceInspectionReason) {
  const native = createMockGatewayService();
  vi.spyOn(native, "readCommand").mockRejectedValue(new ServiceInspectionError(reason));
  vi.spyOn(service, "resolveGatewayService").mockReturnValue(native);
  return native;
}

function gatewayOwner(pid = process.pid) {
  return acquireGatewayStateOwner({
    databasePath: resolveOpenClawStateSqlitePath(),
    payload: {
      pid,
      startTime:
        withHostPlatform(() => processIdentity.getFileLockProcessStartTime(pid)) ?? undefined,
      processNamespace: gatewayNamespace.readGatewayLockProcessNamespace(),
      createdAt: new Date().toISOString(),
      configPath: process.env.OPENCLAW_CONFIG_PATH!,
      role: "gateway",
      port: 18789,
    },
  });
}

it.each([
  ["win32", "same", true, "service-manager-unavailable"],
  ["win32", "absent", false, "service-manager-unavailable"],
  ["win32", "unreadable", true, "service-manager-unavailable"],
  ["win32", "other", false, "service-manager-unavailable"],
  ["win32", "foreign", true, "service-manager-unavailable"],
  ["win32", "dead", false, "service-manager-unavailable"],
  ["linux", "same", true, "systemd-user-bus-unavailable"],
  ["linux", "relative", true, "systemd-inspection-deadline-exceeded"],
  ["linux", "retitled", true, "service-manager-unavailable"],
  ["linux", "unreadable", true, "service-manager-access-denied"],
  ["linux", "other", false, "service-manager-unavailable"],
  ["linux", "absent", false, "service-manager-unavailable"],
  ["linux", "absent", false, "systemd-user-bus-unavailable"],
  ["linux", "absent", false, "service-manager-access-denied"],
  ["linux", "absent", false, "systemd-inspection-deadline-exceeded"],
  ["darwin", "same", true, "launchd-gui-domain-unavailable"],
  ["linux", "same", false, "systemd-user-bus-unavailable", true],
  ["win32", "same", false, "windows-task-inspection-failed", true],
] as const)(
  "admits unavailable service inspection safely (%s, owner=%s, refused=%s, reason=%s, already-current=%s)",
  async (platform, owner, refused, reason, packageAlreadyCurrent?: boolean) => {
    const home = dirs.make("update-service-unavailable-");
    const root = path.join(home, "live", "lib", "node_modules", "openclaw");
    await writePackageRoot(root, "1.0.0");
    const other = path.join(home, "other");
    await writePackageRoot(other, "1.0.0");
    if (owner === "foreign") {
      writeFixtureJsonSync(path.join(other, "package.json"), { name: "other", version: "1.0.0" });
    }
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, ".openclaw", "openclaw.json"));
    mockProcessPlatform(platform);
    const native = unavailableService(reason);
    const ownerRoot = owner === "other" || owner === "foreign" ? other : root;
    const launcher =
      owner === "relative" ? "./dist/index.js" : path.join(ownerRoot, "dist", "index.js");
    vi.spyOn(processes, "readGatewayLockProcessCmdline").mockReturnValue(
      owner === "unreadable"
        ? null
        : owner === "retitled"
          ? ["openclaw-gateway"]
          : [process.execPath, launcher, "gateway"],
    );
    const readlink = fs.readlinkSync;
    vi.spyOn(fs, "readlinkSync").mockImplementation((pathname, options) =>
      pathname === `/proc/${process.pid}/cwd` ? root : readlink(pathname, options),
    );
    const live =
      owner === "absent" ? undefined : gatewayOwner(owner === "dead" ? 0x7fff_ffff : process.pid);
    const admission = databaseContext.inspectUpdateManagedServices({
      roots: [root],
      packageAlreadyCurrent,
      updateInstallKind: "package",
      shouldRestart: true,
      jsonMode: true,
      timeoutMs: 1_000,
      managedServiceRootRedirect: null,
    });
    try {
      if (refused) {
        const failure = await admission.catch((error: unknown) => error);
        expect(failure).toMatchObject({
          reason: "gateway-stop-unverified",
          message: expect.stringContaining(
            platform === "linux"
              ? "systemd user/system unit"
              : platform === "darwin"
                ? "launchd"
                : "Task Scheduler",
          ),
          failureFacts: [
            expect.objectContaining({ code: "gateway-stop-unverified" }),
            expect.objectContaining({ code: reason }),
          ],
        });
      } else {
        await admission;
      }
      expect(native.stop).not.toHaveBeenCalled();
    } finally {
      live?.release();
    }
  },
);

it.each([
  { owner: "live", running: false, refused: true },
  { owner: "unreadable", running: false, refused: true },
  { owner: "dead", running: false, refused: false },
  { owner: "absent", running: false, refused: false },
  { owner: "live", running: true, refused: false },
  { owner: "live", running: false, phase: "before-stop" as const, refused: false },
])(
  "rechecks the $owner Gateway lock before replacing files (service running=$running, phase=$phase)",
  async ({ owner, running, phase, refused }) => {
    const home = dirs.make("update-service-stopped-");
    const root = path.join(home, "live", "node_modules", "openclaw");
    await writePackageRoot(root, "1.0.0");
    vi.stubEnv("HOME", home);
    vi.stubEnv("OPENCLAW_STATE_DIR", path.join(home, ".openclaw"));
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(home, ".openclaw", "openclaw.json"));
    mockProcessPlatform("win32");
    vi.spyOn(gatewayBindings, "discoverManagedGatewayBindings").mockResolvedValue([]);
    vi.spyOn(processes, "readGatewayLockProcessCmdline").mockReturnValue(
      owner === "unreadable"
        ? null
        : [process.execPath, path.join(root, "dist", "index.js"), "gateway"],
    );
    const live =
      owner === "absent" ? undefined : gatewayOwner(owner === "dead" ? 0x7fff_ffff : process.pid);
    const publication = assertManagedGatewayArtifactPublication({
      roots: [root],
      env: process.env,
      timeoutMs: 1_000,
      assertCurrent: () => {},
      updateInstallKind: "package",
      shouldRestart: true,
      phase,
      selected: {
        inspected: true,
        runtimeInspected: true,
        running,
        stopped: running,
        serviceUpdateVerdict: { kind: "owned", root, fingerprint: "a", refreshDefinition: true },
      },
    });
    try {
      if (refused) {
        await expect(publication).rejects.toMatchObject({
          reason: "gateway-stop-unverified",
          message: expect.stringMatching(
            /then rerun openclaw update[^]*lock may still be held[^]*recover-lock --json[^]*same account, profile, state directory and config[^]*every listed holder has stopped[^]*every container sharing this state[^]*recover-lock --confirm/u,
          ),
        });
      } else {
        await expect(publication).resolves.toBeUndefined();
      }
    } finally {
      live?.release();
    }
  },
);

describe("package update entry point", () => {
  const systemUnit = {
    unitName: "openclaw-gateway.service",
    unitPath: "/etc/systemd/system/openclaw-gateway.service",
    serviceUser: "openclaw",
    programArguments: [],
    workingDirectory: "",
  };
  const { fixture } = installFreshUpdateFixture();
  it.each([
    { name: "malformed config", config: "{", unit: undefined, refused: true },
    { name: "system unit package", config: "{}", unit: systemUnit, refused: true },
    { name: "prepared release", config: "{}", unit: undefined, refused: false },
    { name: "prepared release, no database", config: "{}", unit: undefined, refused: false },
    { name: "prepared release, first read locked", config: "{}", unit: undefined, refused: false },
  ])(
    "previews with an uninspectable live Gateway ($name)",
    async ({ name, config, unit, refused }) => {
      const systemPackage = vi
        .spyOn(serviceAccount, "findSystemServicePackageUnit")
        .mockResolvedValue(unit);
      const migrations = vi.spyOn(pluginMigrations, "readDeferredPluginMigrationsAsync");
      const locked = name.endsWith("first read locked");
      if (locked) {
        migrations.mockRejectedValueOnce(
          new SqliteReadOnlyInspectionContentionError("database is locked"),
        );
      }
      const nodeOnly = vi.spyOn(installationIdentity, "isNodeOnlyUpdateInstallation");
      const platform = "linux";
      if (!refused) {
        writeFixtureJsonSync(path.join(fixture.root, "package.json"), {
          name: "openclaw",
          version: "2026.9.1",
        });
      }
      vi.mocked(databaseContext.inspectUpdateDatabaseContexts).mockRestore();
      vi.stubEnv("OPENCLAW_STATE_DIR", path.join(process.env.HOME!, ".openclaw"));
      vi.stubEnv(
        "OPENCLAW_CONFIG_PATH",
        path.join(process.env.OPENCLAW_STATE_DIR!, "openclaw.json"),
      );
      vi.mocked(processIdentity.getFileLockProcessStartTime).mockRestore();
      if (name.endsWith("no database")) {
        fs.mkdirSync(process.env.OPENCLAW_STATE_DIR!, { recursive: true });
      } else {
        openOpenClawStateDatabase();
      }
      fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH!, config);
      for (const [key, folder] of [
        ["TMPDIR", "tmp"],
        ["XDG_CACHE_HOME", "cache"],
      ] as const) {
        const directory = path.join(process.env.HOME!, folder);
        fs.mkdirSync(directory, { recursive: true });
        vi.stubEnv(key, directory);
      }
      const candidate = path.join(process.env.HOME!, "candidate");
      await writePackageRoot(candidate, "2026.9.2");
      vi.mocked(packageUpdate.stagePackageInstallUpdate).mockResolvedValue(createStage(candidate));
      const inspect = databaseContext.inspectUpdateDatabaseContexts;
      vi.spyOn(databaseContext, "inspectUpdateDatabaseContexts").mockImplementation((params) =>
        withMockedPlatform(platform, () => inspect(params)),
      );
      const native = unavailableService("service-manager-unavailable");
      const live = withMockedPlatform(platform, () => gatewayOwner());
      vi.spyOn(processes, "readGatewayLockProcessCmdline").mockReturnValue(["openclaw-gateway"]);
      const backup = vi.spyOn(packageFilesystem, "backupNpmPackageRoot");
      const snapshot = () =>
        listDirectoryTreeStrictSync(process.env.HOME!).map(({ relativePath }) => relativePath);
      const before = snapshot();
      const readDatabase = () =>
        fs.existsSync(resolveOpenClawStateSqlitePath()) &&
        fs.readFileSync(resolveOpenClawStateSqlitePath());
      const databaseBefore = readDatabase();
      expect(databaseBefore === false).toBe(name.endsWith("no database"));
      try {
        const update = updateCommand({ json: true, yes: true, dryRun: true });
        const failure = await update.then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(
          failure instanceof ExitError
            ? failure.code
            : failure instanceof UpdateCommandFailure
              ? failure.exitCode
              : failure,
        ).toBe(refused ? 1 : undefined);
        expect(defaultRuntime.writeJson).toHaveBeenCalledWith(
          expect.objectContaining(
            refused
              ? {
                  status: "error",
                  reason: "gateway-stop-unverified",
                  failedStep: expect.objectContaining({
                    failureFacts: expect.arrayContaining([
                      expect.objectContaining({ code: "gateway-stop-unverified" }),
                    ]),
                  }),
                }
              : {
                  dryRun: true,
                  actions: expect.arrayContaining([
                    expect.stringMatching(/^Prepare package release .* under the state directory$/),
                  ]),
                },
          ),
        );
        expect(fs.readFileSync(process.env.OPENCLAW_CONFIG_PATH!, "utf8")).toBe(config);
        expect(readDatabase()).toEqual(databaseBefore);
        expect(snapshot()).toEqual(before);
        if (locked) {
          await expect(migrations.mock.results[0]?.value).rejects.toThrow("database is locked");
        }
        expect(nodeOnly).toHaveBeenCalledTimes(config === "{" ? 0 : 1);
        expect(systemPackage).toHaveBeenCalledTimes(config === "{" ? 0 : 1);
        expect(backup).not.toHaveBeenCalled();
        expect(native.stop).not.toHaveBeenCalled();
        expect(await readPackageVersion(fixture.root)).toBe(refused ? "2026.9.3" : "2026.9.1");
      } finally {
        live.release();
      }
    },
  );
});
