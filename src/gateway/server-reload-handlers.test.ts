import fs from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createInfoWarnErrorLogger } from "../../test/helpers/mock-logger.js";
import { createDeferred, withinTest, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { prepareRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import { addSession, markBackgrounded, markExited } from "../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../agents/bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "../agents/bash-process-registry.test-support.js";
import { createEnteredGate, waitForGate } from "../agents/entered-gate.test-support.js";
import {
  encodePluginModelCatalogRelativePath,
  loadPersistedPluginModelCatalogsReadOnly,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
  type PersistedPluginModelCatalog,
} from "../agents/plugin-model-catalog.js";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { applyConfigEnvVars, prepareConfigRuntimeEnv } from "../config/config-env-vars.js";
import type { ConfigWriteNotification } from "../config/config.js";
import { applyModelDefaults } from "../config/defaults.js";
import { createPluginInstallRecordMap } from "../config/plugin-install-record-map.js";
import {
  createConfigResolutionFacts,
  setConfigResolutionFacts,
} from "../config/resolution-facts.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigAppliedHash,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  createRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationStatus,
} from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobsStorePathFromConfigAsync } from "../cron/store.js";
import {
  consumeGatewayRestartIntent,
  isGatewayRestartExternallyAllowed,
  markGatewayRestartHandled,
  requestGatewayRestartWithSignalAdmission,
  resetGatewayRestartStateForInProcessRestart,
  setGatewayRestartPolicy,
  setPreRestartDeferralCheck,
} from "../infra/restart.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-record-reader.js";
import { PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import {
  captureActivePluginRegistrySnapshot,
  requireActivePluginChannelRegistry,
  resetPluginRuntimeStateForTest,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
  stageActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  captureGatewayRootWorkAdmissionContinuationScope,
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
  isGatewayWorkAdmissionClosed,
  resetGatewayWorkAdmission,
  runWithGatewayIndependentRootWorkAdmission,
  tryBeginGatewayRootWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import { createSimpleChannelSecretContract } from "../secrets/channel-secret-basic-runtime.js";
import { providerResolutionError } from "../secrets/resolve-errors.js";
import { resolveAuthProfileSecretOwnerId } from "../secrets/runtime-auth-profile-owner.js";
import { listActiveDegradedSecretOwners } from "../secrets/runtime-degraded-state.js";
import {
  classifySecretOwnerDegradationState,
  listSecretAssignmentOwners,
  resolveAndApplySecretAssignments,
} from "../secrets/runtime-owner-assignments.js";
import { createResolverContext } from "../secrets/runtime-shared.js";
import {
  activateSecretsRuntimeSnapshot,
  activateSecretsRuntimeSnapshotIfCurrent,
  clearSecretsRuntimeSnapshot,
  getActiveSecretsRuntimeSnapshot,
  getActiveSecretsRuntimeSnapshotRevision,
  type PreparedSecretsRuntimeSnapshot,
} from "../secrets/runtime.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { diffConfigPaths, diffGatewayReloadPaths } from "./config-diff.js";
import {
  buildGatewayReloadPlan,
  listConfigReloadRefinementPrefixes,
  type ChannelKind,
  type GatewayReloadPlan,
} from "./config-reload-plan.js";
import type { GatewayHotReloadApplication } from "./config-reload-status.types.js";
import {
  createConfigReloadTestClock,
  createPluginLifecycleLeaseTestClock,
  createRecoveryRestartMock,
  createReloadWarningObserver,
  prepareConfigReloadTest,
  waitForReloadState,
} from "./config-reload.test-support.js";
import { installWatcherMock } from "./config-reload.watcher.test-support.js";
import { applyHookMappings, commitHookTransformMappingReload } from "./hooks-mapping.js";
import { createChannelManager } from "./server-channels.js";
import { createLazyGatewayCronState } from "./server-cron-lazy.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import {
  createManagedChannelFixtureAccountConfig,
  registerManagedChannelRemovalTests,
} from "./server-reload-channel-removal.test-support.js";
import {
  GatewayConfigReloadSupersededError,
  type GatewayPluginReloadResult,
} from "./server-reload-contracts.js";
import { abortPendingChannelReloads } from "./server-reload-generation.js";
import { registerGatewayAgentDatabaseReloadTests } from "./server-reload-handlers.agent-databases.test-support.js";
import {
  captureConfigWriteListener,
  createTestConfigRevisionProjector,
  createConfigWriteListenerRef,
  createManagedReloadAuthFixture,
  createManagedRestartSequenceConfigs,
  createConfigWriteNotification,
  createRecordedChannelHandlers,
  createCronRestartPlan,
  createDirectConfigWriteFixture,
  createDefaultGatewayReloadState,
  createHotReloadHandlerTestParams,
  createManagedReloadTestParams,
  createGatewayRestartPlan,
  createHotTailPlan,
  createHotReloadPublication,
  createPluginReloadPlan,
  createTestCronState,
  createValidConfigSnapshot,
  enableChannelReloadsForTest,
  makePluginReloadResult,
  publishConfigWrite,
} from "./server-reload-handlers.config.test-support.js";
import {
  createSupervisedExitWatcherFixture,
  fixtureLifetime,
  waitForFast,
} from "./server-reload-handlers.process.test-support.js";
import { registerGatewayTargetedServiceReloadTests } from "./server-reload-handlers.services.test-support.js";
import { registerGatewaySupersededReloadTests } from "./server-reload-handlers.supersession.test-support.js";
import { createGatewayReloadHandlers as createGatewayReloadHandlersImpl } from "./server-reload-hot.js";
import { createManagedReloadSecretHandlers } from "./server-reload-managed-secrets.js";
import { startManagedGatewayConfigReloader as startManagedGatewayConfigReloaderImpl } from "./server-reload-managed.js";
import {
  enforceSharedGatewaySessionGenerationForConfigWrite,
  SharedGatewaySessionGenerationState,
} from "./server-shared-auth-generation.js";
import { createRuntimeSecretsActivator } from "./server-startup-config.js";
import {
  createMockRuntimeSecretsActivator,
  createTestRuntimeSecretsActivator,
  makePreparedSecretsSnapshot,
} from "./server-startup-config.test-support.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import { createTerminalLaunchPolicy } from "./terminal/launch.js";
import { TerminalSessionManager } from "./terminal/session-manager.js";
import {
  baseOpenRequest,
  expectTerminalOpen,
  makeFakePty,
} from "./terminal/session-manager.test-helpers.js";
import { configReloadFailureLine } from "./test-helpers.assertions.js";

type ReloadHandlerParams = Parameters<typeof createGatewayReloadHandlersImpl>[0];
type ManagedReloaderParams = Parameters<typeof startManagedGatewayConfigReloaderImpl>[0];
const makeChannels = () => ({ start: vi.fn(async () => new Map()), stop: vi.fn(async () => {}) });
const makeReloadLogger = () => ({ info: vi.fn(), warn: vi.fn() });
const makeChannelLogger = () => ({ info: vi.fn(), error: vi.fn() });
const makeCron = () => ({ start: vi.fn(async () => {}), stop: vi.fn() });
const makeRebuiltCron = (cron = makeCron(), storePath = "/tmp/rebuilt-cron.json") => ({
  cron,
  storePath,
  cronEnabled: true,
  reconcileExitWatchers: vi.fn(async () => {}),
  reconcileStreamWatchers: vi.fn(async () => {}),
  stopStreamWatchers: vi.fn(async () => {}),
});
function expectCalls(count: number, ...mocks: unknown[]) {
  for (const mock of mocks) {
    expect(mock).toHaveBeenCalledTimes(count);
  }
}
function expectChannelRestart(channels: ReturnType<typeof makeChannels>, channel: ChannelKind) {
  expect(channels.stop).toHaveBeenCalledExactlyOnceWith(channel, undefined, {
    manual: false,
    routeHandoff: true,
  });
  expect(channels.start).toHaveBeenCalledExactlyOnceWith(channel, undefined, {
    reason: "config-reload",
    preserveManualStop: true,
    skipUnavailableAccounts: true,
  });
}

function installWhatsAppReloadPlugin() {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "whatsapp",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "whatsapp" }),
          reload: {
            configPrefixes: ["channels.whatsapp.selfChatMode"],
            noopPrefixes: ["channels.whatsapp"],
          },
        },
      },
    ]),
  );
}

const whatsappConfig = (selfChatMode = false): OpenClawConfig => ({
  gateway: { reload: {} },
  channels: { whatsapp: { enabled: true, selfChatMode } },
});

const configWrite = (
  config: OpenClawConfig,
  hash: string,
  revision = 1,
  overrides: Partial<ConfigWriteNotification> = {},
) =>
  createConfigWriteNotification(
    config,
    hash,
    revision,
    `runtime-${hash}`,
    `source-${hash}`,
    overrides,
  );

async function withChannelReloadsEnabled<T>(run: () => Promise<T>): Promise<T> {
  const restoreChannelReloadEnv = enableChannelReloadsForTest();
  try {
    return await run();
  } finally {
    restoreChannelReloadEnv();
  }
}

type ManagedReloaderTestParams = Pick<
  ManagedReloaderParams,
  "initialConfig" | "readSnapshot" | "subscribeToWrites"
> &
  Partial<ManagedReloaderParams>;

const autoCleanupTempDirs = useAutoCleanupTempDirTracker(afterEach);

const restartTesting = {
  resetRestartSignalState() {
    resetGatewayRestartStateForInProcessRestart();
    markGatewayRestartHandled();
    setGatewayRestartPolicy({ allowExternal: false });
    setPreRestartDeferralCheck(() => 0);
    resetGatewayWorkAdmission();
  },
};

function createGatewayReloadHandlers(
  params: Partial<Omit<ReloadHandlerParams, "requestRecoveryRestart">> & {
    requestRecoveryRestart?: NonNullable<ReloadHandlerParams["requestRecoveryRestart"]> | null;
  },
) {
  const { requestRecoveryRestart, ...handlerParams } = params;
  return createGatewayReloadHandlersImpl(
    createHotReloadHandlerTestParams({
      scheduler: createTestGatewayScheduler("fake-timers"),
      getPluginRegistry: requireActivePluginChannelRegistry,
      deps: {} as never,
      stopPostReadySidecars: vi.fn(),
      reloadPlugins: vi.fn<ReloadHandlerParams["reloadPlugins"]>(
        async ({ prepareConfigEffects }) => {
          prepareConfigEffects({ pluginIds: new Set(), channels: new Set() }).retire();
          return makePluginReloadResult();
        },
      ),
      ...handlerParams,
      cronReconciliation: params.cronReconciliation ?? createTestCronReconciliation(),
      ...(requestRecoveryRestart === null
        ? {}
        : {
            requestRecoveryRestart:
              requestRecoveryRestart ?? requestGatewayRestartWithSignalAdmission,
          }),
    }),
  );
}

function startManagedGatewayConfigReloader(params: ManagedReloaderTestParams) {
  setRuntimeConfigSnapshot(
    params.initialConfig,
    params.initialAuthoredConfig ?? params.initialCompareConfig ?? params.initialConfig,
  );
  return startManagedGatewayConfigReloaderImpl(
    createManagedReloadTestParams({
      scheduler: createTestGatewayScheduler("fake-timers"),
      promoteSnapshot: vi.fn(async () => true) as never,
      reloadPlugins: vi.fn<ReloadHandlerParams["reloadPlugins"]>(
        async ({ prepareConfigEffects }) => {
          prepareConfigEffects({ pluginIds: new Set(), channels: new Set() }).retire();
          return makePluginReloadResult();
        },
      ),
      channelManager: {
        pruneInactiveChannelAccountState: vi.fn(),
        releaseChannelRouteHandoffs: vi.fn(),
      } as never,
      activateRuntimeSecrets: params.activateRuntimeSecrets ?? createMockRuntimeSecretsActivator(),
      ...params,
      configRevisionProjector:
        params.configRevisionProjector ?? createTestConfigRevisionProjector(),
      initialSnapshotRawHash: params.initialSnapshotRawHash ?? null,
      initialAuthoredConfig: params.initialAuthoredConfig ?? {},
      initialSnapshotValid: params.initialSnapshotValid ?? true,
      initialSnapshotIssues: params.initialSnapshotIssues ?? [],
      cronReconciliation: params.cronReconciliation ?? createTestCronReconciliation(),
      prepareTerminalConfig: params.prepareTerminalConfig ?? vi.fn(),
      requestRecoveryRestart:
        params.requestRecoveryRestart ?? requestGatewayRestartWithSignalAdmission,
    }),
  );
}

type GmailWatcherRestartParams = {
  cfg: OpenClawConfig;
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  onSkipped?: () => void;
  signal?: AbortSignal;
};

type StartGmailWatcherWithLogs = (params: GmailWatcherRestartParams) => Promise<void>;
type StopGmailWatcher = () => Promise<void>;

const hoisted = vi.hoisted(() => ({
  startGmailWatcherWithLogs: vi.fn<StartGmailWatcherWithLogs>(async () => {}),
  stopGmailWatcher: vi.fn<StopGmailWatcher>(async () => {}),
  activeAgentRunCount: { value: 0 },
  activeEmbeddedRunCount: { value: 0 },
  activeEmbeddedRunSessionIds: [] as string[],
  activeEmbeddedRunSessionKeys: [] as string[],
  runtimeConfig: { value: { session: { store: "/tmp/active-sessions.json" } } as OpenClawConfig },
  assertOpenClawDatabasesReady: vi.fn(() => {}),
  applyLoggingConfig: vi.fn(),
  resetSkillSnapshotConfigFingerprintCache: vi.fn(),
  reloadEvents: [] as string[],
  loadModelCatalog: vi.fn(async (_params: { config: OpenClawConfig }) => []),
  resetModelCatalogCache: vi.fn(() => {}),
  advancePreparedModelRuntimeConfig: vi.fn((_cfg: OpenClawConfig) => {}),
  markPreparedModelRuntimeSnapshotsStale: vi.fn(
    (
      _reason?: string,
      _options?: {
        waitForReplacement?: boolean;
        preserveReplacementWait?: boolean;
        agentIds?: ReadonlySet<string>;
      },
    ) => Symbol("prepared-model-runtime-replacement"),
  ),
  rejectPendingPreparedModelRuntimeReplacement: vi.fn(
    (_gateId: symbol | undefined, _error: unknown) => {},
  ),
  refreshPreparedModelRuntimeSnapshots: vi.fn(
    async (_cfg: OpenClawConfig, _options?: { catalogMode?: "live" | "static" }) => {},
  ),
  refreshContextWindowCache: vi.fn(async (_cfg: OpenClawConfig) => {}),
  buildGatewayCronService: vi.fn((_params?: { env?: NodeJS.ProcessEnv }) => ({
    cron: { start: vi.fn(async () => {}), stop: vi.fn() },
    storePath: "/tmp/rebuilt-cron.json",
    cronEnabled: true,
    reconcileExitWatchers: vi.fn(async () => {}),
    reconcileStreamWatchers: vi.fn(async () => {}),
    stopStreamWatchers: vi.fn(async () => {}),
  })),
}));

// mock-isolation: Keep the external Gmail watcher inactive while testing reload lifecycle.
vi.mock("../hooks/gmail-watcher.js", () => ({ stopGmailWatcher: hoisted.stopGmailWatcher }));

vi.mock("../hooks/gmail-watcher-lifecycle.js", () => ({
  startGmailWatcherWithLogs: hoisted.startGmailWatcherWithLogs,
}));

vi.mock(import("../infra/agent-run-registry.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveAgentRunContextCount: () => hoisted.activeAgentRunCount.value,
}));

vi.mock("../sessions/session-controller.queries.js", async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveSessionRunCount: () => hoisted.activeEmbeddedRunCount.value,
  listActiveSessionRunIds: () => hoisted.activeEmbeddedRunSessionIds,
  listActiveSessionRunKeys: () => hoisted.activeEmbeddedRunSessionKeys,
}));

vi.mock("../state/openclaw-database-preflight.js", () => ({
  assertOpenClawDatabasesReady: hoisted.assertOpenClawDatabasesReady,
}));

vi.mock("../logging/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logging/logger.js")>()),
  applyLoggingConfig: hoisted.applyLoggingConfig,
}));

vi.mock("../skills/runtime/snapshot-config-fingerprint.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../skills/runtime/snapshot-config-fingerprint.js")>()),
  resetSkillSnapshotConfigFingerprintCache: hoisted.resetSkillSnapshotConfigFingerprintCache,
}));

vi.mock("../agents/model-catalog.js", () => ({
  loadModelCatalog: (params: { config: OpenClawConfig }) => {
    hoisted.reloadEvents.push("load-model-catalog");
    return hoisted.loadModelCatalog(params);
  },
  resetModelCatalogCache: () => {
    hoisted.reloadEvents.push("reset-model-catalog");
    hoisted.resetModelCatalogCache();
  },
}));

vi.mock("../agents/prepared-model-runtime.js", () => ({
  advancePreparedModelRuntimeConfig: hoisted.advancePreparedModelRuntimeConfig,
  beginPreparedModelRuntimePluginDrain: () => ({ pendingPublication: false, release: () => {} }),
  markPreparedModelRuntimeSnapshotsStale: (
    reason?: string,
    options?: { waitForReplacement?: boolean; preserveReplacementWait?: boolean },
  ) => {
    hoisted.reloadEvents.push("stale-prepared-model-runtime");
    return hoisted.markPreparedModelRuntimeSnapshotsStale(reason, options);
  },
  rejectPendingPreparedModelRuntimeReplacement:
    hoisted.rejectPendingPreparedModelRuntimeReplacement,
  refreshPreparedModelRuntimeSnapshots: (
    cfg: OpenClawConfig,
    options?: { catalogMode?: "live" | "static" },
  ) => {
    hoisted.reloadEvents.push("refresh-prepared-model-runtime");
    return hoisted.refreshPreparedModelRuntimeSnapshots(cfg, options);
  },
}));

vi.mock("../agents/context.js", () => ({
  resetContextWindowCache: vi.fn(),
  refreshContextWindowCache: async (cfg: OpenClawConfig) => {
    hoisted.reloadEvents.push("refresh-context-window");
    await hoisted.refreshContextWindowCache(cfg);
  },
}));

vi.mock("../agents/agent-bundle-mcp-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-bundle-mcp-tools.js")>()),
  reloadSessionMcpRuntimes: vi.fn(async () => {}),
}));

vi.mock("../plugins/installed-plugin-index-record-reader.js", () => ({
  clearLoadInstalledPluginIndexInstallRecordsCache: vi.fn(),
  loadInstalledPluginIndexInstallRecords: vi.fn(async () => ({})),
  loadInstalledPluginIndexInstallRecordsSync: vi.fn(() => ({})),
}));

vi.mock("./server-cron.js", async () => {
  const actual = await vi.importActual<typeof import("./server-cron.js")>("./server-cron.js");
  return {
    ...actual,
    buildGatewayCronService: hoisted.buildGatewayCronService,
  };
});

async function withReloadChannelManager(
  plugins: ChannelPlugin[],
  run: (fixture: {
    manager: ReturnType<typeof createChannelManager>;
    registry: { current: ReturnType<typeof createTestRegistry> };
    start: ReturnType<typeof vi.fn<ReloadHandlerParams["startChannel"]>>;
    stop: ReturnType<typeof vi.fn<ReloadHandlerParams["stopChannel"]>>;
  }) => Promise<void>,
  getRuntimeConfig: () => OpenClawConfig = () => ({}),
) {
  let closing = false;
  const monitors: Array<{ signal: AbortSignal; finished: Promise<void> }> = [];
  const registry = {
    current: createTestRegistry(
      plugins.map((plugin) => ({
        pluginId: plugin.id,
        source: "test",
        plugin: {
          ...plugin,
          gateway: {
            ...plugin.gateway,
            startAccount: async (context) => {
              const stopped = createDeferred();
              const finished = createDeferred();
              const onAbort = () => stopped.resolve();
              monitors.push({ signal: context.abortSignal, finished: finished.promise });
              context.abortSignal.addEventListener("abort", onAbort, { once: true });
              if (context.abortSignal.aborted) {
                onAbort();
              }
              try {
                await plugin.gateway?.startAccount?.(context);
                await stopped.promise;
              } finally {
                context.abortSignal.removeEventListener("abort", onAbort);
                finished.resolve();
              }
            },
            stopAccount: async (context) => {
              if (!closing) {
                await plugin.gateway?.stopAccount?.(context);
              }
            },
          },
        } satisfies ChannelPlugin,
      })),
    ),
  };
  setActivePluginRegistry(registry.current);
  const manager = createChannelManager({
    scheduler: createTestGatewayScheduler(),
    getRuntimeConfig,
    getPluginRegistry: () => registry.current,
    channelLogs: {},
    channelRuntimeEnvs: {},
    isClosing: () => closing,
  });
  try {
    await run({
      manager,
      registry,
      start: vi.fn(manager.startChannel),
      stop: vi.fn(manager.stopChannel),
    });
  } finally {
    closing = true;
    const stops = await Promise.allSettled(plugins.map(({ id }) => manager.stopChannel(id)));
    await Promise.all(monitors.map(({ finished }) => finished));
    expect(monitors.every(({ signal }) => signal.aborted)).toBe(true);
    for (const outcome of stops) {
      expect(outcome.status).toBe("fulfilled");
    }
  }
}

function createTestCronReconciliation() {
  const complete = vi.fn<() => Promise<void>>(async () => {});
  return {
    arm: vi.fn<() => { complete: () => Promise<void> }>(() => ({ complete })),
    invalidate: vi.fn(),
  };
}

function createReloadHandlersForTest({
  logReload = makeReloadLogger(),
  channels,
  reloadPlugins,
  stopPostReadySidecars = vi.fn(),
  recovery = true,
  getChannelAutostartSuppression,
}: {
  logReload?: ReturnType<typeof makeReloadLogger>;
  channels?: {
    start: ReloadHandlerParams["startChannel"];
    stop: ReloadHandlerParams["stopChannel"];
    pruneInactiveChannelAccountState?: ReloadHandlerParams["pruneInactiveChannelAccountState"];
  };
  reloadPlugins?: Parameters<typeof createGatewayReloadHandlers>[0]["reloadPlugins"];
  stopPostReadySidecars?: ReloadHandlerParams["stopPostReadySidecars"];
  recovery?: boolean | NonNullable<ReloadHandlerParams["requestRecoveryRestart"]>;
  getChannelAutostartSuppression?: ReloadHandlerParams["getChannelAutostartSuppression"];
} = {}) {
  const cron = makeCron();
  let state: Parameters<ReloadHandlerParams["setState"]>[0] = createDefaultGatewayReloadState({
    cronState: createTestCronState({ cron: cron as never }),
  });
  const setState = vi.fn((nextState: typeof state) => {
    state = nextState;
  });
  const cronReconciliation = createTestCronReconciliation();
  const logCron = { error: vi.fn() };
  const logChannels = makeChannelLogger();
  const handlers = createGatewayReloadHandlers({
    getState: () => state,
    setState,
    startChannel: channels?.start ?? vi.fn(async () => new Map()),
    stopChannel: channels?.stop ?? vi.fn(async () => {}),
    ...(channels?.pruneInactiveChannelAccountState
      ? { pruneInactiveChannelAccountState: channels.pruneInactiveChannelAccountState }
      : {}),
    ...(reloadPlugins ? { reloadPlugins } : {}),
    getChannelAutostartSuppression,
    stopPostReadySidecars,
    logChannels,
    logCron,
    logReload,
    cronReconciliation,
    requestRecoveryRestart:
      typeof recovery === "function"
        ? recovery
        : recovery
          ? requestGatewayRestartWithSignalAdmission
          : null,
    ...(typeof recovery === "boolean" ? { restartRecoveryAvailable: recovery } : {}),
  });
  return {
    ...handlers,
    cron,
    cronReconciliation,
    logChannels,
    logCron,
    setState,
  };
}

