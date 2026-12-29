import fs from "node:fs";
import path from "node:path";
import { formatCliCommand } from "../cli/command-format.js";
import { describeRootFileOpenFailure } from "../infra/boundary-file-read.js";
import { resolveRealpathOrAbsolute } from "../infra/boundary-path.js";
import type { DeferredPluginMigration } from "../infra/deferred-plugin-migrations.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isRuntimeAdmissibleForFloor } from "../infra/semver.js";
import { resolveCompatibilityHostVersion } from "../version.js";
import { inspectBundleMcpRuntimeSupport } from "./bundle-mcp.js";
import {
  resolveImmutableInstallIdentity,
  resolvePluginCandidateInstallOwner,
} from "./candidate-install-owner.js";
import { capabilityCatalogFamilies, resolvePluginCapabilityCatalog } from "./capability-catalog.js";
import { resolveMemorySlotDecision } from "./config-state.js";
import {
  PluginDashboardDeclarationError,
  registerPluginDashboardCapabilities,
} from "./dashboard-capabilities.js";
import type { PluginCandidate } from "./discovery.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import { loadSetupRuntimeChannelCandidate } from "./loader-channel-runtime.js";
import type { PluginLoadCacheContext } from "./loader-load-context.js";
import type { PluginLoadLoopState } from "./loader-load-loop-state.js";
import {
  formatBundledChannelWrongLoaderError,
  type PluginModuleLoader,
  runPluginRegisterSyncInRegistry,
} from "./loader-module-runtime.js";
import {
  formatMissingPluginRegisterError,
  markPluginActivationDisabled,
  recordBundleDiagnostics,
  recordPluginConfiguredUnavailable,
  recordPluginError,
} from "./loader-records.js";
import { memoryBackendPlan, resolvePluginRegistrationPlan } from "./loader-registration-plan.js";
import {
  recordPluginStartupDiagnostics,
  preparePluginLoadRecord,
  prepareRuntimePluginConfig,
  type PreparedPluginConfig,
} from "./loader-shared.js";
import type { PluginLoadOptions } from "./loader-types.js";
import {
  hasExplicitManifestOwnerTrust,
  resolveManifestOwnerBasePolicyBlock,
} from "./manifest-owner-policy.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { isMemoryBackendRequested } from "./memory-backend.js";
import { resolvePluginModuleExport } from "./module-export.js";
import { resolveExternalPluginRuntimeDependencyRepairHint } from "./official-external-plugin-repair-hints.js";
import { resolveConfiguredRuntimePluginInstallCandidate } from "./official-runtime-plugins.js";
import { formatOfflinePluginUpdateHint } from "./offline-plugin-update-hint.js";
import { openPluginRootFileSync } from "./path-safety.js";
import { pluginCacheExistsSync } from "./plugin-cache-files.js";
import { getPluginCache, retainPluginCache } from "./plugin-cache.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { PluginInstance } from "./plugin-instance.js";
import { withProfile } from "./plugin-load-profile.js";
import { preparePluginModule } from "./plugin-module-loader-cache.js";
import { bindPluginRuntimeArtifactSelection } from "./plugin-runtime-artifact-binding.js";
import { resolvePluginRuntimeArtifact } from "./plugin-runtime-artifact-resolution.js";
import {
  resolvePluginRuntimeExecutionArtifact,
  prefersBuiltPluginArtifacts,
} from "./plugin-runtime-artifact-selection.js";
import {
  getPluginSetupModuleLoader,
  preparePluginSetupModuleLoader,
} from "./plugin-setup-module.js";
import type { createPluginRegistry, PluginRecord } from "./registry.js";
import {
  clearActiveDegradedPlugin,
  degradedPluginMatchesRoot,
  findActiveDegradedPlugin,
} from "./runtime-degraded-state.js";
import { recordImportedPluginId } from "./runtime.js";
import { hasKind, kindsEqual } from "./slots.js";
import { encodeStartupTraceSegment } from "./startup-trace-segment.js";
import type { OpenClawPluginModule, PluginLogger } from "./types.js";

type PluginRegistryBuilder = ReturnType<typeof createPluginRegistry>;

