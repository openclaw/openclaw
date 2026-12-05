import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as sourcePreparation from "../../../scripts/lib/source-update-artifact-preflight.mts";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { runNodeMain } from "../../../test/scripts/run-node-boundary.test-support.js";
import * as serviceFiles from "../../daemon/inspect-files.js";
import * as managedBindings from "../../daemon/managed-gateway-bindings.js";
import { ServiceInspectionError } from "../../daemon/service-inspection-error.js";
import { withGatewayServiceOperationLock } from "../../daemon/service-operation-lock.js";
import type { GatewayService } from "../../daemon/service.js";
import {
  createMockGatewayService,
  mockSystemAccountHome,
} from "../../daemon/service.test-helpers.js";
import { nativeExit } from "../../daemon/systemd-exec.test-support.js";
import * as systemdServiceFiles from "../../daemon/systemd-service-files.js";
import * as lockPayload from "../../infra/gateway-lock-payload.js";
import * as gatewayLocks from "../../infra/gateway-lock.js";
import { tryAcquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import * as portProbe from "../../infra/ports-probe.js";
import { withRuntimePublicationExclusion } from "../../infra/runtime-publication-exclusion.js";
import * as updateCheck from "../../infra/update-check.js";
import { withPluginLifecycleLease } from "../../plugins/plugin-lifecycle-lease.js";
import { retainCommandProcessCleanup } from "../../process/exec-spawn.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  runOutsideOpenClawDatabaseMaintenanceScope,
} from "../../state/openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { createUpdateCommandFailureResult } from "./update-command-result.js";
import { completeSourceUpdateRuntime } from "./update-command-runtime.js";
import { withServiceHome } from "./update-command-service-home.test-support.js";
import { withGatewayRuntimeArtifactPublication } from "./update-command-service-maintenance.js";

const mocks = vi.hoisted(() => ({ service: vi.fn<() => GatewayService>() }));
vi.mock("../../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../daemon/service.js")>()),
  resolveGatewayService: mocks.service,
}));

/** Signals the exact moment a waiter attempts a runtime-publication lock. */
const exclusionAdmission = vi.hoisted(() => ({
  notify: null as ((lockPath: string) => void) | null,
}));
/** Counts attempts on the profile's machine-wide service lifecycle lock. */
const lifecycleAdmission = vi.hoisted(() => ({
  attempts: 0,
  notify: null as ((attempt: number) => void) | null,
}));
// Pass-through wrapper: real lock semantics, plus an observable admission
// boundary so tests synchronize on the lock attempt instead of sleeping.
vi.mock("../../infra/file-lock.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../infra/file-lock.js")>();
  return {
    ...mod,
    withFileLock: <T>(
      filePath: string,
      options: Parameters<typeof mod.withFileLock>[1],
      fn: () => Promise<T>,
    ): Promise<T> => {
      if (filePath.includes("runtime-publication-")) {
        exclusionAdmission.notify?.(filePath);
      }
      if (filePath.includes("service-lifecycle-")) {
        lifecycleAdmission.attempts += 1;
        lifecycleAdmission.notify?.(lifecycleAdmission.attempts);
      }
      return mod.withFileLock(filePath, options, fn);
    },
  };
});

beforeEach(() => {
  mockSystemAccountHome();
  exclusionAdmission.notify = null;
  lifecycleAdmission.attempts = 0;
  lifecycleAdmission.notify = null;
  vi.spyOn(systemdServiceFiles, "readSystemdServiceCommandLocation").mockRejectedValue(
    new Error("Location-only observation unavailable in full-state fixtures"),
  );
});
afterEach(() => vi.restoreAllMocks());

async function writeRuntimeRoot(root: string) {
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "openclaw" }));
  await fs.writeFile(path.join(root, "dist", "entry.js"), "export {};\n");
}

function createPublication(root: string, env: NodeJS.ProcessEnv) {
  return <T>(
    effect: (assertCurrent: () => Promise<void>) => Promise<T>,
    options: Partial<Parameters<typeof withGatewayRuntimeArtifactPublication>[0]> = {},
  ) =>
    withGatewayRuntimeArtifactPublication(
      { root, env, timeoutMs: 200, assertCurrent() {}, ...options },
      effect,
    );
}
const serviceRuntime = (status: "running" | "stopped" | "unknown") => ({
  status,
  systemd: { managerUid: 2001 },
});
const serviceCommand = (root: string) => [
  process.execPath,
  path.join(root, "dist", "entry.js"),
  "gateway",
];