async function createManagedRestartSequenceHarness(
  options: {
    invalidateGenerationOnReconcile?: boolean;
    scheduler?: ManagedReloaderTestParams["scheduler"];
    resolveSharedGatewaySessionGenerationForConfig?: (config: OpenClawConfig) => string | undefined;
  } = {},
) {
  const watcher = installWatcherMock();
  onTestFinished(() => watcher.restore());
  const {
    initialConfig,
    deferredConfig,
    invalidConfig,
    invalidHotConfig,
    invalidNoopConfig,
    replacementConfig,
  } = createManagedRestartSequenceConfigs();
  setRuntimeConfigSnapshot(initialConfig, initialConfig);
  activateSecretsRuntimeSnapshot(makePreparedSecretsSnapshot(initialConfig));
  const terminalPolicy = createTerminalLaunchPolicy(initialConfig);
  const acceptTerminalConfig = vi.fn(terminalPolicy.acceptConfig);
  const writeListenerRef = createConfigWriteListenerRef();
  let snapshotConfig = initialConfig;
  let snapshotHash = "initial";
  const unavailableSecretIds = new Set(["MISSING_RESTART_TOKEN", "MISSING_HOT_TOKEN"]);
  let recordPromotion: ((hash: string) => void) | undefined;
  let recordReloadError: ((message: string) => void) | undefined;
  const reloadWarning = createReloadWarningObserver();
  const { requestRecoveryRestart, restartEmitted } = createRecoveryRestartMock();
  const nextPromotion = () =>
    new Promise<string>((resolve) => {
      recordPromotion = resolve;
    });
  const nextReloadError = () =>
    new Promise<string>((resolve) => {
      recordReloadError = resolve;
    });
  const promoteSnapshot = vi.fn(async (snapshot: { hash?: string }) => {
    recordPromotion?.(snapshot.hash ?? "");
    recordPromotion = undefined;
    return true;
  });
  const logReload = {
    info: vi.fn(),
    warn: vi.fn(reloadWarning.observe),
    error: vi.fn((message: string) => {
      recordReloadError?.(message);
      recordReloadError = undefined;
    }),
  };
  const activateRuntimeSecrets = createMockRuntimeSecretsActivator(async (config) => {
    const secretInputs = [
      config.gateway?.auth?.token,
      config.models?.providers?.test?.apiKey,
      (config.plugins?.entries?.brave?.config as { webSearch?: { apiKey?: unknown } } | undefined)
        ?.webSearch?.apiKey,
    ];
    for (const secretInput of secretInputs) {
      if (
        typeof secretInput === "object" &&
        secretInput !== null &&
        "id" in secretInput &&
        typeof secretInput.id === "string" &&
        unavailableSecretIds.has(secretInput.id)
      ) {
        throw new Error(`required SecretRef ${secretInput.id} is unavailable`);
      }
    }
    return makePreparedSecretsSnapshot(config);
  });
  const sharedGatewaySessionGenerationState = new SharedGatewaySessionGenerationState({
    current: options.resolveSharedGatewaySessionGenerationForConfig?.(initialConfig),
    required: null,
  });
  let generationInvalidated = false;
  const reloader = startManagedGatewayConfigReloader({
    ...(options.scheduler ? { scheduler: options.scheduler } : {}),
    initialConfig,
    readSnapshot: vi.fn(async () =>
      createValidConfigSnapshot(snapshotConfig, snapshotHash),
    ) as never,
    promoteSnapshot: promoteSnapshot as never,
    subscribeToWrites: captureConfigWriteListener(writeListenerRef),
    logReload,
    activateRuntimeSecrets,
    prepareTerminalConfig: (plan, nextConfig) => {
      terminalPolicy.prepareConfig(nextConfig, { restartPending: plan.restartGateway });
    },
    reconcileRuntimePolicy: vi.fn(() => {
      if (options.invalidateGenerationOnReconcile && !generationInvalidated) {
        generationInvalidated = true;
        enforceSharedGatewaySessionGenerationForConfigWrite({
          state: sharedGatewaySessionGenerationState,
          nextConfig: {},
          resolveRuntimeSnapshotGeneration: () => "concurrent-generation",
          clients: [],
        });
      }
    }),
    commitRuntimePolicy: terminalPolicy.commitConfig,
    acceptTerminalConfig,
    sharedGatewaySessionGenerationState,
    ...(options.resolveSharedGatewaySessionGenerationForConfig
      ? {
          resolveSharedGatewaySessionGenerationForConfig:
            options.resolveSharedGatewaySessionGenerationForConfig,
        }
      : {}),
    requestRecoveryRestart,
  });
  await reloader.ready;
  const writeConfig = (
    config: OpenClawConfig,
    hash: string,
    revision: number,
    runtimeConfig: OpenClawConfig = config,
    afterWrite?: ConfigWriteNotification["afterWrite"],
  ) => {
    const listener = writeListenerRef.current;
    assert(listener, "Expected config write listener to be registered");
    snapshotConfig = config;
    snapshotHash = hash;
    listener(
      createConfigWriteNotification(config, hash, revision, `runtime-${hash}`, `source-${hash}`, {
        runtimeConfig,
        ...(afterWrite ? { afterWrite } : {}),
      }),
    );
  };
  const editConfigFile = (config: OpenClawConfig, hash: string) => {
    snapshotConfig = config;
    snapshotHash = hash;
    watcher.emit("change", "/tmp/openclaw.json");
  };

  return {
    acceptTerminalConfig,
    activateRuntimeSecrets,
    assertRestartReady: hoisted.assertOpenClawDatabasesReady,
    deferredConfig,
    editConfigFile,
    initialConfig,
    invalidConfig,
    invalidHotConfig,
    invalidNoopConfig,
    logReload,
    nextPromotion,
    nextReloadError,
    nextReloadWarning: reloadWarning.next,
    restartEmitted,
    promoteSnapshot,
    reloader,
    replacementConfig,
    requestRecoveryRestart,
    sharedGatewaySessionGenerationState,
    terminalPolicy,
    watcher,
    setSecretAvailable: (id: string) => unavailableSecretIds.delete(id),
    setSecretUnavailable: (id: string) => unavailableSecretIds.add(id),
    writeConfig,
  };
}

async function withGatewayRestartSignal(
  run: (signalSpy: ReturnType<typeof vi.fn>) => Promise<void>,
) {
  const signalSpy = vi.fn();
  process.once("SIGUSR2", signalSpy);
  try {
    await run(signalSpy);
  } finally {
    process.removeListener("SIGUSR2", signalSpy);
    restartTesting.resetRestartSignalState();
  }
}

const testGatewayRestartListener = () => {};
let pluginRegistrySnapshot: ReturnType<typeof captureActivePluginRegistrySnapshot>;

beforeEach((context) => {
  prepareConfigReloadTest(context, { mockWatcher: true });
  setRuntimeConfigSnapshot(hoisted.runtimeConfig.value);
  pluginRegistrySnapshot = captureActivePluginRegistrySnapshot();
  stageActivePluginRegistry(createTestRegistry([]), null, "default");
  process.on("SIGUSR2", testGatewayRestartListener);
  restartTesting.resetRestartSignalState();
  resetProcessRegistryForTests();
  delete process.env.OPENCLAW_SKIP_CHANNELS;
  delete process.env.OPENCLAW_SKIP_PROVIDERS;
  hoisted.resetSkillSnapshotConfigFingerprintCache.mockClear();
  hoisted.applyLoggingConfig.mockClear();
});

afterEach(async () => {
  await fixtureLifetime.cleanup();
  restoreActivePluginRegistrySnapshot(pluginRegistrySnapshot);
  process.removeListener("SIGUSR2", testGatewayRestartListener);
  setGatewayRestartPolicy({ allowExternal: false });
  resetGatewayWorkAdmission();
  vi.useRealTimers();
  resetProcessRegistryForTests();
  hoisted.startGmailWatcherWithLogs.mockClear();
  hoisted.stopGmailWatcher.mockClear();
  hoisted.activeAgentRunCount.value = 0;
  hoisted.activeEmbeddedRunCount.value = 0;
  hoisted.activeEmbeddedRunSessionIds.length = hoisted.activeEmbeddedRunSessionKeys.length = 0;
  hoisted.runtimeConfig.value = { session: { store: "/tmp/active-sessions.json" } };
  hoisted.assertOpenClawDatabasesReady.mockClear();
  hoisted.reloadEvents.length = 0;
  hoisted.advancePreparedModelRuntimeConfig.mockClear();
  hoisted.markPreparedModelRuntimeSnapshotsStale.mockClear();
  hoisted.rejectPendingPreparedModelRuntimeReplacement.mockClear();
  hoisted.refreshPreparedModelRuntimeSnapshots.mockClear();
  hoisted.refreshContextWindowCache.mockClear();
  hoisted.buildGatewayCronService.mockClear();
  clearSecretsRuntimeSnapshot();
  clearRuntimeConfigSnapshot();
});

async function runManagedOwnershipScenario(params: {
  getPluginMetadataSnapshot?: ManagedReloaderParams["getPluginMetadataSnapshot"];
  secretProviderChanged?: boolean;
  sharedAuthRotation?: boolean;
  resolvedProviderRotation?: "channel";
}) {
  const { auth, providerConfig, providerSource } = createManagedReloadAuthFixture(params);
  const initialConfig = {
    ...providerSource,
    gateway: {
      reload: { mode: "hot" as const },
      ...(auth ? { auth } : {}),
    },
    ...(params.secretProviderChanged
      ? { secrets: { providers: { default: { source: "file" as const, path: "/old" } } } }
      : {}),
    hooks: { enabled: true, token: "test-token", path: "/old" },
  } satisfies OpenClawConfig;
  const configA = {
    ...providerSource,
    gateway: {
      reload: { mode: "hot" as const },
      ...(auth ? { auth } : {}),
    },
    hooks: { enabled: true, token: "test-token", path: "/old" },
    ...(params.secretProviderChanged
      ? { secrets: { providers: { default: { source: "file" as const, path: "/new" } } } }
      : {}),
    ...(params.resolvedProviderRotation
      ? { channels: { slack: { streaming: { mode: "partial" as const } } } }
      : {}),
  } satisfies OpenClawConfig;
  const writeListenerRef = createConfigWriteListenerRef();
  const { promise: accepted, resolve: resolveAccepted } = createDeferred();
  const acceptTerminalConfig = vi.fn(() => resolveAccepted?.());
  const commitRuntimePolicy = vi.fn();
  const prepareTerminalConfig = vi.fn();
  const reconcileRuntimePolicy = vi.fn();
  const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
  const resolvedConfigs: OpenClawConfig[] = [];
  const activateRuntimeSecrets = createMockRuntimeSecretsActivator(async (config) => {
    const resolved: OpenClawConfig = {
      ...config,
      ...(params.resolvedProviderRotation ? providerConfig("synthetic-new-provider-key") : {}),
      ...(params.sharedAuthRotation
        ? { gateway: { ...config.gateway, auth: { mode: "token", token: "new-shared-token" } } }
        : {}),
    };
    resolvedConfigs.push(resolved);
    return makePreparedSecretsSnapshot(config, { config: resolved });
  });
  const initialRuntimeConfig: OpenClawConfig = {
    ...initialConfig,
    ...(params.resolvedProviderRotation ? providerConfig("synthetic-old-provider-key") : {}),
    ...(params.sharedAuthRotation
      ? {
          gateway: { ...initialConfig.gateway, auth: { mode: "token", token: "old-shared-token" } },
        }
      : {}),
  };
  if (params.resolvedProviderRotation) {
    hoisted.runtimeConfig.value = initialRuntimeConfig;
  }
  const generation = (token: string | undefined) =>
    resolveSharedGatewaySessionGeneration({ mode: "token", token, allowTailscale: false });
  const sharedState = new SharedGatewaySessionGenerationState({
    current: generation(params.sharedAuthRotation ? "old-shared-token" : undefined),
    required: null,
  });
  const staleClose = vi.fn();
  const currentClose = vi.fn();
  const nonSharedClose = vi.fn();
  const startChannel = vi.fn(async () => new Map());
  const stopChannel = vi.fn(async () => {});
  const setState = vi.fn();
  const reloadPlugins = vi.fn(async () => makePluginReloadResult());
  activateSecretsRuntimeSnapshot(
    makePreparedSecretsSnapshot(initialConfig, { config: initialRuntimeConfig }),
  );
  const reloader = startManagedGatewayConfigReloader({
    initialConfig: initialRuntimeConfig,
    initialCompareConfig: initialConfig,
    startChannel,
    stopChannel,
    setState,
    reloadPlugins,
    sharedGatewaySessionGenerationState: sharedState,
    resolveSharedGatewaySessionGenerationForConfig: (config) =>
      generation(
        typeof config.gateway?.auth?.token === "string" ? config.gateway.auth.token : undefined,
      ),
    clients: params.sharedAuthRotation
      ? [
          {
            usesSharedGatewayAuth: true,
            sharedGatewaySessionGeneration: generation("old-shared-token"),
            socket: { close: staleClose },
          },
          {
            usesSharedGatewayAuth: true,
            sharedGatewaySessionGeneration: generation("new-shared-token"),
            socket: { close: currentClose },
          },
          {
            usesSharedGatewayAuth: false,
            sharedGatewaySessionGeneration: generation("old-shared-token"),
            socket: { close: nonSharedClose },
          },
        ]
      : [],
    getPluginMetadataSnapshot: params.getPluginMetadataSnapshot,
    readSnapshot: vi.fn(async () => createValidConfigSnapshot(configA, "hash-a")),
    subscribeToWrites: captureConfigWriteListener(writeListenerRef, false),
    activateRuntimeSecrets,
    prepareTerminalConfig,
    reconcileRuntimePolicy,
    commitRuntimePolicy,
    acceptTerminalConfig,
    requestRecoveryRestart,
  });
  await reloader.ready;
  writeListenerRef.current?.(
    createConfigWriteNotification(configA, "hash-a", 1, "runtime-a", "source-a"),
  );
  try {
    await accepted;
    return {
      commitRuntimePolicy,
      configA,
      prepareTerminalConfig,
      resolvedConfigs,
      reconcileRuntimePolicy,
      requestRecoveryRestart,
      sharedState,
      expectedGeneration: generation("new-shared-token"),
      staleClose,
      currentClose,
      nonSharedClose,
      startChannel,
      stopChannel,
      reloadPlugins,
    };
  } finally {
    await reloader.stop();
  }
}

async function withManagedChannelSecretFixture(
  options: {
    shape?: "named" | "default" | "shared" | "authored";
    accountScopedRestart?: boolean;
  },
  run: (fixture: {
    initialSource: OpenClawConfig;
    nextSource: (providerPath: string, hot?: boolean) => OpenClawConfig;
    oldPath: string;
    newPath: string;
    missingPath: string;
    starts: Array<{ accountId: string; token: unknown }>;
    stops: string[];
    channelReloadDeferred: Promise<void>;
    manager: ReturnType<typeof createChannelManager>;
    write: (config: OpenClawConfig) => Promise<RuntimeConfigWriteApplicationStatus>;
    reloadPlugin: () => Promise<void>;
    failStop: () => void;
    failStart: () => void;
    recoverDuringPreparation: () => void;
    prepareCount: () => number;
    commitRuntimePolicy: ReturnType<typeof vi.fn>;
    requestRecoveryRestart: ReturnType<typeof vi.fn>;
    restartEmitted: Promise<void>;
  }) => Promise<void>,
) {
  const fixtureDir = fs.realpathSync(autoCleanupTempDirs.make("openclaw-channel-secret-reload-"));
  const oldPath = path.join(fixtureDir, "old.json");
  const newPath = path.join(fixtureDir, "next.json");
  const missingPath = path.join(fixtureDir, "missing.json");
  const writeToken = (file: string, token: string) =>
    fs.writeFileSync(file, JSON.stringify({ token }), { mode: 0o600 });
  writeToken(oldPath, "old-channel-token");
  writeToken(newPath, "new-channel-token");
  const ref = { source: "file" as const, provider: "channel", id: "/token" };
  const shape = options.shape ?? "named";
  const initialSource: OpenClawConfig = {
    gateway: { reload: { mode: "hot" } },
    secrets: { providers: { channel: { source: "file", path: oldPath, mode: "json" } } },
    channels: {
      mattermost:
        shape === "shared"
          ? { botToken: ref, accounts: { root: {}, ada: {}, other: { botToken: "independent" } } }
          : shape === "default"
            ? { accounts: { default: { botToken: ref }, ada: { botToken: "independent" } } }
            : {
                accounts: {
                  [shape === "authored" ? "Root" : "root"]: { botToken: "independent" },
                  [shape === "authored" ? "Ada" : "ada"]: { botToken: ref },
                },
              },
    },
  };
  const starts: Array<{ accountId: string; token: unknown }> = [];
  const stops: string[] = [];
  let rejectStop = false;
  let rejectStart = false;
  const plugin: ChannelPlugin<{ accountId: string; botToken: unknown; enabled: boolean }> = {
    ...createChannelTestPluginBase({ id: "mattermost" }),
    reload: {
      configPrefixes: ["channels.mattermost"],
      accountScopedRestart: options.accountScopedRestart ?? true,
    },
    config: {
      ...createManagedChannelFixtureAccountConfig(),
      isConfigured: (account) => {
        if (rejectStart && account.accountId === "ada") {
          throw new Error("replacement start failed");
        }
        return typeof account.botToken === "string";
      },
    },
    gateway: {
      stopAccount: async () => {
        if (rejectStop) {
          throw new Error("account teardown failed");
        }
      },
      startAccount: async ({ accountId, account, abortSignal }) => {
        starts.push({ accountId, token: account.botToken });
        await new Promise<void>((resolve) => {
          if (abortSignal.aborted) {
            resolve();
          } else {
            abortSignal.addEventListener("abort", () => resolve(), { once: true });
          }
        });
        stops.push(accountId);
      },
    },
  };
  setActivePluginRegistry(createTestRegistry([{ pluginId: "mattermost", plugin, source: "test" }]));
  const contract = createSimpleChannelSecretContract({
    channelKey: "mattermost",
    label: "Fixture",
    accountFields: ["botToken"],
    channelFields: ["botToken"],
    mode: "account-inheritance",
  });
  const prepare = async (sourceConfig: OpenClawConfig) => {
    const config = structuredClone(sourceConfig);
    const context = createResolverContext({ sourceConfig, env: {} });
    contract.collectRuntimeConfigAssignments({ config, context });
    const resolution = await resolveAndApplySecretAssignments({
      assignments: context.assignments,
      context,
      options: { config: sourceConfig, env: {}, cache: context.cache },
      allowOwnerIsolation: true,
    });
    return makePreparedSecretsSnapshot(sourceConfig, {
      config,
      warnings: context.warnings,
      degradedOwners: resolution.degradedOwners,
      secretOwners: listSecretAssignmentOwners(context.assignments, resolution.resolvedValues),
    });
  };
  const initialSnapshot = await prepare(initialSource);
  activateSecretsRuntimeSnapshot(initialSnapshot);
  const manager = createChannelManager({
    scheduler: createTestGatewayScheduler(),
    getRuntimeConfig: () => getActiveSecretsRuntimeSnapshot()?.config ?? initialSnapshot.config,
    getPluginRegistry: requireActivePluginChannelRegistry,
    channelLogs: {},
    channelRuntimeEnvs: {},
  });
  await manager.startChannel("mattermost");
  starts.length = 0;
  let recoverNextPreparation = false;
  let preparationCount = 0;
  const activateRuntimeSecrets = createMockRuntimeSecretsActivator(async (config) => {
    preparationCount += 1;
    const snapshot = await prepare(config);
    if (recoverNextPreparation) {
      recoverNextPreparation = false;
      writeToken(missingPath, "old-channel-token");
      activateSecretsRuntimeSnapshot(await prepare(initialSource));
    }
    return snapshot;
  });
  const writeListenerRef = createConfigWriteListenerRef();
  const commitRuntimePolicy = vi.fn();
  const channelReloadDeferred = createDeferred();
  const logReload = createInfoWarnErrorLogger();
  logReload.warn.mockImplementation((message: string) => {
    if (message.includes("deferring until")) {
      channelReloadDeferred.resolve();
    }
  });
  const { requestRecoveryRestart, restartEmitted } = createRecoveryRestartMock();
  let currentSource = initialSource;
  let revision = 0;
  const watcher = installWatcherMock();
  const reloader = startManagedGatewayConfigReloader({
    initialConfig: initialSnapshot.config,
    initialCompareConfig: initialSource,
    logReload,
    readSnapshot: vi.fn(async () =>
      createValidConfigSnapshot(currentSource, `hash-${revision}`),
    ) as never,
    subscribeToWrites: captureConfigWriteListener(writeListenerRef),
    channelManager: manager,
    startChannel: manager.startChannel,
    stopChannel: manager.stopChannel,
    reloadPlugins: async ({ commitRuntime, prepareConfigEffects }) => {
      prepareConfigEffects({ pluginIds: new Set(["notes"]), channels: new Set() }).retire();
      await commitRuntime();
      return makePluginReloadResult({ activeChannels: new Set(["mattermost"]) });
    },
    activateRuntimeSecrets,
    commitRuntimePolicy,
    requestRecoveryRestart,
  });
  await reloader.ready;
  try {
    await run({
      initialSource,
      nextSource: (providerPath, hot = false) =>
        structuredClone({
          ...initialSource,
          secrets: {
            providers: {
              channel: { source: "file" as const, path: providerPath, mode: "json" as const },
            },
          },
          ...(hot ? { tools: { elevated: { enabled: false } } } : {}),
        }),
      oldPath,
      newPath,
      missingPath,
      starts,
      stops,
      channelReloadDeferred: channelReloadDeferred.promise,
      manager,
      reloadPlugin: async () => {
        currentSource = { ...initialSource, plugins: { entries: { notes: { enabled: true } } } };
        await reloader.applyPluginLifecycleChange({
          config: currentSource,
          pluginIds: ["notes"],
          reason: "enable",
        });
      },
      write: async (config) => {
        currentSource = config;
        revision += 1;
        const notification = createConfigWriteNotification(
          config,
          `hash-${revision}`,
          revision,
          `runtime-${revision}`,
          `source-${revision}`,
        );
        if (!writeListenerRef.current) {
          throw new Error("Expected managed config writer");
        }
        return await publishConfigWrite(writeListenerRef.current, notification);
      },
      failStop: () => {
        rejectStop = true;
      },
      failStart: () => {
        rejectStart = true;
      },
      recoverDuringPreparation: () => {
        recoverNextPreparation = true;
      },
      prepareCount: () => preparationCount,
      commitRuntimePolicy,
      requestRecoveryRestart,
      restartEmitted,
    });
  } finally {
    await reloader.stop();
    watcher.restore();
    rejectStop = false;
    await manager.stopChannel("mattermost");
  }
}