export function* loadRuntimePluginCandidate(params: {
  pendingStateMigration?: DeferredPluginMigration;
  candidate: PluginCandidate;
  manifestRecord: PluginManifestRecord;
  context: PluginLoadCacheContext;
  options: PluginLoadOptions;
  onlyPluginIdSet: ReadonlySet<string> | null;
  validateOnly: boolean;
  registryBuilder: PluginRegistryBuilder;
  loadPluginModule: PluginModuleLoader;
  logger: PluginLogger;
  state: PluginLoadLoopState;
  preparedConfig: PreparedPluginConfig;
}): Generator<(() => Promise<void>) | undefined, void> {
  const { candidate, manifestRecord, context, state } = params;
  const cliMetadata = params.options.mode === "cli-metadata";
  const { registry } = params.registryBuilder;
  const prepared = preparePluginLoadRecord({
    candidate,
    manifestRecord,
    context,
    onlyPluginIdSet: params.onlyPluginIdSet,
    registry,
    seenIds: state.seenIds,
  });
  if (!prepared) {
    return;
  }
  const { pluginId, activationState, enableState, entry, record } = prepared;
  const finish = () => {
    registry.plugins.push(record);
    state.seenIds.set(pluginId, candidate.origin);
  };
  const disableMemoryPlugin = (reason: string | undefined) => {
    record.enabled = false;
    markPluginActivationDisabled(record, reason);
    finish();
  };
  const recovery = params.options.moduleRecoveries?.get(pluginId);
  if (enableState.enabled && params.pendingStateMigration && !recovery) {
    yield;
    const message = recordPluginConfiguredUnavailable({
      registry,
      record,
      seenIds: state.seenIds,
      pendingStateMigration: params.pendingStateMigration,
      env: context.env,
    });
    params.logger.warn(message);
    return;
  }
  const pluginRoot = recovery ? candidate.rootDir : resolveRealpathOrAbsolute(candidate.rootDir);
  const degradedPluginForId = findActiveDegradedPlugin(pluginId);
  const degradedPlugin =
    degradedPluginForId && degradedPluginMatchesRoot(degradedPluginForId, pluginRoot)
      ? degradedPluginForId
      : undefined;
  const clearMismatchedQuarantineAfterLoad =
    enableState.enabled && Boolean(degradedPluginForId) && !degradedPlugin;
  if (enableState.enabled && degradedPlugin) {
    yield;
    recordPluginConfiguredUnavailable({
      registry,
      record,
      seenIds: state.seenIds,
      degradedPlugin,
    });
    return;
  }
  const localSetupBasePolicyBlock = resolveManifestOwnerBasePolicyBlock({
    plugin: { id: pluginId },
    normalizedConfig: context.normalized,
  });
  const trustedLocalScopedChannelSetupImport =
    localSetupBasePolicyBlock === null &&
    (hasExplicitManifestOwnerTrust({
      plugin: { id: pluginId },
      normalizedConfig: context.normalized,
    }) ||
      (candidate.origin === "workspace" && activationState.source === "auto"));
  const blockUntrustedLocalScopedChannelSetupImport =
    !cliMetadata &&
    context.includeSetupOnlyChannelPlugins &&
    !params.validateOnly &&
    Boolean(params.onlyPluginIdSet) &&
    manifestRecord.channels.length > 0 &&
    candidate.origin !== "bundled" &&
    !trustedLocalScopedChannelSetupImport;
  const pushPluginLoadError = (message: string) => {
    params.registryBuilder.rollbackPluginGlobalSideEffects(record.id, record);
    recordPluginError({
      registry,
      seenIds: state.seenIds,
      record,
      phase: "validation",
      error: message,
    });
  };
  const missingDependencyHint = resolveExternalPluginRuntimeDependencyRepairHint({
    origin: candidate.origin,
    pluginId,
    packageName: candidate.packageName,
    packageBuild: candidate.packageManifest?.build,
  });
  if (blockUntrustedLocalScopedChannelSetupImport) {
    yield;
    markPluginActivationDisabled(
      record,
      activationState.reason ??
        enableState.reason ??
        "local plugin requires explicit trust for setup",
    );
    registry.plugins.push(record);
    return;
  }

  const scopedSetupOnlyChannelPluginRequested =
    context.includeSetupOnlyChannelPlugins &&
    !params.validateOnly &&
    Boolean(params.onlyPluginIdSet) &&
    manifestRecord.channels.length > 0 &&
    (!enableState.enabled || context.forceSetupOnlyChannelPlugins);
  const canLoadScopedSetupOnlyChannelPlugin =
    scopedSetupOnlyChannelPluginRequested &&
    (candidate.origin !== "workspace" || enableState.enabled);
  const basePlan = resolvePluginRegistrationPlan({
    canLoadScopedSetupOnlyChannelPlugin,
    enableStateEnabled: enableState.enabled,
    shouldLoadModules: context.shouldLoadModules,
    validateOnly: params.validateOnly,
    runtimeSideEffects: context.runtimeSideEffects,
    manifestRecord,
    cfg: context.cfg,
    env: context.env,
    channelPluginLoadIntent: context.channelPluginLoadIntent,
    toolDiscovery: params.options.toolDiscovery === true,
    cliMetadata,
  });
  if (!basePlan) {
    yield;
    markPluginActivationDisabled(record, enableState.reason);
    finish();
    return;
  }
  let registrationPlan = basePlan;
  if (!enableState.enabled) {
    markPluginActivationDisabled(record, enableState.reason);
  }

  const runtimePackage = resolveConfiguredRuntimePluginInstallCandidate(pluginId);
  const hostVersion = resolveCompatibilityHostVersion(context.env);
  const minimumCompatibleVersion = runtimePackage?.minimumCompatibleVersion;
  const packageVersion = manifestRecord.packageVersion;
  if (
    enableState.enabled &&
    candidate.origin !== "bundled" &&
    runtimePackage?.versionBoundToOpenClaw &&
    minimumCompatibleVersion &&
    manifestRecord.packageName === runtimePackage.npmSpec &&
    packageVersion &&
    isRuntimeAdmissibleForFloor(packageVersion, hostVersion, minimumCompatibleVersion) === false
  ) {
    yield;
    record.activated = false;
    pushPluginLoadError(
      `Official runtime plugin ${pluginId} ${packageVersion} is incompatible with OpenClaw ${hostVersion} ` +
        `(minimum compatible plugin version is ${minimumCompatibleVersion}); it is unavailable until repaired. ` +
        `${formatOfflinePluginUpdateHint([pluginId])} Or run \`${formatCliCommand("openclaw update repair")}\`. ` +
        "For a linked plugin, update the linked source or remove its load-path override before retrying.",
    );
    return;
  }

  if (record.format === "bundle") {
    yield;
    if (cliMetadata) {
      registry.plugins.push(record);
    } else {
      recordBundleDiagnostics({ record, registry, inspectMcp: inspectBundleMcpRuntimeSupport });
    }
    state.seenIds.set(pluginId, candidate.origin);
    return;
  }
  const memorySlot = context.normalized.slots.memory;
  const asBackend = isMemoryBackendRequested(
    entry,
    memorySlot,
    record.id,
    registrationPlan.mode,
    state.memoryBackendsRequested,
  );
  const memoryDecisionFor = (kind: PluginRecord["kind"]) =>
    resolveMemorySlotDecision({
      origin: candidate.origin,
      id: record.id,
      slot: memorySlot,
      kind,
      selectedId: state.selectedMemoryPluginId,
    });
  if (
    registrationPlan.runRuntimeCapabilityPolicy &&
    candidate.origin === "bundled" &&
    hasKind(manifestRecord.kind, "memory")
  ) {
    yield;
    const earlyMemoryDecision = memoryDecisionFor(manifestRecord.kind);
    if (!earlyMemoryDecision.enabled && !asBackend) {
      disableMemoryPlugin(earlyMemoryDecision.reason);
      return;
    }
  }
  if (!manifestRecord.configSchema) {
    yield;
    pushPluginLoadError("missing config schema");
    return;
  }
  if (!context.shouldLoadModules && registrationPlan.runRuntimeCapabilityPolicy) {
    yield;
    const memoryDecision = memoryDecisionFor(record.kind);
    if (!memoryDecision.enabled && !asBackend) {
      disableMemoryPlugin(memoryDecision.reason);
      return;
    }
    if (memoryDecision.selected && hasKind(record.kind, "memory")) {
      state.selectedMemoryPluginId = record.id;
      state.memorySlotMatched = true;
      record.memorySlotSelected = true;
    } else if (asBackend && hasKind(record.kind, "memory")) {
      record.memoryBackend = true;
    }
  }
  const beforeConfigValidation = performance.now();
  const validatedConfig = prepareRuntimePluginConfig(params);
  const configValidationMs = performance.now() - beforeConfigValidation;
  if (!validatedConfig.ok) {
    yield;
    params.logger.error(
      `[plugins] ${record.id} invalid config: ${validatedConfig.error.join(", ")}`,
    );
    pushPluginLoadError(`invalid config: ${validatedConfig.error.join(", ")}`);
    return;
  }
  if (!context.shouldLoadModules) {
    yield;
    finish();
    return;
  }

  const beforeArtifactPreparation = performance.now();
  const artifactParams = {
    pluginId,
    rootDir: pluginRoot,
    origin: candidate.origin,
    preferBuiltPluginArtifacts: prefersBuiltPluginArtifacts(
      context.artifactPreference,
      candidate.origin,
    ),
    sourcePreferred: manifestRecord.sourcePreferred,
    packageManifest: candidate.packageManifest,
    registry,
  };
  const catalogRequest = params.options.capabilityCatalog;
  if (catalogRequest && manifestRecord.capabilityCatalogSource !== undefined) {
    yield;
    try {
      if (!manifestRecord.capabilityCatalogSource) {
        throw new Error("entry must resolve inside the selected plugin root");
      }
      const artifact = resolvePluginRuntimeArtifact({
        ...artifactParams,
        entryKind: "capability-catalog",
        source: manifestRecord.capabilityCatalogSource,
      });
      const { source, modulePath } = preparePluginModule({
        modulePath: artifact.source,
        boundaryRoot: artifact.rootDir,
        boundaryLabel: "plugin root",
        rejectHardlinks: shouldRejectHardlinkedPluginFiles({
          origin: candidate.origin,
          rootDir: candidate.rootDir,
          env: context.env,
        }),
        surfaceLabel: `${pluginId} capabilityCatalogEntry`,
      });
      if (source.capabilityCatalog?.context !== catalogRequest.context) {
        yield () => preparePluginSetupModuleLoader(manifestRecord, modulePath, artifact.rootDir);
      }
      if (source.capabilityCatalog?.context !== catalogRequest.context) {
        const moduleLoader = getPluginSetupModuleLoader(
          manifestRecord,
          modulePath,
          artifact.rootDir,
        );
        source.capabilityCatalog = {
          context: catalogRequest.context,
          value: moduleLoader.initialize(() =>
            resolvePluginCapabilityCatalog(moduleLoader(modulePath), catalogRequest.context),
          ),
        };
      }
      const catalog = source.capabilityCatalog.value;
      if (Object.hasOwn(catalog, catalogRequest.family)) {
        const speechProviders = catalog.speechProviders ?? [];
        for (const index of speechProviders.keys()) {
          params.registryBuilder.registerSpeechProvider(record, speechProviders[index]!);
        }
        const transcriptionProviders = catalog.realtimeTranscriptionProviders ?? [];
        for (const index of transcriptionProviders.keys()) {
          params.registryBuilder.registerRealtimeTranscriptionProvider(
            record,
            transcriptionProviders[index]!,
          );
        }
        const voiceProviders = catalog.realtimeVoiceProviders ?? [];
        for (const index of voiceProviders.keys()) {
          params.registryBuilder.registerRealtimeVoiceProvider(record, voiceProviders[index]!);
        }
        record.imported = false;
        record.capabilityCatalog = capabilityCatalogFamilies.filter((key) =>
          Object.hasOwn(catalog, key),
        );
        finish();
        return;
      }
    } catch (error) {
      params.registryBuilder.rollbackPluginGlobalSideEffects(record.id, record);
      throw new Error(
        `Plugin ${pluginId} capabilityCatalogEntry failed: ${formatErrorMessage(error)}. Repair the declared entry in ${manifestRecord.manifestPath}.`,
        { cause: error },
      );
    }
  }

  const runtimeCandidateEntry =
    recovery?.runtimeEntry ??
    (cliMetadata
      ? { source: candidate.source, rootDir: pluginRoot }
      : resolvePluginRuntimeArtifact({
          ...artifactParams,
          entryKind: "runtime",
          source: candidate.source,
        }));
  let selectedEntry =
    (registrationPlan.loadSetupEntry &&
      (recovery
        ? recovery.setupEntry
        : manifestRecord.setupSource &&
          resolvePluginRuntimeArtifact({
            ...artifactParams,
            entryKind: "setup",
            source: manifestRecord.setupSource,
          }))) ||
    runtimeCandidateEntry;
  if (cliMetadata) {
    const source = resolveCliMetadataEntrySource(candidate.rootDir, candidate.source);
    if (!source && candidate.origin === "bundled") {
      yield;
      finish();
      return;
    }
    selectedEntry = { source: source ?? candidate.source, rootDir: pluginRoot };
  }
  const loadEntry = recovery ? selectedEntry : resolvePluginRuntimeExecutionArtifact(selectedEntry);
  const artifactSelection = bindPluginRuntimeArtifactSelection(record, {
    ...artifactParams,
    source: candidate.source,
    runtimeEntry: recovery
      ? runtimeCandidateEntry
      : resolvePluginRuntimeExecutionArtifact(runtimeCandidateEntry),
    setupEntry: registrationPlan.loadSetupEntry ? loadEntry : undefined,
  });
  const moduleLoadSource = loadEntry.source;
  const moduleRoot = loadEntry.rootDir;
  const rejectHardlinks = shouldRejectHardlinkedPluginFiles({
    origin: candidate.origin,
    rootDir: candidate.rootDir,
    env: context.env,
  });
  const staged = params.options.stagedArtifacts;
  const sourceKey = JSON.stringify([record.id, loadEntry]);
  const checkedSource = staged?.sources.get(sourceKey);
  let safeSource = checkedSource ?? moduleLoadSource;
  if (!recovery && !checkedSource) {
    const opened = openPluginRootFileSync({
      filePath: moduleLoadSource,
      rootPath: moduleRoot,
      rejectHardlinks,
    });
    if (!opened.ok) {
      yield;
      pushPluginLoadError(
        describeRootFileOpenFailure({
          failure: opened,
          subject: "plugin entry path",
          boundaryLabel: "plugin root",
          filePath: moduleLoadSource,
        }),
      );
      return;
    }
    safeSource = opened.path;
    fs.closeSync(opened.fd);
  }

  let moduleLoadMs = 0;
  let modulePreparationMs = 0;
  let beforeRegister: number | undefined;
  let failed = false;
  const beforeModuleLoad = performance.now();
  const artifactPreparationMs = beforeModuleLoad - beforeArtifactPreparation;
  const traceRun = <T>(run: () => T): T =>
    params.options.startupTrace?.run
      ? params.options.startupTrace.run(
          `plugins.gateway-load.plugin.${encodeStartupTraceSegment(record.id)}`,
          run,
        )
      : run();
  const installOwner = resolvePluginCandidateInstallOwner(candidate);
  try {
    const moduleOwner = {
      preparationClosed: false,
      record,
      rootDir: moduleRoot,
      registry,
      standalone: manifestRecord.manifestPath === candidate.source,
      immutableInstallIdentity: resolveImmutableInstallIdentity(
        candidate.origin,
        installOwner,
        context.installRecords,
      ),
    };
    let restored = recovery && getPluginInstance(record);
    try {
      if (recovery && !restored) {
        const instance = new PluginInstance(record.id, { record, registry });
        // Restore from the retained source in batches before executing its entry point.
        if (recovery.module.bindSteps) {
          // Retirement must join the new instance's disposal if the copy is interrupted.
          // Keep the cache alive until rollback can register that instance for cleanup.
          const release = retainPluginCache(getPluginCache());
          try {
            yield* recovery.module.bindSteps(instance);
          } finally {
            release();
          }
        } else {
          recovery.module.bind(instance);
        }
        restored = instance;
      } else if (!recovery) {
        yield async () => {
          const started = performance.now();
          try {
            if (await traceRun(() => params.loadPluginModule.prepare(safeSource, moduleOwner))) {
              staged?.sources.set(sourceKey, safeSource);
            }
          } finally {
            modulePreparationMs = performance.now() - started;
          }
        };
      }
    } finally {
      // The sync loader can resume this candidate before its worker returns.
      // Stop late results binding to a record even if module creation fails.
      moduleOwner.preparationClosed = true;
      if (!cliMetadata && !staged?.capturing) {
        recordImportedPluginId(record.id);
      }
      state.pluginLoadAttemptCount++;
      params.logger.debug?.(`[plugins] loading ${record.id} from ${safeSource}`);
    }
    if (staged?.capturing) {
      finish();
      return;
    }
    const loadPluginModule = (source: string) =>
      restored ? restored.loadModule(source) : params.loadPluginModule(source, moduleOwner);
    const mod = withProfile(
      { pluginId: record.id, source: safeSource },
      registrationPlan.mode,
      () => traceRun(() => loadPluginModule(safeSource) as OpenClawPluginModule),
    );
    moduleLoadMs = performance.now() - beforeModuleLoad;
    const instance = getPluginInstance(record);
    const loadSetupCandidate = () =>
      loadSetupRuntimeChannelCandidate({
        mod,
        manifestRecord,
        record,
        registrationPlan,
        runtimeCandidateEntry,
        safeSource,
        rejectHardlinks,
        loadPluginModule,
        registryBuilder: params.registryBuilder,
        cfg: context.cfg,
        entry,
        seenIds: state.seenIds,
        logger: params.logger,
        pushPluginLoadError,
      });
    if (instance ? instance.run(loadSetupCandidate) : loadSetupCandidate()) {
      return;
    }

    const { definition, register } = resolvePluginModuleExport(mod);
    if (definition?.id && definition.id !== record.id) {
      pushPluginLoadError(
        `plugin id mismatch (config uses "${record.id}", export uses "${definition.id}")`,
      );
      return;
    }
    record.name = definition?.name ?? record.name;
    record.description = definition?.description ?? record.description;
    record.version = definition?.version ?? record.version;
    const manifestKind = record.kind;
    const exportKind = definition?.kind;
    if (manifestKind && exportKind && !kindsEqual(manifestKind, exportKind)) {
      registry.diagnostics.push({
        level: "warn",
        pluginId: record.id,
        source: record.source,
        message: `plugin kind mismatch (manifest uses "${String(manifestKind)}", export uses "${String(exportKind)}")`,
      });
    }
    record.kind = definition?.kind ?? record.kind;
    if (hasKind(record.kind, "memory") && memorySlot === record.id) {
      state.memorySlotMatched = true;
    }
    let addPassiveProvider = false;
    if (registrationPlan.runRuntimeCapabilityPolicy) {
      const memoryDecision = memoryDecisionFor(record.kind);
      if (!memoryDecision.enabled && asBackend) {
        registrationPlan = memoryBackendPlan();
        record.memoryBackend = true;
      } else if (!memoryDecision.enabled) {
        params.registryBuilder.rollbackPluginGlobalSideEffects(record.id, record);
        disableMemoryPlugin(memoryDecision.reason);
        return;
      } else if (memoryDecision.selected && hasKind(record.kind, "memory")) {
        state.selectedMemoryPluginId = record.id;
        record.memorySlotSelected = true;
      } else if (asBackend && hasKind(record.kind, "memory")) {
        record.memoryBackend = true;
        addPassiveProvider = memoryDecision.workspaceFeatures === true;
      }
    }
    if (params.validateOnly) {
      const ownedDefinition = instance?.wrap(definition) ?? definition;
      for (const collector of ownedDefinition?.securityAuditCollectors ?? []) {
        params.registryBuilder.registerSecurityAuditCollector(record, collector);
      }
      finish();
      return;
    }
    if (typeof register !== "function") {
      const wrongLoaderError = formatBundledChannelWrongLoaderError(record.kind);
      if (wrongLoaderError) {
        params.logger.error(
          `[plugins] ${record.id} ${wrongLoaderError}; check that plugin is loaded via bundled channel discovery, not legacy plugin loader`,
        );
        pushPluginLoadError(wrongLoaderError);
      } else {
        params.logger.error(`[plugins] ${record.id} missing register/activate export`);
        pushPluginLoadError(formatMissingPluginRegisterError(mod, context.env));
      }
      return;
    }
    beforeRegister = performance.now();
    const registerPlugin = () => {
      const ownedDefinition = instance?.wrap(definition) ?? definition;
      if (!cliMetadata && registrationPlan.mode !== "memory-backend") {
        for (const command of ownedDefinition?.nodeHostCommands ?? []) {
          params.registryBuilder.registerNodeHostCommand(record, command);
        }
      }
      if (registrationPlan.runFullActivationOnlyRegistrations) {
        if (ownedDefinition?.reload) {
          params.registryBuilder.registerReload(record, ownedDefinition.reload);
        }
        for (const collector of ownedDefinition?.securityAuditCollectors ?? []) {
          params.registryBuilder.registerSecurityAuditCollector(record, collector);
        }
      }
      const createApi = (registrationMode: typeof registrationPlan.mode) =>
        params.registryBuilder.createApi(record, {
          config: context.cfg,
          pluginConfig: validatedConfig.value,
          hookPolicy: entry?.hooks,
          registrationMode,
        });
      const api = createApi(registrationPlan.mode);
      const backendApi = addPassiveProvider ? createApi("memory-backend") : undefined;
      const registerRole = (role: typeof api) =>
        withProfile(
          { pluginId: record.id, source: record.source },
          `${role.registrationMode}:register`,
          () => runPluginRegisterSyncInRegistry(register, role, registry, record.id),
        );
      registerRole(api);
      if (backendApi) {
        registerRole(backendApi);
      }
    };
    if (instance) {
      traceRun(() => instance.run(registerPlugin));
    } else {
      traceRun(registerPlugin);
    }
    if (!cliMetadata && registrationPlan.runRuntimeCapabilityPolicy) {
      registerPluginDashboardCapabilities({ record, registry });
      artifactSelection.runtimeRegistrationComplete = true;
    }
    finish();
    if (clearMismatchedQuarantineAfterLoad) {
      clearActiveDegradedPlugin(pluginId);
    }
  } catch (error) {
    const failurePhase = beforeRegister === undefined ? "load" : "register";
    let failure = error;
    try {
      params.options.prepareRegistrationFailureCleanup?.(registry, record);
    } catch (cleanupError) {
      failure = new AggregateError(
        [error, cleanupError],
        `${formatErrorMessage(error)}; registration cleanup preparation failed: ${formatErrorMessage(cleanupError)}`,
        { cause: error },
      );
    }
    params.registryBuilder.rollbackPluginGlobalSideEffects(record.id, record);
    const install = installOwner ? context.installRecords[installOwner] : undefined;
    recordPluginError({
      logger: params.logger,
      clawhubSpec: install?.source === "clawhub" ? install.spec : undefined,
      registry,
      record,
      seenIds: state.seenIds,
      phase: failurePhase,
      error: failure,
      logPrefix: `[plugins] ${record.id} failed during ${failurePhase} from ${record.source}: `,
      diagnosticMessagePrefix: `plugin failed during ${failurePhase}: `,
      missingDependencyHint,
      ...(error instanceof PluginDashboardDeclarationError
        ? { diagnosticCode: "dashboard-declaration-invalid" }
        : {}),
    });
    failed = true;
  } finally {
    recordPluginStartupDiagnostics(params, record, {
      beforeModuleLoad,
      beforeRegister,
      configValidationMs,
      artifactPreparationMs,
      moduleLoadMs,
      modulePreparationMs,
      failed,
    });
  }
}

function resolveCliMetadataEntrySource(rootDir: string, source: string): string | null {
  for (const directory of new Set([rootDir, path.dirname(source)])) {
    for (const extension of [".ts", ".js", ".mjs", ".cjs"]) {
      const candidate = path.join(directory, `cli-metadata${extension}`);
      if (pluginCacheExistsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}
