import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import type { ClawHubTrustErrorCode } from "../infra/clawhub-install-trust.js";
import { isPackageVersionDowngrade } from "../infra/package-update-utils.js";
import type { UpdateChannel } from "../infra/update-channels.js";
import { CLAWHUB_INSTALL_ERROR_CODE, isUnavailableClawHubTarget } from "./clawhub-error-codes.js";
import type { installPluginFromClawHub } from "./clawhub.js";
import type { installPluginFromGitSpec } from "./git-install.js";
import { installWithChannelFallback, installWithSourceFallback } from "./install-channel-specs.js";
import type { InstallSafetyOverrides } from "./install-security-scan.types.js";
import { copyPluginInstallTransactionRequest } from "./install-transaction.js";
import {
  PLUGIN_INSTALL_ERROR_CODE,
  type PluginInstallArtifactConsentHandler,
} from "./install-types.js";
import type { installPluginFromNpmSpec } from "./install.js";
import type { installPluginFromMarketplace } from "./marketplace.js";
import { formatOfflinePluginUpdateHint } from "./offline-plugin-update-hint.js";
import type { LocalPluginUpdate } from "./update-local.js";
import {
  resolveExactNpmSpecVersion,
  resolveNewerExactPinnedClawHubDefaultLine,
  resolveNewerExactPinnedNpmDefaultLine,
  type PluginUpdateIntegrityDriftParams,
  type PluginUpdateLogger,
  type PluginUpdateOutcome,
} from "./update-source.js";

export function formatNewerExactPinnedNpmDefaultLineMessage(params: {
  pluginId: string;
  recordedSpec: string;
  currentVersion: string;
  newer: { packageName: string; registryLine: "beta" | "latest"; version: string };
}): string {
  return (
    `${params.pluginId} is pinned to ${params.recordedSpec} (installed ${params.currentVersion}); ` +
    `registry ${params.newer.registryLine} resolves to ${params.newer.version}. ` +
    formatOfflinePluginUpdateHint([`${params.newer.packageName}@${params.newer.registryLine}`], {
      purpose: "to replace this version pin",
    })
  );
}

function formatNewerExactPinnedClawHubDefaultLineMessage(params: {
  pluginId: string;
  recordedSpec: string;
  currentVersion: string;
  newer: { packageName: string; registryLine: "beta" | "latest"; version: string };
}): string {
  const selector = params.newer.registryLine === "beta" ? "@beta" : "";
  return (
    `${params.pluginId} is pinned to ${params.recordedSpec} (installed ${params.currentVersion}); ` +
    `ClawHub ${params.newer.registryLine} resolves to ${params.newer.version}. ` +
    `Pass \`openclaw plugins install clawhub:${params.newer.packageName}${selector} --force\` to replace this version pin.`
  );
}

export function formatNpmInstallFailure(params: {
  pluginId: string;
  spec: string;
  phase: "check" | "update";
  result: { error: string; code?: string };
}): string {
  if (params.result.code === PLUGIN_INSTALL_ERROR_CODE.NPM_PACKAGE_NOT_FOUND) {
    return `Failed to ${params.phase} ${params.pluginId}: npm package not found for ${params.spec}.`;
  }
  return `Failed to ${params.phase} ${params.pluginId}: ${params.result.error}`;
}

export function formatClawHubInstallFailure(params: {
  pluginId: string;
  spec: string;
  phase: "check" | "update";
  error: string;
}): string {
  return `Failed to ${params.phase} ${params.pluginId}: ${params.error} (ClawHub ${params.spec}).`;
}

export function resolveClawHubTrustSkipCode(params: {
  result: { ok: false; code?: string; version?: string };
  currentVersion: string | undefined;
}): ClawHubTrustErrorCode | undefined {
  const { result, currentVersion } = params;
  if (!currentVersion) {
    return undefined;
  }
  if (
    result.code === CLAWHUB_INSTALL_ERROR_CODE.CLAWHUB_SECURITY_UNAVAILABLE ||
    (result.code === CLAWHUB_INSTALL_ERROR_CODE.CLAWHUB_DOWNLOAD_BLOCKED &&
      result.version &&
      result.version !== currentVersion)
  ) {
    return result.code;
  }
  return undefined;
}

