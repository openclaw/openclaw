import { afterEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
const mocks = {
  check: vi.fn(),
  sourceConfig: vi.fn<() => OpenClawConfig>(() => ({ gateway: { mode: "remote" } })),
  context: vi.fn<typeof import("../../update/channel-context.js").readUpdateChannelContext>(
    async () => ({
      root: "/fixture/openclaw",
      installKind: "package",
      currentVersion: "2026.9.1",
      installation: undefined,
    }),
  ),
  run: vi.fn(),
  preferred: vi.fn(),
  selected: vi.fn(async () => undefined),
  list: vi.fn(async () => []),
  migrations: vi.fn(async () => []),
  sessionMigration: vi.fn(() => ({ warnings: [] as string[], historicalNotices: [] as string[] })),
  writeJson: vi.fn(),
  log: vi.fn(),
};
const overrides = {
  "../../runtime.js": { defaultRuntime: mocks },
  "../../update/channel-context.js": { readUpdateChannelContext: mocks.context },
  "./shared.js": { resolveUpdateRoot: async () => "/fixture/openclaw" },
  "./status-releases.js": { readSelectedUpdateRelease: mocks.selected },
  "./update-command-config.js": {
    readUpdateChannelConfig: async () => ({
      configSnapshot: { sourceConfig: mocks.sourceConfig(), valid: true },
    }),
  },
  "../../infra/update-runner-git-target.js": { readPreferredGitChannelTarget: mocks.preferred },
  "./update-command-database-engine.js": {
    withUpdateDatabaseEngine: async (_env: NodeJS.ProcessEnv, run: () => Promise<unknown>) => run(),
  },
  "../../config/config.js": {
    readSourceConfigBestEffort: async () => mocks.sourceConfig(),
  },
  "../../commands/node-runtime-diagnostics.js": { collectNodeRuntimeFindings: async () => [] },
  "../../config/validation-core.js": { validateConfigObjectRaw: () => ({ ok: true }) },
  "../../infra/gateway-boot-lifecycle.js": {
    readGatewayLastInstallationReplacementAsync: async () => undefined,
  },
  "../../infra/package-update-activation.js": { readPackageActivationReceipt: () => undefined },
  "../../infra/update-check.js": {
    checkUpdateStatus: mocks.check,
    formatGitInstallLabel: () => undefined,
  },
  "../../infra/update-run-status.js": {
    // History settles first; owed-step enrichment may outlive it.
    readUpdateRunStatusWithOwedSteps: async (onStatus: (status: unknown) => void) => {
      const status = await mocks.run();
      onStatus(status);
      await mocks.list();
      return status;
    },
  },
  "../../infra/update-recovery-backup-status.js": { inspectUpdateRecoveryBackups: async () => [] },
  "../../infra/deferred-plugin-migrations.js": {
    readDeferredPluginMigrationsAsync: mocks.migrations,
    formatDeferredPluginMigration: () => "",
  },
  "../../commands/doctor-session-sqlite-warnings.js": {
    readSessionSqliteMigrationStatus: mocks.sessionMigration,
  },
  "../../gateway/call.js": { callGateway: async () => ({}) },
  "../../infra/device-identity-async.js": { loadDeviceIdentityIfPresentAsync: async () => null },
  "../../infra/device-identity.js": { loadDeviceIdentityIfPresent: () => null },
  "../../infra/channels-status-issues.js": { collectChannelStatusIssues: () => [] },
};
for (const [module, exports] of Object.entries(overrides)) {
  vi.doMock(module, async (original) => Object.assign({}, await original(), exports));
}
vi.doMock("../../state/openclaw-state-db-readonly.js", async (original) => ({
  ...(await original<typeof import("../../state/openclaw-state-db-readonly.js")>()),
  ...(await import("../../state/artifact-preserving-state-reads.js")),
}));
const { updateStatusCommand } = await import("./status.js");
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  mocks.sourceConfig.mockReturnValue({ gateway: { mode: "remote" } });
  mocks.context.mockResolvedValue({
    root: "/fixture/openclaw",
    installKind: "package",
    currentVersion: "2026.9.1",
    installation: undefined,
  });
  mocks.list.mockResolvedValue([]);
  mocks.preferred.mockReset();
  mocks.migrations.mockResolvedValue([]);
  mocks.sessionMigration.mockReturnValue({ warnings: [], historicalNotices: [] });
});
const lastRun = { runId: "completed-run", status: "succeeded" };
const delayed = <T>(value: T, ms: number) =>
  new Promise<T>((resolve) => {
    setTimeout(() => resolve(value), ms);
  });