describe("managed channel credential publication", () => {
  it("retains recovery for resolved channel startup failure during a plugin-only write", async () => {
    await withManagedChannelSecretFixture({}, async (fixture) => {
      fs.writeFileSync(fixture.oldPath, JSON.stringify({ token: "rotated-in-place" }));
      fixture.failStart();
      await expect(fixture.reloadPlugin()).rejects.toMatchObject({ details: { committed: true } });
      expect(fixture.commitRuntimePolicy).toHaveBeenCalledOnce();
      expect(fixture.stops).toEqual(["ada"]);
      await fixture.restartEmitted;
      expect(fixture.requestRecoveryRestart).toHaveBeenCalledOnce();
    });
  });

  it.each([
    { mode: "noop", cold: false },
    { mode: "hot", cold: true },
  ] as const)(
    "$mode provider rotation reconciles only Ada (cold=$cold)",
    async ({ mode, cold }) => {
      await withManagedChannelSecretFixture({}, async (fixture) => {
        const next = fixture.nextSource(
          cold ? fixture.missingPath : fixture.newPath,
          mode === "hot",
        );
        expect(await fixture.write(next)).toBe("applied");
        expect(fixture.stops).toEqual(["ada"]);
        expect(fixture.starts).toEqual(
          cold ? [] : [{ accountId: "ada", token: "new-channel-token" }],
        );
        const accounts = fixture.manager.getRuntimeSnapshot().channelAccounts.mattermost;
        expect(accounts?.root?.running).toBe(true);
        expect(accounts?.ada?.running).toBe(!cold);
        expect(getActiveSecretsRuntimeSnapshot()?.sourceConfig).toEqual(next);
        expect(fixture.requestRecoveryRestart).not.toHaveBeenCalled();
        expect(fixture.commitRuntimePolicy).toHaveBeenCalledOnce();
        if (cold) {
          expect(listActiveDegradedSecretOwners()).toContainEqual(
            expect.objectContaining({ ownerId: "mattermost:ada", degradationState: "cold" }),
          );
          await expect(
            fixture.manager.startChannel("mattermost", "ada", {
              preserveManualStop: true,
              skipUnavailableAccounts: true,
            }),
          ).resolves.toEqual(
            new Map([["ada", { status: "skipped", reason: "secret-unavailable" }]]),
          );
          await expect(
            fixture.manager.startChannel("mattermost", "ada", { manual: true }),
          ).rejects.toMatchObject({
            code: "SECRET_SURFACE_UNAVAILABLE",
            ownerId: "mattermost:ada",
          });
        }
      });
    },
  );

  it("keeps unchanged LKG during an unrelated hot edit", async () => {
    await withManagedChannelSecretFixture({}, async (fixture) => {
      fs.unlinkSync(fixture.oldPath);
      const next = {
        ...fixture.nextSource(fixture.oldPath, true),
        logging: { level: "debug" as const },
      };
      expect(await fixture.write(next)).toBe("applied");
      expect(fixture.stops).toEqual([]);
      expect(fixture.starts).toEqual([]);
      expect(listActiveDegradedSecretOwners()).toContainEqual(
        expect.objectContaining({ ownerId: "mattermost:ada", degradationState: "stale" }),
      );
      expect(fixture.manager.getRuntimeSnapshot().channelAccounts.mattermost?.ada?.running).toBe(
        true,
      );
      expect(fixture.requestRecoveryRestart).not.toHaveBeenCalled();
      expect(fixture.commitRuntimePolicy).toHaveBeenCalledOnce();
    });
  });

  it.each([
    { shape: "named", accountScopedRestart: false, ids: ["ada", "root"], cold: false },
    { shape: "default", accountScopedRestart: true, ids: ["ada", "default"], cold: false },
    { shape: "shared", accountScopedRestart: true, ids: ["ada", "other", "root"], cold: false },
    { shape: "named", accountScopedRestart: false, ids: ["ada", "root"], cold: true },
  ] as const)(
    "preserves whole-channel contract for $shape (opt-in=$accountScopedRestart, cold=$cold)",
    async (entry) => {
      await withManagedChannelSecretFixture(entry, async (fixture) => {
        expect(
          await fixture.write(
            fixture.nextSource(entry.cold ? fixture.missingPath : fixture.newPath),
          ),
        ).toBe("applied");
        expect(fixture.stops.toSorted()).toEqual(entry.ids);
        if (entry.cold) {
          expect(fixture.starts).toEqual([{ accountId: "root", token: "independent" }]);
          expect(
            fixture.manager.getRuntimeSnapshot().channelAccounts.mattermost?.ada?.running,
          ).toBe(false);
        } else {
          expect(fixture.starts.map(({ accountId }) => accountId).toSorted()).toEqual(entry.ids);
        }
        expect(fixture.requestRecoveryRestart).not.toHaveBeenCalled();
      });
    },
  );

  registerManagedChannelRemovalTests((run, authoredKeys) =>
    withManagedChannelSecretFixture({ shape: authoredKeys ? "authored" : "named" }, run),
  );

  it.each([
    { cold: true, manualStop: false },
    { cold: true, manualStop: true },
    { cold: false, manualStop: true },
  ])(
    "recovers credentials without undoing manual stops (cold=$cold, manual=$manualStop)",
    async ({ cold, manualStop }) => {
      await withManagedChannelSecretFixture({}, async (fixture) => {
        if (cold) {
          expect(await fixture.write(fixture.nextSource(fixture.missingPath))).toBe("applied");
          expect(
            fixture.manager.getRuntimeSnapshot().channelAccounts.mattermost?.ada?.running,
          ).toBe(false);
        }
        if (manualStop) {
          await fixture.manager.stopChannel("mattermost", "ada");
        }
        fixture.stops.length = 0;
        fixture.starts.length = 0;
        expect(await fixture.write(fixture.nextSource(fixture.newPath))).toBe("applied");
        expect(fixture.stops).toEqual([]);
        expect(fixture.starts).toEqual(
          manualStop ? [] : [{ accountId: "ada", token: "new-channel-token" }],
        );
        expect(fixture.manager.getRuntimeSnapshot().channelAccounts.mattermost?.root?.running).toBe(
          true,
        );
        expect(fixture.manager.isManuallyStopped("mattermost", "ada")).toBe(manualStop);
        expect(listActiveDegradedSecretOwners()).toEqual([]);
        expect(fixture.requestRecoveryRestart).not.toHaveBeenCalled();
      });
    },
  );

  it("rebuilds targets after a cold preparation loses its snapshot revision", async () => {
    await withManagedChannelSecretFixture({}, async (fixture) => {
      fixture.recoverDuringPreparation();
      expect(await fixture.write(fixture.nextSource(fixture.missingPath))).toBe("applied");
      expect(fixture.prepareCount()).toBe(2);
      expect(fixture.stops).toEqual([]);
      expect(fixture.starts).toEqual([]);
      expect(listActiveDegradedSecretOwners()).toEqual([]);
      expect(fixture.commitRuntimePolicy).toHaveBeenCalledOnce();
    });
  });

  it.each(["stop", "start"] as const)(
    "reports promoted no-op %s failure as recovery-required",
    async (failure) => {
      await withManagedChannelSecretFixture({}, async (fixture) => {
        if (failure === "stop") {
          fixture.failStop();
        } else {
          fixture.failStart();
        }
        const providerPath = failure === "stop" ? fixture.missingPath : fixture.newPath;
        expect(await fixture.write(fixture.nextSource(providerPath))).toBe(
          "applied-restart-required",
        );
        await fixture.restartEmitted;
        expectCalls(1, fixture.requestRecoveryRestart, fixture.commitRuntimePolicy);
      });
    },
  );
});

describe("managed reload transaction ownership", () => {
  it("rotates shared auth on a provider-only no-op without replacing services", async () => {
    const result = await runManagedOwnershipScenario({
      secretProviderChanged: true,
      sharedAuthRotation: true,
    });
    expect(result.staleClose).toHaveBeenCalledExactlyOnceWith(4001, "gateway auth changed");
    expectCalls(0, result.currentClose, result.nonSharedClose);
    expect({ current: result.sharedState.current, required: result.sharedState.required }).toEqual({
      current: result.expectedGeneration,
      required: null,
    });
    expect(result.startChannel).not.toHaveBeenCalled();
    expect(result.stopChannel).not.toHaveBeenCalled();
    expect(result.reloadPlugins).not.toHaveBeenCalled();
    expect(result.requestRecoveryRestart).not.toHaveBeenCalled();
    expectCalls(1, result.commitRuntimePolicy, result.reconcileRuntimePolicy);
    const resolved = result.resolvedConfigs.at(-1);
    expect(resolved?.gateway?.auth?.token).toBe("new-shared-token");
    expect(hoisted.refreshPreparedModelRuntimeSnapshots).toHaveBeenCalledOnce();
    expect(hoisted.refreshPreparedModelRuntimeSnapshots.mock.calls[0]?.[0]).toBe(
      getRuntimeConfigSnapshot(),
    );
  });

  it("fences resolved provider credentials before committing a channel edit", async () => {
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({ id: "slack" }),
      reload: { configPrefixes: ["channels.slack"], noopPrefixes: ["channels.slack.streaming"] },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "slack", plugin, source: "test" }]));
    const pluginMetadataSnapshot = {} as never;
    const result = await runManagedOwnershipScenario({
      secretProviderChanged: false,
      resolvedProviderRotation: "channel",
      getPluginMetadataSnapshot: () => pluginMetadataSnapshot,
    });

    expect(hoisted.markPreparedModelRuntimeSnapshotsStale).toHaveBeenCalledExactlyOnceWith(
      "prepared model runtime owner is stale before config publication",
      { waitForReplacement: true },
    );
    expect(hoisted.markPreparedModelRuntimeSnapshotsStale).toHaveBeenCalledBefore(
      result.commitRuntimePolicy,
    );
    expect(hoisted.advancePreparedModelRuntimeConfig).not.toHaveBeenCalled();
    expect(hoisted.refreshPreparedModelRuntimeSnapshots).toHaveBeenCalledOnce();
    const [config, options] = hoisted.refreshPreparedModelRuntimeSnapshots.mock.calls[0]!;
    expect(config).toBe(getRuntimeConfigSnapshot());
    expect(config).not.toBe(result.configA);
    expect(options).toEqual({
      catalogMode: "static",
      joinSupersedingPublication: true,
      retryRetiredPluginGeneration: true,
      allowGatewaySubagentBinding: true,
      pluginMetadataSnapshot,
    });
    expect(config.models?.providers?.fixture?.apiKey).toBe("synthetic-new-provider-key");
    expect(result.prepareTerminalConfig.mock.calls[0]?.[0].changedPaths).toEqual([
      "channels.slack.streaming.mode",
    ]);
    expect(result.startChannel).not.toHaveBeenCalled();
    expect(result.stopChannel).not.toHaveBeenCalled();
    expect(result.reloadPlugins).not.toHaveBeenCalled();
    expect(result.requestRecoveryRestart).not.toHaveBeenCalled();
  });
});

describe("gateway hot reload model state", () => {
  function expectPreparedModelRefresh(config: OpenClawConfig, agentIds?: Set<string>) {
    expect(hoisted.refreshPreparedModelRuntimeSnapshots).toHaveBeenCalledWith(config, {
      allowGatewaySubagentBinding: true,
      catalogMode: "static",
      joinSupersedingPublication: true,
      retryRetiredPluginGeneration: true,
      ...(agentIds ? { agentIds } : {}),
    });
  }

  it.each([
    {
      name: "removes the normalized authored endpoint",
      providerKey: "ollama",
      nextProviderKey: undefined,
      authoredBaseUrl: "HTTPS://OLLAMA.EXAMPLE:443/v1/",
      cachedBaseUrl: "https://ollama.example/v1",
      removed: true,
    },
    {
      name: "retains a nonmatching local discovery endpoint",
      providerKey: "ollama",
      nextProviderKey: undefined,
      authoredBaseUrl: "https://ollama.example/v1",
      cachedBaseUrl: "http://127.0.0.1:11434",
      removed: false,
    },
    {
      name: "retains discovery when no endpoint was authored",
      providerKey: "ollama",
      nextProviderKey: undefined,
      authoredBaseUrl: undefined,
      cachedBaseUrl: "http://127.0.0.1:11434",
      removed: false,
    },
    {
      name: "removes a provider configured with an uppercase key",
      providerKey: "OLLAMA",
      nextProviderKey: undefined,
      authoredBaseUrl: "https://ollama.example/v1",
      cachedBaseUrl: "https://ollama.example/v1",
      removed: true,
    },
    {
      name: "retains discovery when only provider key spelling changes",
      providerKey: "ollama",
      nextProviderKey: "OLLAMA",
      authoredBaseUrl: "https://ollama.example/v1",
      cachedBaseUrl: "https://ollama.example/v1",
      removed: false,
    },
  ])(
    "$name before refreshing a removed provider without discovery",
    async ({ providerKey, nextProviderKey, authoredBaseUrl, cachedBaseUrl, removed }) => {
      const root = autoCleanupTempDirs.make("openclaw-provider-removal-reload-");
      const agentDirs = [path.join(root, "main"), path.join(root, "secondary")] as const;
      const initialConfig = {
        agents: {
          entries: {
            main: { agentDir: agentDirs[0] },
            secondary: { agentDir: agentDirs[1] },
          },
        },
        models: {
          providers: {
            [providerKey]: {
              ...(authoredBaseUrl ? { baseUrl: authoredBaseUrl } : {}),
              api: "ollama",
              models: [],
            },
          },
        },
      } as OpenClawConfig;
      const nextConfig: OpenClawConfig = {
        agents: initialConfig.agents,
        models: {
          providers: nextProviderKey
            ? { [nextProviderKey]: initialConfig.models!.providers![providerKey]! }
            : {},
        },
      };
      const contents = JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          ollama: {
            baseUrl: cachedBaseUrl,
            api: "ollama",
            models: [{ id: "cached-model", name: "Cached model" }],
          },
        },
      });
      const expected = [
        {
          pluginId: "ollama",
          contents: removed
            ? JSON.stringify({ generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY, providers: {} })
            : contents,
        },
      ];
      try {
        for (const agentId of ["main", "secondary"]) {
          const agentDir = resolveAgentDir(initialConfig, agentId);
          await replacePersistedPluginModelCatalogs({
            agentDir,
            pluginCatalogWrites: { [encodePluginModelCatalogRelativePath("ollama")]: contents },
          });
        }
        const loadedConfig = applyModelDefaults(initialConfig);
        if (!authoredBaseUrl) {
          expect(loadedConfig.models?.providers?.[providerKey]?.baseUrl).toBe(
            "http://127.0.0.1:11434",
          );
        }
        hoisted.runtimeConfig.value = loadedConfig;
        setRuntimeConfigSnapshot(loadedConfig, initialConfig);
        const logReload = makeReloadLogger();
        const { applyHotReload, setState } = createReloadHandlersForTest({ logReload });
        let catalogsAtRefresh: PersistedPluginModelCatalog[][] = [];
        hoisted.refreshPreparedModelRuntimeSnapshots.mockImplementationOnce(async (config) => {
          expect(config).toBe(nextConfig);
          expect(setState).toHaveBeenCalledOnce();
          catalogsAtRefresh = agentDirs.map((agentDir) =>
            loadPersistedPluginModelCatalogsReadOnly(agentDir),
          );
        });

        const application = await applyHotReload(
          buildGatewayReloadPlan([`models.providers.${providerKey}`]),
          nextConfig,
        );
        expect(logReload.warn.mock.calls).toEqual([]);
        expect(application).toBe("applied");
        expectPreparedModelRefresh(nextConfig);
        expect(catalogsAtRefresh).toEqual(agentDirs.map(() => expected));
        for (const agentDir of agentDirs) {
          expect(loadPersistedPluginModelCatalogsReadOnly(agentDir)).toEqual(expected);
        }
      } finally {
        await closeOpenClawAgentDatabasesAsync();
      }
    },
  );

  it("keeps a supervised on-exit child alive exactly once across lazy cron reload", ({ signal }) =>
    fixtureLifetime.run(async () => {
      const fixtureDir = fixtureLifetime.createTempDir("openclaw-cron-exit-reload-");
      const { markerPath, releasePath, command, childStarted, spawning, spawn } =
        await createSupervisedExitWatcherFixture(fixtureDir);
      const config = {
        agents: { defaults: { heartbeat: { every: "0m" } } },
        session: { mainKey: "main", store: path.join(fixtureDir, "sessions.json") },
        cron: { enabled: true, store: path.join(fixtureDir, "jobs.json") },
      } as OpenClawConfig;
      const previousCronFactory = hoisted.buildGatewayCronService.getMockImplementation();
      assert(previousCronFactory, "expected the default cron test factory");
      let state: ReturnType<ReloadHandlerParams["getState"]> | undefined;

      vi.stubEnv("OPENCLAW_STATE_DIR", fixtureDir);
      vi.stubEnv("OPENCLAW_SKIP_CRON", "0");
      hoisted.runtimeConfig.value = config;
      setRuntimeConfigSnapshot(config, config);

      const scheduler = createTestGatewayScheduler("fake-timers");
      try {
        const actualCron =
          await vi.importActual<typeof import("./server-cron.js")>("./server-cron.js");
        hoisted.buildGatewayCronService.mockImplementation(
          (params) =>
            actualCron.buildGatewayCronService(
              params as Parameters<typeof actualCron.buildGatewayCronService>[0],
            ) as unknown as ReturnType<typeof hoisted.buildGatewayCronService>,
        );
        const initialCronState = createLazyGatewayCronState({
          storePath: await resolveCronJobsStorePathFromConfigAsync(config),
          scheduler,
          cfg: config,
          deps: {} as never,
          broadcast: vi.fn(),
        });
        state = {
          ...createDefaultGatewayReloadState(),
          cronState: initialCronState,
        };
        await initialCronState.cron.start();
        const job = await initialCronState.cron.add({
          name: "preserve the real watched child",
          enabled: true,
          schedule: { kind: "on-exit", command },
          sessionTarget: "main",
          wakeMode: "next-heartbeat",
          payload: { kind: "systemEvent", text: "watched child finished" },
        });
        await initialCronState.reconcileExitWatchers();
        expect(spawn).toHaveBeenCalledOnce();
        const watchedRun = await withinTest(spawning, signal);
        await waitForGate(
          childStarted,
          watchedRun.wait(),
          "expected the supervised cron exit watcher to start",
          signal,
        );
        expect(await readFile(markerPath, "utf8")).toBe("run\n");

        const gatewayContext = createContext([], () => config);
        const resolveGatewayContext = vi.fn(() => gatewayContext);
        const handlers = createGatewayReloadHandlers({
          scheduler,
          resolveGatewayContext,
          getState: () => {
            if (!state) {
              throw new Error("expected gateway state");
            }
            return state;
          },
          setState: (nextState) => {
            state = nextState;
          },
        });

        await withGatewayRestartSignal(async () => {
          await handlers.applyHotReload(createCronRestartPlan(), config);

          expect(hoisted.buildGatewayCronService).toHaveBeenCalledWith(
            expect.objectContaining({ resolveGatewayContext }),
          );
          expect(watchedRun.activity.resultSettled).toBe(false);
          expect(await readFile(markerPath, "utf8")).toBe("run\n");
          expect(spawn).toHaveBeenCalledOnce();

          await writeFile(releasePath, "release");
          await expect(withinTest(watchedRun.wait(), signal)).resolves.toMatchObject({
            reason: "exit",
            exitCode: 0,
          });
          await waitForFast(
            () => expect(state?.cronState.cron.getJob(job.id)?.enabled).toBe(false),
            { timeout: 10_000 },
          );
          expect(await readFile(markerPath, "utf8")).toBe("run\n");
          expect(spawn).toHaveBeenCalledOnce();
        });
      } finally {
        await fixtureLifetime.verifyCleanup(async () => {
          hoisted.buildGatewayCronService.mockImplementation(previousCronFactory);
          await writeFile(releasePath, "release").catch(() => {});
          try {
            await state?.cronState.cron.stopAndDrain?.();
            await scheduler.stop();
            await cleanupSessionStateForTest({ stateDir: fixtureDir });
          } finally {
            spawn.mockRestore();
            vi.unstubAllEnvs();
          }
        });
      }
    }));

  it.each([
    { phase: "drain", losesOwner: "shutdown" },
    { phase: "drain", losesOwner: "candidate" },
    { phase: "publication", losesOwner: "candidate" },
  ] as const)(
    "preserves cron ownership across $losesOwner during $phase",
    async ({ phase, losesOwner }) => {
      const restartCron = phase !== "publication";
      const startedGate = createEnteredGate();
      const hold = startedGate.wait;
      const oldCron = {
        start: vi.fn(async () => {}),
        stop: vi.fn(),
        stopAndDrain: vi.fn(async () => {
          if (phase === "drain") {
            await hold();
          }
        }),
      };
      const replacement = makeRebuiltCron();
      let state = createDefaultGatewayReloadState({
        cronState: restartCron
          ? createTestCronState({ cron: oldCron as never })
          : createTestCronState({ ...replacement, cron: replacement.cron as never }),
      });
      const handlers = createGatewayReloadHandlers({
        getState: () => state,
        setState: (nextState) => {
          state = nextState;
        },
      });
      if (restartCron) {
        hoisted.buildGatewayCronService.mockReturnValueOnce(replacement);
      }
      let current = true;
      try {
        const reload = handlers.applyHotReload(
          buildGatewayReloadPlan([
            ...(restartCron ? ["cron.enabled"] : []),
            "agents.defaults.maxConcurrent",
          ]),
          { cron: { enabled: true }, agents: { defaults: { maxConcurrent: 1 } } },
          {
            isCurrent: () => current,
            publish: async (commit) => {
              await commit();
              if (phase === "publication") {
                await hold();
              }
            },
            sourceConfig: {},
          },
        );
        await startedGate.entered;
        if (losesOwner === "shutdown") {
          handlers.stopRestartRetries();
        } else {
          current = false;
        }
        startedGate.release();
        await reload;
        expect(replacement.cron.start).toHaveBeenCalledTimes(
          restartCron && losesOwner === "candidate" ? 1 : 0,
        );
        expect(oldCron.stopAndDrain).toHaveBeenCalledTimes(restartCron ? 1 : 0);
      } finally {
        startedGate.release();
        handlers.stopRestartRetries();
      }
    },
  );

  it.each(["preparation", "policy"] as const)(
    "drains a replaced cron only after commit when managed %s fails",
    async (failure) => {
      const initialConfig = { cron: { enabled: false } } satisfies OpenClawConfig;
      const nextConfig = { cron: { enabled: true } } satisfies OpenClawConfig;
      activateSecretsRuntimeSnapshot(makePreparedSecretsSnapshot(initialConfig));
      const { requestRecoveryRestart, restartEmitted } = createRecoveryRestartMock();
      const handlers = createReloadHandlersForTest({ recovery: requestRecoveryRestart });
      const managed = createManagedReloadSecretHandlers({
        params: {
          activateRuntimeSecrets: createMockRuntimeSecretsActivator(),
          clients: [],
          sharedGatewaySessionGenerationState: new SharedGatewaySessionGenerationState({
            current: undefined,
            required: null,
          }),
          resolveSharedGatewaySessionGenerationForConfig: () => undefined,
          commitRuntimePolicy: vi.fn(),
          reconcileRuntimePolicy: async () => {
            throw new Error("policy reconciliation failed");
          },
        },
        prepareRuntimeCandidate: (config) => config,
        tryPrepareRuntimeSecrets: async (config) => {
          if (failure === "preparation") {
            throw new Error("secrets preparation failed");
          }
          return {
            snapshot: makePreparedSecretsSnapshot(config),
            expectedRevision: getActiveSecretsRuntimeSnapshotRevision(),
          };
        },
        applyHotReload: handlers.applyHotReload,
        hasPendingModelRuntimeReload: handlers.hasPendingModelRuntimeReload,
      });
      const ownership: Parameters<typeof managed.onHotReload>[2] = {
        isCurrent: () => true,
        hasNewerSourceObservation: () => false,
        checkpoint: async () => {},
        withRestartPreparation: async (run) => await run(ownership),
        markRuntimeCommitted: vi.fn(),
        publishRuntimeEnv: vi.fn(),
        commitRuntimeEnv: vi.fn(),
        rollbackRuntimeEnv: vi.fn(),
        reapplyRuntimeOverlays: (config) => config,
      };
      try {
        const reload = managed.onHotReload(
          createCronRestartPlan(),
          nextConfig,
          ownership,
          nextConfig,
        );
        if (failure === "preparation") {
          await expect(reload).rejects.toThrow("secrets preparation failed");
        } else {
          await expect(reload).resolves.toBe("applied-restart-required");
          await restartEmitted;
        }
        expect(handlers.cron.stop).toHaveBeenCalledTimes(failure === "policy" ? 1 : 0);
        expect(requestRecoveryRestart).toHaveBeenCalledTimes(failure === "policy" ? 1 : 0);
        expect(getActiveSecretsRuntimeSnapshot()?.config).toEqual(
          failure === "policy" ? nextConfig : initialConfig,
        );
      } finally {
        handlers.stopRestartRetries();
      }
    },
  );

  registerGatewayAgentDatabaseReloadTests(createReloadHandlersForTest);

  it.each(["start", "stop"] as const)(
    "restarts instead of rolling back when cron %s fails after commit",
    async (phase) => {
      await withGatewayRestartSignal(async (signalSpy) => {
        const logReload = makeReloadLogger();
        const publish = vi.fn(async (commit: () => Promise<void>) => await commit());
        const { applyHotReload, cron, setState } = createReloadHandlersForTest({ logReload });
        if (phase === "start") {
          hoisted.buildGatewayCronService.mockReturnValueOnce(
            makeRebuiltCron({
              start: vi.fn(async () => {
                throw new Error("cron start failed");
              }),
              stop: vi.fn(),
            }),
          );
        } else {
          cron.stop.mockImplementation(() => {
            throw new Error("cron stop failed");
          });
        }
        await expect(
          applyHotReload(
            createCronRestartPlan(),
            { cron: { enabled: true } },
            { sourceConfig: { cron: { enabled: true } }, publish, isCurrent: () => true },
          ),
        ).resolves.toBe("applied-restart-required");
        expectCalls(1, publish, setState);
        if (phase === "start") {
          await waitForFast(() => expect(signalSpy).toHaveBeenCalledOnce());
        } else {
          expect(signalSpy).toHaveBeenCalledOnce();
        }
        expect(logReload.warn).toHaveBeenCalledWith(
          `${phase === "start" ? "cron reload" : "runtime commit"} failed after config commit: cron ${phase} failed; restarting gateway`,
        );
        expect(isGatewayWorkAdmissionClosed()).toBe(true);
        markGatewayRestartHandled();
      });
    },
  );

  it("ignores a delayed cron failure after a newer reload supersedes it", async () => {
    let rejectFirstStart: ((reason: Error) => void) | undefined;
    const firstCronState = makeRebuiltCron(
      {
        start: vi.fn(
          async () =>
            await new Promise<void>((_resolve, reject) => {
              rejectFirstStart = reject;
            }),
        ),
        stop: vi.fn(),
      },
      "/tmp/first-cron.json",
    );
    const secondCronState = makeRebuiltCron(makeCron(), "/tmp/second-cron.json");
    hoisted.buildGatewayCronService
      .mockReturnValueOnce(firstCronState)
      .mockReturnValueOnce(secondCronState);
    const { applyHotReload, logCron } = createReloadHandlersForTest();

    await withGatewayRestartSignal(async (signalSpy) => {
      await applyHotReload(createCronRestartPlan(), { cron: { enabled: true } });
      await waitForFast(() => expect(firstCronState.cron.start).toHaveBeenCalledOnce());
      await applyHotReload(createCronRestartPlan(), { cron: { enabled: true } });
      rejectFirstStart?.(new Error("superseded start failed"));
      await waitForFast(() =>
        expect(logCron.error).toHaveBeenCalledWith(
          "failed to start: Error: superseded start failed",
        ),
      );
      expect(signalSpy).not.toHaveBeenCalled();
    });
  });

  it("rejects an ownerless context cache reload before runtime commit", async () => {
    const { applyHotReload, setState } = createReloadHandlersForTest({ recovery: false });

    await expect(
      applyHotReload(
        createHotTailPlan({
          changedPaths: ["agents.defaults.workspace"],
          hotReasons: ["agents.defaults.workspace"],
        }),
        { agents: { defaults: { workspace: "/tmp/next-workspace" } } } as OpenClawConfig,
      ),
    ).rejects.toThrow(
      "config reload requires a managed gateway restart owner for irreversible hot reload",
    );

    expectCalls(0, setState, hoisted.refreshContextWindowCache);
  });

  it.each([
    {
      label: "adds the agents object",
      previousConfig: {},
      nextConfig: { agents: { defaults: { workspace: "/tmp/next-workspace" } } },
      expectedPath: "agents",
    },
    {
      label: "removes the defaults object",
      previousConfig: { agents: { defaults: { workspace: "/tmp/previous-workspace" } } },
      nextConfig: { agents: {} },
      expectedPath: "agents.defaults",
    },
  ])("refreshes context metadata when a workspace change $label", async (testCase) => {
    const { applyHotReload } = createReloadHandlersForTest();
    const previousConfig = testCase.previousConfig as OpenClawConfig;
    const nextConfig = testCase.nextConfig as OpenClawConfig;
    setRuntimeConfigSnapshot(previousConfig);
    const changedPaths = diffConfigPaths(previousConfig, nextConfig);
    expect(changedPaths).toEqual([testCase.expectedPath]);

    await applyHotReload(buildGatewayReloadPlan(changedPaths), nextConfig);

    expect(hoisted.refreshContextWindowCache).toHaveBeenCalledWith(nextConfig);
  });
});