async function withRuntimePublicationFixture(
  run: (fixture: {
    home: string;
    root: string;
    env: NodeJS.ProcessEnv;
    service: GatewayService;
    databasePath: string;
    publish: ReturnType<typeof createPublication>;
  }) => Promise<void>,
): Promise<void> {
  await withServiceHome(async (home) => {
    const nativeNamespace = lockPayload.readGatewayLockProcessNamespace();
    mockProcessPlatform("linux");
    vi.spyOn(lockPayload, "readGatewayLockProcessNamespace").mockReturnValue(nativeNamespace);
    const root = path.join(home, "checkout");
    await writeRuntimeRoot(root);
    await fs.mkdir(path.join(root, ".git"));
    await fs.mkdir(path.join(root, "dist-runtime"));
    const env = { ...process.env };
    const service = createMockGatewayService({
      readCommand: vi.fn(async () => ({
        programArguments: serviceCommand(root),
      })),
      readRuntime: vi.fn<GatewayService["readRuntime"]>(async () => serviceRuntime("stopped")),
      isLoaded: vi.fn(async () => true),
      isEnabled: vi.fn(async () => false),
    });
    mocks.service.mockReturnValue(service);
    vi.spyOn(gatewayLocks, "readActiveGatewayLockIdentity").mockResolvedValue(undefined);
    vi.spyOn(portProbe, "probePortUsage").mockResolvedValue("free");
    await run({
      home,
      root,
      env,
      service,
      databasePath: resolveOpenClawStateSqlitePath(env),
      publish: createPublication(root, env),
    });
    for (const mutation of [service.stop, service.start, service.restart, service.install]) {
      expect(mutation).not.toHaveBeenCalled();
    }
  });
}

it("keeps Task Scheduler timeout details in the source-build failure report", () =>
  withRuntimePublicationFixture(async ({ root, env, service }) => {
    vi.mocked(service.readCommand).mockRejectedValue(
      new ServiceInspectionError("windows-task-inspection-failed", {
        kind: "timeout",
        timeoutMs: 731,
      }),
    );
    const spawn = vi.fn();
    const error = await runNodeMain({ cwd: root, args: ["--version"], env, spawn }).catch(
      (caughtError: unknown) => caughtError,
    );
    const result = createUpdateCommandFailureResult({
      mode: "git",
      root,
      durationMs: 0,
      failure: { cause: error },
    });
    expect(result.reason).toBe("runtime-artifact-publication");
    expect(result.failedStep.failureFacts?.[0]?.message).toContain("timed out after 731 ms");
    expect(spawn).not.toHaveBeenCalled();
  }));

it("preserves the serving installation and the profiled doctor command", () =>
  withRuntimePublicationFixture(async ({ root, env, service }) => {
    const profile = "stale-profile";
    const installedProfile = "serving-profile";
    vi.mocked(service.readCommand).mockResolvedValue({
      programArguments: serviceCommand(root),
      environment: { OPENCLAW_PROFILE: installedProfile },
    });
    vi.mocked(service.readRuntime).mockResolvedValue({
      status: "running",
      pid: 23456,
      systemd: { managerUid: 2001 },
    });
    const entry = path.join(root, "dist", "entry.js");
    const before = await fs.readFile(entry, "utf8");
    const spawn = vi.fn(() => {
      throw new Error("Automatic build started under the serving Gateway");
    });
    const attempt = runNodeMain({
      cwd: root,
      args: ["--profile", profile, "doctor"],
      env: { ...env, OPENCLAW_RUNNER_LOG: "0" },
      spawn,
    });
    await expect(attempt).rejects.toThrow(/affected Gateway.*running/);
    await expect(attempt).rejects.toThrow(`openclaw --profile ${profile} gateway stop`);
    await expect(attempt).rejects.toThrow("retry the original command");
    expect(spawn).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(service.readRuntime)
        .mock.calls.some(([observedEnv]) => observedEnv?.OPENCLAW_PROFILE === installedProfile),
    ).toBe(true);
    expect(await fs.readFile(entry, "utf8")).toBe(before);
  }));

it("holds Gateway startup custody until the automatic source build exits", () =>
  withRuntimePublicationFixture(async ({ root, env, databasePath }) => {
    let builds = 0;
    const spawn = (_command: string, args: string[]) => {
      if (args.some((arg) => arg.endsWith("scripts/build-all.mts"))) {
        builds += 1;
        const competingStartup = tryAcquireGatewayStateOwner(databasePath);
        competingStartup?.release();
        expect(competingStartup).toBeNull();
      }
      return {
        on(event: string, listener: (code: number, signal: null) => void) {
          if (event === "exit") {
            queueMicrotask(() => listener(0, null));
          }
        },
      };
    };
    expect(
      await runNodeMain({
        cwd: root,
        args: ["doctor"],
        env: { ...env, OPENCLAW_RUNNER_LOG: "0" },
        spawn,
      }),
    ).toBe(0);
    expect(builds).toBe(1);
  }));