it("retains preferred release availability while independent history reaches its deadline", async ({
  signal,
}) => {
  mocks.sourceConfig.mockReturnValue({
    gateway: { mode: "remote" },
    update: { channel: "stable" },
  });
  mocks.context.mockResolvedValue({
    root: "/fixture/serving",
    installKind: "git",
    currentVersion: "2026.9.1",
    installation: undefined,
  });
  const update = {
    root: "/fixture/serving",
    installKind: "git",
    packageManager: "pnpm",
    git: { root: "/fixture/serving", sha: "a".repeat(40), dirty: false, branch: "main", tag: null },
  };
  mocks.check.mockImplementation(async ({ resolveRegistryChannel }) => {
    resolveRegistryChannel({ installKind: update.installKind, git: update.git });
    return update;
  });
  const history = createDeferred<typeof lastRun>();
  const preferredStarted = createDeferred();
  mocks.run.mockImplementation(() => history.promise);
  const target = { channel: "stable", tag: "v2026.9.2", sha: "b".repeat(40) };
  mocks.preferred.mockImplementation(async () => {
    preferredStarted.resolve();
    return { ...target, eligible: true };
  });
  vi.useFakeTimers();
  const pending = updateStatusCommand({ json: true });
  try {
    await withinTest(
      awaitGateBeforeSettlement(
        preferredStarted.promise,
        pending,
        "Status ended before preferred-target discovery",
      ),
      signal,
    );
    expect(mocks.preferred).toHaveBeenCalledOnce();
    expect(mocks.writeJson).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_001);
    await pending;
    expect(mocks.selected).toHaveBeenCalledOnce();
    expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({
      update: { git: { preferredTarget: target } },
      availability: { available: true, hasGitUpdate: true },
      runStatusError: "Update history inspection unavailable",
    });
    expect(mocks.writeJson.mock.lastCall?.[0].inspectionErrors).toContainEqual({
      section: "update history",
      message: expect.stringMatching(/timed out/iu),
    });
  } finally {
    history.resolve(lastRun);
    await pending;
  }
});

it("keeps history available when a short update-check timeout expires first", async () => {
  mocks.check.mockImplementation(() => delayed({ installKind: "unknown" }, 1000));
  mocks.run.mockImplementation(() => delayed({ lastRun }, 2000));
  vi.useFakeTimers();
  const pending = updateStatusCommand({ json: true, timeout: "1" });
  await vi.advanceTimersByTimeAsync(2001);
  await pending;
  expect(mocks.check).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 1000 }));
  expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({ lastRun });
  expect(mocks.writeJson.mock.lastCall?.[0]).not.toHaveProperty("runStatusError");
});

it.each(["2147483", "2147484", "9007199254740"])(
  "retains available inspection results with a %s-second allowance",
  async (timeout) => {
    const update = {
      root: "/fixture/openclaw",
      installKind: "package",
      packageManager: "npm",
      registry: { latestVersion: "2026.11.9" },
    };
    mocks.check.mockImplementation(() => delayed(update, 100));
    mocks.run.mockResolvedValue({ lastRun });
    vi.useFakeTimers();
    const pending = updateStatusCommand({ json: true, timeout });
    await vi.advanceTimersByTimeAsync(250);
    await pending;
    expect(mocks.writeJson).toHaveBeenCalledOnce();
    expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({ update, lastRun });
    expect(mocks.writeJson.mock.lastCall?.[0]).not.toHaveProperty("inspectionErrors");
  },
);

