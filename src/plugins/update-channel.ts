import { PLUGIN_CAPABILITY_CONSENT_REQUIRED } from "../../packages/gateway-protocol/src/capability-consent-error-details.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { parseClawHubPluginSpec } from "../infra/clawhub-spec.js";
import { readInstalledPackageVersion } from "../infra/package-update-utils.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { buildBundledPluginLoadPathAliases } from "./bundled-load-path-aliases.js";
import { resolveBundledPluginSources } from "./bundled-sources.js";
import {
  capturePluginCapabilityConsentHandlerErrors,
  prepareManagedPluginArtifactConsentHandler,
  type PluginCapabilityConsentHandler,
} from "./capability-consent.js";
import { isUnavailableClawHubTarget } from "./clawhub-error-codes.js";
import { buildClawHubPluginInstallRecordFields } from "./clawhub-install-records.js";
import { installPluginFromClawHub } from "./clawhub.js";
import {
  getExternalizedBundledPluginClawHubSpec,
  getExternalizedBundledPluginNpmSpec,
  getExternalizedBundledPluginTargetId,
  type ExternalizedBundledPluginBridge,
} from "./externalized-bundled-plugins.js";
import {
  installWithChannelFallback,
  installWithSourceFallback,
  NpmChannelResolutionError,
  resolvePluginInstallSources,
  resolveClawHubInstallSpecsForUpdateChannel,
  resolveNpmInstallSpecsForUpdateChannel,
} from "./install-channel-specs.js";
import {
  copyPluginInstallTransactionRequest,
  retainPluginInstallTransaction,
  withPluginInstallTransactions,
} from "./install-transaction.js";
import { installPluginFromNpmSpec } from "./install.js";
import { buildNpmResolutionInstallFields, recordPluginInstall } from "./installs.js";
import { ManagedPluginLifecycleError } from "./management-lifecycle-error.js";
import { withPluginLifecycleLease } from "./plugin-lifecycle-lease.js";
import { listStaleLocalBundledPluginInstallRecords } from "./stale-local-bundled-plugin-install-records.js";
import { formatClawHubInstallFailure, formatNpmInstallFailure } from "./update-attempt.js";
import {
  buildLoadPathHelpers,
  isBridgeBundledPathRecord,
  isExternalizedBundledPluginEnabled,
  migratePluginConfigId,
  userPathsEqual,
  removeBridgeBundledLoadPaths,
  resolveBridgeInstallRecord,
} from "./update-config.js";
import {
  isBridgeRegistryInstall,
  isTrustedSourceLinkedOfficialBridgeNpmInstall,
  resolveNpmSpecPackageName,
  type PluginUpdateLogger,
  type PluginUpdateOutcome,
} from "./update-source.js";

type PluginChannelSyncSummary = {
  switchedToBundled: string[];
  switchedToClawHub: string[];
  switchedToNpm: string[];
  warnings: string[];
  errors: Pick<PluginUpdateOutcome, "pluginId" | "message" | "code">[];
};

export type PluginChannelSyncResult = {
  config: OpenClawConfig;
  changed: boolean;
  summary: PluginChannelSyncSummary;
};

export async function syncPluginsForUpdateChannel(params: {
  config: OpenClawConfig;
  channel: UpdateChannel;
  coreVersion?: string;
  timeoutMs?: number;
  workTimeoutMs?: number | null;
  skipIds?: ReadonlySet<string>;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  logger?: PluginUpdateLogger;
  externalizedBundledPluginBridges?: readonly ExternalizedBundledPluginBridge[];
  onCapabilityConsent?: PluginCapabilityConsentHandler;
  beforePersistentEffect?: () => void;
}): Promise<PluginChannelSyncResult> {
  return await withPluginLifecycleLease(
    { env: params.env, assertCurrent: params.beforePersistentEffect },
    (lease) => withPluginInstallTransactions(params, lease, syncPluginsForUpdateChannelWithLease),
  );
}