it.each([undefined, false, true])(
  "parks before changed runtime publication (prepared=%s)",
  (sourceRuntimePrepared) =>
    withRuntimePublicationFixture(async ({ root, env, service }) => {
      vi.spyOn(updateCheck, "resolveUpdateInstallKind").mockResolvedValue("git");
      const artifact = path.join(root, "dist-runtime", "published.txt");
      await fs.mkdir(path.join(root, "scripts", "lib"), { recursive: true });
      await fs.writeFile(
        path.join(root, "scripts", "stage-bundled-plugin-runtime.mts"),
        `import fs from "node:fs/promises";
export function prepareBundledPluginRuntime() {
  if (${sourceRuntimePrepared === true}) throw new Error("Prepared runtime must not be staged again");
  return {
    changed: true,
    async publish(assertCurrent) {
      await assertCurrent();
      await fs.writeFile(${JSON.stringify(artifact)}, "candidate");
    },
    async cleanup() {},
  };
}
`,
      );
      await fs.writeFile(
        path.join(root, "scripts", "lib", "dist-artifact-ownership.mts"),
        sourceRuntimePrepared === false
          ? "throw new Error('The admitted runtime must not load the legacy lock owner');\n"
          : "export async function withDistArtifactOwnership(_root, run) { return await run(); }\n",
      );
      await fs.writeFile(artifact, "original");
      const lock = vi.mocked(gatewayLocks.readActiveGatewayLockIdentity);
      lock.mockResolvedValue({ pid: process.pid, createdAt: "now", port: 18789 });
      const park = vi.fn(async () => {
        expect(service.readRuntime).not.toHaveBeenCalled();
        expect(lock).not.toHaveBeenCalled();
        expect(await fs.readFile(artifact, "utf8")).toBe("original");
        lock.mockResolvedValue(undefined);
      });
      const readExpiry = () => {
        const value = openOpenClawStateDatabase({ env })
          .db.prepare(
            "SELECT expires_at FROM state_leases WHERE scope = 'core:plugin-lifecycle' AND lease_key = 'global'",
          )
          .get()?.expires_at;
        if (typeof value !== "number") {
          throw new Error("Expected a persisted plugin lifecycle lease expiry");
        }
        return value;
      };
      try {
        await expect(
          withPluginLifecycleLease({ env, waitMs: 0, leaseMs: 1_000 }, async (lease) => {
            const writeFile = fs.writeFile;
            vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
              if (args[0] === artifact && args[1] === "candidate") {
                const maintenance = getOpenClawDatabaseMaintenanceScope();
                expect(maintenance).toBeDefined();
                maintenance?.assertDatabaseAccess(lease.databasePath);
                runOutsideOpenClawDatabaseMaintenanceScope(() => {
                  expect(() => openOpenClawStateDatabase({ env })).toThrow(
                    "without an active schema lease or maintenance scope",
                  );
                });
                const before = readExpiry();
                // The heartbeat has its own clock; stall the parent through real expiry.
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
                lease.assertOwned();
                expect(readExpiry()).toBeGreaterThan(before);
                expect(lease.signal.aborted).toBe(false);
              }
              return await writeFile(...args);
            });
            const result = await completeSourceUpdateRuntime({
              root,
              sourceRuntimePrepared,
              timeoutMs: 1_000,
              beforePublication: park,
            });
            expect(getOpenClawDatabaseMaintenanceScope()).toBeUndefined();
            const afterPublication = readExpiry();
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
            lease.assertOwned();
            expect(readExpiry()).toBeGreaterThan(afterPublication);
            return result;
          }),
        ).resolves.toEqual({ changed: sourceRuntimePrepared !== true });
        const published = sourceRuntimePrepared !== true;
        expect(park).toHaveBeenCalledTimes(published ? 1 : 0);
        expect(await fs.readFile(artifact, "utf8")).toBe(published ? "candidate" : "original");
        if (published) {
          expect(lock).toHaveBeenCalled();
        } else {
          expect(service.readRuntime).not.toHaveBeenCalled();
          expect(lock).not.toHaveBeenCalled();
        }
      } finally {
        closeOpenClawStateDatabaseForTest();
      }
    }),
);

it("holds the source-completion lease until accepted command cleanup settles", () =>
  withRuntimePublicationFixture(async ({ root, env }) => {
    vi.spyOn(updateCheck, "resolveUpdateInstallKind").mockResolvedValue("git");
    const cleanupEntered = createDeferredCore();
    const releaseCleanup = createDeferredCore();
    let settled = false;
    vi.spyOn(sourcePreparation, "loadSourceRuntimePreparation").mockResolvedValue(() => ({
      changed: false,
      async publish() {},
      async cleanup() {
        retainCommandProcessCleanup(releaseCleanup.promise);
        cleanupEntered.resolve();
      },
    }));
    const completion = completeSourceUpdateRuntime({
      root,
      sourceRuntimePrepared: false,
      timeoutMs: 1_000,
    }).finally(() => {
      settled = true;
    });
    try {
      await awaitGateBeforeSettlement(
        cleanupEntered.promise,
        completion,
        "Runtime completion exited before its cleanup was admitted",
      );
      await expect(
        withPluginLifecycleLease({ env, waitMs: 0 }, async () => "acquired"),
      ).rejects.toMatchObject({ code: "OPENCLAW_STATE_LEASE_HELD" });
      expect(settled).toBe(false);
    } finally {
      releaseCleanup.resolve();
      await completion;
      closeOpenClawStateDatabaseForTest();
    }
    await expect(
      withPluginLifecycleLease({ env, waitMs: 0 }, async () => "acquired"),
    ).resolves.toBe("acquired");
  }));

