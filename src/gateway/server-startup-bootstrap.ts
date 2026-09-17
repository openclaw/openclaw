import { performance } from "node:perf_hooks";
import { isRestartEnabled } from "../config/commands.flags.js";
import {
  collectConfigRuntimeEnvOwnership,
  initializePublishedConfigRuntimeEnv,
  prepareConfigRuntimeEnv,
} from "../config/config-env-vars.js";
import { resolveControlUiAllowedOrigins } from "../config/gateway-control-ui-origins.js";
import { assertGatewayConfigEnvSelectionUnchanged } from "../config/gateway-env-selection.js";
import {
  getRuntimeConfigSourceSnapshot,
  readConfigFileSnapshotWithPluginMetadata,
  setAppliedRuntimeConfigSnapshot,
} from "../config/io.js";
import { isNamedProfile, normalizeStateDirEnv, resolveStateDir } from "../config/paths.js";
import { copyConfigResolutionFacts } from "../config/resolution-facts.js";
import { captureConfigOverrideApplier } from "../config/runtime-overrides.js";
import { resolveSystemMainSessionTarget } from "../config/sessions.js";
import { publishSystemEventStoreConfig } from "../config/sessions/session-store-path.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretRef } from "../config/types.secrets.js";
import { resolveCronJobsStorePathFromConfigAsync } from "../cron/store/paths.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import {
  isDiagnosticsEnabled,
  setDiagnosticsEnabledForProcess,
} from "../infra/diagnostic-events.js";
import { isTruthyEnvValue, isVitestRuntimeEnv } from "../infra/env.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createGatewayActiveWorkSnapshot } from "../infra/gateway-active-work.js";
import { initializeGatewayResourceProfile } from "../infra/gateway-resource-profile.js";
import { prepareGatewayAgentCliShim } from "../infra/openclaw-cli-shim.js";
import { readGatewayRestartHandoff } from "../infra/restart-handoff.js";
import { setGatewayRestartPolicy, setPreRestartDeferralCheck } from "../infra/restart.js";
import { withSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import { withSystemEventOwner } from "../infra/system-event-ownership.js";
import { enqueueSystemEvent } from "../infra/system-events.js";
import { initializeWorkerMemoryBudget } from "../infra/worker-memory-budget.js";
import { applyLoggingConfig } from "../logging/logger.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import {
  getGatewayPluginMetadataSnapshot,
  selectCurrentPluginMetadataCache,
} from "../plugins/current-plugin-metadata-state.js";
import { getPluginMetadataSnapshotCache } from "../plugins/plugin-cache.js";
import { isOpenClawIdEnabled } from "../shared/openclaw-id-policy.js";
import {
  withArtifactPreservingStateReads,
  withLiveStateReads,
} from "../state/artifact-preserving-state-reads.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { assertOpenClawStateWriteAllowedAtPath } from "../state/openclaw-state-ownership-preflight.js";
import { mergeGatewayAuthConfig } from "./auth-resolve.js";
import { ADMIN_SCOPE } from "./method-scopes.js";
import { listCoreGatewayMethodNames } from "./methods/core-method-policy.js";
import { createMemberRolePresetActivation } from "./openclaw-id/member-role-presets.js";
import {
  mergeActivationSectionsIntoRuntimeConfig,
  resolveGatewayReloadPluginActivationCandidate,
} from "./plugin-activation-runtime-config.js";
import {
  resumeGatewayRestartTraceFromEnv,
  resumeGatewayRestartTraceFromHandoff,
} from "./restart-trace.js";
import { installGatewayDatabaseEngine } from "./server-database-engine.js";
import type { GatewayServerOptions } from "./server-public.js";
import { resolveGatewayStartupSourceConfig } from "./server-startup-secret-surfaces.js";
import { createGatewayStartupTrace } from "./server-startup-trace.js";
import { maybeSeedControlUiAllowedOriginsAtStartup } from "./startup-control-ui-origins.js";

type GatewayLogger = ReturnType<typeof createSubsystemLogger>;
type WorkerEnvironmentStartupLoader = () => Promise<
  typeof import("./server-worker-environment-startup.js")
>;

export async function prepareGatewayServerBootstrap(
  input: Parameters<typeof prepareGatewayServerBootstrapSelected>[0],
) {
  process.env.OPENCLAW_GATEWAY_PORT = String(input.port);
  await installGatewayDatabaseEngine(
    input.opts.startupConfigSnapshotRead?.snapshot,
    input.opts.startupConfigSnapshotRead?.databaseEngineSelection,
  );
  return prepareGatewayServerBootstrapSelected(input);
}

