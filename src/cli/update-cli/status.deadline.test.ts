import { afterEach, expect, it, vi } from "vitest";
const mocks = {
  check: vi.fn(),
  run: vi.fn(),
  list: vi.fn(async () => []),
  migrations: vi.fn(async () => []),
  sessionMigration: vi.fn(() => ({ warnings: [] as string[], historicalNotices: [] as string[] })),
  writeJson: vi.fn(),
  log: vi.fn(),
};
const overrides = {
  "../../runtime.js": { defaultRuntime: mocks },
  "./shared.js": { resolveUpdateRoot: async () => "/fixture/openclaw" },
  "./update-command-database-engine.js": {
    withUpdateDatabaseEngine: async (_env: NodeJS.ProcessEnv, run: () => Promise<unknown>) => run(),
  },
  "../../config/config.js": {
    readSourceConfigBestEffort: async () => ({ gateway: { mode: "remote" } }),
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
  mocks.list.mockResolvedValue([]);
  mocks.migrations.mockResolvedValue([]);
  mocks.sessionMigration.mockReturnValue({ warnings: [], historicalNotices: [] });
});
const lastRun = { runId: "completed-run", status: "succeeded" };
const delayed = <T>(value: T, ms: number) =>
  new Promise<T>((resolve) => {
    setTimeout(() => resolve(value), ms);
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

it.each([
  { timeout: undefined, expected: 22_000 },
  { timeout: "25", expected: 25_000 },
  { timeout: "60", expected: 60_000 },
])("keeps other sections when an update check uses its whole limit", async (testCase) => {
  mocks.check.mockImplementation(({ timeoutMs }: { timeoutMs: number }) =>
    delayed(
      {
        root: "/fixture/openclaw",
        installKind: "package",
        packageManager: "npm",
        registry: { latestVersion: null, error: "TimeoutError: request timed out" },
      },
      timeoutMs,
    ),
  );
  mocks.run.mockResolvedValue({ lastRun });
  vi.useFakeTimers();
  const pending = updateStatusCommand({ json: true, timeout: testCase.timeout });
  await vi.advanceTimersByTimeAsync(testCase.expected + 1000);
  await pending;
  expect(mocks.check.mock.lastCall?.[0].timeoutMs).toBeLessThanOrEqual(testCase.expected);
  expect(mocks.check.mock.lastCall?.[0].timeoutMs).toBeGreaterThan(testCase.expected - 500);
  expect(mocks.writeJson.mock.lastCall?.[0]).toMatchObject({
    update: { installKind: "package", registry: { error: "TimeoutError: request timed out" } },
    lastRun,
  });
  expect(mocks.writeJson.mock.lastCall?.[0]).not.toHaveProperty("inspectionErrors");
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