it.each([
  "unknown runtime",
  "unknown command",
  "unknown load state",
  "respawn disabled",
  "unknown lock",
  "explicit listener",
  "unknown listener",
  "lock after coordinator",
])("refuses changed runtime publication with %s", (scenario) =>
  withRuntimePublicationFixture(async ({ root, service, publish }) => {
    if (scenario === "unknown runtime") {
      vi.mocked(service.readRuntime).mockResolvedValue(serviceRuntime("unknown"));
    } else if (scenario === "unknown command") {
      vi.mocked(service.readCommand).mockResolvedValue(null);
    } else if (scenario === "unknown load state") {
      vi.mocked(service.isLoaded).mockRejectedValue(new Error("inspection failed"));
    } else if (scenario === "respawn disabled") {
      mockProcessPlatform("darwin");
    } else if (scenario === "lock after coordinator") {
      vi.mocked(gatewayLocks.readActiveGatewayLockIdentity)
        .mockResolvedValue({ pid: process.pid, createdAt: "now", port: 18789 })
        .mockResolvedValueOnce(undefined);
    } else if (scenario === "unknown lock") {
      vi.mocked(gatewayLocks.readActiveGatewayLockIdentity).mockRejectedValue(new Error("unknown"));
    } else if (scenario === "explicit listener") {
      vi.mocked(service.readCommand).mockResolvedValue({
        programArguments: [...serviceCommand(root), "--port", "19420"],
      });
      vi.mocked(portProbe.probePortUsage).mockImplementation(async (port) =>
        port === 19420 ? "busy" : "free",
      );
    } else if (scenario === "unknown listener") {
      vi.mocked(portProbe.probePortUsage).mockResolvedValue("unknown");
    }
    const effect = vi.fn(async () => "published");
    await expect(publish(effect)).rejects.toThrow(
      /must be republished \(this update changed them or they were already stale\), but the affected Gateway.*openclaw gateway status --deep.*openclaw gateway stop.*retry the original command/,
    );
    expect(effect).not.toHaveBeenCalled();
  }),
);

it.each([
  "free",
  "live lock",
  "occupied port",
  "booted",
  "booted missing tools",
  "probe error",
] as const)("checks publication without systemd: %s", (scenario) =>
  withRuntimePublicationFixture(async ({ home, root, env }) => {
    const actual =
      await vi.importActual<typeof import("../../daemon/service.js")>("../../daemon/service.js");
    mocks.service.mockReturnValue(actual.resolveGatewayService());
    vi.spyOn(await import("../../daemon/exec-file.js"), "execFileUtf8").mockImplementation(
      async (command) =>
        scenario === "booted"
          ? command === "systemctl"
            ? nativeExit("running")
            : nativeExit("", "Failed to connect to bus: No such file or directory", 1)
          : { ...nativeExit("", "", 1), termination: "error", errorCode: "ENOENT" },
    );
    const directory = await fs.lstat(home);
    const { access, lstat, readdir } = fs;
    const missing = () => Object.assign(new Error("missing"), { code: "ENOENT" });
    vi.spyOn(fs, "access").mockImplementation((...args: Parameters<typeof fs.access>) =>
      typeof args[0] === "string" && args[0].endsWith(".service")
        ? Promise.reject(missing())
        : access(...args),
    );
    vi.spyOn(fs, "readdir").mockImplementation((...args: Parameters<typeof fs.readdir>) =>
      typeof args[0] === "string" && args[0].includes("/systemd/")
        ? Promise.resolve([])
        : readdir(...args),
    );
    vi.spyOn(fs, "lstat").mockImplementation((...args: Parameters<typeof fs.lstat>) => {
      if (args[0] === "/run/systemd") {
        return Promise.resolve(directory);
      }
      if (args[0] === "/run/systemd/system") {
        if (scenario.startsWith("booted")) {
          return Promise.resolve(directory);
        }
        return Promise.reject(
          scenario === "probe error"
            ? Object.assign(new Error("denied"), { code: "EACCES" })
            : missing(),
        );
      }
      return lstat(...args);
    });
    const lock = vi.mocked(gatewayLocks.readActiveGatewayLockIdentity);
    const port = vi.mocked(portProbe.probePortUsage);
    if (scenario === "live lock") {
      lock.mockResolvedValue({ pid: process.pid, createdAt: "now", port: 18789 });
    }
    if (scenario === "occupied port") {
      port.mockResolvedValue("busy");
    }
    const effect = vi.fn(async () => "published");
    const publication = createPublication(root, {
      ...env,
      XDG_RUNTIME_DIR: path.join(home, "runtime"),
      DBUS_SESSION_BUS_ADDRESS: undefined,
      DBUS_SYSTEM_BUS_ADDRESS: undefined,
      SUDO_USER: undefined,
    })(effect, { timeoutMs: 5_000 });
    if (scenario === "free") {
      await expect(publication).resolves.toBe("published");
      expect(effect).toHaveBeenCalledOnce();
    } else {
      await expect(publication).rejects.toMatchObject({ reason: "runtime-artifact-publication" });
      expect(effect).not.toHaveBeenCalled();
    }
    if (scenario === "free" || scenario === "live lock" || scenario === "occupied port") {
      expect(lock).toHaveBeenCalled();
    }
    if (scenario === "free" || scenario === "occupied port") {
      expect(port).toHaveBeenCalled();
    }
  }),
);

it("refuses changed runtime publication while another process owns Gateway presence", () =>
  withRuntimePublicationFixture(async ({ databasePath, publish }) => {
    const other = tryAcquireGatewayStateOwner(databasePath);
    expect(other).not.toBeNull();
    const effect = vi.fn(async () => "published");
    try {
      await expect(publish(effect)).rejects.toThrow(/affected Gateway/);
      expect(effect).not.toHaveBeenCalled();
    } finally {
      other?.release();
    }
  }));