async function prepareGatewayServerBootstrapSelected(input: {
  port: number;
  opts: GatewayServerOptions;
  log: GatewayLogger;
  logSecrets: GatewayLogger;
  loadWorkerEnvironmentStartupModule: WorkerEnvironmentStartupLoader;
  formatRuntimeGatewayAuthTokenWarning: () => string;
}) {
  const { port, opts, log, logSecrets, loadWorkerEnvironmentStartupModule } = input;
  const { assertConfiguredWorkspaceStateReady } = await import("../agents/workspace-state-dirs.js");
  // Derive defaults and admit exactly the snapshot that bootstrap will consume.
  process.env.OPENCLAW_GATEWAY_PORT = String(port);
  const envBeforeStartupConfigLoad = { ...process.env };
  const formatRuntimeGatewayAuthTokenWarning = input.formatRuntimeGatewayAuthTokenWarning;
  const traceOriginAt = opts.processStartedAt ?? opts.startupStartedAt;
  const startupElapsedMs =
    typeof traceOriginAt === "number" ? Math.max(0, Date.now() - traceOriginAt) : 0;
  const startupTrace = createGatewayStartupTrace(
    log,
    performance.now() - startupElapsedMs,
    opts.updateCanary,
  );
  using startupTraceOwner = {
    transferred: false,
    [Symbol.dispose]() {
      if (!this.transferred) {
        startupTrace.close();
      }
    },
  };
  if (startupElapsedMs > 0) {
    startupTrace.mark("process.bootstrap");
  }
  const startupConfigSnapshotRead = await withLiveStateReads(() =>
    withArtifactPreservingStateReads(async () => {
      if (
        !resumeGatewayRestartTraceFromEnv(process.env, [["source", "env"]]) &&
        isTruthyEnvValue(process.env.OPENCLAW_GATEWAY_RESTART_TRACE)
      ) {
        const restartHandoff = await readGatewayRestartHandoff();
        resumeGatewayRestartTraceFromHandoff(restartHandoff?.restartTrace, [
          ["source", restartHandoff?.source],
          ["restartKind", restartHandoff?.restartKind],
          ["supervisorMode", restartHandoff?.supervisorMode],
        ]);
      }
      const read =
        opts.startupConfigSnapshotRead ??
        (await startupTrace.measure("config.snapshot.read", () =>
          readConfigFileSnapshotWithPluginMetadata({
            observe: false,
            measure: (name, run) => startupTrace.measure(name, run),
          }),
        ));
      await assertConfiguredWorkspaceStateReady({
        cfg: captureConfigOverrideApplier()(read.snapshot.config),
      });
      return read;
    }),
  );
  const inspectStateOwnership = async (signal?: AbortSignal) => {
    normalizeStateDirEnv(process.env);
    // Preserve split-config roots and named profiles whose dotenv/socket defaults
    // distinguish an implicit state directory from an explicit override.
    if (!process.env.OPENCLAW_STATE_DIR?.trim() && !isNamedProfile(process.env)) {
      const stateDir = resolveStateDir(process.env);
      if (resolveConfigDir(process.env) === stateDir) {
        process.env.OPENCLAW_STATE_DIR = stateDir;
      }
    }
    await assertOpenClawStateWriteAllowedAtPath({
      databasePath: resolveOpenClawStateSqlitePath(process.env),
      env: process.env,
      signal,
    });
  };
  // Reuse child imports while each check still acquires a fresh source snapshot.
  // Join the worker before starting any network or plugin runtime.
  await withSqliteReadOnlyWorkerScope(async () => {
    await startupTrace.measure("state.ownership", () =>
      opts.startupOperation
        ? opts.startupOperation(inspectStateOwnership)
        : inspectStateOwnership(),
    );
    const {
      OPENCLAW_DATABASE_SCHEMA_DOCS_URL,
      OpenClawDatabaseSchemaPreflightError,
      preflightOpenClawDatabaseSchemas,
    } = await startupTrace.measure(
      "state.runtime-imports",
      () => import("../state/openclaw-database-preflight.js"),
    );
    const inspectDatabaseSchemas = async (signal?: AbortSignal) => {
      await using stateSchemaReader = opts.stateSchemaReader;
      return await preflightOpenClawDatabaseSchemas(
        {
          signal,
          env: process.env,
          reuseStartupSchemaPreparation: true,
          takeStateSchemaReader: stateSchemaReader?.take,
          agentAdmissionConfig: captureConfigOverrideApplier()(
            startupConfigSnapshotRead.snapshot.config,
          ),
          onAgentInspection: (stats) =>
            startupTrace.detail("state.schema-preflight", Object.entries(stats)),
        },
        "runtime",
      );
    };
    const databaseSchemas = await startupTrace.measure("state.schema-preflight", () =>
      opts.startupOperation
        ? opts.startupOperation(inspectDatabaseSchemas)
        : inspectDatabaseSchemas(),
    );
    if (databaseSchemas.incompatible.length > 0) {
      throw new OpenClawDatabaseSchemaPreflightError(databaseSchemas.incompatible);
    }
    for (const database of databaseSchemas.indeterminate) {
      log.warn("database schema preflight could not inspect database; continuing to real open", {
        kind: database.kind,
        path: database.path,
        reason: database.reason,
        docsUrl: OPENCLAW_DATABASE_SCHEMA_DOCS_URL,
      });
    }
  });
  const { ensureGlobalUndiciEnvProxyDispatcher } = await startupTrace.measure(
    "runtime.network-imports",
    () => import("../infra/net/undici-global-dispatcher.js"),
  );
  await startupTrace.measure("runtime.network-bootstrap", ensureGlobalUndiciEnvProxyDispatcher);

  const minimalTestGateway =
    isVitestRuntimeEnv() && process.env.OPENCLAW_TEST_MINIMAL_GATEWAY === "1";
  const ambientEnvTriggers = opts.ambientEnvTriggers ?? "suppress";

  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    if (process.env.OPENCLAW_RAW_STREAM?.trim()) {
      log.info("raw stream logging flag configured via OPENCLAW_RAW_STREAM");
    }
    if (process.env.OPENCLAW_RAW_STREAM_PATH?.trim()) {
      log.info("raw stream log path override configured via OPENCLAW_RAW_STREAM_PATH");
    }
  }
  if (!minimalTestGateway && !opts.updateCanary) {
    await startupTrace.measure("runtime.agent-cli", () =>
      prepareGatewayAgentCliShim({
        onUnavailable: (error) => {
          log.warn(
            `gateway agent CLI shim unavailable; continuing startup without the generated openclaw command: ${formatErrorMessage(error)}`,
          );
        },
      }),
    );
  }
  const startupConfigModulePromise = startupTrace.measure(
    "config.runtime-imports",
    () => import("./server-startup-config.js"),
  );
  const { applyGatewayAuthOverridesForStartupPreflight, loadGatewayStartupConfigSnapshot } =
    await startupConfigModulePromise;

  let startupConfigLoad = await startupTrace.measure("config.snapshot", () =>
    loadGatewayStartupConfigSnapshot({
      minimalTestGateway,
      ambientEnvTriggers,
      log,
      measure: (name, run) => startupTrace.measure(name, run),
      initialSnapshotRead: startupConfigSnapshotRead,
    }),
  );
  // Persist before secrets/runtime snapshots and the managed reload owner exist.
  // Transfer this activation owner so failures and the startup edge are not retried.
  const memberRolePresets = createMemberRolePresetActivation(log);
  const seededMemberRoles = await startupTrace.measure("openclaw-id.member-roles", () =>
    memberRolePresets.reconcile(
      isOpenClawIdEnabled(startupConfigLoad.snapshot.config.gateway?.openclawId),
    ),
  );
  if (seededMemberRoles) {
    startupConfigLoad = await loadGatewayStartupConfigSnapshot({
      minimalTestGateway,
      ambientEnvTriggers,
      log,
      measure: (name, run) => startupTrace.measure(name, run),
    });
  }
  const configSnapshot = startupConfigLoad.snapshot;
  const startupAuthOverride = opts.auth ? structuredClone(opts.auth) : undefined;
  const startupTailscaleOverride = opts.tailscale ? structuredClone(opts.tailscale) : undefined;
  // Seed before secrets activation so every active/rollback snapshot carries
  // the same runtime-only browser origin baseline.
  const controlUiSeed = minimalTestGateway
    ? { config: configSnapshot.config, seededAllowedOrigins: false }
    : await startupTrace.measure("control-ui.seed", () =>
        maybeSeedControlUiAllowedOriginsAtStartup({
          config: configSnapshot.config,
          log,
          runtimeBind: opts.bind,
          runtimePort: port,
        }),
      );
  if (controlUiSeed.seededAllowedOrigins) {
    copyConfigResolutionFacts(configSnapshot.config, controlUiSeed.config);
  }
  const startupConfigSnapshot = controlUiSeed.seededAllowedOrigins
    ? {
        ...configSnapshot,
        runtimeConfig: controlUiSeed.config,
        config: controlUiSeed.config,
      }
    : configSnapshot;

  const emitSecretsStateEvent = (
    code: "SECRETS_RELOADER_DEGRADED" | "SECRETS_RELOADER_RECOVERED",
    message: string,
    cfg: OpenClawConfig,
  ) => {
    const text = `[${code}] ${message}`;
    try {
      const target = resolveSystemMainSessionTarget(cfg);
      enqueueSystemEvent(
        text,
        withSystemEventOwner({ sessionKey: target.sessionKey, contextKey: code }, target.agentId),
      );
    } catch (error) {
      logSecrets.warn(`${text} not delivered: ${formatErrorMessage(error)}`);
    }
  };
  const { createRuntimeSecretsActivator } = await startupConfigModulePromise;
  const activateRuntimeSecrets = createRuntimeSecretsActivator({
    ambientEnvTriggers,
    logSecrets,
    emitStateEvent: emitSecretsStateEvent,
    beforeSnapshotPublication: async (config) => {
      const { publishCanonicalUserChannelPolicy } =
        await import("../state/user-channel-identity-operations.js");
      await publishCanonicalUserChannelPolicy(config?.gateway, config?.commands?.ownerAllowFrom);
    },
    ...(startupConfigLoad.pluginMetadataSnapshot
      ? { pluginMetadataSnapshot: startupConfigLoad.pluginMetadataSnapshot }
      : {}),
  });
  const startupActivationSourceConfig = configSnapshot.sourceConfig;
  const startupRuntimeConfig = captureConfigOverrideApplier()(startupConfigSnapshot.config);
  startupTrace.setConfig(startupRuntimeConfig);
  const { prepareGatewayStartupConfig } = await import("./server-startup-config-helpers.js");
  const authBootstrap = await startupTrace.measure(
    "config.auth",
    () =>
      prepareGatewayStartupConfig({
        configSnapshot: startupConfigSnapshot,
        authOverride: startupAuthOverride,
        tailscaleOverride: startupTailscaleOverride,
        activateRuntimeSecrets,
        log,
        measure: (name, run, measureOptions) => startupTrace.measure(name, run, measureOptions),
      }),
    { omitErrorMessage: true },
  );
  const cfgAtStart = authBootstrap.cfg;
  initializeWorkerMemoryBudget(
    initializeGatewayResourceProfile(cfgAtStart.gateway?.resources),
    cfgAtStart.gateway?.resources,
  );
  startupTrace.setConfig(cfgAtStart);
  if (!opts.updateCanary) {
    try {
      const cleanup = await startupTrace.measure("agents.github-profile-cleanup", async () => {
        const { cleanupRetiredManagedGitHubProfiles } =
          await import("../agents/github-tool-profile-cleanup.js");
        return await cleanupRetiredManagedGitHubProfiles({
          config: cfgAtStart,
          env: process.env,
        });
      });
      for (const warning of cleanup.warnings) {
        log.warn(`managed GitHub profile cleanup: ${warning}`);
      }
    } catch (error) {
      log.warn(`managed GitHub profile cleanup failed: ${formatErrorMessage(error)}`);
    }
  }
  if (authBootstrap.generatedToken) {
    log.warn(formatRuntimeGatewayAuthTokenWarning());
  }
  // prepareGatewayStartupConfig has already applied startupAuthOverride to cfgAtStart,
  // so this warning follows the effective auth mode rather than dormant file config.
  const trustedProxyDeviceAutoApprove = cfgAtStart.gateway?.auth?.trustedProxy?.deviceAutoApprove;
  if (
    cfgAtStart.gateway?.auth?.mode === "trusted-proxy" &&
    trustedProxyDeviceAutoApprove?.enabled === true &&
    trustedProxyDeviceAutoApprove.scopes?.some((scope) => scope.trim() === ADMIN_SCOPE)
  ) {
    log.warn(
      "SECURITY WARNING: gateway.auth.trustedProxy.deviceAutoApprove.scopes includes operator.admin; every proxy-authenticated user can auto-approve a new operator device with full admin, and requests without scopes receive full admin automatically. Remove operator.admin and grant admin per identity via gateway.auth.identityScopes instead.",
    );
  }
  let resolvedStartupAuthOverride: GatewayAuthConfig | undefined;
  let startupAuthSecretRefOverride: GatewayAuthConfig | undefined;
  if (startupAuthOverride) {
    resolvedStartupAuthOverride = {};
    startupAuthSecretRefOverride = {};
    for (const key of [
      "mode",
      "token",
      "password",
      "allowTailscale",
      "rateLimit",
      "trustedProxy",
    ] as const) {
      const override = startupAuthOverride[key];
      if (override === undefined) {
        continue;
      }
      if ((key === "token" || key === "password") && isSecretRef(override)) {
        startupAuthSecretRefOverride[key] = structuredClone(override);
        continue;
      }
      const resolvedValue = cfgAtStart.gateway?.auth?.[key];
      if (resolvedValue !== undefined) {
        Object.assign(resolvedStartupAuthOverride, { [key]: structuredClone(resolvedValue) });
      }
    }
  }
  const reloadAuthOverride = authBootstrap.generatedToken
    ? mergeGatewayAuthConfig(resolvedStartupAuthOverride, { token: authBootstrap.generatedToken })
    : resolvedStartupAuthOverride;
  setDiagnosticsEnabledForProcess(isDiagnosticsEnabled(cfgAtStart));
  setGatewayRestartPolicy({ allowExternal: isRestartEnabled(cfgAtStart) });
  setPreRestartDeferralCheck(() => createGatewayActiveWorkSnapshot().counts.totalActive);
  const seededControlUiAllowedOrigins = controlUiSeed.seededAllowedOrigins
    ? cfgAtStart.gateway?.controlUi?.allowedOrigins
    : undefined;
  const applyFixedGatewayOverlays = (config: OpenClawConfig): OpenClawConfig => {
    const runtimeConfig = applyGatewayAuthOverridesForStartupPreflight(config, {
      auth:
        authBootstrap.generatedToken && config.gateway?.auth?.mode === undefined
          ? { mode: authBootstrap.auth.mode, ...reloadAuthOverride }
          : reloadAuthOverride,
      tailscale: startupTailscaleOverride,
    });
    if (
      !seededControlUiAllowedOrigins ||
      runtimeConfig.gateway?.controlUi?.allowedOrigins !== undefined ||
      resolveControlUiAllowedOrigins(runtimeConfig).length > 0
    ) {
      return runtimeConfig;
    }
    const withOrigins = {
      ...runtimeConfig,
      gateway: {
        ...runtimeConfig.gateway,
        controlUi: {
          ...runtimeConfig.gateway?.controlUi,
          allowedOrigins: seededControlUiAllowedOrigins,
        },
      },
    };
    copyConfigResolutionFacts(runtimeConfig, withOrigins);
    return withOrigins;
  };
  const applyReloadableGatewayAuthRefs = (config: OpenClawConfig): OpenClawConfig =>
    startupAuthSecretRefOverride?.token || startupAuthSecretRefOverride?.password
      ? applyGatewayAuthOverridesForStartupPreflight(config, {
          auth: startupAuthSecretRefOverride,
        })
      : config;
  const prepareReloadCandidate = async (params: {
    runtimeConfig: OpenClawConfig;
    sourceConfig: OpenClawConfig;
    previousSourceConfig?: OpenClawConfig;
  }) => {
    const previousSourceConfig =
      params.previousSourceConfig ??
      getRuntimeConfigSourceSnapshot() ??
      configSnapshot.sourceConfig;
    assertGatewayConfigEnvSelectionUnchanged(previousSourceConfig, params.sourceConfig);
    const runtimeEnv = prepareConfigRuntimeEnv({
      previousConfig: previousSourceConfig,
      nextConfig: params.sourceConfig,
    });
    const metadata = startupConfigLoad.pluginMetadataSnapshot;
    const activationConfig = minimalTestGateway
      ? params.sourceConfig
      : resolveGatewayReloadPluginActivationCandidate({
          sourceConfig: params.sourceConfig,
          env: runtimeEnv.env,
          ...(metadata?.manifestRegistry ? { manifestRegistry: metadata.manifestRegistry } : {}),
          discovery: metadata?.discovery,
          ambientEnvTriggers,
        });
    const applyCandidateOverrides = captureConfigOverrideApplier();
    const reapplyCompareOverlays = (config: OpenClawConfig): OpenClawConfig => {
      const applied = applyCandidateOverrides(
        mergeActivationSectionsIntoRuntimeConfig({
          runtimeConfig: config,
          activationConfig,
        }),
      );
      copyConfigResolutionFacts(config, applied);
      return applied;
    };
    const reapplyRuntimeOverlays = (config: OpenClawConfig): OpenClawConfig =>
      resolveGatewayStartupSourceConfig(
        applyFixedGatewayOverlays(applyReloadableGatewayAuthRefs(reapplyCompareOverlays(config))),
        runtimeEnv.env,
      );
    const runtimeConfig = reapplyRuntimeOverlays(params.runtimeConfig);
    // Both managed writes and watcher reloads must reject unmigrated workspaces
    // before persistence or publication, using the candidate's final config and env.
    await assertConfiguredWorkspaceStateReady({ cfg: runtimeConfig, env: runtimeEnv.env });
    return {
      runtimeConfig,
      compareConfig: reapplyCompareOverlays(params.sourceConfig),
      runtimeEnv,
      reapplyRuntimeOverlays,
      reapplyCompareOverlays,
    };
  };
  await setAppliedRuntimeConfigSnapshot(cfgAtStart, configSnapshot.sourceConfig);
  applyLoggingConfig(cfgAtStart.logging);
  initializePublishedConfigRuntimeEnv(configSnapshot.sourceConfig, {
    ownedEnv: collectConfigRuntimeEnvOwnership(
      configSnapshot.sourceConfig,
      envBeforeStartupConfigLoad,
      process.env,
    ),
    preserveExistingOwnership: true,
  });
  if (!minimalTestGateway && !opts.updateCanary) {
    const { recoverConfiguredMcpDockerServers } = await import("../agents/mcp-docker-recovery.js");
    await recoverConfiguredMcpDockerServers(
      cfgAtStart,
      startupConfigLoad.pluginMetadataSnapshot?.manifestRegistry,
    );
  }
  const preparations = [
    minimalTestGateway || opts.updateCanary
      ? Promise.resolve(undefined)
      : startupTrace.measure("worker-environments.store-import", async () => {
          const workerModule = await loadWorkerEnvironmentStartupModule();
          return await workerModule.loadGatewayWorkerEnvironmentStartupState();
        }),
    (async () => {
      if (opts.updateCanary) {
        log.warn("candidate gateway: session catalogs and maintenance deferred until activation");
      }
      if (minimalTestGateway || opts.updateCanary) {
        return [];
      }
      await startupTrace.measure("state.desktop-approval-admission", async () => {
        const { migrateLegacyDesktopStreamOptOuts } =
          await import("../infra/device-pairing-node-desktop-migration.js");
        const retired = await migrateLegacyDesktopStreamOptOuts(cfgAtStart);
        if (retired > 0) {
          log.warn(
            `Preserved disabled desktop access for ${retired} paired node(s); approve their updated desktop capability to enable sharing.`,
          );
        }
      });
      return startupTrace.measure("sessions.admission", async () => {
        const { prepareGatewayStartupSessions } = await startupTrace.measure(
          "sessions.admission-import",
          () => import("./server-startup-session-migration.js"),
        );
        return prepareGatewayStartupSessions({ cfg: cfgAtStart, env: process.env, log });
      });
    })(),
    startupTrace.measure("plugins.bootstrap-imports", () => import("./server-startup-plugins.js")),
    startupTrace.measure("cron.store-path", () =>
      resolveCronJobsStorePathFromConfigAsync(cfgAtStart),
    ),
  ] as const;
  // These owners share admitted state, but no preparation consumes another's result.
  // Join every owner before startup failure can close their database resources.
  await Promise.allSettled(preparations);
  const [
    workerEnvironmentStartup,
    startupSessionDatabases,
    { prepareGatewayPluginBootstrap },
    cronStorePath,
  ] = await Promise.all(preparations);
  const pluginGatewayContext: {
    current: import("./server-methods/types.js").GatewayRequestContext | undefined;
  } = { current: undefined };
  const resolvePluginGatewayContext = () => pluginGatewayContext.current;
  publishSystemEventStoreConfig(cfgAtStart);
  if (!opts.updateCanary) {
    await startupTrace.measure("gateway.subagent-registry", async () => {
      const { initSubagentRegistry } =
        await import("../agents/subagents/registry/subagent-registry.js");
      await initSubagentRegistry();
    });
  }
  const pluginBootstrap = await startupTrace.measure("plugins.bootstrap", () =>
    prepareGatewayPluginBootstrap({
      cfgAtStart,
      activationSourceConfig: startupActivationSourceConfig,
      pluginMetadataSnapshot: startupConfigLoad.pluginMetadataSnapshot,
      workerProviderIds: workerEnvironmentStartup?.durableProviderIds ?? [],
      minimalTestGateway,
      ambientEnvTriggers,
      log,
    }),
  );
  const {
    gatewayPluginConfigAtStart,
    defaultWorkspaceDir,
    pluginWorkspaceDir,
    startupPluginIds,
    pluginManifestRecords,
    pluginMetadataSnapshot,
    pluginLookUpTable,
    baseMethods,
    ambientAutostartSuppressedChannelIds,
  } = pluginBootstrap;
  // Plugin activation can return a new runtime config object. Publish that exact object before
  // prepared owners are created so request-time exact-owner lookups cannot see the pre-activation
  // snapshot and reject the Gateway's own model catalog.
  copyConfigResolutionFacts(cfgAtStart, gatewayPluginConfigAtStart);
  await startupTrace.measure("plugins.config-publish", () =>
    setAppliedRuntimeConfigSnapshot(gatewayPluginConfigAtStart, configSnapshot.sourceConfig),
  );
  const coreGatewayMethodNames = listCoreGatewayMethodNames();
  const existingPluginMetadataSnapshot = getGatewayPluginMetadataSnapshot();
  const currentPluginMetadataSnapshot = existingPluginMetadataSnapshot ?? pluginMetadataSnapshot;
  if (existingPluginMetadataSnapshot) {
    selectCurrentPluginMetadataCache(
      getPluginMetadataSnapshotCache(existingPluginMetadataSnapshot),
    );
  } else {
    setGatewayPluginMetadataSnapshot(currentPluginMetadataSnapshot, {
      config: startupActivationSourceConfig,
      compatibleConfigs: [startupRuntimeConfig, cfgAtStart, gatewayPluginConfigAtStart],
      env: process.env,
      workspaceDir: pluginWorkspaceDir,
    });
  }
  if (pluginLookUpTable) {
    const metrics = pluginLookUpTable.metrics;
    startupTrace.detail("plugins.lookup-table", [
      ["registrySnapshotMs", metrics.registrySnapshotMs],
      ["manifestRegistryMs", metrics.manifestRegistryMs],
      ["startupPlanMs", metrics.startupPlanMs],
      ["ownerMapsMs", metrics.ownerMapsMs],
      ["totalMs", metrics.totalMs],
      ["indexPlugins", String(metrics.indexPluginCount)],
      ["indexPluginCount", metrics.indexPluginCount],
      ["manifestPlugins", String(metrics.manifestPluginCount)],
      ["manifestPluginCount", metrics.manifestPluginCount],
      ["startupPlugins", String(metrics.startupPluginCount)],
      ["startupPluginCount", metrics.startupPluginCount],
    ]);
  }

  startupTraceOwner.transferred = true;
  return {
    opts,
    minimalTestGateway,
    ambientEnvTriggers,
    startupTrace,
    configSnapshot,
    memberRolePresets,
    startupActivationSourceConfig,
    startupSessionDatabases,
    cronStorePath,
    cfgAtStart,
    generatedStartupAuthToken: authBootstrap.generatedToken !== undefined,
    resolvedStartupAuthOverride,
    startupTailscaleOverride,
    applyFixedGatewayOverlays,
    prepareReloadCandidate,
    workerEnvironmentStartup,
    pluginGatewayContext,
    resolvePluginGatewayContext,
    pluginBootstrap,
    gatewayPluginConfigAtStart,
    defaultWorkspaceDir,
    pluginWorkspaceDir,
    startupPluginIds,
    pluginManifestRecords,
    pluginMetadataSnapshot: currentPluginMetadataSnapshot,
    pluginLookUpTable,
    baseMethods,
    ambientAutostartSuppressedChannelIds,
    coreGatewayMethodNames,
    activateRuntimeSecrets,
  };
}