registerGatewayTargetedServiceReloadTests({
  createGatewayReloadHandlers,
  startManagedGatewayConfigReloader,
  reloadMocks: hoisted,
});

registerGatewaySupersededReloadTests({
  createGatewayReloadHandlers,
  startManagedGatewayConfigReloader,
  refreshContextWindowCache: hoisted.refreshContextWindowCache,
  refreshPreparedModelRuntimeSnapshots: hoisted.refreshPreparedModelRuntimeSnapshots,
});

describe("gateway hot reload commit policy", () => {
  it("reloads configured workspace hooks when expanding to an explicit multi-agent roster", async () => {
    const root = autoCleanupTempDirs.make("openclaw-hook-roster-reload-");
    const beforeWorkspace = path.join(root, "before");
    const afterWorkspace = path.join(root, "after");
    for (const [workspace, message] of [
      [beforeWorkspace, "before roster expansion"],
      [afterWorkspace, "after roster expansion"],
    ] as const) {
      const hookDir = path.join(workspace, "hooks", "roster-workspace");
      fs.mkdirSync(hookDir, { recursive: true });
      fs.writeFileSync(
        path.join(hookDir, "HOOK.md"),
        [
          "---",
          "name: roster-workspace",
          "description: Configured workspace hook fixture",
          'metadata: {"openclaw":{"events":["command:new"]}}',
          "---",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(hookDir, "handler.js"),
        `export default async function(event) { event.messages.push(${JSON.stringify(message)}); }\n`,
      );
    }
    const beforeConfig: OpenClawConfig = {
      agents: { defaults: { workspace: beforeWorkspace }, entries: { main: {} } },
      hooks: { internal: { enabled: true, entries: { "roster-workspace": { enabled: true } } } },
    };
    const afterConfig: OpenClawConfig = {
      ...beforeConfig,
      agents: {
        ownership: "explicit",
        defaults: { workspace: afterWorkspace },
        entries: { main: {}, worker: {} },
      },
    };
    const { prepareInternalHooks } = await import("../hooks/loader.js");
    const { createInternalHookEvent, triggerInternalHook } =
      await import("../hooks/internal-hooks.js");
    const { applyHotReload } = createReloadHandlersForTest();
    let previousConfig: OpenClawConfig = {};
    try {
      for (const [config, message] of [
        [beforeConfig, "before roster expansion"],
        [afterConfig, "after roster expansion"],
      ] as const) {
        await applyHotReload(
          buildGatewayReloadPlan(
            diffGatewayReloadPaths(previousConfig, config, listConfigReloadRefinementPrefixes()),
            { previousConfig, candidateConfig: config },
          ),
          config,
        );
        const event = createInternalHookEvent("command", "new", "agent:main:main");
        await triggerInternalHook(event);
        expect(event.messages).toEqual([message]);
        previousConfig = config;
      }
    } finally {
      (await prepareInternalHooks({}, afterWorkspace)).commit();
    }
  });

  it("does not publish a hooks reload with an unresolved credential", async () => {
    const { applyHotReload, setState } = createReloadHandlersForTest();
    const plan = createHotTailPlan({
      changedPaths: ["hooks.token"],
      hotReasons: ["hooks.token"],
      reloadHooks: true,
    });
    await applyHotReload(plan, { hooks: { enabled: true, token: "synthetic-active-secret" } });
    const activeState = setState.mock.calls.at(-1)?.[0];
    expect(activeState?.hooksConfig?.token).toBe("synthetic-active-secret");
    setState.mockClear();
    const candidate: OpenClawConfig = { hooks: { enabled: true, token: "pending-secret-value" } };
    setConfigResolutionFacts(
      candidate,
      createConfigResolutionFacts([{ varName: "MISSING_HOOK_SECRET", configPath: "hooks.token" }]),
    );
    await expect(applyHotReload(plan, candidate)).rejects.toThrow(
      "hooks.token has an unresolved environment reference",
    );
    expect(setState).not.toHaveBeenCalled();
    expect(activeState?.hooksConfig?.token).toBe("synthetic-active-secret");
  });

  it("preserves the active hook transform cache across rejected and policy-only reloads", async () => {
    const configDir = autoCleanupTempDirs.make("openclaw-rejected-hook-reload-");
    const transformsRoot = path.join(configDir, "hooks", "transforms");
    fs.mkdirSync(transformsRoot, { recursive: true });
    const transformPath = path.join(transformsRoot, "reloadable.mjs");
    fs.writeFileSync(transformPath, 'export default () => ({ kind: "wake", text: "accepted" });');
    const activeMappings = [
      {
        id: "reloadable",
        matchPath: "reloadable",
        action: "agent" as const,
        messageTemplate: "unused",
        transform: { modulePath: transformPath },
      },
    ];
    commitHookTransformMappingReload();
    const applyActiveTransform = () =>
      applyHookMappings(activeMappings, {
        payload: {},
        headers: {},
        url: new URL("http://127.0.0.1:18789/hooks/reloadable"),
        path: "reloadable",
      });

    const first = await applyActiveTransform();
    expect(first?.ok).toBe(true);
    const firstAction = first?.ok ? first.actions[0] : undefined;
    if (firstAction?.kind === "wake") {
      expect(firstAction.text).toBe("accepted");
    }

    setGatewayRestartPolicy({ allowExternal: false });
    const { applyHotReload } = createReloadHandlersForTest();

    fs.writeFileSync(transformPath, 'export default () => ({ kind: "wake", text: "candidate" });');
    const nextTime = new Date(Date.now() + 5_000);
    fs.utimesSync(transformPath, nextTime, nextTime);

    await expect(
      applyHotReload(
        createHotTailPlan({
          changedPaths: ["hooks.token"],
          hotReasons: ["hooks.token"],
          reloadHooks: true,
        }),
        { commands: { restart: true }, hooks: { enabled: true } },
      ),
    ).rejects.toThrow("hooks.enabled requires hooks.token");
    expect(isGatewayRestartExternallyAllowed()).toBe(false);

    const afterRejectedReload = await applyActiveTransform();
    expect(afterRejectedReload?.ok).toBe(true);
    const rejectedAction = afterRejectedReload?.ok ? afterRejectedReload.actions[0] : undefined;
    if (rejectedAction?.kind === "wake") {
      expect(rejectedAction.text).toBe("accepted");
    }

    await applyHotReload(
      createHotTailPlan({
        changedPaths: ["agents.entries"],
        hotReasons: ["agents.entries"],
        refreshHooksPolicy: true,
      }),
      {
        agents: { ownership: "explicit", entries: { next: {} } },
        hooks: { enabled: true, token: "hook-secret" },
      },
    );

    const afterPolicyReload = await applyActiveTransform();
    expect(afterPolicyReload?.ok).toBe(true);
    const policyAction = afterPolicyReload?.ok ? afterPolicyReload.actions[0] : undefined;
    if (policyAction?.kind === "wake") {
      expect(policyAction.text).toBe("accepted");
    }
  });
});

describe("gateway restart deferral preflight", () => {
  it("does not schedule post-commit hot recovery after restart handling stops", async () => {
    const { promise: channelStart, resolve: markChannelStart } = createDeferred();
    const { promise: channelStartBlocked, resolve: releaseChannelStart } = createDeferred();
    const requestRecoveryRestart = vi.fn<
      NonNullable<ReloadHandlerParams["requestRecoveryRestart"]>
    >(() => ({ status: "emitted" }));
    const logReload = makeReloadLogger();
    const { applyHotReload, stopRestartRetries } = createReloadHandlersForTest({
      logReload,
      channels: {
        stop: vi.fn(async () => {}),
        start: vi.fn(async () => {
          markChannelStart?.();
          await channelStartBlocked;
          throw new Error("channel start failed during shutdown");
        }),
      },
      recovery: requestRecoveryRestart,
    });
    const plan = {
      ...createHotTailPlan(),
      changedPaths: ["channels.discord.token"],
      hotReasons: ["channels.discord.token"],
      restartChannels: new Set<ChannelKind>(["discord"]),
    } satisfies GatewayReloadPlan;

    const reloadPromise = applyHotReload(plan, {
      channels: { discord: { token: "next-token" } },
    });
    await channelStart;
    stopRestartRetries();
    releaseChannelStart?.();
    await reloadPromise;

    expect(requestRecoveryRestart).not.toHaveBeenCalled();
    expect(logReload.warn).toHaveBeenCalledWith(
      "channel restart (discord) failed during gateway shutdown",
    );
  });

  it("holds root admission across an immediate config-reload restart signal", () => {
    restartTesting.resetRestartSignalState();
    resetGatewayWorkAdmission();
    const signalSpy = vi.fn();
    process.once("SIGUSR2", signalSpy);
    const { requestGatewayRestart } = createReloadHandlersForTest();

    try {
      expect(requestGatewayRestart(createGatewayRestartPlan(), {}).status).toBe("accepted");

      expect(signalSpy).toHaveBeenCalledOnce();
      expect(isGatewayWorkAdmissionClosed()).toBe(true);
      expect(tryBeginGatewayRootWorkAdmission()).toBeNull();

      markGatewayRestartHandled();
      expect(isGatewayWorkAdmissionClosed()).toBe(false);
    } finally {
      process.removeListener("SIGUSR2", signalSpy);
      restartTesting.resetRestartSignalState();
      resetGatewayWorkAdmission();
    }
  });

  it("reports a failed deferred restart without retrying signal admission", async () => {
    restartTesting.resetRestartSignalState();
    resetGatewayWorkAdmission();
    const logReload = makeReloadLogger();
    const requestRecoveryRestart = vi
      .fn<NonNullable<ReloadHandlerParams["requestRecoveryRestart"]>>()
      .mockReturnValueOnce({ status: "failed" })
      .mockReturnValueOnce({ status: "emitted" });
    const { requestGatewayRestart, stopRestartRetries } = createReloadHandlersForTest({
      logReload,
      recovery: requestRecoveryRestart,
    });
    const session = createProcessSessionFixture({
      id: "background-restart-retry",
      command: "private command",
      pid: 12346,
    });
    addSession(session);
    markBackgrounded(session);
    vi.useFakeTimers();

    try {
      expect(requestGatewayRestart(createGatewayRestartPlan(), {}).status).toBe("accepted");

      markExited(session, 0, null, "completed");
      await vi.advanceTimersByTimeAsync(500);
      expect(requestRecoveryRestart).toHaveBeenCalledTimes(1);
      expect(logReload.warn).toHaveBeenCalledWith(
        "gateway restart recovery emission failed; reapply the config or restart the Gateway manually",
      );
      expect(logReload.info).not.toHaveBeenCalledWith(
        "all operations and replies completed; restarting gateway now",
      );

      await vi.advanceTimersByTimeAsync(1_000);
      expect(requestRecoveryRestart).toHaveBeenCalledOnce();
      expect(requestGatewayRestart(createGatewayRestartPlan(), {}).status).toBe("accepted");
      expect(requestRecoveryRestart).toHaveBeenCalledTimes(2);
    } finally {
      stopRestartRetries();
      restartTesting.resetRestartSignalState();
      resetGatewayWorkAdmission();
    }
  });

  it("uses the default channel reload deferral timeout when config omits deferralTimeoutMs", async () => {
    const restoreChannelReloadEnv = enableChannelReloadsForTest();
    const startChannel = vi.fn(async () => new Map());
    const stopChannel = vi.fn(async () => {});
    const logReload = makeReloadLogger();
    const { applyHotReload, getDeferredChannelReloads } = createGatewayReloadHandlers({
      startChannel,
      stopChannel,
      logReload,
    });
    hoisted.activeEmbeddedRunCount.value = 1;
    vi.useFakeTimers();
    const reloadPromise = applyHotReload(
      createHotTailPlan({
        changedPaths: ["channels.telegram.botToken"],
        hotReasons: ["channels.telegram.botToken"],
        restartChannels: new Set(["telegram"]),
      }),
      {
        channels: { telegram: { botToken: "token" } },
      },
    );
    try {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(299_500);
      expectCalls(0, stopChannel, startChannel);
      expect(getDeferredChannelReloads?.()).toEqual([
        { channel: "telegram", publicationPending: true },
      ]);

      await vi.advanceTimersByTimeAsync(500);
      await reloadPromise;
    } finally {
      hoisted.activeEmbeddedRunCount.value = 0;
      await vi.advanceTimersByTimeAsync(500).catch(() => {});
      vi.useRealTimers();
      await reloadPromise.catch(() => {});
      restoreChannelReloadEnv();
    }

    expect(stopChannel).toHaveBeenCalledWith("telegram", undefined, {
      manual: false,
      routeHandoff: true,
    });
    expect(startChannel).toHaveBeenCalledWith("telegram", undefined, {
      reason: "config-reload",
      preserveManualStop: true,
      skipUnavailableAccounts: true,
    });
    expect(logReload.warn).toHaveBeenCalledWith(
      expect.stringContaining("channel reload timeout after"),
    );
    expect(getDeferredChannelReloads?.()).toEqual([]);
  });

  it("reports admitted run blockers before waiting and when forcing after timeout", async () => {
    restartTesting.resetRestartSignalState();
    const logReload = makeReloadLogger();
    const { requestGatewayRestart } = createReloadHandlersForTest({ logReload });
    hoisted.activeAgentRunCount.value = 1;
    hoisted.activeEmbeddedRunSessionIds.push("session-issue-82433");
    hoisted.activeEmbeddedRunSessionKeys.push("agent:main:issue-82433");
    const signalSpy = vi.fn();
    process.once("SIGUSR2", signalSpy);
    vi.useFakeTimers();

    try {
      requestGatewayRestart(createGatewayRestartPlan(), {
        gateway: { reload: {} },
      });

      expect(logReload.warn.mock.calls).toEqual(
        expect.arrayContaining([
          [
            "config change requires gateway restart (gateway.port) — deferring until 1 admitted agent run(s) complete",
          ],
        ]),
      );

      await vi.advanceTimersByTimeAsync(300_000);
      await Promise.resolve();

      expect(signalSpy).toHaveBeenCalledTimes(1);
      expect(consumeGatewayRestartIntent()).toEqual({
        force: true,
        waitMs: 300_000,
        reason: "config reload forced restart",
      });
      expect(logReload.warn.mock.calls).toEqual(
        expect.arrayContaining([
          [
            "config change requires gateway restart (gateway.port) — deferring until 1 admitted agent run(s) complete",
          ],
          [
            "restart timeout after 300000ms with 1 admitted agent run(s) still active; forcing restart",
          ],
        ]),
      );
    } finally {
      hoisted.activeAgentRunCount.value = 0;
      vi.useRealTimers();
      process.removeListener("SIGUSR2", signalSpy);
      restartTesting.resetRestartSignalState();
    }
  });
});

describe("gateway channel hot reload handlers", () => {
  function createChannelReloadPlan(channels: ChannelKind[]): GatewayReloadPlan {
    return createHotTailPlan({
      changedPaths: channels.map((channel) => `channels.${channel}.enabled`),
      hotReasons: ["channels"],
      restartChannels: new Set(channels),
    });
  }

  function createAccountReloadPlan(
    accountIds: string[],
    overrides: Partial<GatewayReloadPlan> = {},
  ): GatewayReloadPlan {
    return {
      ...createChannelReloadPlan([]),
      changedPaths: accountIds.map((accountId) => `channels.discord.accounts.${accountId}`),
      restartChannelAccounts: new Map([["discord", new Set(accountIds)]]),
      ...overrides,
    };
  }

  async function withDiscordAccountResolver(
    listAccountIds: (cfg: OpenClawConfig) => string[],
    run: () => Promise<void>,
    resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) => unknown = () => ({}),
  ) {
    const registry = createTestRegistry([
      {
        pluginId: "discord",
        plugin: {
          ...createChannelTestPluginBase({
            id: "discord",
            config: { listAccountIds, resolveAccount },
          }),
          reload: { configPrefixes: ["channels.discord"], accountScopedRestart: true },
        },
        source: "test",
      },
    ]);
    setActivePluginRegistry(registry);
    try {
      await run();
    } finally {
      resetPluginRuntimeStateForTest();
    }
  }

  function discordAccounts(...keys: string[]): OpenClawConfig {
    return {
      channels: { discord: { accounts: Object.fromEntries(keys.map((key) => [key, {}])) } },
    };
  }

  it.each([
    ["implicit default", ["work"], [], "work", true],
    ["normalized collision", ["Root", "root"], ["root"], "root", true],
    ["filtered edit", ["work", "ada"], ["work", "ada"], "work", true],
    ["isolated removal", ["work", "ada"], ["ada"], "work", false],
  ] satisfies [string, string[], string[], string, boolean][])(
    "drains and applies the loaded plugin's path-only target: %s",
    async (label, before, after, id, whole) => {
      const next = discordAccounts(...after);
      if (label === "filtered edit") {
        const account = next.channels?.discord?.accounts?.[id];
        assert(account);
        account.enabled = false;
      }
      setRuntimeConfigSnapshot(discordAccounts(...before));
      const events: string[] = [];
      const deferred = createDeferred();
      const logReload = makeReloadLogger();
      logReload.warn.mockImplementation((message: string) => {
        if (message.includes("deferring until")) {
          deferred.resolve();
        }
      });
      const { applyHotReload } = createReloadHandlersForTest({
        channels: createRecordedChannelHandlers(events),
        logReload,
      });
      await withChannelReloadsEnabled(() =>
        withDiscordAccountResolver(
          (cfg) => {
            const ids = Object.entries(cfg.channels?.discord?.accounts ?? {})
              .filter(([, account]) => account.enabled !== false)
              .map(([key]) => key.toLowerCase());
            return ids.length ? [...new Set(ids)] : ["default"];
          },
          async () => {
            const plan = buildGatewayReloadPlan([`channels.discord.accounts.${id}`]);
            expect(plan.restartChannelAccounts?.get("discord")).toEqual(new Set([id]));
            const unrelated = tryBeginGatewayRootWorkAdmission();
            assert(unrelated);
            const reload = applyHotReload(plan, next);
            try {
              expect(await Promise.race([deferred.promise.then(() => "drain"), reload])).toBe(
                whole ? "drain" : "applied",
              );
              if (whole) {
                expect(events).toEqual([]);
              }
            } finally {
              unrelated.release();
              await reload;
            }
            expect(events).toEqual(
              whole
                ? ["stop:discord:undefined", "start:discord:undefined"]
                : [`stop:discord:${id}`],
            );
          },
        ),
      );
    },
  );

  it("restarts only the changed account", async () => {
    const events: string[] = [];
    const startRootCounts: number[] = [];
    const accountStopSettled = createDeferred();
    let holdStop = false;
    const config = discordAccounts("default", "alpha", "beta");
    setRuntimeConfigSnapshot(config);
    await withReloadChannelManager(
      [
        {
          ...createChannelTestPluginBase({
            id: "discord",
            config: { listAccountIds: () => ["default", "alpha", "beta"] },
          }),
          reload: { configPrefixes: ["channels.discord"], accountScopedRestart: true },
          gateway: {
            stopAccount: async ({ accountId }) => {
              events.push(`stop:discord:${accountId}`);
              if (holdStop) {
                await accountStopSettled.promise;
              }
            },
            startAccount: async ({ accountId }) => {
              events.push(`start:discord:${accountId}`);
              startRootCounts.push(getActiveGatewayRootWorkCount({ excludeCurrent: true }));
            },
          },
        },
      ],
      async (channels) => {
        await channels.manager.startChannel("discord");
        await waitForFast(() => expect(startRootCounts).toHaveLength(3));
        await channels.manager.stopChannel("discord", "beta");
        events.length = 0;
        startRootCounts.length = 0;
        holdStop = true;
        const { applyHotReload } = createReloadHandlersForTest({ channels });
        const root = tryBeginGatewayRootWorkAdmission();
        expect(root).not.toBeNull();
        let reload: Promise<GatewayHotReloadApplication> | undefined;
        try {
          await root?.run(async () => {
            await withChannelReloadsEnabled(async () => {
              reload = applyHotReload(createAccountReloadPlan(["alpha"]), config);
              await waitForFast(() => expect(events).toEqual(["stop:discord:alpha"]));
              expect(channels.start).not.toHaveBeenCalled();
              accountStopSettled.resolve();
              await reload;
              await waitForFast(() => expect(startRootCounts).toEqual([1]));
            });
          });
        } finally {
          accountStopSettled.resolve();
          await reload?.catch(() => {});
          root?.release();
        }
        expect(events).toEqual(["stop:discord:alpha", "start:discord:alpha"]);
        expect(startRootCounts).toEqual([1]);
        expectCalls(1, channels.stop, channels.start);
        expect(channels.manager.isManuallyStopped("discord", "beta")).toBe(true);
        expect(channels.manager.getRuntimeSnapshot().channelAccounts.discord).toMatchObject({
          default: { running: true },
          alpha: { running: true },
          beta: { running: false },
        });
      },
    );
  });

  it.each(["unlisted", "unresolvable", "already whole-channel"] as const)(
    "restarts the whole channel once when account targets are %s",
    async (reason) => {
      const events: string[] = [];
      const channels = createRecordedChannelHandlers(events);
      const { applyHotReload, logChannels } = createReloadHandlersForTest({ channels });
      const config = discordAccounts("default", "alpha", "beta");
      setRuntimeConfigSnapshot(config);
      await withChannelReloadsEnabled(async () => {
        await withDiscordAccountResolver(
          () => ["default", "alpha", "beta"],
          async () => {
            await applyHotReload(
              createAccountReloadPlan(
                reason === "unlisted" ? ["removed-account"] : ["alpha", "beta"],
                reason === "already whole-channel" ? { restartChannels: new Set(["discord"]) } : {},
              ),
              config,
            );
          },
          (_cfg, accountId) => {
            if (reason === "unresolvable" && accountId === "beta") {
              throw new Error("account resolution failed");
            }
            return {};
          },
        );
      });
      expect(events).toEqual(["stop:discord:undefined", "start:discord:undefined"]);
      if (reason === "unresolvable") {
        expect(logChannels.info).toHaveBeenCalledWith(
          "promoting discord account reload to whole-channel restart after account resolution failed: account resolution failed",
        );
      }
    },
  );

  it("requests recovery when account enumeration fails after config commit", async () => {
    const channels = makeChannels();
    const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
    const { applyHotReload } = createReloadHandlersForTest({
      channels,
      recovery: requestRecoveryRestart,
    });

    await withChannelReloadsEnabled(async () => {
      await withDiscordAccountResolver(
        () => {
          throw new Error("account enumeration failed");
        },
        async () => {
          await applyHotReload(createAccountReloadPlan(["alpha"]), {});
        },
      );
    });

    expectCalls(0, channels.stop, channels.start);
    expect(requestRecoveryRestart).toHaveBeenCalledOnce();
  });

  it.each(["alpha", "removed"])(
    "stops account %s while autostart is suppressed",
    async (accountId) => {
      const events: string[] = [];
      const channels = createRecordedChannelHandlers(events);
      const { applyHotReload } = createReloadHandlersForTest({
        channels,
        getChannelAutostartSuppression: () => ({
          reason: "crash-loop-breaker",
          message: "safe mode",
        }),
      });

      const nextConfig = discordAccounts("alpha");
      const previousConfig =
        accountId === "removed" ? discordAccounts("alpha", "removed") : nextConfig;
      setRuntimeConfigSnapshot(previousConfig);
      await withChannelReloadsEnabled(async () => {
        await withDiscordAccountResolver(
          (config) => ["default", ...Object.keys(config.channels?.discord?.accounts ?? {})],
          async () => {
            await applyHotReload(createAccountReloadPlan([accountId]), nextConfig);
          },
        );
      });

      expect(events).toEqual([`stop:discord:${accountId}`]);
    },
  );

  it.each([
    { name: "stop", expectedEvents: ["stop:telegram", "stop:discord", "start:discord"] },
    {
      name: "start",
      expectedEvents: ["stop:telegram", "start:telegram", "stop:discord", "start:discord"],
    },
  ])("continues restarting later channels after a hot-reload $name failure", async (testCase) => {
    const events: string[] = [];
    const setState = vi.fn();
    const logChannels = makeChannelLogger();
    const logReload = makeReloadLogger();
    const stopChannel = vi.fn(async (channel: ChannelKind) => {
      events.push(`stop:${channel}`);
      if (channel === "telegram" && testCase.name === "stop") {
        throw new Error("stop failed");
      }
    });
    const startChannel = vi.fn(async (channel: ChannelKind) => {
      events.push(`start:${channel}`);
      if (channel === "telegram" && testCase.name === "start") {
        throw new Error("start failed");
      }
      return new Map();
    });
    await withGatewayRestartSignal(async (signalSpy) => {
      const { applyHotReload } = createGatewayReloadHandlers({
        setState,
        startChannel,
        stopChannel,
        logChannels,
        logReload,
      });
      await withChannelReloadsEnabled(async () => {
        await expect(
          applyHotReload(createChannelReloadPlan(["telegram", "discord"]), {}),
        ).resolves.toBe("applied-restart-required");
      });
      expect(signalSpy).toHaveBeenCalledOnce();
    });

    expect(events).toEqual(testCase.expectedEvents);
    expect(logChannels.error).toHaveBeenCalledWith(
      `failed to restart telegram channel during hot reload: ${testCase.name} failed`,
    );
    expect(setState).toHaveBeenCalledTimes(1);
    expect(logReload.warn).toHaveBeenCalledWith(
      "channel restart (telegram) failed after config commit; restarting gateway",
    );
  });
});