it.each(["shared SDK alias", "nested shared output"])(
  "distinguishes physical runtime paths from current/releases ownership: %s",
  (scenario) =>
    withRuntimePublicationFixture(async ({ home, root, service, databasePath, publish }) => {
      const snapshot = path.join(home, "releases", "previous");
      await writeRuntimeRoot(snapshot);
      const current = path.join(home, "current");
      await fs.symlink(snapshot, current, "junction");
      const aliasParent = path.join(snapshot, "dist", "extensions", "node_modules");
      await fs.mkdir(aliasParent, { recursive: true });
      const aliasTarget =
        scenario === "shared SDK alias"
          ? root
          : path.join(root, "dist-runtime", "extensions", "demo");
      if (scenario === "nested shared output") {
        await fs.mkdir(aliasTarget, { recursive: true });
      }
      await fs.symlink(aliasTarget, path.join(aliasParent, "openclaw"), "junction");
      vi.mocked(service.readCommand).mockResolvedValue({
        programArguments: serviceCommand(current),
        managedDefinition: { programArguments: serviceCommand(root) },
      });
      vi.mocked(service.readRuntime).mockResolvedValue(serviceRuntime("running"));
      vi.mocked(portProbe.probePortUsage).mockResolvedValue("busy");
      const other = tryAcquireGatewayStateOwner(databasePath);
      expect(other).not.toBeNull();
      const effect = vi.fn(async (assertCurrent: () => Promise<void>) => {
        await assertCurrent();
        return "published";
      });
      try {
        const result = publish(effect);
        await expect(result).rejects.toThrow(/affected Gateway/);
        expect(effect).not.toHaveBeenCalled();
      } finally {
        other?.release();
      }
    }),
);

it.each([
  { label: "discovered before the effect", late: true },
  { label: "physically disjoint", late: false },
])("fences runtime-only publication against a sibling that is $label", ({ late }) =>
  withRuntimePublicationFixture(async ({ home, root, service, publish }) => {
    const output = "dist-runtime";
    const sibling = path.join(home, "sibling");
    await writeRuntimeRoot(sibling);
    if (late) {
      await fs.symlink(path.join(root, output), path.join(sibling, output), "junction");
    }
    const directory = path.join(home, ".config", "systemd", "user");
    await fs.mkdir(directory, { recursive: true });
    const scan = serviceFiles.scanSystemdDir;
    vi.spyOn(serviceFiles, "scanSystemdDir").mockImplementation((params) =>
      params.dir === directory ? scan(params) : Promise.resolve([]),
    );
    const unit = "openclaw-gateway-sibling.service";
    const discoverSibling = () =>
      fs.writeFile(
        path.join(directory, unit),
        `[Service]\nEnvironment="OPENCLAW_PROFILE=sibling" "OPENCLAW_SERVICE_MARKER=openclaw" "OPENCLAW_SERVICE_KIND=gateway"\nExecStart=${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(sibling, "dist", "entry.js"))} gateway\n`,
      );
    if (!late) {
      await discoverSibling();
    }
    vi.mocked(service.readCommand).mockImplementation(async (serviceEnv) => ({
      programArguments: serviceCommand(serviceEnv?.OPENCLAW_SYSTEMD_UNIT === unit ? sibling : root),
    }));
    vi.mocked(service.readRuntime).mockImplementation(async (serviceEnv) => ({
      status: serviceEnv?.OPENCLAW_SYSTEMD_UNIT === unit ? "running" : "stopped",
      systemd: { managerUid: 2001 },
    }));
    const artifact = path.join(root, output, "published.txt");
    await fs.writeFile(artifact, "original");
    const publication = publish(
      async (assertPublicationCurrent) => {
        if (late) {
          await discoverSibling();
        }
        await assertPublicationCurrent();
        await fs.writeFile(artifact, "candidate");
      },
      { outputPaths: [output] },
    );
    if (late) {
      await expect(publication).rejects.toMatchObject({ reason: "runtime-artifact-publication" });
    } else {
      await expect(publication).resolves.toBeUndefined();
    }
    expect(await fs.readFile(artifact, "utf8")).toBe(late ? "original" : "candidate");
  }),
);

it.each(["inspection lease", "publication lease", "running", "disjoint becomes unknown"])(
  "rechecks publication authority after an awaited boundary: %s",
  (change) =>
    withRuntimePublicationFixture(async ({ root, service, publish }) => {
      const callerLease = change.endsWith("lease");
      let current = true;
      if (change === "inspection lease") {
        vi.mocked(service.readRuntime).mockImplementation(async () => {
          await Promise.resolve();
          current = false;
          return serviceRuntime("stopped");
        });
      } else if (change === "disjoint becomes unknown") {
        const snapshot = path.join(root, ".artifacts", "serving");
        await writeRuntimeRoot(snapshot);
        vi.mocked(service.readCommand).mockResolvedValue({
          programArguments: serviceCommand(snapshot),
        });
      }
      const artifact = path.join(root, "dist-runtime", "unchanged.txt");
      await fs.writeFile(artifact, "original");
      const mutate = vi.fn(async () => {
        await fs.writeFile(artifact, "published");
      });
      await expect(
        publish(
          async (assertCurrent) => {
            await Promise.resolve();
            if (callerLease) {
              current = false;
            } else if (change === "running") {
              vi.mocked(service.readRuntime).mockResolvedValue(serviceRuntime("running"));
            } else {
              vi.mocked(service.readCommand).mockResolvedValue(null);
            }
            await assertCurrent();
            await mutate();
          },
          {
            assertCurrent() {
              if (!current) {
                throw new Error("publication lease lost");
              }
            },
          },
        ),
      ).rejects.toThrow(callerLease ? "publication lease lost" : /affected Gateway/);
      expect(mutate).not.toHaveBeenCalled();
      expect(await fs.readFile(artifact, "utf8")).toBe("original");
    }),
);

