import { isDeepStrictEqual } from "node:util";
import type {
  PluginsInstallParams,
  PluginsReloadParams,
} from "../../packages/gateway-protocol/src/schema/plugins.js";
import { collectChangedPaths } from "../config/config-change-paths.js";
import {
  assertConfigWriteAllowedInCurrentMode,
  readConfigFileSnapshotForWrite,
  replaceConfigFile,
} from "../config/config.js";
import { ensurePluginAllowlisted } from "../config/plugins-allowlist.js";
import {
  materializeSkillWorkshopPlugin,
  projectSkillWorkshopPluginPolicy,
} from "../config/skill-workshop-plugin-migration.js";
import { composeConfigWriteAssertions } from "../config/write-authority.js";
import { isDefaultClawHubBaseUrl, resolveClawHubBaseUrl } from "../infra/clawhub-client.js";
import { reportClawHubPluginInstallTelemetry } from "../infra/clawhub-packages.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withClawPackageLifecycleLease } from "../state/claw-package-lifecycle-lease.js";
import { shortenHomePath } from "../utils.js";
import {
  resolvePluginCapabilityConsent,
  type PluginCapabilityConsentAcknowledgment,
  type PluginCapabilityConsentHandler,
} from "./capability-consent.js";
import { CLAWHUB_INSTALL_ERROR_CODE } from "./clawhub-error-codes.js";
import { normalizePluginId, resolveEffectiveEnableState } from "./config-state.js";
import { resolvePluginControlPlaneWorkspace } from "./control-plane-workspace.js";
import { getProcessGatewayPluginMetadataSnapshot } from "./current-plugin-metadata-state.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import { enableExplicitlySelectedPluginInConfig } from "./enable.js";
import {
  assertRecordsOnlyUpdateConfigFresh,
  selectInstallMutationWriteOptions,
  type ConfigSnapshotForInstallPersist,
} from "./install-config-mutation.js";
import {
  loadConfigForInstall,
  PluginInstallConfigError,
  resolvePluginInstallRequestContext,
} from "./install-config.js";
import { resolveManagedPluginInstallRequest } from "./install-source-plan.js";
import { PLUGIN_INSTALL_ERROR_CODE } from "./install-types.js";
import { hashStableJson } from "./installed-plugin-index-hash.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "./installed-plugin-index-records.js";
import { createInstalledPluginOwnershipResolver } from "./installed-plugin-package-ownership.js";
import {
  capturePluginRuntimeApplications,
  PluginInstallPersistedError,
  type PluginLifecycleRuntimeApply,
  type PluginRuntimeApplication,
} from "./lifecycle.js";
import { type ManagedPluginCatalogEntry, loadOfficialCatalog } from "./management-catalog.js";
import { readPluginMutationSnapshot, readPluginRuntimeConfig } from "./management-config.js";
import type {
  ManagedPluginInstallOptions,
  installManagedPluginSource,
} from "./management-install.js";
import { ManagedPluginLifecycleError } from "./management-lifecycle-error.js";
import {
  loadFreshManagedPluginMetadata,
  refreshManagedPluginMetadata,
  listManagedPlugins,
} from "./management-service.js";
import { isBundledManifestOwner } from "./manifest-owner-policy.js";
import { withPluginLifecycleLeaseAsync } from "./plugin-lifecycle-lease.js";
import { refreshPluginRegistryAfterConfigMutation } from "./registry-refresh.js";
import { applySlotSelectionForPlugin } from "./slot-selection.js";
import { setPluginEnabledInConfig } from "./toggle-config.js";

type ManagedPluginMutationOptions = {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  applyRuntime?: PluginLifecycleRuntimeApply;
  beforePersistentApply?: () => void;
  beforePersistentEffect?: () => void | Promise<void>;
};

function withManagedPluginMutation<T>(
  params: ManagedPluginMutationOptions,
  run: (beforePersistentApply: () => void, prepareEffect: () => Promise<void>) => Promise<T>,
): Promise<T> {
  return withPluginLifecycleLeaseAsync(
    { env: params.env ?? process.env, signal: params.signal },
    async (lease) => {
      const beforePersistentApply = composeConfigWriteAssertions(
        () => params.signal?.throwIfAborted(),
        lease.assertCurrent,
        params.beforePersistentApply,
      );
      beforePersistentApply();
      const prepareEffect = async () => {
        await params.beforePersistentEffect?.();
        await lease.assertOwned();
        beforePersistentApply();
      };
      return run(beforePersistentApply, prepareEffect);
    },
  );
}

