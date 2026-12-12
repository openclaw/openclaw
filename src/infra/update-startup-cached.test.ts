import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import type { OpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  closeUpdateFixtureDatabases,
  resetUpdateFixtureModules,
} from "./update-fixture.test-support.js";

let { writeConfigMachineState } = await import("../state/config-machine-state-write.js");
let { readConfigMachineState } = await import("../state/config-machine-state.js");
let { createGatewaySchedulerClock, createTestGatewayScheduler } =
  await import("../test-utils/gateway-scheduler-clock.js");
let { createOpenClawTestState } = await import("../test-utils/openclaw-test-state.js");
let { resolveOpenClawPackageRoot } = await import("./openclaw-root.js");
let { createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js");
let { checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js");
let { createGatewayUpdateCheck } = await import("./update-startup-scheduler.js");
let { runGatewayUpdateCheck } = await import("./update-startup.js");
let { getGatewayUpdateSchedule } = await import("./update-status-schedule.js");
let { getUpdateAvailable } = await import("./update-status-state.js");

async function importUpdateFixtureModules() {
  ({ writeConfigMachineState } = await import("../state/config-machine-state-write.js"));
  ({ readConfigMachineState } = await import("../state/config-machine-state.js"));
  ({ createGatewaySchedulerClock, createTestGatewayScheduler } =
    await import("../test-utils/gateway-scheduler-clock.js"));
  ({ createOpenClawTestState } = await import("../test-utils/openclaw-test-state.js"));
  ({ resolveOpenClawPackageRoot } = await import("./openclaw-root.js"));
  ({ createGatewayUpdateLifecycle } = await import("./update-check-lifecycle.js"));
  ({ checkUpdateStatus, resolveNpmChannelTag } = await import("./update-check.js"));
  ({ createGatewayUpdateCheck } = await import("./update-startup-scheduler.js"));
  ({ runGatewayUpdateCheck } = await import("./update-startup.js"));
  ({ getGatewayUpdateSchedule } = await import("./update-status-schedule.js"));
  ({ getUpdateAvailable } = await import("./update-status-state.js"));
}

const { checkTelemetryUpdateMock, versionMock } = await vi.hoisted(
  () => import("./update-startup.test-support.js"),
);

let state: OpenClawTestState;
let lifecycle: ReturnType<typeof createGatewayUpdateLifecycle>;
beforeEach(async () => {
  await resetUpdateFixtureModules();
  await importUpdateFixtureModules();
  state = await createOpenClawTestState({
    layout: "state-only",
    prefix: "openclaw-update-cached-",
    env: { OPENCLAW_PROFILE: undefined, OPENCLAW_NO_AUTO_UPDATE: undefined },
  });
  lifecycle = createGatewayUpdateLifecycle(createTestGatewayScheduler());
  versionMock.value = "1.0.0";
  vi.mocked(checkUpdateStatus).mockClear();
  vi.mocked(resolveNpmChannelTag).mockClear();
  checkTelemetryUpdateMock.mockReset().mockResolvedValue(null);
});
afterEach(async () => {
  await lifecycle.stop();
  await lifecycle.scheduler.stop();
  await closeUpdateFixtureDatabases();
  await state.cleanup();
});
afterAll(closeUpdateFixtureDatabases);

function mockPackageInstall() {
  vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
  vi.mocked(checkUpdateStatus).mockResolvedValue({
    root: "/opt/openclaw",
    installKind: "package",
    packageManager: "npm",
  });
}

function runPackageCheck(cfg: OpenClawConfig = { update: { channel: "stable" } }, info = vi.fn()) {
  return runGatewayUpdateCheck({
    getConfig: () => cfg,
    log: { info },
    isNixMode: false,
    allowInTests: true,
  });
}

it.each([
  { published: undefined, telemetryVersion: "2.0.0" },
  { published: "2.0.0", telemetryVersion: "2.1.0" },
])(
  "publishes cached telemetry release $telemetryVersion within the daily throttle",
  async ({ published, telemetryVersion }) => {
    writeConfigMachineState("update.checkState", {
      lastCheckedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      lastCheckedChannel: "stable",
      lastNotifiedVersion: published ?? "1.0.0",
      ...(published ? { lastAvailableVersion: published, lastAvailableTag: "latest" } : {}),
    });
    mockPackageInstall();
    checkTelemetryUpdateMock.mockResolvedValue({ version: telemetryVersion });

    await runPackageCheck();

    expect(getUpdateAvailable()).toEqual({
      currentVersion: "1.0.0",
      latestVersion: telemetryVersion,
      channel: "latest",
    });
    expect(readConfigMachineState("update.checkState")).toMatchObject({
      lastAvailableVersion: telemetryVersion,
      lastNotifiedVersion: telemetryVersion,
    });
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
  },
);

it.each([
  { name: "already published", lastAvailableVersion: "2.0.0", telemetryVersion: "2.0.0" },
  {
    name: "not newer than this install",
    lastAvailableVersion: undefined,
    telemetryVersion: "1.0.0",
  },
])("keeps the daily throttle when the telemetry release is $name", async (fixture) => {
  const checkState = {
    lastCheckedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    lastCheckedChannel: "stable",
    ...(fixture.lastAvailableVersion
      ? { lastAvailableVersion: fixture.lastAvailableVersion, lastAvailableTag: "latest" }
      : {}),
  };
  writeConfigMachineState("update.checkState", checkState);
  mockPackageInstall();
  checkTelemetryUpdateMock.mockResolvedValue({ version: fixture.telemetryVersion });

  await runPackageCheck();

  expect(readConfigMachineState("update.checkState")).toEqual(checkState);
});

it("keeps the auto-update throttle on its npm lookup", async () => {
  const checkState = {
    lastCheckedAt: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
    lastCheckedChannel: "stable",
  };
  writeConfigMachineState("update.checkState", checkState);
  mockPackageInstall();
  checkTelemetryUpdateMock.mockResolvedValue({ version: "2.0.0" });

  await runPackageCheck({ update: { channel: "stable", auto: { enabled: true } } });

  expect(getUpdateAvailable()).toBeNull();
  expect(resolveNpmChannelTag).not.toHaveBeenCalled();
  expect(readConfigMachineState("update.checkState")).toEqual(checkState);
});

it("re-reads a refreshed telemetry cache on the hourly stable schedule", async () => {
  const clock = createGatewaySchedulerClock(Date.parse("2026-01-17T10:00:00Z"));
  const now = vi.spyOn(Date, "now").mockImplementation(clock.clock.now);
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "production");
  mockPackageInstall();
  const scheduled = createGatewayUpdateCheck({
    lifecycle: createGatewayUpdateLifecycle(createTestGatewayScheduler(clock.clock)),
    getConfig: () => ({ update: { channel: "stable" } }),
    applyRemoteCatalogUpdate: async () => "unchanged",
    log: { info: vi.fn() },
    isNixMode: false,
  });
  try {
    scheduled.start();
    await clock.advanceBy(0);
    expect(getUpdateAvailable()).toBeNull();

    // Gateway maintenance or a CLI run refreshes the shared telemetry cache.
    checkTelemetryUpdateMock.mockResolvedValue({ version: "2.0.0" });
    await clock.advanceBy(60 * 60 * 1000);

    expect(getUpdateAvailable()).toEqual({
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      channel: "latest",
    });
    expect(readConfigMachineState("update.checkState")).toMatchObject({
      lastCheckedAt: "2026-01-17T11:00:00.000Z",
      lastAvailableVersion: "2.0.0",
    });
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
  } finally {
    await scheduled.stop();
    now.mockRestore();
  }
});

it.each([
  { channel: "stable", installKind: "package" },
  { channel: "beta", installKind: "package" },
  { channel: "stable", installKind: "unknown" },
] as const)(
  "publishes discovered $installKind facts for a current cached $channel install",
  async ({ channel, installKind }) => {
    writeConfigMachineState("update.checkState", {
      lastCheckedAt: new Date(Date.now()).toISOString(),
      lastCheckedChannel: channel,
      lastAvailableVersion: "1.0.0",
      lastAvailableTag: channel === "stable" ? "latest" : "beta",
    });
    vi.mocked(resolveOpenClawPackageRoot).mockResolvedValue("/opt/openclaw");
    vi.mocked(checkUpdateStatus).mockResolvedValue({
      root: "/opt/openclaw",
      installKind,
      packageManager: installKind === "package" ? "npm" : "unknown",
    });
    const cfg: OpenClawConfig = { update: { channel } };
    const onUpdateScheduleChange = vi.fn();

    await runGatewayUpdateCheck({
      getConfig: () => cfg,
      onUpdateScheduleChange,
      log: { info: vi.fn() },
      isNixMode: false,
      allowInTests: true,
    });

    const expected = { channel, autoEnabled: false, install: { kind: installKind } };
    expect(getGatewayUpdateSchedule(cfg, channel)).toEqual(expected);
    expect(onUpdateScheduleChange).toHaveBeenLastCalledWith(expected);
    expect(getUpdateAvailable()).toBeNull();
    expect(checkUpdateStatus).toHaveBeenCalledTimes(1);
    expect(resolveNpmChannelTag).not.toHaveBeenCalled();
  },
);

async function initializeWorkerDatabase() {
  const { openOpenClawAgentDatabase, closeOpenClawAgentDatabasesForTest } =
    await import("../state/openclaw-agent-db.js");
  openOpenClawAgentDatabase({ agentId: "worker", env: state.env });
  closeOpenClawAgentDatabasesForTest();
  await closeUpdateFixtureDatabases();
}

const supported = { state: OPENCLAW_STATE_SCHEMA_VERSION, agent: OPENCLAW_AGENT_SCHEMA_VERSION };
const beta: OpenClawConfig = {
  update: { channel: "beta" },
  agents: { entries: { main: {}, worker: {} } },
};

it.each([
  {
    name: "newer agent database",
    agent: supported.agent - 1,
    agentDb: true,
    version: "2.0.0",
    available: false,
    inspect: true,
  },
  {
    name: "compatible agent database",
    agent: supported.agent,
    agentDb: true,
    version: "2.0.0",
    available: true,
    inspect: true,
  },
  {
    name: "uninitialized state directory",
    agent: 1,
    agentDb: false,
    version: "2.0.0",
    available: true,
    inspect: true,
  },
  {
    name: "missing schema metadata",
    agent: undefined,
    agentDb: true,
    version: "2.0.0",
    available: true,
    inspect: false,
  },
  {
    name: "current version",
    agent: 1,
    agentDb: true,
    version: "1.0.0",
    available: false,
    inspect: false,
  },
])("filters package offers: $name", async ({ agent, agentDb, version, available, inspect }) => {
  mockPackageInstall();
  if (agentDb) {
    await initializeWorkerDatabase();
  }
  const preflight = vi.spyOn(
    await import("../cli/update-cli/schema-preflight.js"),
    "checkTargetDatabaseSchemasForContexts",
  );
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({
    tag: "beta",
    version,
    metadata: {
      version,
      nodeEngine: null,
      ...(agent === undefined ? {} : { schemaVersions: { ...supported, agent } }),
    },
  });
  const onUpdateAvailableChange = vi.fn();
  await runGatewayUpdateCheck({
    getConfig: () => beta,
    isNixMode: false,
    allowInTests: true,
    log: { info: vi.fn() },
    onUpdateAvailableChange,
  });
  const { refreshGatewayUpdateStatus } = await import("./update-status-schedule.js");
  await refreshGatewayUpdateStatus(() => beta);
  if (inspect) {
    const observation = await preflight.mock.results[0]?.value;
    expect(observation?.indeterminate).toEqual([]);
    if (!available) {
      expect(observation?.incompatible).toEqual([
        expect.objectContaining({
          kind: "agent",
          foundVersion: supported.agent,
          supportedVersion: agent,
        }),
      ]);
    }
  }
  expect(getUpdateAvailable()?.latestVersion ?? null).toBe(available ? version : null);
  expect(getGatewayUpdateSchedule(beta, "beta").target?.kind).toBe(
    available ? "package" : undefined,
  );
  expect(onUpdateAvailableChange).toHaveBeenCalledTimes(available ? 1 : 0);
  expect(preflight).toHaveBeenCalledTimes(inspect ? 1 : 0);
});

it("drops a cached package offer when a newly initialized agent exceeds its target schema", async () => {
  mockPackageInstall();
  const version = "2.0.0";
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({
    tag: "beta",
    version,
    metadata: {
      version,
      nodeEngine: null,
      schemaVersions: { ...supported, agent: supported.agent - 1 },
    },
  });
  await runPackageCheck(beta);
  expect(getUpdateAvailable()?.latestVersion).toBe(version);
  await initializeWorkerDatabase();
  await runPackageCheck(beta);
  expect(resolveNpmChannelTag).toHaveBeenCalledTimes(1);
  expect(getUpdateAvailable()).toBeNull();
  expect(getGatewayUpdateSchedule(beta, "beta").target).toBeUndefined();
});

it("keeps a schema-refused release retired when passive stable telemetry repeats its version", async () => {
  mockPackageInstall();
  const version = "2.0.0";
  const schemas = { ...supported, state: supported.state - 1 };
  writeConfigMachineState("update.checkState", {
    lastCheckedChannel: "stable",
    lastCheckedAt: new Date(0).toISOString(),
    lastAvailableTag: "latest",
    lastAvailableVersion: version,
    lastAvailableSchemaVersions: schemas,
  });
  checkTelemetryUpdateMock.mockResolvedValue({ version });
  const info = vi.fn();

  await runPackageCheck(undefined, info);

  expect(getUpdateAvailable()).toBeNull();
  expect(getGatewayUpdateSchedule({}, "stable").target).toBeUndefined();
  expect(info).toHaveBeenCalledWith("skipping package update: database-schema-preflight", {
    version,
    incompatible: 1,
    indeterminate: 0,
  });
  expect(readConfigMachineState("update.checkState")).toMatchObject({
    lastAvailableVersion: version,
    lastAvailableSchemaVersions: schemas,
  });
  checkTelemetryUpdateMock.mockResolvedValue({ version: "2.1.0" });
  await runPackageCheck();
  expect(getUpdateAvailable()?.latestVersion).toBe("2.1.0");
  expect(resolveNpmChannelTag).not.toHaveBeenCalled();
});

it("throttles registry checks after a thrown schema preflight without offering the release", async () => {
  mockPackageInstall();
  const version = "2.0.0";
  vi.mocked(resolveNpmChannelTag).mockResolvedValue({
    tag: "beta",
    version,
    metadata: { version, nodeEngine: null, schemaVersions: supported },
  });
  const error = new Error("EACCES: cannot inspect agent database");
  vi.spyOn(
    await import("../cli/update-cli/schema-preflight.js"),
    "checkTargetDatabaseSchemasForContexts",
  ).mockRejectedValueOnce(error);
  const info = vi.fn();

  await runPackageCheck(beta, info);

  expect(getUpdateAvailable()).toBeNull();
  expect(getGatewayUpdateSchedule(beta, "beta").target).toBeUndefined();
  expect(info).toHaveBeenCalledWith("skipping package update: database-schema-preflight", {
    version,
    error: String(error),
  });
  expect(readConfigMachineState("update.checkState")).toMatchObject({
    lastCheckedChannel: "beta",
    lastCheckedAt: expect.any(String),
  });
  await runPackageCheck(beta);
  expect(resolveNpmChannelTag).toHaveBeenCalledTimes(1);
});

it.each(["throw", "indeterminate"])(
  "cancels schema inspection on shutdown and joins reader cleanup: %s",
  async (outcome) => {
    mockPackageInstall();
    const version = "2.0.0";
    vi.mocked(resolveNpmChannelTag).mockResolvedValue({
      tag: "beta",
      version,
      metadata: { version, nodeEngine: null, schemaVersions: supported },
    });
    const { runScopedSqliteInspection, withSqliteReadOnlyWorkerScope } =
      await import("./sqlite-readonly-worker.js");
    const entered = createDeferred<AbortSignal | undefined>();
    const interrupted = createDeferred();
    const cleaned = createDeferred();
    vi.spyOn(
      await import("../cli/update-cli/schema-preflight.js"),
      "checkTargetDatabaseSchemasForContexts",
    ).mockImplementationOnce(() =>
      runScopedSqliteInspection(undefined, async (signal) => {
        signal?.addEventListener("abort", () => interrupted.resolve(), { once: true });
        entered.resolve(signal);
        await interrupted.promise;
        await cleaned.promise;
        if (outcome === "throw") {
          throw new Error("schema reader stopped");
        }
        return {
          incompatible: [],
          indeterminate: [{ kind: "state", path: state.stateDir, reason: "schema reader stopped" }],
        };
      }),
    );
    const info = vi.fn();
    const checking = withSqliteReadOnlyWorkerScope(() => runPackageCheck(beta, info)).catch(
      (err: unknown) => err,
    );
    const readerSignal = await entered.promise;
    const stopped = vi.fn();
    const stopping = lifecycle.stop().then(stopped);
    try {
      expect(readerSignal?.aborted).toBe(true);
      expect(readerSignal?.reason).toBe(lifecycle.signal.reason);
      await nextEventLoopTurn();
      expect(stopped).not.toHaveBeenCalled();
    } finally {
      interrupted.resolve();
      cleaned.resolve();
      await stopping;
    }
    expect(await checking).toBe(lifecycle.signal.reason);
    expect(info).not.toHaveBeenCalled();
    expect(getUpdateAvailable()).toBeNull();
    expect(readConfigMachineState("update.checkState")).toBeUndefined();
  },
);