it.each(["repository", "existing alias parent", "missing alias parent"])(
  "rejects an awaited physical target redirection with no native service: %s",
  (change) =>
    withRuntimePublicationFixture(async ({ home, root, service, publish }) => {
      service.isAbsent = vi.fn(async () => true);
      const parent = path.join(root, "dist", "extensions", "node_modules");
      const replacement = path.join(home, "replacement");
      await fs.mkdir(replacement);
      if (change === "existing alias parent") {
        await fs.mkdir(parent, { recursive: true });
      }
      await expect(
        publish(async (assertPublicationCurrent) => {
          await Promise.resolve();
          if (change === "repository") {
            await fs.rename(root, `${root}-before`);
            await fs.symlink(replacement, root, "junction");
          } else {
            if (change === "existing alias parent") {
              await fs.rename(parent, `${parent}-before`);
            } else {
              await fs.mkdir(path.dirname(parent), { recursive: true });
            }
            await fs.symlink(replacement, parent, "junction");
          }
          await assertPublicationCurrent();
          await fs.writeFile(path.join(replacement, "published.txt"), "changed");
        }),
      ).rejects.toThrow(/affected Gateway/);
      expect(await fs.readdir(replacement)).toEqual([]);
    }),
);

it("permits an absent Gateway's output-root replacement and new alias descendants while retaining parent identity", () =>
  withRuntimePublicationFixture(async ({ root, service, databasePath, publish }) => {
    skipHostBindingDiscovery();
    service.isAbsent = vi.fn(async () => true);
    const runtime = path.join(root, "dist-runtime");
    const previous = path.join(root, "previous-runtime");
    const alias = path.join(root, "dist", "extensions", "node_modules", "openclaw");
    await publish(async (assertCurrent) => {
      await Promise.resolve();
      await assertCurrent();
      expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
      await fs.rename(runtime, previous);
      await assertCurrent();
      await fs.mkdir(runtime);
      await assertCurrent();
      await fs.mkdir(alias, { recursive: true });
      await assertCurrent();
      await fs.writeFile(path.join(runtime, "published.txt"), "new runtime");
    });
    expect(await fs.readFile(path.join(runtime, "published.txt"), "utf8")).toBe("new runtime");
    expect((await fs.stat(alias)).isDirectory()).toBe(true);
  }));

it("holds native and Gateway exclusion through publication rollback and closes its assertion", () =>
  withRuntimePublicationFixture(async ({ env, databasePath, publish }) => {
    let retainedAssertion: (() => Promise<void>) | undefined;
    let rolledBack = false;
    await expect(
      publish(async (assertCurrent) => {
        retainedAssertion = assertCurrent;
        try {
          await assertCurrent();
          expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
          throw new Error("publication failed");
        } finally {
          await withGatewayServiceOperationLock(env, async (assertNative) => {
            await Promise.resolve();
            await assertCurrent();
            assertNative();
            expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
            rolledBack = true;
          });
        }
      }),
    ).rejects.toThrow("publication failed");
    expect(rolledBack).toBe(true);
    await expect(retainedAssertion!()).rejects.toThrow(/ownership has closed/);
    const released = tryAcquireGatewayStateOwner(databasePath);
    expect(released).not.toBeNull();
    released?.release();
  }));

it("settles cleanup writes and releases publication custody after disposal fails", () =>
  withRuntimePublicationFixture(async ({ env, databasePath, publish }) => {
    openOpenClawStateDatabase({ env });
    const entered = createDeferredCore();
    const resume = createDeferredCore();
    const cleanupFailure = new Error("publication resource disposal failed");
    let accepted: Promise<void> | undefined;
    let settled = false;
    let observedError: unknown;
    const publication = publish(async () => {
      const maintenance = getOpenClawDatabaseMaintenanceScope();
      if (!maintenance) {
        throw new Error("Expected publication maintenance authority");
      }
      maintenance.own({}, "shared-resources", () => {
        accepted = maintenance.run(async () => {
          entered.resolve();
          await resume.promise;
          openOpenClawStateDatabase({ env })
            .db.prepare(
              "INSERT INTO config_machine_state (state_key, value_json, updated_at_ms) VALUES ('publication-cleanup-proof', 'true', 1)",
            )
            .run();
        });
        throw cleanupFailure;
      });
      return "published";
    }).then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        observedError = error;
      },
    );
    try {
      await entered.promise;
      // Let the rejected disposal batch settle while its accepted write is still blocked.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).toBe(false);
      expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
      resume.resolve();
      await publication;
      await accepted;
      expect(observedError).toEqual(cleanupFailure);
      const next = tryAcquireGatewayStateOwner(databasePath);
      expect(next).not.toBeNull();
      next?.release();
      expect(
        openOpenClawStateDatabase({ env })
          .db.prepare(
            "SELECT value_json FROM config_machine_state WHERE state_key = 'publication-cleanup-proof'",
          )
          .get(),
      ).toEqual({ value_json: "true" });
    } finally {
      resume.resolve();
      await publication;
      closeOpenClawStateDatabaseForTest();
    }
  }));