export function buildClawHubTrustSkippedOutcome(params: {
  pluginId: string;
  phase: "check" | "update";
  error: string;
  code: ClawHubTrustErrorCode;
  warning?: string;
  currentVersion?: string;
}): PluginUpdateOutcome {
  return {
    pluginId: params.pluginId,
    status: "skipped",
    code: params.code,
    ...(params.currentVersion ? { currentVersion: params.currentVersion } : {}),
    ...(params.warning ? { warning: params.warning } : {}),
    message: `Skipped ${params.pluginId} ClawHub ${params.phase}: ${params.error} Existing installed plugin left unchanged.`,
  };
}

export function isClawHubTrustSkippedOutcome(outcome: { status: string; code?: string }): boolean {
  return (
    outcome.status === "skipped" &&
    (outcome.code === CLAWHUB_INSTALL_ERROR_CODE.CLAWHUB_DOWNLOAD_BLOCKED ||
      outcome.code === CLAWHUB_INSTALL_ERROR_CODE.CLAWHUB_SECURITY_UNAVAILABLE)
  );
}

type PluginUpdateInstallResult =
  | Awaited<ReturnType<typeof installPluginFromNpmSpec>>
  | Awaited<ReturnType<typeof installPluginFromClawHub>>
  | Awaited<ReturnType<typeof installPluginFromGitSpec>>
  | Awaited<ReturnType<typeof installPluginFromMarketplace>>;

export type NpmPluginUpdateSuccess = Extract<
  Awaited<ReturnType<typeof installPluginFromNpmSpec>>,
  { ok: true }
>;
export type ClawHubPluginUpdateSuccess = Extract<
  Awaited<ReturnType<typeof installPluginFromClawHub>>,
  { ok: true }
>;
export type GitPluginUpdateSuccess = Extract<
  Awaited<ReturnType<typeof installPluginFromGitSpec>>,
  { ok: true }
>;
export type MarketplacePluginUpdateSuccess = Extract<
  Awaited<ReturnType<typeof installPluginFromMarketplace>>,
  { ok: true }
>;
type PluginUpdateSuccess = Extract<PluginUpdateInstallResult, { ok: true }>;

type PluginUpdateAttemptState = {
  activeClawHubInstallSpec?: string;
  npmFallbackSpec?: string;
  sourceFallbackSuffix: string;
};

type PluginUpdateAttemptResult = {
  kind: "result";
  result: PluginUpdateInstallResult;
} & PluginUpdateAttemptState;

type PluginUpdateVersionOutcomeParams = {
  pluginId: string;
  record: PluginInstallRecord;
  result: PluginUpdateSuccess;
  currentVersion?: string;
  nextVersion?: string;
  sourceFallbackSuffix: string;
  checkNewerExactPinnedClawHubDefaultLine?: boolean;
  updateChannel?: UpdateChannel;
  timeoutMs?: number;
};

export async function buildDryRunPluginUpdateOutcome(
  params: Omit<PluginUpdateVersionOutcomeParams, "nextVersion"> & {
    effectiveSpec?: string;
    hasSpecOverride: boolean;
  },
): Promise<PluginUpdateOutcome> {
  const npmProbeVersion =
    params.record.source === "npm" ? params.result.npmResolution?.version : undefined;
  const resolvedProbeVersion =
    params.result.version ??
    npmProbeVersion ??
    (params.record.source === "npm" ? resolveExactNpmSpecVersion(params.effectiveSpec) : undefined);
  return await buildPluginUpdateVersionOutcome(
    { ...params, nextVersion: resolvedProbeVersion },
    "check",
    npmProbeVersion,
  );
}