describe("gateway Gmail hot reload handlers", () => {
  function createGmailConfig(account: string): OpenClawConfig {
    return {
      gateway: { reload: {} },
      hooks: { enabled: true, token: "test-token", gmail: { account } },
    };
  }

  it("retries managed no-op reloads without publishing superseded secret failures", async () => {
    vi.useFakeTimers();
    const writeListenerRef = createConfigWriteListenerRef();
    const initialConfig: OpenClawConfig = {
      gateway: { reload: {} },
      messages: { visibleReplies: "automatic" },
    };
    const nextConfig: OpenClawConfig = {
      gateway: { reload: {} },
      messages: { visibleReplies: "message_tool" },
    };
    const snapshot = (config: OpenClawConfig) => makePreparedSecretsSnapshot(config);
    let preparationAttempt = 0;
    const prepareSnapshot = vi.fn<
      NonNullable<Parameters<typeof createTestRuntimeSecretsActivator>[0]>
    >(async ({ config }) => {
      const attempt = preparationAttempt++;
      if (attempt === 0) {
        activateSecretsRuntimeSnapshot(snapshot(initialConfig));
        throw providerResolutionError({
          source: "env",
          provider: "default",
          message: "superseded secret preparation failure",
        });
      }
      if (attempt === 1) {
        queueMicrotask(() => {
          queueMicrotask(() => activateSecretsRuntimeSnapshot(snapshot(initialConfig)));
        });
      }
      return snapshot(config);
    });
    const emitStateEvent = vi.fn();
    const activateRuntimeSecrets = createRuntimeSecretsActivator({
      logSecrets: createInfoWarnErrorLogger(),
      emitStateEvent,
      prepareRuntimeSecretsSnapshot: prepareSnapshot,
    });
    const acceptTerminalConfig = vi.fn();
    const commitRuntimePolicy = vi.fn();
    const reloader = startManagedGatewayConfigReloader({
      initialConfig,
      readSnapshot: vi.fn(async () => createValidConfigSnapshot(nextConfig, "hash-next")) as never,
      subscribeToWrites: captureConfigWriteListener(writeListenerRef),
      getState: () =>
        createDefaultGatewayReloadState({
          cronState: createTestCronState(),
        }),
      activateRuntimeSecrets,
      commitRuntimePolicy,
      acceptTerminalConfig,
    });
    await reloader.ready;
    const registeredWriteListener = writeListenerRef.current;
    assert(registeredWriteListener, "Expected config write listener to be registered");

    try {
      const application = publishConfigWrite(
        registeredWriteListener,
        configWrite(nextConfig, "hash-next"),
      );
      await vi.advanceTimersByTimeAsync(0);
      await application;

      expect(prepareSnapshot).toHaveBeenCalledTimes(3);
      expect(prepareSnapshot).toHaveBeenCalledWith(expect.objectContaining({ config: nextConfig }));
      expect(emitStateEvent).not.toHaveBeenCalled();
      expect(getActiveSecretsRuntimeSnapshot()?.sourceConfig).toEqual(nextConfig);
      expect(acceptTerminalConfig).toHaveBeenCalledWith({ retireRejectedRestart: true });
      expect(commitRuntimePolicy).toHaveBeenCalledWith(nextConfig);
    } finally {
      await reloader.stop();
    }
  });

  it("refreshes owner refs when only the resolved source snapshot changes", async () => {
    await prepareSharedAuthStoreOwnership();
    const authAgentDir = "/tmp/openclaw-source-only-auth-owner";
    const authProfileId = "openai:source-only";
    const authOwnerId = resolveAuthProfileSecretOwnerId({
      agentDir: authAgentDir,
      profileId: authProfileId,
    });
    const firstRef = { source: "env" as const, provider: "default", id: "TTS_FIRST" };
    const secondRef = { source: "env" as const, provider: "default", id: "TTS_SECOND" };
    const thirdRef = { source: "env" as const, provider: "default", id: "TTS_THIRD" };
    const fourthRef = { source: "env" as const, provider: "default", id: "TTS_FOURTH" };
    const sourceConfig = (ref: typeof firstRef): OpenClawConfig => ({
      gateway: { reload: {} },
      tts: { providers: { elevenlabs: { apiKey: ref } } },
    });
    const runtimeConfig: OpenClawConfig = {
      gateway: { reload: {} },
      tts: { providers: { elevenlabs: { apiKey: String(42) } } },
    };
    const ttsContractDigest = "tts-source-only-contract";
    const ttsOwner = (suffix: string) => ({
      ownerKind: "capability" as const,
      ownerId: "tts",
      refKeys: [`env:default:TTS_${suffix}`],
      contractDigest: ttsContractDigest,
    });
    const secretOwners = (suffix: string) => [
      ttsOwner(suffix),
      {
        ownerKind: "account" as const,
        ownerId: authOwnerId,
        refKeys: [`env:default:AUTH_${suffix}`],
      },
    ];
    const authStores = (suffix: string) => [
      {
        agentDir: authAgentDir,
        store: {
          version: 1,
          profiles: {
            [authProfileId]: {
              type: "api_key" as const,
              provider: "openai",
              key: String(42),
              keyRef: { source: "env" as const, provider: "default", id: `AUTH_${suffix}` },
            },
          },
        },
      },
    ];
    const initialSourceConfig = sourceConfig(firstRef);
    const nextSourceConfig = sourceConfig(secondRef);
    const activeWarning = {
      code: "SECRETS_OWNER_UNAVAILABLE" as const,
      path: "tts.providers.elevenlabs.apiKey",
      message: "Text-to-speech remains unavailable.",
    };
    activateSecretsRuntimeSnapshot(
      makePreparedSecretsSnapshot(initialSourceConfig, {
        config: runtimeConfig,
        authStores: authStores("FIRST"),
        warnings: [activeWarning],
        degradedOwners: [
          {
            ownerKind: "capability",
            ownerId: "tts",
            state: "unavailable",
            paths: ["tts.providers.elevenlabs.apiKey"],
            refKeys: ["env:default:TTS_FIRST"],
            reason: "secret reference was not found",
          },
          {
            ownerKind: "account",
            ownerId: authOwnerId,
            state: "unavailable",
            paths: [`${authAgentDir}.auth-profiles.${authProfileId}.key`],
            refKeys: ["env:default:AUTH_FIRST"],
            reason: "secret provider failed",
          },
        ],
        secretOwners: secretOwners("FIRST"),
      }),
    );
    const writeListenerRef = createConfigWriteListenerRef();
    const activateRuntimeSecrets = createMockRuntimeSecretsActivator(async (config) =>
      makePreparedSecretsSnapshot(config, {
        config: runtimeConfig,
        authStores: authStores("SECOND"),
        secretOwners: secretOwners("SECOND"),
      }),
    );
    let persistedSourceConfig = initialSourceConfig;
    let persistedHash = "initial-source";
    const watcher = installWatcherMock();
    const initialPromoted = createDeferred();
    let supersededSource = createDeferred();
    const reloader = startManagedGatewayConfigReloader({
      initialConfig: runtimeConfig,
      initialCompareConfig: initialSourceConfig,
      readSnapshot: vi.fn(async () => ({
        ...createValidConfigSnapshot(persistedSourceConfig, persistedHash),
        resolved: runtimeConfig,
        runtimeConfig,
        config: runtimeConfig,
      })) as never,
      subscribeToWrites: captureConfigWriteListener(writeListenerRef),
      prepareConfigCandidate: async ({ runtimeConfig: candidateRuntime }) => ({
        runtimeConfig: candidateRuntime,
        compareConfig: candidateRuntime,
      }),
      activateRuntimeSecrets,
      promoteSnapshot: async (snapshot) => {
        if (snapshot.hash === "initial-source") {
          initialPromoted.resolve();
        }
        return true;
      },
      logReload: {
        info: (message) => {
          if (message.startsWith("config reload superseded:")) {
            supersededSource.resolve();
          }
        },
        warn: vi.fn(),
        error: vi.fn(),
      },
    });
    await reloader.ready;

    try {
      const listener = writeListenerRef.current;
      assert(listener, "Expected config write listener to be registered");
      const publishSourceWrite = (notification: ConfigWriteNotification) => {
        persistedSourceConfig = notification.sourceConfig;
        persistedHash = notification.persistedHash;
        return publishConfigWrite(listener, notification);
      };
      expect(watcher.adapter.start).toHaveBeenCalledOnce();
      watcher.emit("change", "/tmp/openclaw.json");
      await initialPromoted.promise;
      expect(activateRuntimeSecrets.prepareSnapshot).not.toHaveBeenCalled();

      const unrelatedSourceConfig = {
        ...initialSourceConfig,
        logging: { level: "info" as const },
      };
      const unrelatedWrite = publishSourceWrite(
        createConfigWriteNotification(
          unrelatedSourceConfig,
          "same-secrets-new-source",
          1,
          "same-runtime",
          "same-secrets-new-source",
          { runtimeConfig },
        ),
      );
      await unrelatedWrite;

      expect(activateRuntimeSecrets.prepareSnapshot).not.toHaveBeenCalled();
      expect(getActiveSecretsRuntimeSnapshot()?.sourceConfig).toEqual(unrelatedSourceConfig);
      expect(getActiveSecretsRuntimeSnapshot()?.warnings).toEqual([activeWarning]);
      expect(getActiveSecretsRuntimeSnapshot()?.secretOwners).toEqual(secretOwners("FIRST"));

      const nextSourceWrite = publishSourceWrite(
        createConfigWriteNotification(
          nextSourceConfig,
          "same-runtime-next-source",
          2,
          "same-runtime",
          "next-source",
          { runtimeConfig },
        ),
      );
      await nextSourceWrite;

      expect(activateRuntimeSecrets.prepareSnapshot.mock.calls[0]?.[0]).toMatchObject({
        includeAuthStoreRefs: true,
      });
      expect(listActiveDegradedSecretOwners()).toEqual([]);
      expect(getActiveSecretsRuntimeSnapshot()?.secretOwners).toEqual(secretOwners("SECOND"));
      expect(
        getActiveSecretsRuntimeSnapshot()?.authStores[0]?.store.profiles[authProfileId],
      ).toMatchObject({
        key: String(42),
        keyRef: { source: "env", provider: "default", id: "AUTH_SECOND" },
      });
      expect(
        classifySecretOwnerDegradationState({
          ownerKind: "capability",
          ownerId: "tts",
          refs: [secondRef],
          config: nextSourceConfig,
          contractDigest: ttsContractDigest,
        }),
      ).toBe("stale");

      activateRuntimeSecrets.prepareSnapshot.mockImplementationOnce(async ({ config }) =>
        makePreparedSecretsSnapshot(config, {
          config: { ...runtimeConfig, logging: { level: "debug" } },
          secretOwners: [ttsOwner("THIRD")],
        }),
      );
      supersededSource = createDeferred();
      const changedResolution = publishSourceWrite(
        createConfigWriteNotification(
          sourceConfig(thirdRef),
          "changed-second-resolution",
          2,
          "same-runtime",
          "changed-second-resolution",
          { runtimeConfig },
        ),
      );
      await supersededSource.promise;

      expect(getActiveSecretsRuntimeSnapshot()?.secretOwners).toEqual(secretOwners("SECOND"));

      const { promise: preparationStarted, resolve: markPreparationStarted } = createDeferred();
      const { promise: preparationGate, resolve: releasePreparation } = createDeferred();
      activateRuntimeSecrets.prepareSnapshot.mockImplementationOnce(async ({ config }) => {
        markPreparationStarted?.();
        await preparationGate;
        return makePreparedSecretsSnapshot(config, {
          config: runtimeConfig,
          secretOwners: [ttsOwner("THIRD")],
        });
      });
      supersededSource = createDeferred();
      const supersededWrite = publishSourceWrite(
        createConfigWriteNotification(
          sourceConfig(thirdRef),
          "superseded-source-owner",
          3,
          "same-runtime",
          "superseded-source-owner",
          { runtimeConfig },
        ),
      );
      await expect(changedResolution).resolves.toBe("superseded");
      await preparationStarted;

      const concurrentSourceConfig = sourceConfig(fourthRef);
      persistedSourceConfig = concurrentSourceConfig;
      persistedHash = "concurrent-source-owner";
      activateSecretsRuntimeSnapshot(
        makePreparedSecretsSnapshot(concurrentSourceConfig, {
          config: runtimeConfig,
          secretOwners: [
            { ownerKind: "capability", ownerId: "tts", refKeys: ["env:default:TTS_FOURTH"] },
          ],
        }),
      );
      releasePreparation();
      await supersededSource.promise;

      expect(getActiveSecretsRuntimeSnapshot()?.sourceConfig).toEqual(concurrentSourceConfig);
      expect(getActiveSecretsRuntimeSnapshot()?.secretOwners).toEqual([
        { ownerKind: "capability", ownerId: "tts", refKeys: ["env:default:TTS_FOURTH"] },
      ]);
      expectCalls(0, hoisted.resetSkillSnapshotConfigFingerprintCache, hoisted.applyLoggingConfig);
      await reloader.stop();
      await expect(supersededWrite).resolves.toBe("stopped");
    } finally {
      await reloader.stop();
      watcher.restore();
    }
  });

  it("rejects ownerless irreversible plans but applies safe hot plans", async () => {
    const initialConfig: OpenClawConfig = {
      gateway: {
        port: 18789,
        reload: {},
        terminal: { enabled: true },
      },
      hooks: {
        enabled: true,
        token: "token-oversized",
        gmail: { account: "old@example.com" },
      },
      logging: { level: "info" },
    };
    const terminalPolicy = createTerminalLaunchPolicy(initialConfig);
    const prepareTerminalConfig = vi.fn((plan: GatewayReloadPlan, nextConfig: OpenClawConfig) => {
      terminalPolicy.prepareConfig(nextConfig, { restartPending: plan.restartGateway });
    });
    const reconcileRuntimePolicy = vi.fn();
    const setState = vi.fn();
    const promoted = createDeferred();
    const promoteSnapshot = vi.fn(async () => {
      promoted.resolve();
      return true;
    });
    const logReload = createInfoWarnErrorLogger();
    const writer = createDirectConfigWriteFixture(initialConfig);
    const activateRuntimeSecrets = createMockRuntimeSecretsActivator();
    const reloader = startManagedGatewayConfigReloader({
      initialConfig,
      readSnapshot: writer.readSnapshot,
      promoteSnapshot: promoteSnapshot as never,
      subscribeToWrites: writer.subscribeToWrites,
      setState,
      logReload,
      activateRuntimeSecrets,
      prepareTerminalConfig,
      reconcileRuntimePolicy,
      commitRuntimePolicy: terminalPolicy.commitConfig,
      acceptTerminalConfig: terminalPolicy.acceptConfig,
      restartRecoveryAvailable: false,
    });
    await reloader.ready;
    let revision = 0;
    const writeConfig = (config: OpenClawConfig, hash: string) => {
      const listener = writer.ref.current;
      assert(listener, "Expected config write listener to be registered");
      return publishConfigWrite(listener, configWrite(config, hash, ++revision));
    };

    try {
      const rejectedConfigs = [
        {
          label: "restart",
          config: {
            ...initialConfig,
            gateway: { ...initialConfig.gateway, port: 18790, terminal: { enabled: false } },
          },
          surface: "gateway restart",
        },
        {
          label: "plugin",
          config: { ...initialConfig, plugins: { enabled: true } },
          surface: "irreversible hot reload",
        },
        {
          label: "cron",
          config: { ...initialConfig, cron: { enabled: true } },
          surface: "irreversible hot reload",
        },
        {
          label: "gmail",
          config: {
            ...initialConfig,
            hooks: { ...initialConfig.hooks, gmail: { account: "test@example.com" } },
          },
          surface: "irreversible hot reload",
        },
      ] satisfies Array<{ label: string; config: OpenClawConfig; surface: string }>;

      for (const testCase of rejectedConfigs) {
        const application = writeConfig(testCase.config, `${testCase.label}-unsupported`);
        await application;

        expect(prepareTerminalConfig).not.toHaveBeenCalled();
        expect(reconcileRuntimePolicy).not.toHaveBeenCalled();
        expect(activateRuntimeSecrets.prepareSnapshot).not.toHaveBeenCalled();
        expect(setState).not.toHaveBeenCalled();
        expect(promoteSnapshot).not.toHaveBeenCalled();
        expect(logReload.error).toHaveBeenCalledWith(
          expect.stringContaining(
            `config reload requires a managed gateway restart owner for ${testCase.surface}`,
          ),
        );
        expect(terminalPolicy.isEnabled()).toBe(true);
        logReload.error.mockClear();
      }

      const safeConfig: OpenClawConfig = {
        ...initialConfig,
        gateway: { ...initialConfig.gateway, terminal: { enabled: false } },
        logging: { level: "debug" },
      };
      const application = writeConfig(safeConfig, "safe-reload");
      await application;

      await promoted.promise;
      expectCalls(1, prepareTerminalConfig, reconcileRuntimePolicy, promoteSnapshot);
      expect(logReload.error).not.toHaveBeenCalled();
      expect(getActiveSecretsRuntimeSnapshot()?.config).toEqual(safeConfig);
      expect(terminalPolicy.isEnabled()).toBe(false);
    } finally {
      await reloader.stop();
    }
  });

  it.each([
    { kind: "sandboxed", cronCleanupFails: false },
    { kind: "disabled", cronCleanupFails: true },
  ] as const)(
    "preserves terminals when a failed $kind restriction is replaced (cron cleanup fails: $cronCleanupFails)",
    async ({ kind, cronCleanupFails }) => {
      vi.useFakeTimers();
      const clock = createGatewaySchedulerClock();
      const scheduler = createTestGatewayScheduler(clock.clock);
      const initialConfig: OpenClawConfig = {
        gateway: { reload: {}, terminal: { enabled: true } },
      };
      const disabledConfig: OpenClawConfig = {
        gateway: { reload: {}, terminal: { enabled: false } },
      };
      const rejectedConfig: OpenClawConfig =
        kind === "disabled"
          ? disabledConfig
          : {
              ...initialConfig,
              agents: { defaults: { sandbox: { mode: "all" } } },
            };
      const policy = createTerminalLaunchPolicy(initialConfig);
      const livePty = makeFakePty();
      const pendingPty = makeFakePty();
      const spawnStarted = createDeferred();
      const releaseSpawn = createDeferred();
      const manager = new TerminalSessionManager({
        emit: vi.fn(),
        spawn: async ({ cwd }) => {
          if (cwd === "/pending") {
            spawnStarted.resolve();
            await releaseSpawn.promise;
            return pendingPty;
          }
          return livePty;
        },
      });
      expectTerminalOpen(await manager.open(baseOpenRequest()));
      const pending = manager.open(
        baseOpenRequest({ owner: { kind: "conn", connId: "conn-2" }, cwd: "/pending" }),
      );
      await spawnStarted.promise;
      activateSecretsRuntimeSnapshot(makePreparedSecretsSnapshot(initialConfig));
      const writer = createDirectConfigWriteFixture(initialConfig);
      const writeListenerRef = writer.ref;
      const stopAndDrain = vi.fn(async () => {
        throw new Error("cron cleanup failed after publication");
      });
      let state: Parameters<ReloadHandlerParams["setState"]>[0] = createDefaultGatewayReloadState();
      state.cronState.cron.stopAndDrain = stopAndDrain;
      const setState = vi
        .fn((nextState: typeof state) => {
          state = nextState;
        })
        .mockImplementationOnce(() => {
          throw new Error("runtime publication refused");
        });
      const { requestRecoveryRestart, restartEmitted } = createRecoveryRestartMock();
      const reloader = startManagedGatewayConfigReloader({
        scheduler,
        initialConfig,
        readSnapshot: writer.readSnapshot,
        subscribeToWrites: writer.subscribeToWrites,
        getState: () => state,
        setState,
        prepareTerminalConfig: (plan, config) =>
          policy.prepareConfig(config, { restartPending: plan.restartGateway }),
        reconcileRuntimePolicy: () =>
          manager.closeDisallowedAgents((agentId) => policy.resolve(agentId).ok),
        commitRuntimePolicy: policy.commitConfig,
        acceptTerminalConfig: policy.acceptConfig,
        requestRecoveryRestart,
      });
      await reloader.ready;
      const writeConfig = (config: OpenClawConfig, revision: number) => {
        if (!writeListenerRef.current) {
          throw new Error("Expected managed config writer");
        }
        return publishConfigWrite(
          writeListenerRef.current,
          createConfigWriteNotification(
            config,
            `terminal-disable-${revision}`,
            revision,
            `runtime-${revision}`,
            `source-${revision}`,
          ),
        );
      };

      try {
        const rejected = writeConfig(rejectedConfig, 1);
        await clock.wake();
        await expect(rejected).resolves.toBe("failed");
        expect(policy.resolve()).toMatchObject({ ok: false, block: { kind } });
        expect(livePty.killed).toBe(false);
        expect(manager.size).toBe(1);
        releaseSpawn.resolve();
        expectTerminalOpen(await pending);
        expect(pendingPty.killed).toBe(false);
        expect(manager.size).toBe(2);

        const recovered = writeConfig(
          {
            gateway: { ...initialConfig.gateway, terminal: { enabled: true, shell: "/bin/bash" } },
          },
          2,
        );
        await clock.wake();
        await expect(recovered).resolves.toBe("applied");
        expect(livePty.killed).toBe(false);
        expect(pendingPty.killed).toBe(false);
        expect(manager.size).toBe(2);
        expect(policy.resolve().ok).toBe(true);

        const accepted = writeConfig(
          { ...disabledConfig, ...(cronCleanupFails ? { cron: { enabled: true } } : {}) },
          3,
        );
        await clock.wake();
        await expect(accepted).resolves.toBe(
          cronCleanupFails ? "applied-restart-required" : "applied",
        );
        expect(livePty.killed).toBe(true);
        expect(pendingPty.killed).toBe(true);
        expect(manager.size).toBe(0);
        expect(policy.isEnabled()).toBe(false);
        expect(stopAndDrain).toHaveBeenCalledTimes(cronCleanupFails ? 1 : 0);
        if (cronCleanupFails) {
          await vi.advanceTimersByTimeAsync(500);
          await restartEmitted;
        }
        expect(requestRecoveryRestart).toHaveBeenCalledTimes(cronCleanupFails ? 1 : 0);
      } finally {
        releaseSpawn.resolve();
        await pending;
        manager.disposeAll();
        await reloader.stop();
        await scheduler.stop();
      }
    },
  );

  it("retires terminal restrictions after restart secrets preflight rejects and config reverts", async () => {
    vi.useFakeTimers();
    const { clock, scheduler } = createConfigReloadTestClock();
    const initialConfig = {
      gateway: {
        port: 18789,
        reload: {},
        terminal: { enabled: true },
      },
    } as OpenClawConfig;
    const rejectedConfig = {
      gateway: {
        port: 18790,
        reload: {},
        terminal: { enabled: false },
      },
    } as OpenClawConfig;
    const writer = createDirectConfigWriteFixture(initialConfig);
    const writeListenerRef = writer.ref;
    const terminalPolicy = createTerminalLaunchPolicy(initialConfig);
    const expectedReloadError = "config reload failed: Error: restart secrets preflight failed";
    const { promise: reloadFailed, resolve: recordReloadFailure } = createDeferred();
    const { promise: restartRetired, resolve: recordRestartRetired } = createDeferred();
    const logReload = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn((message: string) => {
        if (message.split("\n", 1)[0] === expectedReloadError) {
          recordReloadFailure?.();
        }
      }),
    };
    const acceptTerminalConfig = (options: { retireRejectedRestart: boolean }) => {
      terminalPolicy.acceptConfig(options);
      if (options.retireRejectedRestart) {
        recordRestartRetired?.();
      }
    };
    const activateRuntimeSecrets = createMockRuntimeSecretsActivator(async (config) => {
      if (config.gateway?.port === rejectedConfig.gateway?.port) {
        throw new Error("restart secrets preflight failed");
      }
      return makePreparedSecretsSnapshot(config);
    });
    const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
    activateSecretsRuntimeSnapshot(makePreparedSecretsSnapshot(initialConfig));
    const reloader = startManagedGatewayConfigReloader({
      scheduler,
      initialConfig,
      readSnapshot: writer.readSnapshot,
      subscribeToWrites: writer.subscribeToWrites,
      logReload,
      activateRuntimeSecrets,
      prepareTerminalConfig: (plan, nextConfig) => {
        terminalPolicy.prepareConfig(nextConfig, { restartPending: plan.restartGateway });
      },
      commitRuntimePolicy: terminalPolicy.commitConfig,
      acceptTerminalConfig,
      requestRecoveryRestart,
    });
    await reloader.ready;
    const registeredWriteListener = writeListenerRef.current;
    assert(registeredWriteListener, "Expected config write listener to be registered");

    try {
      registeredWriteListener(configWrite(rejectedConfig, "rejected-restart"));
      await clock.wake();
      await reloadFailed;

      expect(terminalPolicy.isEnabled()).toBe(false);
      expect(logReload.error).toHaveBeenCalledWith(configReloadFailureLine(expectedReloadError));
      expect(requestRecoveryRestart).not.toHaveBeenCalled();

      registeredWriteListener(configWrite(initialConfig, "accepted-revert", 2));
      await clock.wake();
      await restartRetired;

      expect(terminalPolicy.isEnabled()).toBe(true);
    } finally {
      await reloader.stop();
    }
  });

  it("does not emit a restart after shared-generation ownership rejects the candidate", async () => {
    const harness = await createManagedRestartSequenceHarness({
      invalidateGenerationOnReconcile: true,
    });

    try {
      const reloadError = harness.nextReloadError();
      harness.writeConfig(harness.deferredConfig, "stale-generation-restart", 1);

      await expect(reloadError).resolves.toEqual(
        configReloadFailureLine(
          "config reload failed: GatewayHotReloadStaleSecretsError: runtime secrets changed while config hot reload was deferred",
        ),
      );
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
      expect({
        current: harness.sharedGatewaySessionGenerationState.current,
        required: harness.sharedGatewaySessionGenerationState.required,
      }).toEqual({ current: "concurrent-generation", required: null });
    } finally {
      await harness.reloader.stop();
    }
  });

  it.each(["config restart", "hot recovery", "hot successor"] as const)(
    "cancels a deferred %s when a newer config fails required SecretRef preflight",
    async (kind) => {
      vi.useFakeTimers();
      const { clock, scheduler } = createConfigReloadTestClock();
      const harness = await createManagedRestartSequenceHarness({ scheduler });
      const configA: OpenClawConfig =
        kind !== "hot recovery"
          ? harness.deferredConfig
          : {
              ...harness.initialConfig,
              agents: {
                defaults: { workspace: autoCleanupTempDirs.make("openclaw-reload-recovery-") },
              },
            };
      if (kind === "hot recovery") {
        hoisted.refreshContextWindowCache.mockRejectedValueOnce(new Error("context reload failed"));
      }
      const hotSuccessor = kind === "hot successor";
      const invalidConfig = hotSuccessor ? harness.invalidHotConfig : harness.invalidConfig;
      if (hotSuccessor) {
        expect(buildGatewayReloadPlan(diffConfigPaths(configA, invalidConfig)).restartGateway).toBe(
          false,
        );
      }
      const missingToken = hotSuccessor ? "MISSING_HOT_TOKEN" : "MISSING_RESTART_TOKEN";
      const appliedHash = getRuntimeConfigAppliedHash();
      hoisted.activeAgentRunCount.value = 1;

      try {
        const deferredPromotion = harness.nextPromotion();
        harness.writeConfig(configA, "deferred-a", 1);
        await clock.wake();
        await expect(deferredPromotion).resolves.toBe("deferred-a");
        expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
        expect(harness.reloader.isConfigReloadSettled()).toBe(false);

        const reloadError = harness.nextReloadError();
        harness.writeConfig(invalidConfig, "invalid-b", 2);
        await clock.wake();
        await expect(reloadError).resolves.toEqual(
          configReloadFailureLine(
            `config reload failed: Error: required SecretRef ${missingToken} is unavailable`,
          ),
        );

        expect(harness.activateRuntimeSecrets.prepareSnapshot.mock.calls[0]?.[0].config).toEqual(
          configA,
        );
        expect(harness.activateRuntimeSecrets.prepareSnapshot.mock.calls[1]?.[0].config).toEqual(
          invalidConfig,
        );
        expect(harness.terminalPolicy.isEnabled()).toBe(hotSuccessor);
        expect(harness.promoteSnapshot.mock.calls.map(([snapshot]) => snapshot.hash)).not.toContain(
          "invalid-b",
        );

        hoisted.activeAgentRunCount.value = 0;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
        expect(harness.reloader.isConfigReloadSettled()).toBe(false);

        const acceptedConfig: OpenClawConfig = { ...configA, logging: { level: "debug" } };
        const acceptedPromotion = harness.nextPromotion();
        harness.writeConfig(acceptedConfig, "accepted-a-plus-logging", 3);
        await clock.wake();
        await expect(acceptedPromotion).resolves.toBe("accepted-a-plus-logging");
        await clock.wake();
        await vi.advanceTimersByTimeAsync(500);
        expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
        expect(harness.reloader.isConfigReloadSettled()).toBe(false);
        expect(getRuntimeConfigAppliedHash()).toBe(appliedHash);
        expect(harness.terminalPolicy.isEnabled()).toBe(hotSuccessor);
        expect(harness.logReload.warn).toHaveBeenCalledWith(
          expect.stringContaining("previously accepted config still requires a Gateway restart"),
        );
      } finally {
        hoisted.activeAgentRunCount.value = 0;
        await harness.reloader.stop();
      }
    },
  );

  it("keeps unchanged config unsettled until metadata hot replacement completes", async () => {
    vi.useFakeTimers();
    const watcher = installWatcherMock();
    const config: OpenClawConfig = { gateway: { reload: {} } };
    const started = createDeferred();
    const release = createDeferred();
    const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
    const reloadPlugins = vi.fn<ReloadHandlerParams["reloadPlugins"]>(async (params) => {
      started.resolve();
      await release.promise;
      await params.commitRuntime();
      return makePluginReloadResult({
        runtime: { operationId: params.pluginLifecycle!.operationId, generation: 2, pluginIds: [] },
      });
    });
    const reloader = startManagedGatewayConfigReloader({
      initialConfig: config,
      readSnapshot: vi.fn(async () => createValidConfigSnapshot(config, "same")),
      subscribeToWrites: captureConfigWriteListener(createConfigWriteListenerRef()),
      reloadPlugins,
      requestRecoveryRestart,
    });
    await reloader.ready;
    try {
      expect(reloader.isConfigReloadSettled()).toBe(true);
      const application = reloader.applyPluginLifecycleChange({
        config,
        pluginIds: [],
        reason: "metadata",
      });
      expect(reloader.isConfigReloadSettled()).toBe(false);
      await started.promise;
      expect(reloader.isConfigReloadSettled()).toBe(false);
      release.resolve();
      await application;
      expect(reloader.isConfigReloadSettled()).toBe(true);
      expect(reloadPlugins).toHaveBeenCalledOnce();
      expect(requestRecoveryRestart).not.toHaveBeenCalled();
      watcher.emit("change", "/tmp/openclaw.json");
      await vi.advanceTimersByTimeAsync(300);
      await waitForFast(() => expect(reloader.isConfigReloadSettled()).toBe(true));
      expect(reloadPlugins).toHaveBeenCalledOnce();
      expect(reloader.isConfigReloadSettled()).toBe(true);
    } finally {
      release.resolve();
      await reloader.stop();
      watcher.restore();
    }
  });

  it("stops managed config reload while its Gateway admission is suspended", async () => {
    vi.useFakeTimers();
    const harness = await createManagedRestartSequenceHarness();
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension).not.toBeNull();
    let stopping: Promise<void> | undefined;
    try {
      harness.writeConfig(harness.deferredConfig, "suspended-restart", 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(harness.activateRuntimeSecrets.prepareSnapshot).not.toHaveBeenCalled();
      let stopped = false;
      stopping = harness.reloader.stop().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      await stopping;
      expect(stopped).toBe(true);

      suspension?.rollback();
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.activateRuntimeSecrets.prepareSnapshot).not.toHaveBeenCalled();
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
      expect(harness.promoteSnapshot).not.toHaveBeenCalled();
      expect(harness.reloader.isConfigReloadSettled()).toBe(false);
      expect(harness.logReload.error).not.toHaveBeenCalled();
    } finally {
      suspension?.rollback();
      await (stopping ?? harness.reloader.stop());
    }
  });

  it.each(["completion", "AbortError"] as const)(
    "joins admitted config restart %s after managed shutdown starts",
    async (outcome) => {
      vi.useFakeTimers();
      const harness = await createManagedRestartSequenceHarness();
      const { promise: preflightStarted, resolve: markPreflightStarted } = createDeferred();
      const { promise: preflightBlocked, resolve: releasePreflight } = createDeferred();
      harness.activateRuntimeSecrets.prepareSnapshot.mockImplementationOnce(async ({ config }) => {
        markPreflightStarted?.();
        await preflightBlocked;
        if (outcome === "AbortError") {
          const error = new Error("admitted secret read aborted");
          error.name = "AbortError";
          throw error;
        }
        return makePreparedSecretsSnapshot(config);
      });

      try {
        expect(harness.reloader.isConfigReloadSettled()).toBe(true);
        harness.writeConfig(harness.deferredConfig, "shutdown-restart", 1);
        expect(harness.reloader.isConfigReloadSettled()).toBe(false);
        await vi.advanceTimersByTimeAsync(0);
        await preflightStarted;
        expect(harness.reloader.isConfigReloadSettled()).toBe(false);

        let stopped = false;
        const stopPromise = harness.reloader.stop().then(() => {
          stopped = true;
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(stopped).toBe(false);
        expect(harness.reloader.isConfigReloadSettled()).toBe(false);
        releasePreflight?.();
        await stopPromise;
        expect(harness.reloader.isConfigReloadSettled()).toBe(false);

        expectCalls(0, harness.requestRecoveryRestart, harness.promoteSnapshot);
        if (outcome === "AbortError") {
          expect(harness.logReload.error).toHaveBeenCalledWith(
            configReloadFailureLine(
              "config reload failed: AbortError: admitted secret read aborted",
            ),
          );
        }
      } finally {
        releasePreflight?.();
        await harness.reloader.stop();
      }
    },
  );

  it("revalidates canonical SecretRefs instead of trusting direct-write runtime literals", async () => {
    vi.useFakeTimers();
    const harness = await createManagedRestartSequenceHarness();
    const resolvedRuntimeConfig = {
      ...harness.deferredConfig,
      logging: { level: "info" },
      gateway: {
        ...harness.deferredConfig.gateway,
        auth: { mode: "token" as const, token: "resolved-restart-token" },
      },
    } as OpenClawConfig;
    harness.setSecretUnavailable("RESTART_A_TOKEN");

    try {
      const reloadError = harness.nextReloadError();
      harness.writeConfig(
        harness.deferredConfig,
        "direct-runtime-literal",
        1,
        resolvedRuntimeConfig,
      );
      await vi.advanceTimersByTimeAsync(0);

      await expect(reloadError).resolves.toEqual(
        configReloadFailureLine(
          "config reload failed: Error: required SecretRef RESTART_A_TOKEN is unavailable",
        ),
      );
      expect(harness.activateRuntimeSecrets.prepareSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {
            ...resolvedRuntimeConfig,
            gateway: harness.deferredConfig.gateway,
          },
        }),
      );
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
    } finally {
      await harness.reloader.stop();
    }
  });

  it.each(["absent", "during acceptance"])(
    "revalidates restart secrets after held promotion and an explicit reapply (watcher readiness: %s)",
    async (readiness) => {
      vi.useFakeTimers();
      const harness = await createManagedRestartSequenceHarness();
      if (readiness === "during acceptance") {
        harness.acceptTerminalConfig.mockImplementationOnce((acceptance) => {
          harness.terminalPolicy.acceptConfig(acceptance);
          harness.watcher.emit("ready");
        });
      }
      const leaseClock = createPluginLifecycleLeaseTestClock();
      const promotionGate = createDeferred();
      const promote = harness.promoteSnapshot.getMockImplementation();
      assert.isDefined(promote);
      harness.promoteSnapshot.mockImplementationOnce(async (...args) => {
        const accepted = await promote(...args);
        await promotionGate.promise;
        return accepted;
      });
      hoisted.activeAgentRunCount.value = 1;

      try {
        const promotion = harness.nextPromotion();
        harness.writeConfig(harness.deferredConfig, "deferred-emission-preflight", 1);
        await vi.advanceTimersByTimeAsync(0);
        await leaseClock.waitFor(promotion);

        harness.setSecretUnavailable("RESTART_A_TOKEN");
        expect(getActiveGatewayRootWorkCount()).toBeGreaterThan(0);
        hoisted.activeAgentRunCount.value = 0;
        await vi.advanceTimersByTimeAsync(500);
        expect(harness.assertRestartReady).not.toHaveBeenCalled();
        expect(harness.logReload.warn).not.toHaveBeenCalledWith(
          "gateway restart preparation failed; reapply the config or restart the Gateway manually",
        );
        expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
        hoisted.activeAgentRunCount.value = 1;
        promotionGate.resolve();
        await leaseClock.waitForFirstLease();
        expect(harness.assertRestartReady).not.toHaveBeenCalled();
        hoisted.activeAgentRunCount.value = 0;
        const restartRefused = harness.nextReloadWarning(
          "gateway restart preparation failed; reapply the config or restart the Gateway manually",
        );
        await vi.advanceTimersByTimeAsync(500);
        await leaseClock.waitFor(restartRefused);
        expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
        expect(harness.assertRestartReady).toHaveBeenCalledOnce();
        expect(harness.logReload.warn).toHaveBeenCalledWith(
          expect.stringContaining("gateway restart preflight failed"),
        );

        harness.setSecretAvailable("RESTART_A_TOKEN");
        await vi.advanceTimersByTimeAsync(1_000);
        expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
        const reapplied = harness.nextPromotion();
        harness.writeConfig(harness.deferredConfig, "explicit-emission-reapply", 2);
        await vi.advanceTimersByTimeAsync(0);
        await leaseClock.waitFor(reapplied);
        await vi.advanceTimersByTimeAsync(500);
        await leaseClock.waitFor(harness.restartEmitted);
        expect(harness.requestRecoveryRestart).toHaveBeenCalledOnce();
        expect(harness.assertRestartReady).toHaveBeenCalledTimes(2);
        expect(harness.activateRuntimeSecrets.prepareSnapshot).toHaveBeenCalledTimes(5);
      } finally {
        promotionGate.resolve();
        hoisted.activeAgentRunCount.value = 0;
        await harness.reloader.stop();
      }
    },
  );

  it("supersedes a blocked emission preflight without signaling", async () => {
    vi.useFakeTimers();
    const { clock, scheduler } = createConfigReloadTestClock();
    const harness = await createManagedRestartSequenceHarness({ scheduler });
    const leaseClock = createPluginLifecycleLeaseTestClock();
    const { promise: emissionPreflightStarted, resolve: recordEmissionPreflightStarted } =
      createDeferred();
    const { promise: emissionPreflightGate, resolve: releaseEmissionPreflight } = createDeferred();
    const originalActivateRuntimeSecrets =
      harness.activateRuntimeSecrets.prepareSnapshot.getMockImplementation();
    if (!originalActivateRuntimeSecrets) {
      throw new Error("Expected managed secrets activation implementation");
    }
    let restartCheckCount = 0;
    harness.activateRuntimeSecrets.prepareSnapshot.mockImplementation(async (...args) => {
      if (++restartCheckCount === 2) {
        recordEmissionPreflightStarted?.();
        await emissionPreflightGate;
      }
      return await originalActivateRuntimeSecrets(...args);
    });
    hoisted.activeAgentRunCount.value = 1;

    try {
      const deferredPromotion = harness.nextPromotion();
      harness.writeConfig(harness.deferredConfig, "deferred-a", 1);
      const deferredAdvance = clock.wake();
      await expect(deferredPromotion).resolves.toBe("deferred-a");
      await deferredAdvance;

      hoisted.activeAgentRunCount.value = 0;
      const emissionAdvance = vi.advanceTimersByTimeAsync(500);
      await emissionPreflightStarted;

      harness.writeConfig(harness.invalidConfig, "invalid-b", 2);
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();

      releaseEmissionPreflight();
      await emissionAdvance;
      await leaseClock.waitFor(Promise.resolve(clock.wake()));
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
    } finally {
      releaseEmissionPreflight();
      hoisted.activeAgentRunCount.value = 0;
      await harness.reloader.stop();
    }
  });

  it("revalidates paused restart secrets before rearming an exact config revert", async () => {
    vi.useFakeTimers();
    const { clock, scheduler } = createConfigReloadTestClock();
    const harness = await createManagedRestartSequenceHarness({ scheduler });
    hoisted.activeAgentRunCount.value = 1;

    try {
      const deferredPromotion = harness.nextPromotion();
      harness.writeConfig(harness.deferredConfig, "deferred-a", 1);
      await clock.wake();
      await expect(deferredPromotion).resolves.toBe("deferred-a");

      const replacementError = harness.nextReloadError();
      harness.writeConfig(harness.invalidConfig, "invalid-b", 2);
      await clock.wake();
      await replacementError;
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();

      hoisted.activeAgentRunCount.value = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      harness.setSecretUnavailable("RESTART_A_TOKEN");

      const revalidationError = harness.nextReloadError();
      harness.writeConfig(harness.deferredConfig, "unavailable-revert-a", 3);
      await clock.wake();
      await expect(revalidationError).resolves.toEqual(
        configReloadFailureLine(
          "config reload failed: Error: required SecretRef RESTART_A_TOKEN is unavailable",
        ),
      );

      expect(harness.activateRuntimeSecrets.prepareSnapshot.mock.calls[2]?.[0].config).toEqual(
        harness.deferredConfig,
      );
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();
      expect(harness.promoteSnapshot.mock.calls.map(([snapshot]) => snapshot.hash)).not.toContain(
        "unavailable-revert-a",
      );
      expect(harness.terminalPolicy.isEnabled()).toBe(false);
    } finally {
      hoisted.activeAgentRunCount.value = 0;
      await harness.reloader.stop();
    }
  });

  it("lets a newer valid restart config replace the deferred restart owner", async () => {
    vi.useFakeTimers();
    const { clock, scheduler } = createConfigReloadTestClock();
    const harness = await createManagedRestartSequenceHarness({ scheduler });
    hoisted.activeAgentRunCount.value = 1;

    try {
      const deferredPromotion = harness.nextPromotion();
      harness.writeConfig(harness.deferredConfig, "deferred-a", 1);
      await clock.wake();
      await expect(deferredPromotion).resolves.toBe("deferred-a");

      const replacementPromotion = harness.nextPromotion();
      harness.writeConfig(harness.replacementConfig, "replacement-b", 2);
      await clock.wake();
      await expect(replacementPromotion).resolves.toBe("replacement-b");
      expect(harness.activateRuntimeSecrets.prepareSnapshot.mock.calls[1]?.[0].config).toEqual(
        harness.replacementConfig,
      );
      expect(harness.requestRecoveryRestart).not.toHaveBeenCalled();

      hoisted.activeAgentRunCount.value = 0;
      await vi.advanceTimersByTimeAsync(500);
      await harness.restartEmitted;

      expect(harness.requestRecoveryRestart.mock.calls).toEqual([
        ["config reload: gateway.bind", undefined],
      ]);
    } finally {
      hoisted.activeAgentRunCount.value = 0;
      await harness.reloader.stop();
    }
  });

  describe("deferred restart followed by a revert", () => {
    const withGateway = (base: OpenClawConfig, gateway: Partial<OpenClawConfig["gateway"]>) =>
      ({ ...base, gateway: { ...base.gateway, ...gateway } }) as OpenClawConfig;

    async function startHarness(
      options: Parameters<typeof createManagedRestartSequenceHarness>[0] = {},
    ) {
      vi.useFakeTimers();
      const { clock, scheduler } = createConfigReloadTestClock();
      const harness = await createManagedRestartSequenceHarness({ ...options, scheduler });
      return Object.assign(harness, { clock });
    }
    type RevertHarness = Awaited<ReturnType<typeof startHarness>>;

    async function deferPortRestart(
      afterWrite?: ConfigWriteNotification["afterWrite"],
    ): Promise<RevertHarness> {
      vi.mocked(loadInstalledPluginIndexInstallRecords).mockImplementation(async () =>
        createPluginInstallRecordMap(),
      );
      const harness = await startHarness();
      hoisted.activeAgentRunCount.value = 1;
      const promotion = harness.nextPromotion();
      const portEdit = withGateway(harness.initialConfig, { port: 18790 });
      harness.writeConfig(portEdit, "deferred-port", 1, portEdit, afterWrite);
      await harness.clock.wake();
      await expect(promotion).resolves.toBe("deferred-port");
      expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(0);
      expect(harness.reloader.isConfigReloadSettled()).toBe(false);
      return harness;
    }

    async function writeAndPromote(
      harness: RevertHarness,
      config: OpenClawConfig,
      hash: string,
      revision: number,
    ) {
      const promotion = harness.nextPromotion();
      harness.writeConfig(config, hash, revision);
      await harness.clock.wake();
      await expect(promotion).resolves.toBe(hash);
    }

    async function drainUntilRestart(harness: RevertHarness) {
      hoisted.activeAgentRunCount.value = 0;
      await vi.advanceTimersByTimeAsync(500);
      await waitForFast(() => expect(harness.requestRecoveryRestart).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(5_000);
    }

    async function expectNoRestartAfterDrain(harness: RevertHarness) {
      await waitForFast(() => expect(harness.reloader.isConfigReloadSettled()).toBe(true));
      hoisted.activeAgentRunCount.value = 0;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(0);
      expect(harness.reloader.isConfigReloadSettled()).toBe(true);
    }

    afterEach(() => {
      hoisted.activeAgentRunCount.value = 0;
      vi.mocked(loadInstalledPluginIndexInstallRecords).mockImplementation(async () => ({}));
    });

    it("keeps a pending port restart when a bind change after a hot edit is reverted", async () => {
      const harness = await deferPortRestart();
      try {
        const hot = {
          ...withGateway(harness.initialConfig, { port: 18790 }),
          logging: { level: "debug" as const },
        };
        await writeAndPromote(harness, hot, "hot", 2);
        await writeAndPromote(harness, withGateway(hot, { port: 18790, bind: "lan" }), "bind", 3);
        await writeAndPromote(harness, hot, "undo-bind", 4);
        await drainUntilRestart(harness);
        expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(1);
      } finally {
        await harness.reloader.stop();
      }
    });
    it.each(["plugin source changed", "gateway.port"])(
      "keeps writer restart intent (%s) across an intervening automatic port edit",
      async (reason) => {
        const harness = await deferPortRestart({ mode: "restart", reason });
        try {
          await writeAndPromote(
            harness,
            withGateway(harness.initialConfig, { port: 18791 }),
            "port-two",
            2,
          );
          await writeAndPromote(harness, harness.initialConfig, "revert", 3);
          await drainUntilRestart(harness);
          expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(1);
        } finally {
          await harness.reloader.stop();
        }
      },
    );

    it("restores the initial restart policy when the exact config is restored", async () => {
      const harness = await startHarness();
      try {
        hoisted.activeAgentRunCount.value = 1;
        const initial = harness.initialConfig.commands?.restart !== false;
        setGatewayRestartPolicy({ allowExternal: initial });
        const change = {
          ...withGateway(harness.initialConfig, { port: 18790 }),
          commands: { ...harness.initialConfig.commands, restart: !initial },
        };
        await writeAndPromote(harness, change, "port-and-policy", 1);
        expect(isGatewayRestartExternallyAllowed()).toBe(!initial);
        await writeAndPromote(harness, harness.initialConfig, "exact-restore", 2);
        await expectNoRestartAfterDrain(harness);
        expect(isGatewayRestartExternallyAllowed()).toBe(initial);
      } finally {
        await harness.reloader.stop();
        setGatewayRestartPolicy({ allowExternal: false });
      }
    });

    it("does not restart after a config write reverts to the running config", async () => {
      const harness = await deferPortRestart();
      try {
        await writeAndPromote(harness, harness.initialConfig, "revert", 2);

        await expectNoRestartAfterDrain(harness);
      } finally {
        await harness.reloader.stop();
      }
    });

    it("does not restart after a file edit reverts to the running config", async () => {
      const harness = await deferPortRestart();
      try {
        const promotion = harness.nextPromotion();
        harness.editConfigFile(harness.initialConfig, "edited-revert");
        await harness.clock.wake();
        await expect(promotion).resolves.toBe("edited-revert");

        await expectNoRestartAfterDrain(harness);
      } finally {
        await harness.reloader.stop();
      }
    });

    it("restarts after a revert to a config that differs from the running one", async () => {
      const harness = await deferPortRestart();
      try {
        const otherPort = withGateway(harness.initialConfig, { port: 18791 });
        await writeAndPromote(harness, otherPort, "other-port", 2);
        await drainUntilRestart(harness);

        expect(harness.requestRecoveryRestart.mock.calls).toEqual([
          ["config reload: gateway.port", undefined],
        ]);
      } finally {
        await harness.reloader.stop();
      }
    });

    it("keeps an explicit writer restart when the config reverts", async () => {
      const harness = await deferPortRestart({ mode: "restart", reason: "plugin source changed" });
      try {
        await writeAndPromote(harness, harness.initialConfig, "revert", 2);
        await drainUntilRestart(harness);

        expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(1);
      } finally {
        await harness.reloader.stop();
      }
    });

    it("keeps a second restart-required edit when only the first one reverts", async () => {
      const harness = await deferPortRestart();
      try {
        const portAndBind = withGateway(harness.initialConfig, { port: 18790, bind: "lan" });
        await writeAndPromote(harness, portAndBind, "port-and-bind", 2);
        const bindOnly = withGateway(harness.initialConfig, { bind: "lan" });
        await writeAndPromote(harness, bindOnly, "bind-only", 3);
        await drainUntilRestart(harness);

        expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(1);
      } finally {
        await harness.reloader.stop();
      }
    });

    it("restarts when the revert also undoes a hot edit applied during the deferral", async () => {
      const harness = await deferPortRestart();
      try {
        const portAndLogging = {
          ...withGateway(harness.initialConfig, { port: 18790 }),
          logging: { level: "debug" },
        } as OpenClawConfig;
        await writeAndPromote(harness, portAndLogging, "port-and-logging", 2);
        await writeAndPromote(harness, harness.initialConfig, "revert", 3);
        await drainUntilRestart(harness);

        expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(1);
      } finally {
        await harness.reloader.stop();
      }
    });

    it("restarts and readmits running credentials after an auth mode change reverts", async () => {
      const harness = await startHarness({
        resolveSharedGatewaySessionGenerationForConfig: (config) =>
          config.gateway?.auth?.mode === "password" ? "password-generation" : "token-generation",
      });
      try {
        hoisted.activeAgentRunCount.value = 1;
        const passwordAuth = withGateway(harness.initialConfig, {
          auth: { mode: "password", password: "candidate-password" },
        });
        await writeAndPromote(harness, passwordAuth, "password-auth", 1);
        expect(harness.sharedGatewaySessionGenerationState.requiredGeneration).toBe(
          "password-generation",
        );

        await writeAndPromote(harness, harness.initialConfig, "revert", 2);

        expect(harness.sharedGatewaySessionGenerationState.requiredGeneration).toBe(
          "token-generation",
        );
        await drainUntilRestart(harness);
        expect(harness.requestRecoveryRestart).toHaveBeenCalledTimes(1);
      } finally {
        await harness.reloader.stop();
      }
    });

    it("restarts for a new restart-required edit after a revert retired the old one", async () => {
      const harness = await deferPortRestart();
      try {
        await writeAndPromote(harness, harness.initialConfig, "revert", 2);
        const bindOnly = withGateway(harness.initialConfig, { bind: "lan" });
        await writeAndPromote(harness, bindOnly, "bind-only", 3);
        await drainUntilRestart(harness);

        expect(harness.requestRecoveryRestart.mock.calls).toEqual([
          ["config reload: gateway.bind", undefined],
        ]);
      } finally {
        await harness.reloader.stop();
      }
    });
  });

  it("retries managed hot reload when secrets change before publication", async () => {
    const writeListenerRef = createConfigWriteListenerRef();
    const initialConfig = {
      gateway: { reload: {} },
      hooks: { enabled: true, token: "test-token", path: "/old" },
    } as OpenClawConfig;
    const nextConfig = {
      gateway: { reload: {} },
      hooks: { enabled: true, token: "test-token", path: "/next" },
    } as OpenClawConfig;
    const initialSnapshot = makePreparedSecretsSnapshot(initialConfig);
    const refreshedSnapshot: PreparedSecretsRuntimeSnapshot = {
      ...initialSnapshot,
      authStores: prepareRuntimeAuthProfileStoreSnapshots([
        {
          agentDir: "/tmp/refreshed-agent",
          store: { version: 1, profiles: {} },
        },
      ]),
    };
    activateSecretsRuntimeSnapshot(initialSnapshot);
    const initialSnapshotRevision = getActiveSecretsRuntimeSnapshotRevision();
    let preparationCount = 0;
    const activateRuntimeSecrets = createMockRuntimeSecretsActivator(async (config) => {
      preparationCount += 1;
      if (preparationCount === 1) {
        expect(
          activateSecretsRuntimeSnapshotIfCurrent(
            refreshedSnapshot,
            getActiveSecretsRuntimeSnapshotRevision(),
            { preserveActivationLineage: true },
          ),
        ).toBe(true);
      }
      return makePreparedSecretsSnapshot(config);
    });
    const commitRuntimePolicy = vi.fn();
    type ReloadOutcome = { status: "promoted" } | { status: "failed"; message: string };
    const { promise: reloadOutcome, resolve: settleReload } = createDeferred<ReloadOutcome>();
    const promoteSnapshot = vi.fn(async () => {
      settleReload?.({ status: "promoted" });
      return true;
    });
    const logReload = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn((message: string) => settleReload?.({ status: "failed", message })),
    };
    const setState = vi.fn();
    const reloader = startManagedGatewayConfigReloader({
      initialConfig,
      readSnapshot: vi.fn(async () =>
        createValidConfigSnapshot(nextConfig, "hot-reload-next"),
      ) as never,
      promoteSnapshot: promoteSnapshot as never,
      subscribeToWrites: captureConfigWriteListener(writeListenerRef),
      setState,
      logReload,
      activateRuntimeSecrets,
      commitRuntimePolicy,
    });
    await reloader.ready;
    const registeredWriteListener = writeListenerRef.current;
    assert(registeredWriteListener, "Expected config write listener to be registered");

    registeredWriteListener(configWrite(nextConfig, "hot-reload-next"));
    try {
      expect(await reloadOutcome).toEqual({ status: "promoted" });
      expect(activateRuntimeSecrets.prepareSnapshot).toHaveBeenCalledTimes(2);
      expect(getActiveSecretsRuntimeSnapshotRevision()).toBeGreaterThan(initialSnapshotRevision);
      expectCalls(1, setState, commitRuntimePolicy, promoteSnapshot);
      expect(getActiveSecretsRuntimeSnapshot()?.config).toEqual(nextConfig);
    } finally {
      await reloader.stop();
    }
  });

  it.each(["preparation", "watcher"] as const)(
    "stops managed Gmail reload during %s without leaving a watcher running",
    async (phase) => {
      const writeListenerRef = createConfigWriteListenerRef();
      const entered = createDeferred<"preparation" | "watcher">();
      const release = createDeferred();
      let restartSignal: AbortSignal | undefined;
      const stopPostReadySidecars = vi.fn();
      const initialConfig = createGmailConfig("old@example.com");
      const nextConfig = createGmailConfig("next@example.com");
      const activateRuntimeSecrets = createMockRuntimeSecretsActivator(async (config) => {
        if (phase === "preparation") {
          entered.resolve("preparation");
          await release.promise;
        }
        return makePreparedSecretsSnapshot(config, { webTools: {} as never });
      });
      if (phase === "watcher") {
        hoisted.startGmailWatcherWithLogs.mockImplementationOnce(async (params) => {
          restartSignal = params.signal;
          entered.resolve("watcher");
          await new Promise<void>((resolve) => {
            params.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        });
      }
      const reloader = startManagedGatewayConfigReloader({
        initialConfig,
        readSnapshot: vi.fn(async () => createValidConfigSnapshot(nextConfig, "hash-next")),
        subscribeToWrites: captureConfigWriteListener(writeListenerRef),
        activateRuntimeSecrets,
        stopPostReadySidecars,
      });
      await reloader.ready;
      const listener = writeListenerRef.current;
      assert(listener, "Expected config write listener to be registered");
      try {
        listener(configWrite(nextConfig, "hash-next"));
        expect(await entered.promise).toBe(phase);
        if (phase === "watcher") {
          expect(restartSignal?.aborted).toBe(false);
          expect(getActiveGatewayRootWorkHolders()).toEqual(["reload:config"]);
          expect(hoisted.refreshContextWindowCache).not.toHaveBeenCalled();
          expect(stopPostReadySidecars).toHaveBeenCalledBefore(hoisted.stopGmailWatcher);
          expect(hoisted.startGmailWatcherWithLogs).toHaveBeenCalledWith(
            expect.objectContaining({ cfg: nextConfig }),
          );
        }
        const stopping = reloader.stop();
        release.resolve();
        await stopping;
        if (phase === "watcher") {
          expect(restartSignal?.aborted).toBe(true);
        } else {
          await nextEventLoopTurn();
          expectCalls(0, hoisted.stopGmailWatcher, hoisted.startGmailWatcherWithLogs);
        }
      } finally {
        release.resolve();
        await reloader.stop();
      }
    },
  );

  it("keeps committed config after a Gmail watcher follow-up fails", async () => {
    await withGatewayRestartSignal(async (signalSpy) => {
      const signaled = createDeferred();
      signalSpy.mockImplementation(() => signaled.resolve());
      const writeListenerRef = createConfigWriteListenerRef();
      const initialConfig = createGmailConfig("old@example.com");
      const nextConfig: OpenClawConfig = {
        ...createGmailConfig("next@example.com"),
        models: { providers: {} },
      };
      const logReload = createInfoWarnErrorLogger();
      activateSecretsRuntimeSnapshot(makePreparedSecretsSnapshot(initialConfig));
      hoisted.startGmailWatcherWithLogs.mockRejectedValueOnce(new Error("start failed"));
      const reloader = startManagedGatewayConfigReloader({
        initialConfig,
        readSnapshot: vi.fn(async () =>
          createValidConfigSnapshot(nextConfig, "hash-next"),
        ) as never,
        subscribeToWrites: captureConfigWriteListener(writeListenerRef),
        logReload,
      });
      await reloader.ready;
      try {
        const registeredWriteListener = writeListenerRef.current;
        assert(registeredWriteListener, "Expected config write listener to be registered");

        const application = publishConfigWrite(
          registeredWriteListener,
          configWrite(nextConfig, "hash-next"),
        );
        await application;
        await signaled.promise;

        expect(hoisted.refreshContextWindowCache).toHaveBeenCalledExactlyOnceWith(nextConfig);
        expect(logReload.warn).toHaveBeenCalledWith(
          "gmail watcher reload failed after config commit: start failed; restarting gateway",
        );
        expect(logReload.error).not.toHaveBeenCalled();
        expect(signalSpy).toHaveBeenCalledOnce();
      } finally {
        await reloader.stop();
      }
    });
  });
});