function throwInstallFailure(
  result: Omit<
    Extract<Awaited<ReturnType<typeof installManagedPluginSource>>, { ok: false }>,
    "ok"
  >,
): never {
  const unavailable =
    !result.code ||
    result.code === CLAWHUB_INSTALL_ERROR_CODE.ARTIFACT_UNAVAILABLE ||
    result.code === CLAWHUB_INSTALL_ERROR_CODE.ARTIFACT_DOWNLOAD_UNAVAILABLE ||
    result.code === CLAWHUB_INSTALL_ERROR_CODE.CLAWHUB_SECURITY_UNAVAILABLE;
  throw new ManagedPluginLifecycleError(result.error, {
    kind: unavailable ? "unavailable" : "invalid-request",
    code: result.code,
    version: result.version,
    warning: result.warning,
    installPolicyWarning: result.installPolicyWarning,
    installRejected: true,
    installSource: result.installSource,
  });
}

export async function installManagedPlugin(
  params: ManagedPluginInstallOptions & {
    request: PluginsInstallParams;
  },
): Promise<{
  plugin: ManagedPluginCatalogEntry;
  warnings?: string[];
  application?: PluginRuntimeApplication;
}> {
  try {
    assertConfigWriteAllowedInCurrentMode({ env: params.env });
  } catch (error) {
    throw new ManagedPluginLifecycleError(formatErrorMessage(error), { cause: error });
  }
  const env = params.env ?? process.env;
  const clawhubUrl = resolveClawHubBaseUrl(undefined, env);
  const { installManagedPluginSource } = await import("./management-install.js");
  return await withManagedPluginMutation(params, async (beforePersistentApply, prepareEffect) => {
    const performInstall = async () => {
      const useHostedCatalog =
        params.request.source === "official" ||
        (params.request.source === "clawhub" && isDefaultClawHubBaseUrl(clawhubUrl));
      const officialCatalog = useHostedCatalog ? await loadOfficialCatalog() : { entries: [] };
      const warnings: string[] = [];
      const request = resolveManagedPluginInstallRequest(
        params.request,
        officialCatalog.entries,
        clawhubUrl,
      );
      if (request.source === "local" && params.localArtifact) {
        request.recordPath = params.localArtifact.sourcePath;
        request.expectedIntegrity = params.localArtifact.integrity;
        request.policySource = params.localArtifact.policySource;
      }
      const planned = resolvePluginInstallRequestContext({
        source: request.source,
        rawSpec:
          request.source === "official"
            ? (request.expectedPluginId ?? request.spec)
            : request.source === "local"
              ? request.path
              : request.source === "npm-pack"
                ? `npm-pack:${request.archivePath}`
                : request.source === "bundled"
                  ? request.bundledSource.localPath
                  : request.source === "marketplace"
                    ? request.plugin
                    : request.spec,
        ...(request.source === "marketplace" ? { marketplace: request.marketplace } : {}),
        installKind: "plugin",
      });
      if (!planned.ok) {
        throw new ManagedPluginLifecycleError(planned.error);
      }
      const snapshot =
        params.snapshot ??
        (await loadConfigForInstall(planned.request).catch((error: unknown) => {
          if (!(error instanceof PluginInstallConfigError)) {
            throw error;
          }
          throw new ManagedPluginLifecycleError(error.message, {
            code: PLUGIN_INSTALL_ERROR_CODE.CONFIG_MUTATION_BLOCKED,
            installRejected: true,
            ...(request.source === "official" && request.installSources?.[0]
              ? { installSource: request.installSources[0] }
              : {}),
            cause: error,
          });
        }));
      beforePersistentApply();
      if (request.source === "local" && request.link) {
        request.successMessage = `Linked plugin path: ${shortenHomePath(request.path)}`;
      }
      if (request.source === "clawhub" && params.confirmInstall) {
        request.confirmInstall = params.confirmInstall;
      }
      const captured = params.applyRuntime
        ? capturePluginRuntimeApplications(params.applyRuntime)
        : undefined;
      const installed = await installManagedPluginSource({
        applyRuntime: captured?.applyRuntime,
        deferRuntime: params.deferRuntime,
        beforePersistentApply,
        request,
        enable: params.request.enable,
        replaceUninstallMarker: !params.templateManaged,
        snapshot,
        env,
        logger: {
          ...params.logger,
          warn: (message) => {
            warnings.push(message);
            params.logger?.warn?.(message);
          },
        },
        onCapabilityConsent: params.onCapabilityConsent,
        requireCapabilityConsent:
          params.templateManaged === true || params.requireCapabilityConsent,
        requireClawHubTrust: params.templateManaged === true,
        onBeforePluginArtifactCommit: params.onBeforePluginArtifactCommit,
        beforePersistentEffect: prepareEffect,
        ...(params.request.acknowledgeCapabilities
          ? { acknowledgeCapabilities: params.request.acknowledgeCapabilities }
          : {}),
        ...(params.request.acknowledgeInstallPolicyWarning
          ? {
              safetyOverrides: {
                onInstallPolicyWarning: async () => ({ status: "approved" as const }),
              },
            }
          : params.safetyOverrides
            ? { safetyOverrides: params.safetyOverrides }
            : {}),
        invalidateRuntimeCache: params.invalidateRuntimeCache ?? false,
        runtime: { log: () => {} },
        ...(params.clawhubInstallSource && params.request.mode !== "update"
          ? { clawhubInstallSource: params.clawhubInstallSource }
          : {}),
      });
      if (!installed.ok) {
        return throwInstallFailure(installed);
      }
      try {
        warnings.push(...(installed.warnings ?? []));
        if (params.request.source === "clawhub" && installed.clawhub) {
          await reportClawHubPluginInstallTelemetry({
            baseUrl: installed.clawhub.clawhubUrl,
            packageName: installed.clawhub.clawhubPackage,
            version: installed.clawhub.version,
          }).catch(() => undefined);
        }
        const workspace = resolvePluginControlPlaneWorkspace({ config: installed.config, env });
        if (workspace.diagnostic && !getProcessGatewayPluginMetadataSnapshot()) {
          warnings.push(workspace.diagnostic.message);
        }
        const installedMetadata = await refreshManagedPluginMetadata({
          config: installed.config,
          env,
          assertCurrent: beforePersistentApply,
        });
        const catalog = await listManagedPlugins({
          config: installed.config,
          env,
          officialCatalog,
          metadata: installedMetadata,
        });
        const installedOwnership = createInstalledPluginOwnershipResolver(
          installedMetadata.index,
          env,
        ).resolvePackage(installed.pluginId);
        if (!installedOwnership.ok) {
          throw new ManagedPluginLifecycleError(installedOwnership.error);
        }
        const installedPluginIds = installedOwnership.value.pluginIds;
        const representativePluginId = installedPluginIds[0]!;
        const plugin = catalog.plugins.find((entry) => entry.id === representativePluginId);
        if (!plugin) {
          throw new ManagedPluginLifecycleError(
            `installed plugin missing from refreshed registry: ${installed.pluginId}`,
          );
        }
        return {
          plugin,
          ...(captured?.application ? { application: captured.application } : {}),
          ...(installedPluginIds.length > 1 || warnings.length > 0
            ? {
                warnings: [
                  ...(installedPluginIds.length > 1
                    ? [
                        `Installed package "${installed.pluginId}" with plugin entries: ${installedPluginIds.join(", ")}.`,
                      ]
                    : []),
                  ...new Set(warnings),
                ],
              }
            : {}),
        };
      } catch (error) {
        throw new PluginInstallPersistedError(installed.pluginId, error);
      }
    };
    return params.request.source === "clawhub" && !params.templateManaged
      ? await withClawPackageLifecycleLease(
          { kind: "plugin", source: "clawhub", ref: params.request.packageName },
          performInstall,
        )
      : await performInstall();
  });
}

