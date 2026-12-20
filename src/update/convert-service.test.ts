import { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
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
    matches: vi.fn<typeof ServiceLayout.gatewayServiceCommandMatchesRoot>(),
    reconcile: vi.fn(),
    pin,
    standaloneError: {
      current: undefined as Error | ((executable?: string) => Error | undefined) | undefined,
    },
    task: vi.fn<() => boolean | null>(() => true),
    capability: vi.fn(),
  };
});
vi.mock("../../cli-invocation.mjs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cli-invocation.mjs")>();
  return {
    ...actual,
    isStandaloneRuntimeExecutable: (executable?: string) => {
      const cur = mocks.standaloneError.current;
      if (typeof cur === "function") {
        const err = cur(executable);
        if (err) {
          throw err;
        }
      } else if (cur) {
        throw cur;
      }
      return actual.isStandaloneRuntimeExecutable(executable);
    },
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
const geteuidDescriptor = Object.getOwnPropertyDescriptor(process, "geteuid");
afterEach(() => {
  restoreMocksAndEnvs();
  if (geteuidDescriptor) {
    Object.defineProperty(process, "geteuid", geteuidDescriptor);
  } else {
    Reflect.deleteProperty(process, "geteuid");
  }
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
  mocks.standaloneError.current = undefined;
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

type InaccessibleRootOptions = {
  entry?: string;
  mode?: number;
  symlink?: boolean;
  serviceUser?: string;
  uid?: number;
  blockedUid?: number;
  denyRuntimeManifest?: boolean;
};

function mockInaccessibleForeignRoot({
  entry = "dist/index.js",
  mode = 0o700,
  symlink = false,
  serviceUser = foreignMismatch.serviceUser,
  uid = 1001,
  blockedUid = 1002,
  denyRuntimeManifest = false,
}: InaccessibleRootOptions = {}) {
  mockProcessPlatform("linux");
  Object.defineProperty(process, "geteuid", { value: () => uid, configurable: true });
  const runningRoot = "/caller/private/openclaw";
  const { workingDirectory } = foreignMismatch;
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
  if (denyRuntimeManifest) {
    mocks.standaloneError.current = denied;
  }
  const directories = new Map([
    ["/", { uid: 0, mode: 0o040755 }],
    ["/caller", { uid: 0, mode: 0o040755 }],
    ["/caller/private", { uid: 1001, mode: 0o040000 | mode }],
    [runningRoot, { uid: 1001, mode: 0o040755 }],
    ["/other", { uid: blockedUid, mode: symlink ? 0o120777 : 0o040700 }],
  ]);
  vi.spyOn(fs, "realpath").mockImplementation(async (target) => {
    if (target === runningRoot || target === path.resolve(runningRoot)) {
      return runningRoot;
    }
    throw denied;
  });
  vi.spyOn(fs, "stat").mockRejectedValue(missing);
  vi.spyOn(fs, "lstat").mockImplementation(async (target) => {
    if (target === workingDirectory) {
      throw denied;
    }
    const dir = directories.get(String(target));
    if (!dir) {
      throw missing;
    }
    return Object.assign(Object.create(Stats.prototype) as Stats, dir);
  });
  mocks.readCommand.mockRejectedValue(
    new SystemdServiceAccountRefusalError({
      ...foreignMismatch,
      serviceUser,
      programArguments: [
        denyRuntimeManifest ? "/other/node/bin/node" : "/runtime/node",
        entry,
        "gateway",
      ],
    }),
  );
  mocks.matches.mockResolvedValue(null);
  return { ...params, runningRoot };
}

it.each(["/other/openclaw/dist/index.js", "dist/index.js"])(
  "skips an inaccessible foreign unit when the running root has a private ancestor (%s)",
  async (entry) => {
    const conversion = stageReleaseService(mockInaccessibleForeignRoot({ entry }));
    await expect(conversion).resolves.toBeUndefined();
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
  },
);

it("skips a foreign unit with an unreadable runtime manifest and a 0700 ancestor", async () => {
  await expect(
    stageReleaseService(mockInaccessibleForeignRoot({ denyRuntimeManifest: true })),
  ).resolves.toBeUndefined();
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});

it("propagates an invalid standalone runtime manifest error", async () => {
  mocks.standaloneError.current = new Error(
    "Invalid standalone runtime manifest: /other/node/bin/manifest.json",
  );
  await expect(stageReleaseService(mockInaccessibleForeignRoot())).rejects.toThrow(
    "Invalid standalone runtime manifest",
  );
});

it("keeps refusing an unreadable standalone runtime named node without a script", async () => {
  const p = mockInaccessibleForeignRoot({ denyRuntimeManifest: true });
  mocks.readCommand.mockRejectedValue(
    new SystemdServiceAccountRefusalError({
      ...foreignMismatch,
      programArguments: ["/other/node/bin/node", "gateway"],
    }),
  );
  await expect(stageReleaseService(p)).rejects.toMatchObject({ reason: "systemd-account-refused" });
});

it("matches the installation root against the verified host unit", async () => {
  mockProcessPlatform("linux");
  vi.spyOn(fs, "realpath").mockImplementation(async (target) => String(target));
  vi.spyOn(fs, "stat").mockRejectedValue(new Error("missing"));
  const staleUnit = { ...foreignMismatch, workingDirectory: "/stale/same" };
  const hostUnit = { ...foreignMismatch, workingDirectory: "/verified/other" };
  mocks.readCommand.mockImplementation(async (_env, opts) => {
    throw new SystemdServiceAccountRefusalError(opts?.requireHostLauncher ? hostUnit : staleUnit);
  });
  mocks.matches.mockImplementation(async (_root, cmd) => cmd?.workingDirectory === "/stale/same");

  await expect(stageReleaseService(params)).resolves.toBeUndefined();
  expect(mocks.matches).toHaveBeenCalledWith(params.runningRoot, expect.objectContaining(hostUnit));
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});

it("refuses when the verified host unit uses the running tree", async () => {
  mockProcessPlatform("linux");
  vi.spyOn(fs, "realpath").mockImplementation(async (target) => String(target));
  vi.spyOn(fs, "stat").mockRejectedValue(new Error("missing"));
  const shared = path.resolve("/shared/openclaw");
  const hostUnit = {
    ...foreignMismatch,
    programArguments: ["/runtime/node", "dist/index.js", "gateway"],
    workingDirectory: shared,
  };
  mocks.readCommand.mockImplementation(async (_env, opts) => {
    throw new SystemdServiceAccountRefusalError(
      opts?.requireHostLauncher ? hostUnit : { ...hostUnit, workingDirectory: "/verified/other" },
    );
  });
  mocks.matches.mockResolvedValue(false);

  await expect(stageReleaseService({ ...params, runningRoot: shared })).rejects.toMatchObject({
    reason: "systemd-account-refused",
  });
  expect(mocks.matches).not.toHaveBeenCalled();
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});

it.each<[string, InaccessibleRootOptions]>([
  ["a 0750 ancestor", { mode: 0o750 }],
  ["a 0755 ancestor", { mode: 0o755 }],
  [
    "an inaccessible runtime manifest and a 0755 ancestor",
    { mode: 0o755, denyRuntimeManifest: true },
  ],
  ["a relative entry containing ..", { entry: "dist/../dist/index.js" }],
  ["a symlink before the blocked path", { symlink: true }],
  ['service user "root"', { serviceUser: "root" }],
  ['service user "0"', { serviceUser: "0" }],
  ["an empty service user", { serviceUser: "" }],
  ["effective UID 0", { uid: 0 }],
  ["a blocked directory owned by the caller", { blockedUid: 1001 }],
])("keeps refusing an inaccessible foreign unit with %s", async (_case, options) => {
  await expect(stageReleaseService(mockInaccessibleForeignRoot(options))).rejects.toMatchObject({
    reason: "systemd-account-refused",
  });
  expect(mocks.reconcile).not.toHaveBeenCalled();
  expect(mocks.stage).not.toHaveBeenCalled();
});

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

it.each([false, true])(
  "preserves the forwarding marker for a foreign unit with a symlinked cwd (unreadableRuntime=%s)",
  async (unreadableRuntime) => {
    const base = await fs.realpath(dirs.make("openclaw-convert-symlink-cwd-"));
    const shared = path.join(base, "shared");
    await writePackageRoot(shared, "2026.11.8");
    const sub = path.join(shared, "sub");
    await fs.mkdir(sub);
    await fs.mkdir(path.join(shared, "dist"), { recursive: true });
    await fs.writeFile(path.join(shared, "dist/index.js"), "");
    const marker = path.join(shared, ".openclaw-launcher");
    const previousLauncher = "/srv/openclaw/git-install/openclaw-launcher.mjs\n";
    await fs.writeFile(marker, previousLauncher);

    const decoy = path.join(base, "decoy");
    await writePackageRoot(decoy, "2026.11.8");
    await fs.mkdir(path.join(decoy, "dist"), { recursive: true });
    await fs.writeFile(path.join(decoy, "dist/index.js"), "");
    const link = path.join(decoy, "link");
    await fs.symlink(sub, link, process.platform === "win32" ? "junction" : "dir");
    const prefix = path.join(base, "prefix");
    await fs.mkdir(prefix, { recursive: true });

    mockProcessPlatform("linux");
    if (unreadableRuntime) {
      mocks.standaloneError.current = Object.assign(new Error("denied"), { code: "EACCES" });
    }
    const actualLayout = await vi.importActual<typeof ServiceLayout>("../daemon/service-layout.js");
    mocks.matches.mockImplementation((root, cmd) =>
      actualLayout.gatewayServiceCommandMatchesRoot(root, cmd),
    );
    const hostUnit = {
      ...foreignMismatch,
      programArguments: [
        unreadableRuntime ? "/other/node/bin/node" : "/runtime/node",
        "../dist/index.js",
        "gateway",
      ],
      workingDirectory: link,
    };
    mocks.readCommand.mockRejectedValue(new SystemdServiceAccountRefusalError(hostUnit));

    await expect(
      attachLauncher({
        runningRoot: shared,
        prefix,
        selected: "openclaw",
        env: params.env,
        warn: params.warn,
      }),
    ).rejects.toMatchObject({ reason: "systemd-account-refused" });
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
    expect(await fs.readFile(marker, "utf8")).toBe(previousLauncher);
    if (!unreadableRuntime) {
      await expect(actualLayout.gatewayServiceCommandUsesTree(shared, hostUnit)).resolves.toBe(
        true,
      );
    }
  },
);

it.each(["direct", "managed"] as const)(
  "propagates runtime manifest EACCES for an owned service before writing a forwarding marker (%s)",
  async (kind) => {
    const base = await fs.realpath(dirs.make("openclaw-convert-owned-eacces-"));
    const ownRoot = path.join(base, "own");
    await writePackageRoot(ownRoot, "2026.11.8");
    await fs.mkdir(path.join(ownRoot, "dist"), { recursive: true });
    await fs.writeFile(path.join(ownRoot, "dist/index.js"), "");
    const prefix = path.join(base, "prefix");
    await fs.mkdir(prefix, { recursive: true });

    const actualLayout = await vi.importActual<typeof ServiceLayout>("../daemon/service-layout.js");
    mocks.matches.mockImplementation((root, cmd) =>
      actualLayout.gatewayServiceCommandMatchesRoot(root, cmd),
    );
    mocks.standaloneError.current = (exe) =>
      exe?.startsWith("/unreadable/")
        ? Object.assign(new Error("denied"), { code: "EACCES" })
        : undefined;
    const ownedCommand = {
      ...command,
      programArguments: [
        "/unreadable/node/bin/node",
        path.join(ownRoot, "dist/index.js"),
        "gateway",
      ],
    };
    if (kind === "direct") {
      mocks.readCommand.mockResolvedValue(ownedCommand);
    } else {
      const relRoot = path.join(base, "rel");
      await writePackageRoot(relRoot, "2026.11.8");
      await fs.mkdir(path.join(relRoot, "dist"), { recursive: true });
      await fs.writeFile(path.join(relRoot, "dist/index.js"), "");
      mocks.readCommand.mockResolvedValue({
        ...command,
        programArguments: ["/runtime/node", path.join(relRoot, "dist/index.js"), "gateway"],
        managedDefinition: ownedCommand,
      });
    }

    await expect(
      attachLauncher({
        runningRoot: ownRoot,
        prefix,
        selected: "openclaw",
        env: params.env,
        warn: params.warn,
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.stage).not.toHaveBeenCalled();
    await expect(fs.stat(path.join(ownRoot, ".openclaw-launcher"))).rejects.toMatchObject({
      code: "ENOENT",
    });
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