describe("gateway plugin hot reload handlers", () => {
  it("returns bare status when plugin reload supplies no runtime receipt", async () => {
    const { applyHotReload } = createReloadHandlersForTest({
      reloadPlugins: async () => makePluginReloadResult({ runtime: undefined }),
    });
    await expect(applyHotReload(createPluginReloadPlan(), {})).resolves.toBe("applied");
  });

  it("rejects the retired model gate when fallback config publication fails", async () => {
    const { applyHotReload } = createReloadHandlersForTest();
    const failure = new Error("publication refused");
    await expect(
      applyHotReload(
        createPluginReloadPlan(),
        {},
        {
          ...createHotReloadPublication(),
          publish: async () => {
            throw failure;
          },
        },
      ),
    ).rejects.toBe(failure);
    const gate = hoisted.markPreparedModelRuntimeSnapshotsStale.mock.results[0]?.value;
    expect(gate).toBeDefined();
    expect(hoisted.rejectPendingPreparedModelRuntimeReplacement).toHaveBeenCalledWith(
      gate,
      failure,
    );
  });

  it.each([false, true])(
    "omits install re-stamps from plugin replacement paths (explicit: %s)",
    async (explicit) => {
      const reloadPlugins = vi.fn<ReloadHandlerParams["reloadPlugins"]>(async (params) => {
        params
          .prepareConfigEffects({ pluginIds: new Set(["notes"]), channels: new Set() })
          .retire();
        await params.commitRuntime();
        return makePluginReloadResult();
      });
      const { applyHotReload } = createReloadHandlersForTest({ reloadPlugins });
      const paths = explicit ? [] : ["plugins.entries.notes.enabled"];
      const plan = buildGatewayReloadPlan([...paths, "plugins.installs.telemetry.installedAt"], {
        pluginLifecycle: explicit
          ? { pluginIds: ["notes"], reason: "reload", operationId: "refresh" }
          : undefined,
      });
      await applyHotReload(plan, {});
      expect(reloadPlugins.mock.calls[0]?.[0].changedPaths).toEqual(paths);
    },
  );

  it("skips channel work when the candidate env adds a skip flag", async () => {
    const envKey = "OPENCLAW_SKIP_PROVIDERS";
    const previousValue = process.env[envKey];
    delete process.env[envKey];
    const targetEnv: NodeJS.ProcessEnv = {};
    const nextConfig = { env: { vars: { [envKey]: "1" } } } satisfies OpenClawConfig;
    const runtimeEnv = prepareConfigRuntimeEnv({
      previousConfig: {},
      nextConfig,
      env: targetEnv,
    });
    const startChannel = vi.fn(async () => new Map());
    const stopChannel = vi.fn(async () => {});
    const logChannels = makeChannelLogger();
    const handlers = createGatewayReloadHandlers({
      startChannel,
      stopChannel,
      logChannels,
    });

    try {
      await handlers.applyHotReload(
        createHotTailPlan({
          changedPaths: [`env.vars.${envKey}`, "channels.discord.token"],
          hotReasons: [`env.vars.${envKey}`, "channels.discord.token"],
          restartChannels: new Set(["discord"]),
        }),
        nextConfig,
        {
          sourceConfig: nextConfig,
          runtimeEnv: runtimeEnv.env,
          isCurrent: () => true,
          publish: async (commit) => {
            const publication = runtimeEnv.publish();
            try {
              await commit();
              publication.commit();
            } catch (error) {
              publication();
              throw error;
            }
          },
        },
      );
    } finally {
      if (previousValue === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = previousValue;
      }
    }

    expect(runtimeEnv.env[envKey]).toBe("1");
    expect(targetEnv[envKey]).toBe("1");
    expectCalls(0, stopChannel, startChannel);
    expect(logChannels.info).toHaveBeenCalledWith(
      "skipping channel reload (OPENCLAW_SKIP_CHANNELS=1 or OPENCLAW_SKIP_PROVIDERS=1)",
    );
  });

  it("passes isolated candidate env to plugin planning and publishes it with cron", async () => {
    const envKey = "OPENCLAW_TEST_HOT_RELOAD_SERVICE_ENV";
    const targetEnv: NodeJS.ProcessEnv = { [envKey]: "old" };
    const initialConfig = {
      gateway: { reload: {} },
      cron: { enabled: false },
      plugins: { enabled: false },
      env: { vars: { [envKey]: "old" } },
    } satisfies OpenClawConfig;
    const nextConfig = {
      ...initialConfig,
      cron: { enabled: true },
      plugins: { enabled: true },
      env: { vars: { [envKey]: "candidate" } },
    } satisfies OpenClawConfig;
    const compareConfig = {
      ...nextConfig,
      env: initialConfig.env,
    } satisfies OpenClawConfig;
    applyConfigEnvVars(initialConfig, targetEnv, { lowerPrecedenceEnv: initialConfig.env.vars });
    const runtimeEnv = prepareConfigRuntimeEnv({
      previousConfig: initialConfig,
      nextConfig,
      env: targetEnv,
    });
    const events: string[] = [];
    const rebuiltCronState = makeRebuiltCron({
      start: vi.fn(async () => {
        events.push(`cron:${targetEnv[envKey]}`);
      }),
      stop: vi.fn(),
    });
    hoisted.buildGatewayCronService.mockImplementationOnce((params) => {
      events.push(`cron-build:${params?.env?.[envKey]}:${targetEnv[envKey]}`);
      return rebuiltCronState;
    });
    const writeListenerRef = createConfigWriteListenerRef();
    const reloadPlugins = vi.fn(
      async (params: {
        commitRuntime: () => Promise<void>;
        env: NodeJS.ProcessEnv;
      }): Promise<GatewayPluginReloadResult> => {
        events.push(`lookup:${params.env[envKey]}:${targetEnv[envKey]}`);
        await params.commitRuntime();
        events.push(`plugin:${targetEnv[envKey]}`);
        return makePluginReloadResult({ activeChannels: new Set(["discord"]) });
      },
    );
    const reloader = startManagedGatewayConfigReloader({
      initialConfig,
      readSnapshot: vi.fn(async () => createValidConfigSnapshot(nextConfig, "hot-env")),
      subscribeToWrites: captureConfigWriteListener(writeListenerRef, false),
      reloadPlugins,
    });
    await reloader.ready;
    try {
      const listener = writeListenerRef.current;
      assert(listener, "Expected config write listener to be registered");
      await expect(
        publishConfigWrite(
          listener,
          configWrite(nextConfig, "hot-env", 1, {
            preparedCandidate: { runtimeConfig: nextConfig, compareConfig, runtimeEnv },
          }),
        ),
      ).resolves.toBe("applied");

      expect(events).toEqual([
        "cron-build:candidate:old",
        "lookup:candidate:old",
        "cron:candidate",
        "plugin:candidate",
      ]);
      expect(targetEnv[envKey]).toBe("candidate");
    } finally {
      await reloader.stop();
    }
  });

  it("reports committed state when the plugin afterCommit callback fails", async () => {
    const failure = new Error("plugin afterCommit failed");
    const events: string[] = [];
    let committed = false;
    const setState = vi.fn(() => events.push("config"));
    const handlers = createGatewayReloadHandlers({
      setState,
      reloadPlugins: async ({ commitRuntime }) => {
        await commitRuntime({
          publish: () => {
            events.push("plugin");
          },
          afterCommit: () => {
            events.push("notification");
            throw failure;
          },
        });
        return makePluginReloadResult();
      },
    });
    await expect(
      handlers.applyHotReload(
        createHotTailPlan({ reloadPlugins: true }),
        {},
        {
          sourceConfig: {},
          isCurrent: () => true,
          publish: async (commit, isCommitted) => {
            try {
              await commit();
            } finally {
              committed = isCommitted();
            }
          },
        },
      ),
    ).rejects.toBe(failure);
    expect(committed).toBe(true);
    expect(events).toEqual(["plugin", "config", "notification"]);
  });

  it("returns the plugin owner's receipt and finishes remaining targets after supersession", async () => {
    let current = true;
    const runtime = { operationId: "reload-owner", generation: 7, pluginIds: ["notes"] };
    const pluginLifecycle = {
      pluginIds: ["notes"],
      reason: "reload" as const,
      operationId: runtime.operationId,
    };
    const channels = makeChannels();
    const pruneInactiveChannelAccountState = vi.fn();
    const reloadPlugins = vi.fn<ReloadHandlerParams["reloadPlugins"]>(async (params) => {
      params
        .prepareConfigEffects({
          pluginIds: new Set(runtime.pluginIds),
          channels: new Set(["discord"]),
        })
        .retire();
      await params.commitRuntime();
      current = false;
      return makePluginReloadResult({
        activeChannels: new Set(["discord", "slack"]),
        runtime,
      });
    });
    const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
    const handlers = createReloadHandlersForTest({
      channels: { ...channels, pruneInactiveChannelAccountState },
      reloadPlugins,
      recovery: requestRecoveryRestart,
    });
    await withChannelReloadsEnabled(async () => {
      await expect(
        handlers.applyHotReload(
          createHotTailPlan({
            ...createPluginReloadPlan(),
            pluginLifecycle,
            restartChannels: new Set(["discord", "slack"]),
            restartChannelAccounts: new Map([["discord", new Set(["default"])]]),
          }),
          {},
          createHotReloadPublication({}, () => current),
        ),
      ).resolves.toEqual({ status: "applied", runtime });
    });
    expect(reloadPlugins.mock.calls[0]?.[0].pluginLifecycle).toBe(pluginLifecycle);
    expect(hoisted.refreshPreparedModelRuntimeSnapshots).toHaveBeenCalledOnce();
    expect(hoisted.rejectPendingPreparedModelRuntimeReplacement).not.toHaveBeenCalled();
    expectChannelRestart(channels, "slack");
    expect(pruneInactiveChannelAccountState).toHaveBeenCalledExactlyOnceWith(
      new Set(["discord", "slack"]),
    );
    expect(requestRecoveryRestart).not.toHaveBeenCalled();
  });
});