/** The profile's machine-wide lifecycle lock, held by an unrelated long operation.
 * Every state transition is recorded so ordering replaces wall-clock waits. */
async function withForeignServiceLockHeld<T>(
  env: NodeJS.ProcessEnv,
  events: string[],
  run: (contended: () => boolean) => Promise<T>,
): Promise<T> {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  let released = false;
  const holder = withGatewayServiceOperationLock(env, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  try {
    return await run(() => !released);
  } finally {
    released = true;
    events.push("foreign-lock-released");
    release.resolve();
    await holder;
  }
}

/** These assertions are about lock queueing, not about host service discovery. */
function skipHostBindingDiscovery(): void {
  vi.spyOn(managedBindings, "discoverManagedGatewayBindings").mockResolvedValue([]);
}

/** Relevance is decided from loaded unit locations, never protected service credentials. */
function serveLoadedCommand(serving: string): void {
  vi.mocked(systemdServiceFiles.readSystemdServiceCommandLocation).mockResolvedValue({
    kind: "command",
    command: { programArguments: serviceCommand(serving) },
  });
}

async function writeServingCheckout(home: string): Promise<string> {
  const serving = path.join(home, "serving-checkout");
  await writeRuntimeRoot(serving);
  await fs.mkdir(path.join(serving, "dist-runtime"), { recursive: true });
  return serving;
}

it("publishes an independent checkout's rebuild without queueing on the profile service lock", () =>
  withRuntimePublicationFixture(async ({ home, root, env, service, publish }) => {
    skipHostBindingDiscovery();
    const serving = await writeServingCheckout(home);
    // The profile's Gateway serves another installation and is live: this
    // checkout's outputs cannot reach it, so its rebuild must not serialize.
    serveLoadedCommand(serving);
    vi.mocked(service.readCommand).mockResolvedValue({
      programArguments: serviceCommand(serving),
    });
    vi.mocked(service.readRuntime).mockResolvedValue(serviceRuntime("running"));
    const artifact = path.join(root, "dist-runtime", "published.txt");
    await fs.writeFile(artifact, "original");
    const events: string[] = [];
    await withForeignServiceLockHeld(env, events, async (contended) => {
      let publishedWhileContended = false;
      // A regressed publication surfaces here as the waiter's file_lock_timeout.
      const publication = publish(async (assertPublicationCurrent) => {
        await assertPublicationCurrent();
        publishedWhileContended = contended();
        events.push("published");
        await fs.writeFile(artifact, "candidate");
      });
      publication.catch(() => undefined);
      await expect(publication).resolves.toBeUndefined();
      expect(publishedWhileContended).toBe(true);
    });
    expect(events).toEqual(["published", "foreign-lock-released"]);
    expect(await fs.readFile(artifact, "utf8")).toBe("candidate");
  }));

it("keeps the served checkout excluded while an independent publication writes", () =>
  withRuntimePublicationFixture(async ({ home, root, service, publish }) => {
    skipHostBindingDiscovery();
    const serving = await writeServingCheckout(home);
    serveLoadedCommand(serving);
    vi.mocked(service.readCommand).mockResolvedValue({
      programArguments: serviceCommand(serving),
    });
    vi.mocked(service.readRuntime).mockResolvedValue(serviceRuntime("running"));
    const events: string[] = [];
    const writing = createDeferredCore();
    const finished = createDeferredCore();
    const publication = publish(async (assertPublicationCurrent) => {
      await assertPublicationCurrent();
      events.push("published");
      writing.resolve();
      await finished.promise;
      events.push("publication-finished");
    });
    publication.catch(() => undefined);
    await writing.promise;
    // A service retarget aimed at these outputs must wait for the writer interval,
    // even though this publication holds no profile service lifecycle lock.
    const served = createDeferredCore();
    const admitted = createDeferredCore();
    exclusionAdmission.notify = () => admitted.resolve();
    const serve = withRuntimePublicationExclusion(root, async () => {
      events.push("service-served");
      served.resolve();
    });
    const gate = awaitGateBeforeSettlement(
      publication.then(() => undefined),
      served.promise,
      "Service served the checkout during its publication",
    );
    // Synchronize on the waiter's lock-attempt boundary: a serve that never
    // consults the exclusion leaves this pending until the Vitest timeout, and
    // one that consults it but fails to block is caught by the order assertions.
    await admitted.promise;
    expect(events).toEqual(["published"]);
    finished.resolve();
    await expect(gate).resolves.toBeUndefined();
    await expect(publication).resolves.toBeUndefined();
    await serve;
    expect(events).toEqual(["published", "publication-finished", "service-served"]);
  }));

it("queues behind the profile service lock when no Gateway is installed", () =>
  withRuntimePublicationFixture(async ({ root, env, service, publish }) => {
    skipHostBindingDiscovery();
    // Absence is not independence: these publications still take exclusive custody
    // of the profile's state database, which the profile lock serializes.
    service.isAbsent = vi.fn(async () => true);
    const artifact = path.join(root, "dist-runtime", "published.txt");
    await fs.writeFile(artifact, "original");
    try {
      const events: string[] = [];
      let publication: Promise<unknown> | undefined;
      await withForeignServiceLockHeld(env, events, async () => {
        publication = publish(async (assertPublicationCurrent) => {
          await assertPublicationCurrent();
          events.push("published");
          await fs.writeFile(artifact, "candidate");
        });
        publication.catch(() => undefined);
        expect(events).toEqual([]);
        expect(await fs.readFile(artifact, "utf8")).toBe("original");
      });
      await expect(publication).resolves.toBeUndefined();
      expect(events).toEqual(["foreign-lock-released", "published"]);
      expect(await fs.readFile(artifact, "utf8")).toBe("candidate");
    } finally {
      closeOpenClawStateDatabaseForTest();
    }
  }));

it("queues an interleaved absent-Gateway publication behind the state-database writer", () =>
  withRuntimePublicationFixture(async ({ home, env, service, databasePath, publish }) => {
    skipHostBindingDiscovery();
    service.isAbsent = vi.fn(async () => true);
    const secondRoot = path.join(home, "checkout-b");
    await writeRuntimeRoot(secondRoot);
    await fs.mkdir(path.join(secondRoot, "dist-runtime"));
    const publishSecond = createPublication(secondRoot, env);
    const entered = createDeferredCore();
    const finish = createDeferredCore();
    const events: string[] = [];
    const first = publish(async (assertCurrent) => {
      await assertCurrent();
      // The state database's exclusive owner is what the second publisher must not
      // collide with; it is acquired here because absence is not independence.
      expect(tryAcquireGatewayStateOwner(databasePath)).toBeNull();
      events.push("first-started");
      entered.resolve();
      await finish.promise;
      events.push("first-finished");
    });
    first.catch(() => undefined);
    await entered.promise;
    const admitted = createDeferredCore();
    // Synchronize on the waiter's lock-attempt boundary: the first publication owns
    // attempt 1, so a second attempt is the interleaved publisher queueing.
    lifecycleAdmission.notify = (attempt) => {
      if (attempt === 2) {
        admitted.resolve();
      }
    };
    const interleaved = publishSecond(async (assertCurrent) => {
      await assertCurrent();
      events.push("second-published");
    });
    interleaved.catch(() => undefined);
    await awaitGateBeforeSettlement(
      admitted.promise,
      interleaved,
      "Interleaved absent-Gateway publication settled instead of queueing behind the writer",
    );
    expect(events).toEqual(["first-started"]);
    finish.resolve();
    await expect(first).resolves.toBeUndefined();
    await expect(interleaved).resolves.toBeUndefined();
    expect(events).toEqual(["first-started", "first-finished", "second-published"]);
  }));

it("still queues behind the profile service lock when the Gateway serves this checkout", () =>
  withRuntimePublicationFixture(async ({ env, publish }) => {
    skipHostBindingDiscovery();
    const events: string[] = [];
    let publication: Promise<unknown> | undefined;
    await withForeignServiceLockHeld(env, events, async () => {
      publication = publish(async (assertPublicationCurrent) => {
        await assertPublicationCurrent();
        events.push("published");
      });
      publication.catch(() => undefined);
      expect(events).toEqual([]);
    });
    await expect(publication).resolves.toBeUndefined();
    expect(events).toEqual(["foreign-lock-released", "published"]);
  }));

it("still queues behind the profile service lock when the serving installation moves into this checkout", () =>
  withRuntimePublicationFixture(async ({ home, root, env, service, publish }) => {
    skipHostBindingDiscovery();
    const serving = await writeServingCheckout(home);
    // Only the relevance probe observes the foreign installation's loaded unit; by the
    // time publication is inspected, the profile's Gateway serves this checkout.
    serveLoadedCommand(serving);
    vi.mocked(service.readCommand).mockResolvedValue({
      programArguments: serviceCommand(root),
    });
    const artifact = path.join(root, "dist-runtime", "published.txt");
    await fs.writeFile(artifact, "original");
    const events: string[] = [];
    let publication: Promise<unknown> | undefined;
    await withForeignServiceLockHeld(env, events, async () => {
      publication = publish(async (assertPublicationCurrent) => {
        await assertPublicationCurrent();
        events.push("published");
        await fs.writeFile(artifact, "candidate");
      });
      publication.catch(() => undefined);
      expect(events).toEqual([]);
      expect(await fs.readFile(artifact, "utf8")).toBe("original");
    });
    await expect(publication).resolves.toBeUndefined();
    expect(events).toEqual(["foreign-lock-released", "published"]);
    expect(await fs.readFile(artifact, "utf8")).toBe("candidate");
  }));