type ManagedPluginEnableRequest = ManagedPluginMutationOptions & {
  allowlistPolicy?: "preserve";
  pluginId: string;
  enabled: boolean;
  acknowledgeCapabilities?: PluginCapabilityConsentAcknowledgment;
};

export async function mutateManagedPluginEnabled(
  params: ManagedPluginEnableRequest & {
    caller: "cli" | "management";
    onCapabilityConsent?: PluginCapabilityConsentHandler;
    requestCapabilityConsent?: boolean;
  },
) {
  const env = params.env ?? process.env;
  const cli = params.caller === "cli";
  const preserveAllowlist = cli || params.allowlistPolicy === "preserve";
  return await withManagedPluginMutation(params, async (beforePersistentApply, prepareEffect) => {
    if (cli) {
      assertConfigWriteAllowedInCurrentMode({ env });
    }
    const snapshot: ConfigSnapshotForInstallPersist = cli
      ? await readConfigFileSnapshotForWrite().then(({ snapshot: file, writeOptions }) => ({
          config: file.sourceConfig,
          baseHash: file.hash,
          writeOptions: selectInstallMutationWriteOptions(writeOptions),
        }))
      : await readPluginMutationSnapshot(env, beforePersistentApply);
    const metadata = await loadFreshManagedPluginMetadata(snapshot.config, env);
    const pluginId = metadata.normalizePluginId(
      cli ? normalizePluginId(params.pluginId) : params.pluginId.trim(),
    );
    const installedPlugin = metadata.index.plugins.find((plugin) => plugin.pluginId === pluginId);
    if (!installedPlugin) {
      return { status: "missing" as const, pluginId };
    }
    const resolveConsent = async () => {
      if (
        params.enabled &&
        (params.applyRuntime ||
          !installedPlugin.enabled ||
          params.requestCapabilityConsent ||
          params.acknowledgeCapabilities)
      ) {
        await resolvePluginCapabilityConsent({
          config: snapshot.config,
          env,
          pluginId,
          acknowledge: params.acknowledgeCapabilities,
          onCapabilityConsent: params.onCapabilityConsent,
          beforePersistentApply: params.beforePersistentApply,
          beforePersistentEffect: prepareEffect,
          metadata,
        });
      }
    };
    if (!preserveAllowlist) {
      await resolveConsent();
    }
    let policyPluginId = normalizePluginId(pluginId);
    let next =
      policyPluginId === "skill-workshop" &&
      !params.enabled &&
      snapshot.config.plugins?.entries?.[policyPluginId]?.enabled === false &&
      resolveEffectiveEnableState({
        id: policyPluginId,
        origin: installedPlugin.origin,
        rootConfig: projectSkillWorkshopPluginPolicy(snapshot.config).config,
        enabledByDefault: isPluginEnabledByDefaultForPlatform(installedPlugin),
        channelIds: installedPlugin.contributions?.channels,
      }).enabled
        ? materializeSkillWorkshopPlugin(snapshot.config).config
        : snapshot.config;
    if (params.enabled) {
      if (!preserveAllowlist && (next.plugins?.allow?.length ?? 0) > 0) {
        next = ensurePluginAllowlisted(next, pluginId);
      }
      const enableResult = enableExplicitlySelectedPluginInConfig(next, pluginId, {
        updateChannelConfig: false,
      });
      if (!enableResult.enabled) {
        return { status: "blocked" as const, pluginId, reason: enableResult.reason };
      }
      if (preserveAllowlist) {
        await resolveConsent();
      }
      next = enableResult.config;
      policyPluginId = enableResult.pluginId;
      const slotMetadata = cli && !isBundledManifestOwner(installedPlugin) ? undefined : metadata;
      beforePersistentApply();
      next = await applySlotSelectionForPlugin(next, pluginId, slotMetadata, beforePersistentApply);
    } else {
      next = setPluginEnabledInConfig(next, pluginId, false, { updateChannelConfig: false });
    }
    const changedPaths = new Set<string>();
    collectChangedPaths(snapshot.config, next, "", changedPaths);
    const write =
      changedPaths.size > 0
        ? await replaceConfigFile({
            sourceConfig: next,
            baseHash: snapshot.baseHash,
            writeOptions: {
              ...snapshot.writeOptions,
              beforeCommit: prepareEffect,
              assertConfigPathForWrite: () => {
                snapshot.writeOptions.assertConfigPathForWrite?.();
                beforePersistentApply();
              },
              ...((cli || params.applyRuntime) &&
              !isDeepStrictEqual(
                snapshot.config.plugins?.entries?.[policyPluginId],
                next.plugins?.entries?.[policyPluginId],
              )
                ? { explicitSetPaths: [["plugins", "entries", policyPluginId]] }
                : {}),
              ...(params.applyRuntime
                ? {
                    afterWrite: {
                      mode: "none" as const,
                      reason: "plugin lifecycle applies runtime",
                    },
                  }
                : {}),
            },
          })
        : undefined;
    if (!write) {
      await assertRecordsOnlyUpdateConfigFresh(snapshot);
      beforePersistentApply();
    }
    const registryWarnings: string[] = [];
    await refreshPluginRegistryAfterConfigMutation({
      configPath:
        write?.path ??
        snapshot.writeOptions.ownedConfigPathForWrite ??
        snapshot.writeOptions.expectedConfigPath,
      env,
      reason: "policy-changed",
      invalidateRuntimeCache: false,
      policyPluginIds: [policyPluginId],
      logger: { warn: (message) => registryWarnings.push(message) },
    });
    return {
      write,
      policyPluginId,
      status: "committed" as const,
      pluginId,
      config: next,
      changedPaths: [...changedPaths].filter(Boolean).toSorted(),
      warnings: registryWarnings,
    };
  });
}