export async function buildPluginUpdateVersionOutcome(
  params: PluginUpdateVersionOutcomeParams & { hasSpecOverride?: boolean },
  phase: "check" | "update" = "update",
  npmProbeVersion?: string,
): Promise<PluginUpdateOutcome> {
  const currentLabel = params.currentVersion ?? "unknown";
  const { record, result, currentVersion, nextVersion } = params;
  const nextCommit = record.source === "git" && "git" in result ? result.git.commit : undefined;
  const unchanged =
    record.gitCommit && nextCommit
      ? record.gitCommit === nextCommit
      : Boolean(currentVersion && nextVersion && currentVersion === nextVersion);
  const newerExactPinnedDefaultLine =
    phase === "check" && unchanged && params.record.source === "npm" && !params.hasSpecOverride
      ? await resolveNewerExactPinnedNpmDefaultLine({
          currentVersion: params.currentVersion,
          recordedSpec: params.record.spec,
          probeNpmVersion: npmProbeVersion,
          updateChannel: params.updateChannel,
          timeoutMs: params.timeoutMs,
        })
      : undefined;
  const newerExactPinnedClawHubDefaultLine =
    unchanged &&
    params.record.source === "clawhub" &&
    params.checkNewerExactPinnedClawHubDefaultLine
      ? await resolveNewerExactPinnedClawHubDefaultLine({
          currentVersion: params.currentVersion,
          recordedSpec: params.record.spec,
          probeClawHubVersion: params.nextVersion,
          baseUrl: params.record.clawhubUrl,
          updateChannel: params.updateChannel,
          timeoutMs: params.timeoutMs,
        })
      : undefined;

  const newer = newerExactPinnedDefaultLine ?? newerExactPinnedClawHubDefaultLine;
  let message: string;
  if (!unchanged) {
    const downgrade = isPackageVersionDowngrade(params.currentVersion, params.nextVersion);
    const verb =
      phase === "check"
        ? `Would ${downgrade ? "downgrade" : "update"}`
        : downgrade
          ? "Downgraded"
          : "Updated";
    message = `${verb} ${params.pluginId}: ${currentLabel} -> ${params.nextVersion ?? "unknown"}.`;
  } else if (newer && params.record.spec) {
    const formatPinned = newerExactPinnedDefaultLine
      ? formatNewerExactPinnedNpmDefaultLineMessage
      : formatNewerExactPinnedClawHubDefaultLineMessage;
    message = formatPinned({
      pluginId: params.pluginId,
      recordedSpec: params.record.spec,
      currentVersion: currentLabel,
      newer,
    });
  } else {
    message =
      phase === "check"
        ? `${params.pluginId} is up to date (${currentLabel}).`
        : `${params.pluginId} already at ${currentLabel}.`;
  }
  return {
    pluginId: params.pluginId,
    status: unchanged ? "unchanged" : "updated",
    currentVersion: params.currentVersion,
    nextVersion: newer?.version ?? params.nextVersion,
    message: message + params.sourceFallbackSuffix,
  };
}