it("retains completed history when owed-step enrichment exceeds the overall deadline", async () => {
  const started = Promise.withResolvers<void>();
  mocks.check.mockResolvedValue({ installKind: "unknown" });
  mocks.run.mockResolvedValue({ lastRun });
  mocks.list.mockImplementation(() => {
    started.resolve();
    return new Promise(() => {});
  });
  mocks.sessionMigration.mockReturnValue({
    warnings: ["Retained migration needs repair."],
    historicalNotices: [],
  });
  vi.useFakeTimers();
  const pending = updateStatusCommand({ json: true });
  await started.promise;
  await vi.advanceTimersByTimeAsync(30_001);
  await pending;
  expect(mocks.writeJson).toHaveBeenCalledOnce();
  expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({
    lastRun,
    migrationWarnings: ["Retained migration needs repair."],
  });
  expect(mocks.writeJson.mock.lastCall?.[0]).not.toHaveProperty("runStatusError");
  expect(mocks.writeJson.mock.lastCall?.[0].inspectionErrors).toContainEqual({
    section: "update history",
    message: expect.stringMatching(/timed out.*30.*second/i),
  });
});

it("retains history and settled warnings when another migration reader exceeds the deadline", async () => {
  const started = Promise.withResolvers<void>();
  mocks.check.mockResolvedValue({ installKind: "unknown" });
  mocks.run.mockResolvedValue({ lastRun });
  mocks.migrations.mockImplementation(() => {
    started.resolve();
    return new Promise(() => {});
  });
  mocks.sessionMigration.mockReturnValue({
    warnings: ["Retained migration needs repair."],
    historicalNotices: [],
  });
  vi.useFakeTimers();
  const pending = updateStatusCommand({ json: true });
  await started.promise;
  await vi.advanceTimersByTimeAsync(30_001);
  await pending;
  expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({
    lastRun,
    migrationWarnings: ["Retained migration needs repair."],
    migrationWarningsError: expect.stringMatching(/timed out.*30.*second/i),
  });
});

it.each(["installation", "update history"])(
  "returns partial JSON at the overall deadline when %s never settles",
  async (section) => {
    const update = {
      root: "/fixture/openclaw",
      installKind: "package",
      packageManager: "npm",
      registry: { latestVersion: "2026.9.8" },
    };
    mocks.check.mockResolvedValue(update);
    mocks.run.mockResolvedValue({ lastRun });
    (section === "installation" ? mocks.check : mocks.run).mockReturnValue(new Promise(() => {}));
    vi.useFakeTimers();
    const pending = updateStatusCommand({ json: true });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(mocks.writeJson).toHaveBeenCalledOnce();
    expect(mocks.writeJson.mock.lastCall?.[0].inspectionErrors).toContainEqual({
      section,
      message: expect.stringMatching(/timed out.*30.*second/i),
    });
    if (section === "update history") {
      expect(mocks.writeJson.mock.lastCall?.[0].update).toEqual(update);
    } else {
      expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({ lastRun });
    }
    await pending;
  },
);

it("starts history before a stalled serving-context read consumes the deadline", async () => {
  mocks.context.mockImplementation(() => new Promise<never>(() => {}));
  mocks.run.mockResolvedValue({ lastRun });
  vi.useFakeTimers();
  const pending = updateStatusCommand({ json: true });
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.run).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(30_001);
  await pending;
  expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({ lastRun });
  expect(mocks.writeJson.mock.lastCall?.[0].inspectionErrors).toContainEqual({
    section: "serving installation",
    message: expect.stringMatching(/timed out.*30.*second/i),
  });
  expect(mocks.check).not.toHaveBeenCalled();
});

it.each([
  { outcome: "throw", version: "2026.12.1", configured: undefined, expected: null },
  { outcome: "package", version: "2026.12.1", configured: undefined, expected: null },
  { outcome: "missing Git", version: "2026.12.1", configured: undefined, expected: null },
  { outcome: "throw", version: "2026.12.2-beta.1", configured: undefined, expected: "beta" },
  { outcome: "throw", version: "2026.12.1", configured: "dev", expected: "dev" },
] as const)(
  "retains serving facts after $outcome status inspection ($configured)",
  async ({ outcome, version, configured, expected }) => {
    mocks.context.mockResolvedValue({
      root: "/fixture/serving",
      installKind: "git",
      currentVersion: version,
      installation: undefined,
    });
    mocks.sourceConfig.mockReturnValue({
      gateway: { mode: "remote" },
      ...(configured ? { update: { channel: configured } } : {}),
    });
    if (outcome === "throw") {
      mocks.check.mockRejectedValue(new Error("inspection unavailable"));
    } else {
      mocks.check.mockResolvedValue({
        root: "/fixture/serving",
        installKind: outcome === "package" ? "package" : "git",
        packageManager: "unknown",
      });
    }
    mocks.run.mockResolvedValue({ lastRun });
    await updateStatusCommand({ json: true });
    expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({
      currentVersion: version,
      update: { root: "/fixture/serving", error: { status: "failed" } },
      channel: { value: expected },
      availability: { available: false },
      lastRun,
    });
    expect(mocks.writeJson.mock.lastCall?.[0].update.registry).toBeUndefined();
  },
);