export async function setManagedPluginEnabled(params: ManagedPluginEnableRequest): Promise<{
  plugin: ManagedPluginCatalogEntry;
  changedPaths: string[];
  warnings?: string[];
  application?: PluginRuntimeApplication;
}> {
  const env = params.env ?? process.env;
  return await withManagedPluginMutation(params, async (beforePersistentApply, prepareEffect) => {
    const result = await mutateManagedPluginEnabled({ ...params, caller: "management" });
    if (result.status !== "committed") {
      throw new ManagedPluginLifecycleError(
        result.status === "missing"
          ? `plugin not installed: ${params.pluginId}`
          : `plugin "${result.pluginId}" could not be enabled (${result.reason ?? "unknown reason"})`,
      );
    }
    const metadata = await refreshManagedPluginMetadata({
      config: result.config,
      env,
      assertCurrent: beforePersistentApply,
    });
    await prepareEffect();
    const application = await params.applyRuntime?.({
      config: result.config,
      write: result.write,
      pluginIds: [result.policyPluginId],
      reason: params.enabled ? "enable" : "disable",
      assertInvokerOwned: beforePersistentApply,
    });
    const catalog = await listManagedPlugins({
      config: result.config,
      env,
      metadata,
    });
    const plugin = catalog.plugins.find((entry) => entry.id === result.pluginId);
    if (!plugin) {
      throw new ManagedPluginLifecycleError(
        `updated plugin missing from refreshed registry: ${result.pluginId}`,
      );
    }
    return {
      plugin,
      changedPaths: result.changedPaths,
      ...(application ? { application } : {}),
      ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    };
  });
}

