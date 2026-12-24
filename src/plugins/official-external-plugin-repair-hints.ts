import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { resolveConfiguredChannelPresencePolicy } from "./channel-plugin-ids.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import {
  getOfficialExternalPluginCatalogEntry,
  getOfficialExternalPluginCatalogEntryForPackage,
  getOfficialExternalPluginCatalogManifest,
  isExternallyDistributedPlugin,
  resolveOfficialExternalPluginId,
  resolveOfficialExternalPluginInstallSources,
  resolveOfficialExternalPluginLabel,
  type OfficialExternalPluginCatalogEntry,
} from "./official-external-plugin-catalog.js";
import { formatOfflinePluginUpdateHint } from "./offline-plugin-update-hint.js";
import { isPluginInstallRecordUpdateSource } from "./update-source.js";

export type OfficialExternalPluginRepairHint = {
  pluginId: string;
  channelId?: string;
  label: string;
  installSpec: string;
  installCommand: string;
  doctorFixCommand: string;
  repairHint: string;
};

type MissingOfficialExternalChannelPluginRepairHint = OfficialExternalPluginRepairHint & {
  channelId: string;
};

export function tracksPluginDependencyStatus(candidate: {
  origin: string;
  pluginId: string;
  packageName?: string;
  packageBuild?: { bundledDist?: boolean };
}): boolean {
  return candidate.origin !== "bundled" || isExternallyDistributedPlugin(candidate);
}

export function resolveExternalPluginRuntimeDependencyRepairHint(candidate: {
  origin: string;
  pluginId: string;
  packageName?: string;
  packageBuild?: { bundledDist?: boolean };
  installRecord?: PluginInstallRecord;
}): string | undefined {
  if (!tracksPluginDependencyStatus(candidate)) {
    return undefined;
  }
  const entry = getOfficialExternalPluginCatalogEntryForPackage(candidate.packageName);
  const hint =
    entry && resolveOfficialExternalPluginId(entry) === candidate.pluginId
      ? buildOfficialExternalPluginRepairHint(entry, candidate.pluginId, {
          installRecord: candidate.installRecord,
        })
      : null;
  return hint
    ? `runtime dependencies are missing for externally distributed plugin ${hint.label}; ${hint.repairHint}`
    : `runtime dependencies are missing for externally distributed plugin ${candidate.pluginId}; reinstall or update the plugin package, then restart the Gateway.`;
}

export function resolveOfficialExternalPluginRepairHint(
  pluginIdOrChannelId: string,
): OfficialExternalPluginRepairHint | null {
  const entry = getOfficialExternalPluginCatalogEntry(pluginIdOrChannelId);
  return entry ? buildOfficialExternalPluginRepairHint(entry, pluginIdOrChannelId) : null;
}

// Sources whose saved selector is itself an install target. Archive and local-path records
// keep a directory instead, and marketplace records never store a spec, so those cannot be
// replayed as `plugins install <target>`.
function resolveRecordedReinstallTarget(
  record: PluginInstallRecord | undefined,
): string | undefined {
  if (!record) {
    return undefined;
  }
  const spec = record.spec ?? record.resolvedSpec;
  switch (record.source) {
    case "npm": {
      // A bare package name resolves through the catalog, which drops a saved version
      // selector; the `npm:` prefix keeps the record as the install target.
      const selector = spec ?? record.resolvedName;
      return selector ? `npm:${selector}` : undefined;
    }
    case "clawhub":
      return spec ?? (record.clawhubPackage ? `clawhub:${record.clawhubPackage}` : undefined);
    case "git":
      return spec?.toLowerCase().startsWith("git:") ? spec : undefined;
    default:
      return undefined;
  }
}

function buildOfficialExternalPluginRepairHint(
  entry: OfficialExternalPluginCatalogEntry,
  pluginIdOrChannelId: string,
  options: { installRecord?: PluginInstallRecord } = {},
): OfficialExternalPluginRepairHint | null {
  const installSource = resolveOfficialExternalPluginInstallSources(entry)[0];
  if (!installSource) {
    return null;
  }
  const installSpec = installSource.spec;
  const manifest = getOfficialExternalPluginCatalogManifest(entry);
  const pluginId = resolveOfficialExternalPluginId(entry) ?? pluginIdOrChannelId.trim();
  const channelId = manifest?.channel?.id?.trim();
  const label = resolveOfficialExternalPluginLabel(entry);
  const installTarget = installSource.source === "npm" ? `npm:${installSpec}` : installSpec;
  const installCommand = `openclaw plugins install ${installTarget}`;
  const doctorFixCommand = "openclaw doctor --fix";
  // An occupied install target rejects a plain install, and reinstalling from the catalog
  // would overwrite a saved version selector. Replacing the recorded target keeps that
  // selector, so `--force` is only named when the record can supply the target.
  const recordedTarget = resolveRecordedReinstallTarget(options.installRecord);
  const repairHint = recordedTarget
    ? `Reinstall the official external plugin from its saved install record with: openclaw plugins install ${recordedTarget} --force, or run: ${doctorFixCommand}.`
    : isPluginInstallRecordUpdateSource(options.installRecord)
      ? `Update the official external plugin from its saved install record: ${formatOfflinePluginUpdateHint([pluginId])} Or run: ${doctorFixCommand}.`
      : options.installRecord
        ? `Reinstall the official external plugin from its original source, or run: ${doctorFixCommand}.`
        : `Install the official external plugin with: ${installCommand}, or run: ${doctorFixCommand}.`;
  return {
    pluginId,
    ...(channelId ? { channelId } : {}),
    label,
    installSpec,
    installCommand,
    doctorFixCommand,
    repairHint,
  };
}

type MissingOfficialExternalChannelPluginRepairHintParams = {
  config: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  manifestRecords?: readonly PluginManifestRecord[];
};

export function resolveMissingOfficialExternalChannelPluginRepairHints(
  params: MissingOfficialExternalChannelPluginRepairHintParams & {
    channelIds: readonly string[];
  },
): MissingOfficialExternalChannelPluginRepairHint[] {
  if (params.channelIds.length === 0) {
    return [];
  }
  const policiesByChannelId = new Map(
    resolveConfiguredChannelPresencePolicy({
      config: params.config,
      activationSourceConfig: params.activationSourceConfig,
      workspaceDir: params.workspaceDir,
      env: params.env,
      includePersistedAuthState: false,
      manifestRecords: params.manifestRecords,
    }).map((entry) => [entry.channelId, entry]),
  );
  return params.channelIds.flatMap((channelId) => {
    const hint = resolveOfficialExternalPluginRepairHint(channelId);
    if (!hint?.channelId || hint.channelId !== channelId) {
      return [];
    }
    const policy = policiesByChannelId.get(hint.channelId);
    return policy &&
      !policy.effective &&
      policy.blockedReasons.length === 1 &&
      policy.blockedReasons[0] === "no-channel-owner"
      ? [{ ...hint, channelId: hint.channelId }]
      : [];
  });
}

export function resolveMissingOfficialExternalChannelPluginRepairHint(
  params: MissingOfficialExternalChannelPluginRepairHintParams & { channelId: string },
): MissingOfficialExternalChannelPluginRepairHint | null {
  return (
    resolveMissingOfficialExternalChannelPluginRepairHints({
      ...params,
      channelIds: [params.channelId],
    })[0] ?? null
  );
}