describe("deferred channel reload lifecycle cancellation", () => {
  const abortChannelReloadPlan: GatewayReloadPlan = createHotTailPlan({
    changedPaths: ["channels.whatsapp.enabled"],
    hotReasons: ["channels"],
    restartChannels: new Set(["whatsapp"]),
  });

  afterEach(() => {
    hoisted.activeAgentRunCount.value = 0;
    vi.useRealTimers();
    delete process.env.OPENCLAW_SKIP_CHANNELS;
    delete process.env.OPENCLAW_SKIP_PROVIDERS;
  });

  const createTestHandlers = (
    logChannels: any,
    channels: any,
    options?: Pick<
      Partial<ReloadHandlerParams>,
      "reloadPlugins" | "requestRecoveryRestart" | "releaseChannelRouteHandoffs" | "logReload"
    >,
  ) =>
    createGatewayReloadHandlers({
      startChannel: channels.start,
      stopChannel: channels.stop,
      ...options,
      logChannels,
    });

  it("cancels the old reload at restart without aborting its successor", async () => {
    const oldChannels = makeChannels();
    const nextChannels = makeChannels();
    const logChannels = makeChannelLogger();
    const oldHandlers = createTestHandlers(logChannels, oldChannels);
    hoisted.activeAgentRunCount.value = 1;
    vi.useFakeTimers();
    const oldReload = oldHandlers
      .applyHotReload(abortChannelReloadPlan, {})
      .catch((error: unknown) => error);

    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(oldHandlers.getDeferredChannelReloads?.()).toEqual([
        { channel: "whatsapp", publicationPending: true },
      ]);
      resetGatewayRestartStateForInProcessRestart();
      expect(oldHandlers.getDeferredChannelReloads?.()).toEqual([]);
      hoisted.activeAgentRunCount.value = 0;
      const nextHandlers = createTestHandlers(logChannels, nextChannels);
      expect(nextHandlers.getDeferredChannelReloads?.()).toEqual([]);
      const nextReload = nextHandlers
        .applyHotReload({ ...abortChannelReloadPlan, reloadInternalHooks: true }, {})
        .then(
          () => null,
          (error: unknown) => error,
        );
      await vi.advanceTimersByTimeAsync(500);

      const oldError = await oldReload;
      expect(oldError).toBeInstanceOf(Error);
      expect(oldError).toHaveProperty("name", "GatewayHotReloadCancelledError");
      expect(await nextReload).toBeNull();
      expectCalls(0, oldChannels.stop, oldChannels.start);
      expectChannelRestart(nextChannels, "whatsapp");
    } finally {
      hoisted.activeAgentRunCount.value = 0;
      await vi.advanceTimersByTimeAsync(500);
      await oldReload;
    }
  });

  it("cancels committed active-work deferral and releases model readers on shutdown", async () => {
    const logChannels = makeChannelLogger();
    const deferralStarted = createDeferred();
    const logReload = createInfoWarnErrorLogger();
    logReload.warn.mockImplementation(() => deferralStarted.resolve());
    const channels = makeChannels();
    const reloadPlugins: ReloadHandlerParams["reloadPlugins"] = async (params) => {
      await params.commitRuntime();
      return makePluginReloadResult({ activeChannels: new Set(["whatsapp"]) });
    };
    const { applyHotReload, getDeferredChannelReloads } = createTestHandlers(
      logChannels,
      channels,
      { reloadPlugins, logReload },
    );
    hoisted.activeAgentRunCount.value = 1;
    vi.useFakeTimers();

    try {
      const reloadPromise = applyHotReload(
        { ...createPluginReloadPlan(), restartChannels: new Set(["whatsapp"]) },
        {},
        createHotReloadPublication(),
      );
      const reloadError = reloadPromise.then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(10);
      await deferralStarted.promise;
      expect(getDeferredChannelReloads?.()).toEqual([
        { channel: "whatsapp", publicationPending: false },
      ]);

      abortPendingChannelReloads();
      expect(getDeferredChannelReloads?.()).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      const error = await reloadError;
      expect(getDeferredChannelReloads?.()).toEqual([]);
      expect(error).toBeInstanceOf(Error);
      expect(error).toHaveProperty("name", "GatewayHotReloadCancelledError");

      expectCalls(0, channels.stop, channels.start);
      const gate = hoisted.markPreparedModelRuntimeSnapshotsStale.mock.results[0]?.value;
      expect(gate).toBeDefined();
      expect(hoisted.rejectPendingPreparedModelRuntimeReplacement).toHaveBeenCalledWith(
        gate,
        error,
      );
    } finally {
      vi.useRealTimers();
      hoisted.activeAgentRunCount.value = 0;
    }
  });

  it.each(["shutdown", "publication failure"] as const)(
    "settles a pending channel reload receipt after %s",
    async (outcome) => {
      const { clock, scheduler } = createConfigReloadTestClock();
      const initialConfig = whatsappConfig();
      const nextConfig = { ...initialConfig, channels: whatsappConfig(true).channels };
      installWhatsAppReloadPlugin();
      const writer = createDirectConfigWriteFixture(initialConfig);
      const watcher = installWatcherMock();
      const setState = vi.fn();
      const commitRuntimePolicy = vi.fn();
      const startChannel = vi.fn(async () => new Map());
      const stopChannel = vi.fn(async () => {});
      const deferralStarted = createDeferred();
      const logReload = createInfoWarnErrorLogger();
      logReload.warn.mockImplementation(() => deferralStarted.resolve());
      const reloader = startManagedGatewayConfigReloader({
        scheduler,
        initialConfig,
        readSnapshot: writer.readSnapshot,
        subscribeToWrites: writer.subscribeToWrites,
        setState,
        commitRuntimePolicy,
        startChannel,
        stopChannel,
        logReload,
      });
      await reloader.ready;
      const blocker = tryBeginGatewayRootWorkAdmission();
      assert(blocker, "Expected unrelated gateway request admission");
      const application = createRuntimeConfigWriteApplication();
      vi.useFakeTimers();

      try {
        void publishConfigWrite(
          writer.ref.current!,
          createConfigWriteNotification(nextConfig, "pending-write", 1, "runtime", "source"),
          application,
        );
        const reload = clock.wake();
        await deferralStarted.promise;
        expect(application.claimed).toBe(true);
        expect(reloader.getDeferredChannelReloads?.()).toEqual([
          { channel: "whatsapp", publicationPending: true },
        ]);
        expect(setState).not.toHaveBeenCalled();

        if (outcome === "shutdown") {
          const stopping = reloader.stop();
          await vi.advanceTimersByTimeAsync(500);
          await expect(application.result).resolves.toBe("stopped");
          await stopping;
          expect(setState).not.toHaveBeenCalled();
        } else {
          setState.mockImplementation(() => {
            throw new Error("runtime publication refused");
          });
          blocker.release();
          await vi.advanceTimersByTimeAsync(500);
          await expect(application.result).resolves.toBe("failed");
        }
        await reload;
        expect(reloader.getDeferredChannelReloads?.()).toEqual([]);
        expectCalls(0, commitRuntimePolicy, startChannel, stopChannel);
      } finally {
        blocker.release();
        const stopping = reloader.stop();
        await vi.advanceTimersByTimeAsync(500);
        await stopping;
        watcher.restore();
      }
    },
  );

  it("applies a deferred channel write and its queued retry once unrelated work drains", async () => {
    const { clock, scheduler } = createConfigReloadTestClock();
    const initialConfig = whatsappConfig();
    const nextConfig = { ...initialConfig, channels: whatsappConfig(true).channels };
    installWhatsAppReloadPlugin();
    const writer = createDirectConfigWriteFixture(initialConfig);
    const watcher = installWatcherMock();
    const deferralStarted = createDeferred();
    const logReload = createInfoWarnErrorLogger();
    logReload.warn.mockImplementation((message: string) => {
      if (message.includes("deferring until")) {
        deferralStarted.resolve();
      }
    });
    const startChannel = vi.fn(async () => new Map());
    const reloader = startManagedGatewayConfigReloader({
      scheduler,
      initialConfig,
      readSnapshot: writer.readSnapshot,
      subscribeToWrites: writer.subscribeToWrites,
      logReload,
      startChannel,
      stopChannel: vi.fn(async () => {}),
    });
    await reloader.ready;
    const blocker = tryBeginGatewayRootWorkAdmission("test:blocker");
    assert(blocker);
    const outcomes: Record<string, RuntimeConfigWriteApplicationStatus> = {};
    const submit = (name: string, revision: number) =>
      runWithGatewayIndependentRootWorkAdmission(async () => {
        outcomes[name] = await publishConfigWrite(
          writer.ref.current!,
          createConfigWriteNotification(nextConfig, "same-write", revision, "runtime", "source"),
          createRuntimeConfigWriteApplication(
            captureGatewayRootWorkAdmissionContinuationScope()?.run,
          ),
        );
      });
    const reloads: (void | Promise<void>)[] = [];
    const writes: Promise<void>[] = [];
    vi.useFakeTimers();
    try {
      writes.push(submit("first", 1));
      reloads.push(clock.wake());
      await deferralStarted.promise;
      writes.push(submit("retry", 2));
      await vi.advanceTimersByTimeAsync(1000);
      expect(outcomes).toEqual({});
      expect(startChannel).not.toHaveBeenCalled();

      blocker.release();
      await vi.advanceTimersByTimeAsync(1000);
      expect(reloader.getDeferredChannelReloads?.()).toEqual([]);
      await reloads[0];
      reloads.push(clock.wake());
      await vi.advanceTimersByTimeAsync(1000);
      await reloads[1];
      expect(outcomes).toEqual({ first: "applied", retry: "applied" });
      expect(startChannel).toHaveBeenCalledOnce();
    } finally {
      blocker.release();
      const stopping = reloader.stop();
      await vi.advanceTimersByTimeAsync(500);
      await stopping;
      await Promise.all([...reloads, ...writes]);
      watcher.restore();
    }
  });

  it("finishes committed runtime work before settling its receipt", async () => {
    const initialConfig = whatsappConfig();
    const nextConfig: OpenClawConfig = {
      ...initialConfig,
      channels: whatsappConfig(true).channels,
      plugins: { entries: { fixture: { enabled: true } } },
    };
    activateSecretsRuntimeSnapshot(makePreparedSecretsSnapshot(initialConfig));
    installWhatsAppReloadPlugin();
    const watcher = installWatcherMock();
    const writer = createDirectConfigWriteFixture(initialConfig);
    const writeListenerRef = writer.ref;
    const channels = makeChannels();
    const commitRuntimePolicy = vi.fn();
    const deferredChannels = createDeferred();
    const logReload = {
      info: vi.fn(),
      warn: vi.fn((message: string) => {
        if (message.includes("deferring until")) {
          deferredChannels.resolve();
        }
      }),
      error: vi.fn(),
    };
    const continuePlugin = createDeferred();
    const pluginCommitted = createDeferred();
    let blocker: ReturnType<typeof tryBeginGatewayRootWorkAdmission> = null;
    const submitWrite = () =>
      runWithGatewayIndependentRootWorkAdmission(async () => {
        const application = createRuntimeConfigWriteApplication(
          captureGatewayRootWorkAdmissionContinuationScope()?.run,
        );
        return await publishConfigWrite(
          writeListenerRef.current!,
          createConfigWriteNotification(nextConfig, "same-write", 1, "runtime", "source"),
          application,
        );
      });
    const reloader = startManagedGatewayConfigReloader({
      initialConfig,
      readSnapshot: writer.readSnapshot,
      subscribeToWrites: writer.subscribeToWrites,
      startChannel: channels.start,
      stopChannel: channels.stop,
      reloadPlugins: async (params) => {
        if (params.isAborted?.()) {
          throw new PluginRuntimeApplicationError(
            "Plugin reload cancelled",
            { ...makePluginReloadResult().runtime, phase: "prepare", committed: false },
            { cause: new GatewayConfigReloadSupersededError() },
          );
        }
        await params.commitRuntime();
        pluginCommitted.resolve();
        await continuePlugin.promise;
        return makePluginReloadResult({ activeChannels: new Set(["whatsapp"]) });
      },
      commitRuntimePolicy,
      logReload,
    });
    await reloader.ready;
    let request: Promise<RuntimeConfigWriteApplicationStatus> | undefined;

    try {
      expect(reloader.isConfigReloadSettled()).toBe(true);
      request = submitWrite();
      expect(reloader.isConfigReloadSettled()).toBe(false);
      await pluginCommitted.promise;
      expect(channels.stop).not.toHaveBeenCalled();
      expect(reloader.isConfigReloadSettled()).toBe(false);
      blocker = tryBeginGatewayRootWorkAdmission();
      if (!blocker) {
        throw new Error("Expected unrelated gateway request admission");
      }
      continuePlugin.resolve();
      await deferredChannels.promise;
      expect(logReload.warn).toHaveBeenCalledWith(expect.stringContaining("deferring until"));
      watcher.emit("change", "/tmp/openclaw.json");
      blocker.release();
      await expect(request).resolves.toBe("applied");
      expectCalls(1, channels.stop, channels.start);
      expect(hoisted.refreshPreparedModelRuntimeSnapshots).toHaveBeenCalledWith(
        nextConfig,
        expect.anything(),
      );
      expect(hoisted.rejectPendingPreparedModelRuntimeReplacement).not.toHaveBeenCalled();
      expect(commitRuntimePolicy).toHaveBeenCalledWith(nextConfig);
      expect(getActiveSecretsRuntimeSnapshot()?.sourceConfig).toEqual(nextConfig);
      expect(logReload.error).not.toHaveBeenCalled();
      await waitForReloadState(reloader.isConfigReloadSettled);
      expect(reloader.isConfigReloadSettled()).toBe(true);
    } finally {
      continuePlugin.resolve();
      blocker?.release();
      const stopping = reloader.stop();
      await stopping;
      await request;
      watcher.restore();
    }
  });

  it("emits recovery restart when plugin runtime restoration fails", async () => {
    const { PluginInstance } = await import("../plugins/plugin-instance.js");
    const instance = new PluginInstance("firecrawl");
    const failure = new PluginRuntimeApplicationError(
      "Plugin operation failed during drain: rollback failed",
      {
        ...makePluginReloadResult().runtime,
        phase: "drain",
        committed: false,
        runtimeRestorationFailed: true,
      },
    );
    const channels = makeChannels();
    const logReload = createInfoWarnErrorLogger();
    const { requestRecoveryRestart, restartEmitted } = createRecoveryRestartMock();
    const handlers = createTestHandlers(createInfoWarnErrorLogger(), channels, {
      logReload,
      requestRecoveryRestart,
      reloadPlugins: async () => {
        hoisted.activeAgentRunCount.value = 1;
        throw failure;
      },
    });

    try {
      await instance.run(async () => {
        await withChannelReloadsEnabled(async () => {
          await expect(
            handlers.applyHotReload(
              createPluginReloadPlan(),
              {},
              {
                ...createHotReloadPublication(),
                prepareRestartRuntimeConfig: async () => ({}) as OpenClawConfig,
              },
            ),
          ).rejects.toBe(failure);
        });
      });
      expect(requestRecoveryRestart).not.toHaveBeenCalled();
      hoisted.activeAgentRunCount.value = 0;
      await restartEmitted;
      expect(requestRecoveryRestart).toHaveBeenCalledOnce();
      expect(logReload.warn).not.toHaveBeenCalledWith(
        "gateway restart preparation failed; reapply the config or restart the Gateway manually",
      );
    } finally {
      hoisted.activeAgentRunCount.value = 0;
      handlers.stopRestartRetries();
      await instance.dispose();
    }
  });

  it("defers recovery until active work drains when prepared model refresh fails after commit", async () => {
    const failure = new Error("Prepared plugin generation retired before publication");
    hoisted.refreshPreparedModelRuntimeSnapshots.mockImplementationOnce(async () => {
      hoisted.activeAgentRunCount.value = 1;
      throw failure;
    });
    const channels = makeChannels();
    const logReload = createInfoWarnErrorLogger();
    const { requestRecoveryRestart } = createRecoveryRestartMock();
    const handlers = createTestHandlers(createInfoWarnErrorLogger(), channels, {
      logReload,
      requestRecoveryRestart,
      reloadPlugins: async (params) => {
        await params.commitRuntime();
        return makePluginReloadResult({ activeChannels: new Set(["whatsapp"]) });
      },
    });

    try {
      await withChannelReloadsEnabled(async () => {
        await expect(
          handlers.applyHotReload(
            { ...createPluginReloadPlan(), restartChannels: new Set(["whatsapp"]) },
            {},
            createHotReloadPublication(),
          ),
        ).resolves.toBe("applied-restart-required");
      });
      expect(requestRecoveryRestart).not.toHaveBeenCalled();
      expect(logReload.warn).toHaveBeenCalledWith(
        expect.stringContaining("deferring until 1 admitted agent run(s) complete"),
      );
      hoisted.activeAgentRunCount.value = 0;
      await vi.waitFor(() => expect(requestRecoveryRestart).toHaveBeenCalledOnce(), {
        timeout: 5_000,
      });
      expectCalls(1, requestRecoveryRestart, hoisted.rejectPendingPreparedModelRuntimeReplacement);
      expectCalls(0, channels.stop, channels.start);
      expect(logReload.warn).toHaveBeenCalledWith(
        "prepared model runtime reload failed after config commit: Prepared plugin generation retired before publication; restarting gateway",
      );
    } finally {
      handlers.stopRestartRetries();
    }
  });

  it("forwards cancellation to the plugin owner and leaves channel cleanup there", async () => {
    const channels = makeChannels();
    const pruneInactiveChannelAccountState = vi.fn();
    const started = createDeferred();
    const release = createDeferred();
    const failure = new PluginRuntimeApplicationError(
      "Plugin reload cancelled",
      { ...makePluginReloadResult().runtime, phase: "prepare", committed: false },
      { cause: new GatewayConfigReloadSupersededError() },
    );
    const reloadPlugins = vi.fn<ReloadHandlerParams["reloadPlugins"]>(async (params) => {
      expect(params.isAborted?.()).toBe(false);
      started.resolve();
      await release.promise;
      expect(params.isAborted?.()).toBe(true);
      throw failure;
    });
    const handlers = createGatewayReloadHandlers({
      startChannel: channels.start,
      stopChannel: channels.stop,
      pruneInactiveChannelAccountState,
      reloadPlugins,
    });
    const reload = handlers.applyHotReload(createPluginReloadPlan(), {});
    const rejected = expect(reload).rejects.toBe(failure);
    await started.promise;
    abortPendingChannelReloads();
    release.resolve();
    await rejected;
    expectCalls(0, channels.start, channels.stop, pruneInactiveChannelAccountState);
  });
});