it.each(["package", "unknown", "missing Git"] as const)(
  "refuses a registry query before projecting changed %s identity",
  async (kind) => {
    mocks.context.mockResolvedValue({
      root: "/fixture/serving",
      installKind: "git",
      currentVersion: "2026.12.1",
      installation: undefined,
    });
    const queryRegistry = vi.fn();
    mocks.check.mockImplementationOnce(async ({ resolveRegistryChannel }) => {
      const installKind = kind === "missing Git" ? "git" : kind;
      const channel = resolveRegistryChannel({ installKind });
      if (channel !== null) {
        queryRegistry(channel);
      }
      return {
        root: "/fixture/serving",
        installKind,
        packageManager: "npm",
        ...(channel === null ? {} : { registry: { latestVersion: "2027.1.1" } }),
      };
    });
    mocks.run.mockResolvedValue({ lastRun });
    await updateStatusCommand({ json: true });
    expect(queryRegistry).not.toHaveBeenCalled();
    expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({
      currentVersion: "2026.12.1",
      update: { root: "/fixture/serving", installKind: "git", error: { status: "failed" } },
      channel: { value: null },
      availability: { available: false },
    });
    expect(mocks.writeJson.mock.lastCall?.[0].update).not.toHaveProperty("registry");
    expect(mocks.writeJson.mock.lastCall?.[0].update).not.toHaveProperty("git");
  },
);

it("caps serving discovery by the requested check timeout while history has its own allowance", async () => {
  mocks.context.mockImplementationOnce(async ({ timeoutMs }) => {
    expect(timeoutMs).toBe(1000);
    await delayed(undefined, 1000);
    throw new Error("Update installation inspection timed out.");
  });
  mocks.run.mockImplementationOnce(() => delayed({ lastRun }, 2000));
  vi.useFakeTimers();
  const pending = updateStatusCommand({ json: true, timeout: "1" });
  await vi.advanceTimersByTimeAsync(2001);
  await pending;
  expect(mocks.check).not.toHaveBeenCalled();
  expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({ lastRun, channel: { value: null } });
  expect(mocks.writeJson.mock.lastCall?.[0].inspectionErrors).toContainEqual({
    section: "serving installation",
    message: "Update installation inspection timed out.",
  });
});

it.each(["lookup", "fetch"] as const)(
  "keeps serving identity but suppresses availability after a dev %s failure",
  async (failure) => {
    mocks.context.mockResolvedValue({
      root: "/fixture/serving",
      installKind: "git",
      currentVersion: "2026.12.1",
      installation: undefined,
    });
    mocks.run.mockResolvedValue({ lastRun });
    mocks.check.mockImplementationOnce(
      async ({ resolveRegistryChannel, preparationSourceRoot }) => {
        expect(preparationSourceRoot).toBe("/fixture/openclaw");
        const git = {
          root: "/fixture/serving",
          sha: "a".repeat(40),
          branch: "HEAD",
          tag: null,
          dirty: false,
          identityKnown: true,
        };
        expect(resolveRegistryChannel({ installKind: "git", git })).toBe("dev");
        return {
          root: "/fixture/serving",
          installKind: "git",
          packageManager: "pnpm",
          git: {
            ...git,
            ...(failure === "lookup"
              ? { error: "Source checkout unavailable" }
              : { fetchOk: false }),
          },
          registry: { latestVersion: "2027.1.1" },
        };
      },
    );
    await updateStatusCommand({ json: true });
    expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({
      currentVersion: "2026.12.1",
      channel: { value: "dev" },
      update: {
        root: "/fixture/serving",
        git: { sha: "a".repeat(40), dirty: false },
        error: {
          message:
            failure === "lookup"
              ? "Source checkout unavailable"
              : expect.stringContaining("could not be fetched"),
        },
      },
      availability: { available: false },
    });
  },
);