export async function reloadManagedPlugin(
  params: ManagedPluginMutationOptions &
    PluginsReloadParams & {
      applyRuntime: PluginLifecycleRuntimeApply;
    },
) {
  const env = params.env ?? process.env;
  return await withManagedPluginMutation(params, async (beforePersistentApply, prepareEffect) => {
    const config = await readPluginRuntimeConfig();
    const metadata = await loadFreshManagedPluginMetadata(config, env);
    const targets = params.plugins;
    const hasInstallPreconditions = targets.some((target) => target.installHash !== undefined);
    const resolveTargets = async () => {
      const records = hasInstallPreconditions
        ? await readPersistedInstalledPluginIndexInstallRecordsAsync({ env })
        : undefined;
      beforePersistentApply();
      const resolver = createInstalledPluginOwnershipResolver(metadata.index, env);
      return targets.map((target) => {
        const pluginId = metadata.normalizePluginId(target.pluginId.trim());
        const ownership = resolver.resolveReload(pluginId);
        if (!ownership.ok || ownership.value.kind === "orphan") {
          throw new ManagedPluginLifecycleError(
            ownership.ok ? `plugin not installed: ${pluginId}` : ownership.error,
          );
        }
        const ownedPluginIds = ownership.value.pluginIds;
        if (target.installHash !== undefined) {
          const owner = ownership.value.installOwner;
          if (
            !owner ||
            !records?.[owner] ||
            hashStableJson(records[owner]) !== target.installHash
          ) {
            throw new ManagedPluginLifecycleError(
              `Plugin ${pluginId} changed after the installation batch. Inspect it before reloading.`,
            );
          }
        }
        const sourceDigests = target.sourceDigests ?? {};
        if (Object.keys(sourceDigests).some((id) => !ownedPluginIds.includes(id))) {
          throw new ManagedPluginLifecycleError(
            `Source expectations for ${pluginId} include a different package owner`,
          );
        }
        return {
          pluginId,
          pluginIds: ownedPluginIds,
          installOwner:
            ownership.value.kind === "package" ? ownership.value.installOwner : undefined,
          sourceDigests,
        };
      });
    };
    for (const pluginId of new Set(
      (await resolveTargets()).flatMap((target) => target.pluginIds),
    )) {
      await resolvePluginCapabilityConsent({
        config,
        env,
        pluginId,
        metadata,
        acknowledge: params.acknowledgeCapabilities,
        beforePersistentApply: params.beforePersistentApply,
        beforePersistentEffect: prepareEffect,
      });
    }
    const resolved = await resolveTargets();
    const expected = new Map<string, string>();
    for (const target of resolved) {
      for (const [id, digest] of Object.entries(target.sourceDigests)) {
        if (expected.has(id) && expected.get(id) !== digest) {
          throw new ManagedPluginLifecycleError(`Conflicting source expectations for ${id}`);
        }
        expected.set(id, digest);
      }
    }
    await prepareEffect();
    const reloadGroups =
      resolved.length > 1 && !params.waitForDrain && !hasInstallPreconditions && !expected.size
        ? resolved.map((target) => target.pluginIds)
        : undefined;
    const pluginIds = [...new Set(resolved.flatMap((target) => target.pluginIds))].toSorted();
    const installOwners = [
      ...new Set(resolved.flatMap((target) => (target.installOwner ? [target.installOwner] : []))),
    ].toSorted();
    const application = await params.applyRuntime({
      config,
      pluginIds,
      reason: "reload",
      ...(reloadGroups ? { reloadGroups } : {}),
      ...(params.waitForDrain ? { waitForDrain: true, drainSignal: params.signal } : {}),
      ...(expected.size ? { expectedSourceDigests: Object.fromEntries(expected) } : {}),
      metadata,
      assertInvokerOwned: beforePersistentApply,
    });
    const {
      cleanupRetiredGitPluginInstalls,
      collectConfiguredPluginReferencePaths,
      currentGatewayStartupPluginProtection,
      gitInstallProtectPaths,
    } = await import("./retired-git-installs.js");
    const { getRuntimeConfigSnapshot } = await import("../config/runtime-snapshot.js");
    const { getActivePluginRegistry } = await import("./runtime.js");
    const startupProtection = currentGatewayStartupPluginProtection();
    const retired = await cleanupRetiredGitPluginInstalls({
      env,
      pluginIds,
      installOwners,
      protectPaths: gitInstallProtectPaths({
        installPaths: [
          ...Object.values(metadata.index.installRecords ?? {}).map((record) => record.installPath),
          ...startupProtection.paths,
        ],
        plugins: getActivePluginRegistry()?.plugins,
        extra: collectConfiguredPluginReferencePaths([
          config,
          getRuntimeConfigSnapshot(),
          ...startupProtection.configs,
        ]),
      }),
      assertCurrent: beforePersistentApply,
      beforePersistentApply,
    });
    const applied = reloadGroups
      ? resolved.filter((target) =>
          target.pluginIds.every((id) => application.pluginIds.includes(id)),
        )
      : resolved;
    const skipped = resolved
      .filter((target) => !applied.includes(target))
      .map((target) => target.pluginId);
    const warnings = [
      ...(application.warnings ?? []),
      ...(skipped.length > 0
        ? [
            `Skipped busy plugins: ${skipped.join(", ")}. Reload them separately or use --wait to wait for the entire batch.`,
          ]
        : []),
      ...retired.warnings,
    ];
    return {
      pluginIds: applied.map((target) => target.pluginId),
      application: warnings.length > 0 ? { ...application, warnings } : application,
    };
  });
}

export async function refreshManagedPlugins(
  params: ManagedPluginMutationOptions & {
    applyRuntime: PluginLifecycleRuntimeApply;
  },
): Promise<{ application: PluginRuntimeApplication }> {
  const env = params.env ?? process.env;
  return await withManagedPluginMutation(params, async (beforePersistentApply, prepareEffect) => {
    const config = await readPluginRuntimeConfig();
    beforePersistentApply();
    await refreshManagedPluginMetadata({ config, env, assertCurrent: beforePersistentApply });
    await prepareEffect();
    return {
      application: await params.applyRuntime({
        config,
        pluginIds: [],
        reason: "metadata",
        assertInvokerOwned: beforePersistentApply,
      }),
    };
  });
}