async function syncPluginsForUpdateChannelWithLease(
  params: Parameters<typeof syncPluginsForUpdateChannel>[0],
): Promise<PluginChannelSyncResult> {
  const env = params.env ?? process.env;
  const logger = params.logger ?? {};
  const consent = capturePluginCapabilityConsentHandlerErrors(params.onCapabilityConsent);
  const summary: PluginChannelSyncSummary = {
    switchedToBundled: [],
    switchedToClawHub: [],
    switchedToNpm: [],
    warnings: [],
    errors: [],
  };
  const bundled = resolveBundledPluginSources({
    workspaceDir: params.workspaceDir,
    env,
  });

  let next = params.config;
  const loadHelpers = buildLoadPathHelpers(next.plugins?.load?.paths ?? [], env);
  // Discovery loads packaged bundled roots without a load path, and Doctor removes
  // these aliases (bundled-plugin-load-paths). Writing one would churn every update.
  const addBundledLoadPath = (localPath: string) => {
    if (buildBundledPluginLoadPathAliases(localPath).length === 0) {
      loadHelpers.addPath(localPath);
    }
  };
  let installs = next.plugins?.installs ?? {};
  let changed = false;
  const retainedLinks = new Set<string>();
  for (const [pluginId, record] of Object.entries(installs)) {
    const bundledInfo = bundled.get(pluginId);
    if (params.skipIds?.has(pluginId) || record.source !== "path" || !bundledInfo) {
      continue;
    }
    const linkedPath = loadHelpers.paths.find(
      (loadPath) =>
        !userPathsEqual(loadPath, bundledInfo.localPath, env) &&
        (userPathsEqual(loadPath, record.sourcePath, env) ||
          userPathsEqual(loadPath, record.installPath, env)),
    );
    if (!linkedPath) {
      continue;
    }
    retainedLinks.add(pluginId);
    const warning = `Retained linked plugin "${pluginId}" at ${linkedPath}; update this plugin at its source.`;
    summary.warnings.push(warning);
    logger.warn?.(warning);
  }

  const retired = new Set(
    listStaleLocalBundledPluginInstallRecords({ installRecords: installs, bundled, env }).map(
      ({ pluginId }) => pluginId,
    ),
  );
  for (const [pluginId, record] of Object.entries(installs)) {
    if (retainedLinks.has(pluginId) || params.skipIds?.has(pluginId)) {
      retired.delete(pluginId);
      continue;
    }
    const bundledInfo = bundled.get(pluginId);
    if (params.channel !== "dev" || !bundledInfo) {
      continue;
    }
    if (buildBundledPluginLoadPathAliases(bundledInfo.localPath).length > 0) {
      // Packaged bundles belong to the release, not a second path installation.
      retired.add(pluginId);
      summary.switchedToBundled.push(pluginId);
      continue;
    }
    if (retired.has(pluginId)) {
      continue;
    }
    addBundledLoadPath(bundledInfo.localPath);
    const alreadyBundled =
      record.source === "path" && userPathsEqual(record.sourcePath, bundledInfo.localPath, env);
    if (alreadyBundled) {
      continue;
    }
    next = recordPluginInstall(next, {
      pluginId,
      source: "path",
      sourcePath: bundledInfo.localPath,
      installPath: bundledInfo.localPath,
      ...(bundledInfo.contextEngineIds
        ? { contextEngineIdsByPlugin: { [pluginId]: [...bundledInfo.contextEngineIds] } }
        : {}),
      spec: record.spec ?? bundledInfo.npmSpec,
      version: record.version,
    });
    summary.switchedToBundled.push(pluginId);
    changed = true;
  }
  installs = next.plugins?.installs ?? installs;
  if (retired.size > 0) {
    installs = Object.fromEntries(
      Object.entries(installs).filter(([pluginId]) => !retired.has(pluginId)),
    );
    next = { ...next, plugins: { ...next.plugins, installs } };
    changed = true;
  }
  if (params.channel !== "dev") {
    const bridges = params.externalizedBundledPluginBridges ?? [];
    for (const bridge of bridges) {
      const targetPluginId = getExternalizedBundledPluginTargetId(bridge);
      const bundledInfo = bundled.get(bridge.bundledPluginId);
      if (bundledInfo) {
        continue;
      }
      const existing = resolveBridgeInstallRecord({ installs, bridge });
      if (
        params.skipIds?.has(bridge.bundledPluginId) ||
        params.skipIds?.has(targetPluginId) ||
        (existing && params.skipIds?.has(existing.pluginId))
      ) {
        continue;
      }
      if (
        !isExternalizedBundledPluginEnabled({
          config: next,
          bridge,
        })
      ) {
        continue;
      }

      if (existing && isBridgeRegistryInstall(bridge, existing.record)) {
        if (existing.pluginId !== targetPluginId) {
          next = migratePluginConfigId(next, existing.pluginId, targetPluginId);
          installs = next.plugins?.installs ?? {};
          changed = true;
        }
        removeBridgeBundledLoadPaths({ bridge, loadPaths: loadHelpers, env });
        continue;
      }
      // A registry record does not say whether the source was chosen explicitly.
      // Only image-owned bundled paths authorize automatic source replacement.
      if (existing && !isBridgeBundledPathRecord({ bridge, record: existing.record, env })) {
        continue;
      }

      const npmSpec = getExternalizedBundledPluginNpmSpec(bridge);
      const clawhubSpec = getExternalizedBundledPluginClawHubSpec(bridge);
      const trustedSourceLinkedOfficialInstall = isTrustedSourceLinkedOfficialBridgeNpmInstall({
        targetPluginId,
        npmSpec,
      });
      let channelNpmSpecs: Awaited<
        ReturnType<typeof resolveNpmInstallSpecsForUpdateChannel>
      > | null;
      try {
        channelNpmSpecs =
          npmSpec && trustedSourceLinkedOfficialInstall
            ? await resolveNpmInstallSpecsForUpdateChannel({
                spec: npmSpec,
                timeoutMs: params.timeoutMs,
                updateChannel: params.channel,
                officialPackageName: resolveNpmSpecPackageName(npmSpec),
                coreVersion: params.coreVersion,
              })
            : null;
      } catch (error) {
        if (!(error instanceof NpmChannelResolutionError)) {
          throw error;
        }
        summary.errors.push({ pluginId: targetPluginId, message: error.message, code: error.code });
        logger.warn?.(error.message);
        continue;
      }
      const effectiveNpmSpec = channelNpmSpecs?.installSpec ?? npmSpec;
      const sources = resolvePluginInstallSources({
        npmSpec: effectiveNpmSpec,
        clawhubSpec,
      });
      if (sources.length === 0) {
        const message = `Failed to update ${targetPluginId}: no declared remote source.`;
        summary.errors.push({ pluginId: targetPluginId, message });
        logger.error?.(message);
        continue;
      }

      const onFallback = (warning: string) => {
        summary.warnings.push(warning);
        logger.warn?.(warning);
      };
      const install = async (source: "npm" | "clawhub", spec: string) => {
        // A catalog digest authenticates only its original npm target, never another source/version.
        const expectedIntegrity =
          source === "npm" && spec === npmSpec ? bridge.expectedIntegrity?.trim() : undefined;
        // Each source attempt owns its staged review; a registry fallback cannot inherit approval.
        const capabilityConsent = await prepareManagedPluginArtifactConsentHandler({
          config: next,
          env,
          source,
          spec,
          previousRecords: installs,
          expectedIntegrity,
          onCapabilityConsent: consent.onCapabilityConsent,
          beforePersistentEffect: params.beforePersistentEffect,
        });
        const options = copyPluginInstallTransactionRequest(params, {
          spec,
          config: next,
          mode: "update" as const,
          timeoutMs: params.timeoutMs,
          workTimeoutMs: params.workTimeoutMs,
          expectedPluginId: targetPluginId,
          logger,
          onPluginArtifactAccept: capabilityConsent.onPluginArtifactAccept,
          onBeforePluginArtifactCommit: capabilityConsent.onBeforePluginArtifactCommit,
        });
        let result:
          | Awaited<ReturnType<typeof installPluginFromNpmSpec>>
          | Awaited<ReturnType<typeof installPluginFromClawHub>>;
        try {
          result =
            source === "clawhub"
              ? await installPluginFromClawHub({ ...options, baseUrl: bridge.clawhubUrl, env })
              : await installPluginFromNpmSpec({
                  ...options,
                  expectedIntegrity,
                  trustedSourceLinkedOfficialInstall,
                  npmMetadata: channelNpmSpecs?.npmResolution
                    ? { spec: channelNpmSpecs.installSpec, metadata: channelNpmSpecs.npmResolution }
                    : undefined,
                });
          retainPluginInstallTransaction(params, result);
        } catch (error) {
          params.beforePersistentEffect?.();
          consent.rethrowCallbackError();
          if (!(error instanceof ManagedPluginLifecycleError)) {
            throw error;
          }
          return {
            result: {
              ok: false as const,
              error: error.message,
              code: error.capabilityConsent ? PLUGIN_CAPABILITY_CONSENT_REQUIRED : undefined,
            },
            capabilityConsent,
            installSpec: spec,
          };
        }
        consent.rethrowCallbackError();
        params.beforePersistentEffect?.();
        return { result, capabilityConsent, installSpec: spec };
      };
      let channelClawHubSpecs:
        | Awaited<ReturnType<typeof resolveClawHubInstallSpecsForUpdateChannel>>
        | undefined;
      const {
        attempt: { result, capabilityConsent, installSpec },
        source: installedSource,
      } = await installWithSourceFallback({
        sources,
        install: async (source) => {
          if (source.source === "npm") {
            return await install("npm", source.spec);
          }
          // Reads ClawHub's release tags, so only when ClawHub is the source being tried.
          channelClawHubSpecs = await resolveClawHubInstallSpecsForUpdateChannel({
            spec: source.spec,
            updateChannel: params.channel,
            baseUrl: bridge.clawhubUrl,
            timeoutMs: params.timeoutMs,
            officialPackageName: trustedSourceLinkedOfficialInstall
              ? parseClawHubPluginSpec(source.spec)?.name
              : undefined,
            coreVersion: params.coreVersion,
          });
          return await installWithChannelFallback({
            installSpec: channelClawHubSpecs.installSpec,
            fallbackSpec: channelClawHubSpecs.fallbackSpec,
            install: (spec) => install("clawhub", spec),
            isRetryable: (attempt) =>
              !attempt.result.ok && isUnavailableClawHubTarget(attempt.result),
            onFallback,
          });
        },
        result: (attempt) => attempt.result,
        onFallback,
      });
      const installSource = installedSource.source;

      if (!result.ok) {
        const clawHubTrustWarning =
          installSource === "clawhub" &&
          "warning" in result &&
          typeof result.warning === "string" &&
          result.warning.trim().length > 0
            ? result.warning
            : null;
        if (clawHubTrustWarning) {
          summary.warnings.push(clawHubTrustWarning);
        }
        const failure =
          installSource === "clawhub"
            ? formatClawHubInstallFailure({
                pluginId: targetPluginId,
                spec: installSpec,
                phase: "update",
                error: result.error,
              })
            : formatNpmInstallFailure({
                pluginId: targetPluginId,
                spec: installSpec,
                phase: "update",
                result,
              });
        const message = `${failure}\nBundled relocation did not install the replacement plugin payload; resolve the error above, then run "openclaw update repair".`;
        summary.errors.push({ pluginId: targetPluginId, message, code: result.code });
        logger.error?.(message);
        continue;
      }

      const resolvedPluginId = result.pluginId;
      if (existing && existing.pluginId !== resolvedPluginId) {
        next = migratePluginConfigId(next, existing.pluginId, resolvedPluginId);
      }
      const nextVersion = result.version ?? (await readInstalledPackageVersion(result.targetDir));
      let record: PluginInstallRecord;
      if (installSource === "clawhub") {
        const clawhubResult = result as Extract<
          Awaited<ReturnType<typeof installPluginFromClawHub>>,
          { ok: true }
        >;
        record = {
          ...buildClawHubPluginInstallRecordFields(clawhubResult.clawhub),
          spec: channelClawHubSpecs?.recordSpec ?? installSpec,
          installPath: result.targetDir,
          version: nextVersion,
        };
      } else {
        const npmResult = result as Extract<
          Awaited<ReturnType<typeof installPluginFromNpmSpec>>,
          { ok: true }
        >;
        record = {
          source: "npm",
          spec: channelNpmSpecs?.recordSpec ?? installSpec,
          installPath: result.targetDir,
          version: nextVersion,
          ...buildNpmResolutionInstallFields(npmResult.npmResolution),
        };
      }
      next = recordPluginInstall(next, {
        pluginId: resolvedPluginId,
        ...capabilityConsent.applyAcceptedSurface(resolvedPluginId, record),
      });
      installs = next.plugins?.installs ?? {};
      if (existing?.record.sourcePath) {
        loadHelpers.removePath(existing.record.sourcePath);
      }
      if (existing?.record.installPath) {
        loadHelpers.removePath(existing.record.installPath);
      }
      removeBridgeBundledLoadPaths({ bridge, loadPaths: loadHelpers, env });
      if (installSource === "clawhub") {
        summary.switchedToClawHub.push(resolvedPluginId);
      } else {
        summary.switchedToNpm.push(resolvedPluginId);
      }
      changed = true;
    }

    for (const [pluginId, record] of Object.entries(installs)) {
      const bundledInfo = bundled.get(pluginId);
      if (!bundledInfo || retainedLinks.has(pluginId) || params.skipIds?.has(pluginId)) {
        continue;
      }

      if (record.source === "npm") {
        loadHelpers.removePath(bundledInfo.localPath);
        continue;
      }

      if (record.source !== "path") {
        continue;
      }
      if (!userPathsEqual(record.sourcePath, bundledInfo.localPath, env)) {
        continue;
      }
      // Keep explicit bundled installs on release channels. Replacing them with
      // npm installs can reintroduce duplicate-id shadowing and packaging drift.
      addBundledLoadPath(bundledInfo.localPath);
      if (userPathsEqual(record.installPath, bundledInfo.localPath, env)) {
        continue;
      }

      next = recordPluginInstall(next, {
        pluginId,
        source: "path",
        sourcePath: bundledInfo.localPath,
        installPath: bundledInfo.localPath,
        ...(bundledInfo.contextEngineIds
          ? { contextEngineIdsByPlugin: { [pluginId]: [...bundledInfo.contextEngineIds] } }
          : {}),
        spec: record.spec ?? bundledInfo.npmSpec,
        version: record.version,
      });
      changed = true;
    }
  }

  if (loadHelpers.changed) {
    next = {
      ...next,
      plugins: {
        ...next.plugins,
        load: {
          ...next.plugins?.load,
          paths: loadHelpers.paths,
        },
      },
    };
    changed = true;
  }

  return { config: next, changed, summary };
}