export async function runPluginUpdateAttempt(params: {
  localUpdate?: LocalPluginUpdate;
  pluginId: string;
  record: PluginInstallRecord;
  config: OpenClawConfig;
  dryRun: boolean;
  effectiveSpec?: string;
  npmMetadata?: Parameters<typeof installPluginFromNpmSpec>[0]["npmMetadata"];
  extensionsDir?: string;
  timeoutMs?: number;
  workTimeoutMs?: number | null;
  onInstallPolicyWarning?: InstallSafetyOverrides["onInstallPolicyWarning"];
  onPluginArtifactAccept?: PluginInstallArtifactConsentHandler;
  onBeforePluginArtifactCommit?: PluginInstallArtifactConsentHandler;
  expectedIntegrity?: string;
  retainInstalled?: Parameters<typeof installPluginFromClawHub>[0]["retainInstalled"];
  acceptCodePluginUpdate?: (version: string) => boolean;
  clawhubFallbackSpec?: string;
  clawhubChannelSelectedTag?: "beta";
  officialNpmFallback?: { installSpec: string; recordSpec: string; expectedIntegrity?: string };
  trustedSourceLinkedOfficialInstall: boolean;
  expectedReplacementPluginId?: string;
  onNpmInstall: () => void;
  logger: PluginUpdateLogger;
  onIntegrityDrift?: (params: PluginUpdateIntegrityDriftParams) => boolean | Promise<boolean>;
}): Promise<PluginUpdateAttemptResult> {
  const dryRunOption = params.dryRun ? { dryRun: true } : {};
  const commonInstallOptions = copyPluginInstallTransactionRequest(params, {
    config: params.config,
    mode: "update" as const,
    extensionsDir: params.extensionsDir,
    timeoutMs: params.timeoutMs,
    workTimeoutMs: params.workTimeoutMs,
    ...dryRunOption,
    onInstallPolicyWarning: params.onInstallPolicyWarning,
    onPluginArtifactAccept: params.onPluginArtifactAccept,
    onBeforePluginArtifactCommit: params.onBeforePluginArtifactCommit,
    expectedPluginId: params.pluginId,
    logger: params.logger,
  });
  if (params.record.source === "npm" && !params.dryRun) {
    params.onNpmInstall();
  }
  let activeClawHubInstallSpec: string | undefined;
  let result: PluginUpdateInstallResult;
  if (params.record.source === "npm") {
    const { installPluginFromNpmSpec } = await import("./install.js");
    result = await installPluginFromNpmSpec({
      spec: params.effectiveSpec!,
      npmMetadata: params.npmMetadata,
      ...commonInstallOptions,
      trustedSourceLinkedOfficialInstall: params.trustedSourceLinkedOfficialInstall,
      expectedReplacementPluginId: params.expectedReplacementPluginId,
      expectedIntegrity: params.expectedIntegrity,
      onIntegrityDrift: async (drift) => {
        const payload: PluginUpdateIntegrityDriftParams = {
          pluginId: params.pluginId,
          spec: drift.spec,
          expectedIntegrity: drift.expectedIntegrity,
          actualIntegrity: drift.actualIntegrity,
          resolvedSpec: drift.resolution.resolvedSpec,
          resolvedVersion: drift.resolution.version,
          dryRun: params.dryRun,
        };
        if (params.onIntegrityDrift) {
          return await params.onIntegrityDrift(payload);
        }
        params.logger.warn?.(
          `Integrity drift for "${params.pluginId}" (${payload.resolvedSpec ?? payload.spec}): expected ${payload.expectedIntegrity}, got ${payload.actualIntegrity}`,
        );
        return false;
      },
    });
  } else if (params.record.source === "clawhub") {
    const { installPluginFromClawHub } = await import("./clawhub.js");
    result = await installWithChannelFallback({
      installSpec: params.effectiveSpec ?? `clawhub:${params.record.clawhubPackage!}`,
      fallbackSpec: params.clawhubFallbackSpec,
      install: (spec) => {
        activeClawHubInstallSpec = spec;
        return installPluginFromClawHub({
          spec,
          baseUrl: params.record.clawhubUrl,
          retainInstalled: params.retainInstalled,
          acceptCodePluginUpdate: params.acceptCodePluginUpdate,
          channelSelectedTag: params.clawhubChannelSelectedTag,
          ...commonInstallOptions,
        });
      },
      isRetryable: (attempt) => !attempt.ok && isUnavailableClawHubTarget(attempt),
    });
  } else if (params.record.source === "path" || params.record.source === "archive") {
    if (!params.localUpdate) {
      throw new Error("A local update requires a verified installed copy.");
    }
    const { installPluginFromPath } = await import("./install.js");
    result = await installPluginFromPath({
      path: params.localUpdate.path,
      installPolicyRequest: params.localUpdate.installPolicyRequest,
      requireExistingNativeTarget: true,
      requirePluginManifest: true,
      ...commonInstallOptions,
    });
  } else if (params.record.source === "git") {
    const { installPluginFromGitSpec } = await import("./git-install.js");
    result = await installPluginFromGitSpec({
      spec: params.effectiveSpec!,
      ...commonInstallOptions,
    });
  } else {
    const { installPluginFromMarketplace } = await import("./marketplace.js");
    result = await installPluginFromMarketplace({
      marketplace: params.record.marketplaceSource!,
      plugin: params.record.marketplacePlugin!,
      ...commonInstallOptions,
    });
  }

  const attempt: PluginUpdateAttemptResult = {
    kind: "result",
    result,
    activeClawHubInstallSpec,
    sourceFallbackSuffix: "",
  };
  const fallback = params.officialNpmFallback;
  if (params.record.source !== "clawhub" || !fallback || !activeClawHubInstallSpec) {
    return attempt;
  }
  let sourceFallbackSuffix = "";
  const selected = await installWithSourceFallback<PluginUpdateAttemptResult>({
    sources: [
      { source: "clawhub", spec: activeClawHubInstallSpec },
      { source: "npm", spec: fallback.installSpec },
    ],
    install: async (source) => {
      if (source.source === "clawhub") {
        return attempt;
      }
      const npmAttempt = await runPluginUpdateAttempt(
        copyPluginInstallTransactionRequest(params, {
          ...params,
          record: { source: "npm", spec: fallback.recordSpec },
          effectiveSpec: fallback.installSpec,
          npmMetadata: undefined,
          expectedIntegrity: fallback.expectedIntegrity,
          trustedSourceLinkedOfficialInstall: true,
          officialNpmFallback: undefined,
        }),
      );
      return { ...npmAttempt, npmFallbackSpec: fallback.recordSpec, sourceFallbackSuffix };
    },
    result: (entry) => entry.result,
    onFallback: (message) => {
      sourceFallbackSuffix = ` ${message}`;
      params.logger.warn?.(message);
    },
  });
  return selected.attempt;
}
