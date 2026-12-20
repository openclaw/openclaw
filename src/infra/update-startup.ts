import { createHash, randomUUID } from "node:crypto";
import {
  asDateTimestampMs,
  timestampMsToIsoString,
} from "@openclaw/normalization-core/number-coercion";
import type {
  UpdateAvailable,
  UpdateScheduleState,
} from "../../packages/gateway-protocol/src/index.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { computeNextRunAtMs } from "../cron/schedule.js";
import {
  readConfigMachineStateAsync,
  writeConfigMachineStateAsync,
} from "../state/config-machine-state-async.js";
import {
  parseOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";
import { canWriteUpdatePackage } from "../update/package-write-access.js";
import { VERSION } from "../version.js";
import { isTruthyEnvValue } from "./env.js";
import type { GatewayActiveWorkInspectors } from "./gateway-active-work.js";
import {
  EXTERNAL_SUPERVISOR_UPDATE_REQUIRED_REASON,
  isGatewayExternallySupervised,
} from "./gateway-supervision.js";
import { compareSemverStrings } from "./npm-registry-spec.js";
import { detectRespawnSupervisor } from "./supervisor-markers.js";
import { checkTelemetryUpdate } from "./telemetry.js";
import { UpdateCampaignController } from "./update-campaign.js";
import {
  channelToNpmTag,
  normalizeUpdateChannel,
  resolveEffectiveUpdateChannel,
  DEFAULT_PACKAGE_CHANNEL,
  type UpdateChannel,
} from "./update-channels.js";
import {
  currentUpdateCheckLifecycle,
  type UpdateCheckLifecycle,
} from "./update-check-lifecycle.js";
import { resolveNpmChannelTag, type UpdateCheckResult } from "./update-check.js";
import { devUpdateTargetFromGitTarget } from "./update-dev-target.js";
import { prepareStartupUpdateInstall, withUpdateInstallStatus } from "./update-install-status.js";
import type { StartupInstallStatus } from "./update-install-status.types.js";
import { owesAutomaticPluginRetry, UPDATE_OWED_STEP_HISTORY } from "./update-run-owed-step.js";
import { listUpdateRunsAsync } from "./update-run-reader.js";
import { checkUpdateTargetSchemaCompatibility } from "./update-schema-compatibility.js";
import { runCampaignUpdate, type AutoUpdateRunner } from "./update-startup-auto-run.js";
import { canRunDevGitCampaign, resolveDevGitUpdate } from "./update-startup-refresh.js";
import {
  getUpdateAvailable,
  getUpdateSchedule,
  resolveHostUpdateSchedule,
  retireUpdateTarget,
  setUpdateAvailableCache,
  setUpdateScheduleCache,
  withoutUpdateCampaign,
} from "./update-status-state.js";

type UpdateCheckState = {
  lastCheckedAt?: string;
  lastCheckedChannel?: UpdateChannel;
  lastNotifiedVersion?: string;
  lastNotifiedTag?: string;
  lastAvailableVersion?: string;
  lastAvailableTag?: string;
  lastAvailableSchemaVersions?: OpenClawSchemaVersions;
  autoInstallId?: string;
  autoFirstSeenVersion?: string;
  autoFirstSeenTag?: string;
  autoFirstSeenAt?: string;
  autoLastAttemptVersion?: string;
  autoLastAttemptAt?: string;
};

export async function getUpdateEffectiveChannel(): Promise<UpdateChannel> {
  const lifecycle = currentUpdateCheckLifecycle();
  const host = resolveHostUpdateSchedule(null, lifecycle.installStatus?.status);
  if (host) {
    return host.channel;
  }
  const { status } = await lifecycle.initialize();
  return resolveEffectiveUpdateChannel({
    currentVersion: VERSION,
    installKind: status.installKind,
    git: status.git,
  }).channel;
}

const UPDATE_CHECK_STATE_KEY = "update.checkState";
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const AUTO_STABLE_DELAY_HOURS = 6;
const AUTO_STABLE_JITTER_HOURS = 12;

function autoScheduleWindow(cfg: OpenClawConfig, nowMs: number): number | undefined {
  const expr = cfg.update?.auto?.schedule;
  if (!expr) {
    return undefined;
  }
  const minute = Math.floor(nowMs / 60_000) * 60_000;
  const occurrence = computeNextRunAtMs({ kind: "cron", expr }, minute - 1);
  return occurrence !== undefined && occurrence <= nowMs && occurrence < minute + 60_000
    ? occurrence
    : undefined;
}

function hasRecentAutoAttempt(cfg: OpenClawConfig, lastAttemptAt: number | null, nowMs: number) {
  if (lastAttemptAt === null || !Number.isFinite(lastAttemptAt)) {
    return false;
  }
  if (!cfg.update?.auto?.schedule) {
    return nowMs - lastAttemptAt < ONE_HOUR_MS;
  }
  const window = autoScheduleWindow(cfg, nowMs);
  return window === undefined || lastAttemptAt >= window;
}

export function resolveCheckIntervalMs(
  cfg: OpenClawConfig,
  installKind?: UpdateCheckResult["installKind"],
): number {
  const channel = normalizeUpdateChannel(cfg.update?.channel) ?? DEFAULT_PACKAGE_CHANNEL;
  return (channel === "stable" && installKind === "package") ||
    (cfg.update?.auto?.enabled &&
      (channel === "stable" || channel === "beta" || (channel === "dev" && installKind === "git")))
    ? ONE_HOUR_MS
    : UPDATE_CHECK_INTERVAL_MS;
}

async function readState(): Promise<UpdateCheckState> {
  return (await readConfigMachineStateAsync<UpdateCheckState>(UPDATE_CHECK_STATE_KEY)) ?? {};
}

async function writeState(state: UpdateCheckState): Promise<void> {
  await writeConfigMachineStateAsync(UPDATE_CHECK_STATE_KEY, state);
}

function resolvePersistedUpdateAvailable(
  state: UpdateCheckState,
  channel: UpdateChannel,
): UpdateAvailable | null {
  const latestVersion = state.lastAvailableVersion?.trim();
  const tag = state.lastAvailableTag?.trim();
  const tagMatches =
    channel === "stable"
      ? !tag || tag === "latest"
      : channel === "beta"
        ? tag === "beta" || tag === "latest"
        : tag === channel;
  if (!latestVersion || state.lastCheckedChannel !== channel || !tagMatches) {
    return null;
  }
  const cmp = compareSemverStrings(VERSION, latestVersion);
  if (cmp == null || cmp >= 0) {
    return null;
  }
  return {
    currentVersion: VERSION,
    latestVersion,
    channel: state.lastAvailableTag?.trim() || channelToNpmTag(channel),
  };
}

function clearAvailabilityState(nextState: UpdateCheckState): void {
  delete nextState.lastAvailableVersion;
  delete nextState.lastAvailableTag;
  delete nextState.lastAvailableSchemaVersions;
}

function resolvePersistedSchemaVersions(
  state: UpdateCheckState,
  available: UpdateAvailable,
): OpenClawSchemaVersions | undefined {
  if (state.lastAvailableVersion?.trim() !== available.latestVersion) {
    return undefined;
  }
  return parseOpenClawSchemaVersions(state.lastAvailableSchemaVersions);
}

function resolveUpdateCheckNowMs(valueMs: unknown): number {
  return asDateTimestampMs(valueMs) ?? asDateTimestampMs(Date.now()) ?? 0;
}

function resolveUpdateCheckTimestamp(valueMs: unknown): string {
  return (
    timestampMsToIsoString(valueMs) ??
    timestampMsToIsoString(resolveUpdateCheckNowMs(Date.now())) ??
    new Date().toISOString()
  );
}

function resolveStableAutoApplyAtMs(params: {
  nextState: UpdateCheckState;
  nowMs: number;
  version: string;
  tag: string;
}): number {
  if (!params.nextState.autoInstallId) {
    params.nextState.autoInstallId = params.nextState.autoInstallId?.trim() || randomUUID();
  }
  const matchesExisting =
    params.nextState.autoFirstSeenVersion === params.version &&
    params.nextState.autoFirstSeenTag === params.tag;

  if (!matchesExisting) {
    params.nextState.autoFirstSeenVersion = params.version;
    params.nextState.autoFirstSeenTag = params.tag;
    params.nextState.autoFirstSeenAt = resolveUpdateCheckTimestamp(params.nowMs);
  }

  const parsedFirstSeenMs = params.nextState.autoFirstSeenAt
    ? Date.parse(params.nextState.autoFirstSeenAt)
    : params.nowMs;
  const firstSeenMs = Number.isFinite(parsedFirstSeenMs) ? parsedFirstSeenMs : params.nowMs;
  const baseDelayMs = AUTO_STABLE_DELAY_HOURS * ONE_HOUR_MS;
  const bucket = createHash("sha256")
    .update(`${params.nextState.autoInstallId}:${params.version}:${params.tag}`)
    .digest()
    .readUInt32BE(0);
  const jitterMs = bucket % (AUTO_STABLE_JITTER_HOURS * ONE_HOUR_MS + 1);

  return firstSeenMs + baseDelayMs + jitterMs;
}

function clearAutoState(nextState: UpdateCheckState): void {
  delete nextState.autoFirstSeenVersion;
  delete nextState.autoFirstSeenTag;
  delete nextState.autoFirstSeenAt;
}

async function readOwedPluginRetry(): Promise<boolean> {
  return listUpdateRunsAsync({ limit: UPDATE_OWED_STEP_HISTORY }).then(
    (runs) => owesAutomaticPluginRetry(runs, VERSION),
    () => false,
  );
}

async function recordAutoUpdateAttempt(version: string): Promise<void> {
  const attemptAt = resolveUpdateCheckNowMs(Date.now());
  const attemptState = await readState();
  attemptState.autoLastAttemptVersion = version;
  attemptState.autoLastAttemptAt = resolveUpdateCheckTimestamp(attemptAt);
  await writeState(attemptState);
}

export async function runGatewayUpdateCheck(
  params: {
    getConfig: () => OpenClawConfig;
    log: { info: (msg: string, meta?: Record<string, unknown>) => void };
    isNixMode: boolean;
    allowInTests?: boolean;
    onUpdateAvailableChange?: (updateAvailable: UpdateAvailable | null) => void;
    onUpdateScheduleChange?: (schedule: UpdateScheduleState) => void;
    onUpdateRunCreated?: () => void;
    activeWorkInspectors?: Partial<GatewayActiveWorkInspectors>;
    signal?: AbortSignal;
  },
  lifecycle = currentUpdateCheckLifecycle(),
): Promise<void> {
  return lifecycle.run((signal) =>
    runGatewayUpdateCheckOwned(
      { ...params, signal: params.signal ? AbortSignal.any([signal, params.signal]) : signal },
      lifecycle,
    ),
  );
}

async function runGatewayUpdateCheckOwned(
  params: Parameters<typeof runGatewayUpdateCheck>[0] & { signal: AbortSignal },
  lifecycle: UpdateCheckLifecycle,
): Promise<void> {
  const setAvailable = (next: UpdateAvailable | null) =>
    setUpdateAvailableCache({ next, onUpdateAvailableChange: params.onUpdateAvailableChange });
  const setSchedule = (next: UpdateScheduleState) =>
    setUpdateScheduleCache({ next, onUpdateScheduleChange: params.onUpdateScheduleChange });
  params.signal?.throwIfAborted();
  if (!params.allowInTests && (process.env.VITEST || process.env.NODE_ENV === "test")) {
    return;
  }
  if (params.isNixMode) {
    return;
  }
  const updateCampaign = (lifecycle.campaign ??= new UpdateCampaignController(lifecycle.scheduler));
  if (updateCampaign.getState()?.state === "applying") {
    return;
  }
  const packageRefreshRevision = lifecycle.packageRefreshRevision;
  const cfg = params.getConfig();
  const configChannel = normalizeUpdateChannel(cfg.update?.channel);
  const host = resolveHostUpdateSchedule(configChannel, lifecycle.installStatus?.status);
  if (host) {
    retireUpdateTarget(host, updateCampaign, params);
    return;
  }
  const configuredSchedule = cfg.update?.auto?.schedule;
  const runAuto: AutoUpdateRunner = async (runParams) => {
    const { runAutoUpdateCommand } = await import("./update-startup-auto-run.js");
    return runAutoUpdateCommand(runParams, params.log);
  };
  const announceUpdate = async (
    target: NonNullable<UpdateScheduleState["target"]>,
    installStatus: StartupInstallStatus,
    channel: "stable" | "beta" | "dev",
    tag: string,
    retry?: { canStart: () => boolean; admit: () => Promise<boolean> },
  ) => {
    const { root, status } = installStatus;
    const packageRoot = root ?? status.root;
    if (!retry && packageRoot && !(await canWriteUpdatePackage(packageRoot, status.installKind))) {
      return;
    }
    const canApply = () => {
      const current = params.getConfig();
      return (
        current.update?.auto?.enabled === true &&
        current.update?.auto?.schedule === configuredSchedule &&
        current.update?.checkOnStart !== false &&
        !isTruthyEnvValue(process.env.OPENCLAW_NO_AUTO_UPDATE) &&
        !isGatewayExternallySupervised() &&
        resolveEffectiveUpdateChannel({
          configChannel: normalizeUpdateChannel(current.update?.channel),
          currentVersion: VERSION,
          ...installStatus.status,
        }).channel === channel
      );
    };
    if (!lifecycle.isCurrent() || params.signal.aborted || !canApply()) {
      return;
    }
    updateCampaign.announce({
      target,
      canStart: () =>
        canApply() &&
        (!cfg.update?.auto?.schedule || autoScheduleWindow(cfg, Date.now()) !== undefined) &&
        (retry?.canStart() ?? true),
      inspect: params.activeWorkInspectors,
      onChange: (campaign) => {
        const current = getUpdateSchedule();
        if (!current || current.channel !== channel) {
          return;
        }
        const loggedTarget =
          current.target?.kind === "package"
            ? current.target.version
            : current.target?.kind === "git"
              ? {
                  upstreamSha: current.target.upstreamSha,
                  commitsBehind: current.target.commitsBehind,
                }
              : undefined;
        if (campaign) {
          params.log.info(`update campaign ${campaign.state}`, {
            campaignId: campaign.id,
            state: campaign.state,
            channel,
            ...(loggedTarget === undefined ? {} : { target: loggedTarget }),
            ...(campaign.applyAtMs === undefined ? {} : { applyAtMs: campaign.applyAtMs }),
            ...(campaign.holdUntilMs === undefined ? {} : { holdUntilMs: campaign.holdUntilMs }),
            forceAtMs: campaign.forceAtMs,
          });
        } else {
          params.log.info("update campaign ended", {
            ...(current.campaign?.id ? { campaignId: current.campaign.id } : {}),
            channel,
            ...(loggedTarget === undefined ? {} : { target: loggedTarget }),
          });
        }
        setSchedule(campaign ? { ...current, campaign } : withoutUpdateCampaign(current));
      },
      apply: ({ forced, target: admittedTarget }) =>
        lifecycle.run(async () => {
          if (retry && !(await retry.admit())) {
            params.log.info("update campaign ended before applying: nothing left to retry");
            return "failed";
          }
          return runCampaignUpdate({
            channel,
            mode: admittedTarget.kind === "git" ? "git" : status.packageManager,
            version:
              admittedTarget.kind === "git" ? admittedTarget.upstreamSha : admittedTarget.version,
            tag,
            forced,
            root: root ?? status.root ?? undefined,
            ...(admittedTarget.kind === "git"
              ? { devTarget: devUpdateTargetFromGitTarget(admittedTarget) }
              : {}),
            log: params.log,
            runAuto,
            canApply,
            onAttempt: recordAutoUpdateAttempt,
            campaign: updateCampaign,
            onUpdateRunCreated: params.onUpdateRunCreated,
            signal: params.signal,
          });
        }),
    });
  };
  const announceDevGitUpdate: NonNullable<UpdateCheckLifecycle["announceDevGitUpdate"]> = async (
    target,
    installStatus,
  ) => {
    await lifecycle
      .run(async () => {
        const state = await readState();
        const lastAttemptAt = state.autoLastAttemptAt ? Date.parse(state.autoLastAttemptAt) : null;
        if (
          hasRecentAutoAttempt(
            params.getConfig(),
            lastAttemptAt,
            resolveUpdateCheckNowMs(Date.now()),
          )
        ) {
          return;
        }
        await announceUpdate(target, installStatus, "dev", "dev");
      })
      .catch((error: unknown) => {
        if (!params.signal.aborted) {
          params.log.info("update campaign discovery failed", { error: String(error) });
        }
      });
  };
  lifecycle.announceDevGitUpdate = announceDevGitUpdate;
  const autoEnabled = Boolean(cfg.update?.auto?.enabled);
  const autoDisabledByEnv = isTruthyEnvValue(process.env.OPENCLAW_NO_AUTO_UPDATE);
  if (cfg.update?.checkOnStart === false || autoDisabledByEnv) {
    const schedule = getUpdateSchedule();
    const install = lifecycle.installStatus?.status;
    const channel =
      configChannel ??
      (lifecycle.manualPackageChannel && install
        ? resolveEffectiveUpdateChannel({ currentVersion: VERSION, ...install }).channel
        : (schedule?.channel ?? DEFAULT_PACKAGE_CHANNEL));
    const currentSchedule =
      schedule?.channel === channel ? schedule : { channel, autoEnabled: false };
    if (install?.installKind === "package" && lifecycle.manualPackageChannel === channel) {
      setSchedule(withoutUpdateCampaign({ ...currentSchedule, autoEnabled: false }));
      updateCampaign.clear();
    } else {
      lifecycle.manualPackageChannel = undefined;
      retireUpdateTarget({ ...currentSchedule, autoEnabled: false }, updateCampaign, params);
    }
    return;
  }
  const autoDisabledByExternalSupervisor = isGatewayExternallySupervised();
  const initialized = await lifecycle.initialize();
  params.signal.throwIfAborted();
  const isCurrent = () =>
    lifecycle.isCurrent() &&
    lifecycle.announceDevGitUpdate === announceDevGitUpdate &&
    lifecycle.packageRefreshRevision === packageRefreshRevision &&
    normalizeUpdateChannel(params.getConfig().update?.channel) === configChannel &&
    lifecycle.installStatus?.status.installKind === initialized.status.installKind &&
    !params.signal.aborted &&
    updateCampaign.getState()?.state !== "applying";
  if (!isCurrent()) {
    return;
  }
  const {
    installStatus,
    channel: configuredChannel,
    readOnlySchedule,
  } = await prepareStartupUpdateInstall(
    () => Promise.resolve(initialized),
    configChannel,
    params.signal,
  );
  if (!isCurrent()) {
    return;
  }
  if (
    readOnlySchedule ||
    installStatus.status.installKind !== "package" ||
    lifecycle.manualPackageChannel !== configuredChannel
  ) {
    lifecycle.manualPackageChannel = undefined;
  }
  const keepManualPackageResult = lifecycle.manualPackageChannel === configuredChannel;
  if (readOnlySchedule) {
    retireUpdateTarget(readOnlySchedule, updateCampaign, params);
    return;
  }
  const autoDesired =
    (configuredChannel === "stable" ||
      configuredChannel === "beta" ||
      configuredChannel === "dev") &&
    autoEnabled &&
    !autoDisabledByExternalSupervisor;

  if (updateCampaign.getState()?.state === "applying") {
    return;
  }
  const schedule = getUpdateSchedule();
  const channelChanged = schedule !== null && schedule.channel !== configuredChannel;
  if (channelChanged) {
    updateCampaign.clear();
  }
  const priorSchedule = schedule?.channel === configuredChannel ? schedule : null;
  const initialSchedule: UpdateScheduleState = priorSchedule
    ? { ...priorSchedule, autoEnabled }
    : { channel: configuredChannel, autoEnabled };
  const { root, status, installReceipt } = installStatus;
  const isDevGit = configuredChannel === "dev" && status.installKind === "git";
  setSchedule(
    withUpdateInstallStatus(
      autoDesired ? initialSchedule : withoutUpdateCampaign(initialSchedule),
      status,
      isDevGit,
      installReceipt,
      root,
    ),
  );
  if (!autoDesired) {
    updateCampaign.clear();
  }

  if (configuredChannel === "extended-stable") {
    if (installStatus.status.installKind !== "package") {
      retireUpdateTarget(getUpdateSchedule() ?? initialSchedule, updateCampaign, params);
      return;
    }
  }

  const shouldRunAutoUpdate =
    autoDesired && (configuredChannel === "stable" || configuredChannel === "beta" || isDevGit);
  if (!shouldRunAutoUpdate) {
    updateCampaign.clear();
  }
  const telemetryUpdate = await checkTelemetryUpdate(params.getConfig, params.signal);
  params.signal?.throwIfAborted();
  const state = await readState();
  if (!isCurrent()) {
    return;
  }
  const rawNow = Date.now();
  const now = resolveUpdateCheckNowMs(rawNow);
  const rawNowIsValid = asDateTimestampMs(rawNow) !== undefined;
  const lastAttemptAt = state.autoLastAttemptAt ? Date.parse(state.autoLastAttemptAt) : null;
  const recentAttempt = hasRecentAutoAttempt(cfg, lastAttemptAt, now);
  const lastCheckedAt = state.lastCheckedAt ? Date.parse(state.lastCheckedAt) : null;
  const persistedOffer = isDevGit
    ? null
    : resolvePersistedUpdateAvailable(state, configuredChannel);
  let persistedAvailable = persistedOffer;
  let persistedSchemaRejected = false;
  if (persistedOffer) {
    const schemaCheck = await checkUpdateTargetSchemaCompatibility({
      cfg,
      schemaVersions: resolvePersistedSchemaVersions(state, persistedOffer),
    });
    params.signal?.throwIfAborted();
    if (!isCurrent()) {
      return;
    }
    if (!schemaCheck.compatible) {
      persistedAvailable = null;
      persistedSchemaRejected = true;
      params.log.info("cached update offer skipped: target database schema is not compatible", {
        version: persistedOffer.latestVersion,
        channel: persistedOffer.channel,
        reason: schemaCheck.reason,
      });
    }
  }
  const cacheMatchesChannel = state.lastCheckedChannel === configuredChannel;
  const hasNewTelemetryRelease =
    !shouldRunAutoUpdate &&
    configuredChannel === "stable" &&
    (compareSemverStrings(
      (keepManualPackageResult ? getUpdateAvailable() : persistedAvailable)?.latestVersion ??
        VERSION,
      telemetryUpdate?.version ?? null,
    ) ?? 0) < 0;
  const scheduledWindow = shouldRunAutoUpdate ? autoScheduleWindow(cfg, now) : undefined;
  const shouldBypassSharedThrottle =
    isDevGit ||
    !cacheMatchesChannel ||
    hasNewTelemetryRelease ||
    (shouldRunAutoUpdate &&
      scheduledWindow !== undefined &&
      (!lastCheckedAt || lastCheckedAt < scheduledWindow));
  if (!keepManualPackageResult) {
    setAvailable(persistedAvailable);
    if (persistedAvailable) {
      setSchedule({
        ...(getUpdateSchedule() ?? initialSchedule),
        target: { kind: "package", version: persistedAvailable.latestVersion },
      });
    } else if (persistedSchemaRejected) {
      retireUpdateTarget(getUpdateSchedule() ?? initialSchedule, updateCampaign, params);
    }
  }
  const checkIntervalMs = shouldRunAutoUpdate
    ? resolveCheckIntervalMs(cfg, installStatus?.status.installKind)
    : UPDATE_CHECK_INTERVAL_MS;
  if (
    !shouldBypassSharedThrottle &&
    rawNowIsValid &&
    lastCheckedAt &&
    Number.isFinite(lastCheckedAt) &&
    now - lastCheckedAt < checkIntervalMs
  ) {
    return;
  }

  const nextState: UpdateCheckState = {
    ...state,
    lastCheckedAt: resolveUpdateCheckTimestamp(now),
    lastCheckedChannel: configuredChannel,
  };
  if (!cacheMatchesChannel) {
    clearAvailabilityState(nextState);
  }

  if (isDevGit) {
    clearAvailabilityState(nextState);
    clearAutoState(nextState);
    const update = await resolveDevGitUpdate(status, params.signal);
    if (!isCurrent()) {
      return;
    }
    lifecycle.installStatus = installStatus;
    if (!update) {
      retireUpdateTarget(getUpdateSchedule() ?? initialSchedule, updateCampaign, params);
      await writeState(nextState);
      return;
    }
    const { git, target, available } = update;
    const { upstreamSha } = target;
    if (!updateCampaign.reconcileTarget(target)) {
      return;
    }
    setAvailable(available);
    setSchedule({ ...(getUpdateSchedule() ?? initialSchedule), target });

    if (autoEnabled && autoDisabledByExternalSupervisor) {
      params.log.info("auto-update delegated to external supervisor", {
        version: upstreamSha,
        tag: "dev",
        reason: EXTERNAL_SUPERVISOR_UPDATE_REQUIRED_REASON,
      });
    }
    if (shouldRunAutoUpdate && canRunDevGitCampaign(git)) {
      if (!recentAttempt) {
        await announceUpdate(target, installStatus, "dev", "dev");
      }
    } else {
      updateCampaign.clear();
    }
    await writeState(nextState);
    return;
  }

  if (status.installKind !== "package") {
    clearAvailabilityState(nextState);
    clearAutoState(nextState);
    retireUpdateTarget(getUpdateSchedule() ?? initialSchedule, updateCampaign, params);
    await writeState(nextState);
    return;
  }

  const channel = configuredChannel;
  const resolved: Awaited<ReturnType<typeof resolveNpmChannelTag>> =
    shouldRunAutoUpdate || channel !== "stable"
      ? await resolveNpmChannelTag({ channel, signal: params.signal })
      : {
          tag: "latest",
          version:
            keepManualPackageResult && !hasNewTelemetryRelease
              ? null
              : (telemetryUpdate?.version ?? null),
        };
  params.signal?.throwIfAborted();
  if (!isCurrent()) {
    return;
  }
  const registryFailure =
    resolved.error ?? (resolved.reason === "selector_missing" ? undefined : resolved.reason);
  if (registryFailure) {
    throw new Error(`npm ${resolved.tag} update check failed: ${registryFailure}`);
  }
  const tag = resolved.tag;
  if (!resolved.version) {
    if (channel === "extended-stable") {
      clearAvailabilityState(nextState);
      retireUpdateTarget(getUpdateSchedule() ?? initialSchedule, updateCampaign, params);
    }
    await writeState(nextState);
    return;
  }
  const cmp = compareSemverStrings(VERSION, resolved.version);
  if (cmp === null && keepManualPackageResult) {
    return;
  }
  if (cmp != null && cmp < 0) {
    const resolvedSchemaVersions =
      resolved.metadata?.schemaVersions ??
      (persistedOffer &&
      persistedOffer.latestVersion === resolved.version &&
      persistedOffer.channel === tag
        ? parseOpenClawSchemaVersions(state.lastAvailableSchemaVersions)
        : undefined);
    const schemaCheck = await checkUpdateTargetSchemaCompatibility({
      cfg,
      schemaVersions: resolvedSchemaVersions,
    });
    params.signal?.throwIfAborted();
    if (!isCurrent()) {
      return;
    }
    if (!schemaCheck.compatible) {
      clearAvailabilityState(nextState);
      if (channel !== "extended-stable") {
        clearAutoState(nextState);
      }
      lifecycle.manualPackageChannel = undefined;
      retireUpdateTarget(getUpdateSchedule() ?? initialSchedule, updateCampaign, params);
      params.log.info("update target skipped: database schema is not compatible", {
        version: resolved.version,
        tag,
        reason: schemaCheck.reason,
      });
      await writeState(nextState);
      return;
    }
    const nextAvailable: UpdateAvailable = {
      currentVersion: VERSION,
      latestVersion: resolved.version,
      channel: tag,
    };
    const target: NonNullable<UpdateScheduleState["target"]> = {
      kind: "package",
      version: resolved.version,
    };
    if (!updateCampaign.reconcileTarget(target)) {
      return;
    }
    lifecycle.manualPackageChannel = undefined;
    setSchedule({ ...(getUpdateSchedule() ?? initialSchedule), target });
    setAvailable(nextAvailable);
    nextState.lastAvailableVersion = resolved.version;
    nextState.lastAvailableTag = tag;
    if (resolvedSchemaVersions) {
      nextState.lastAvailableSchemaVersions = resolvedSchemaVersions;
    } else {
      delete nextState.lastAvailableSchemaVersions;
    }
    const shouldNotify =
      state.lastNotifiedVersion !== resolved.version || state.lastNotifiedTag !== tag;
    if (shouldNotify) {
      const updateNotice = `update available (${tag}): v${resolved.version} (current v${VERSION}). Run: ${formatCliCommand("openclaw update")}`;
      const note = telemetryUpdate?.note
        ? sanitizeTerminalText(telemetryUpdate.note).trim().slice(0, 500)
        : undefined;
      params.log.info(note ? `${updateNotice} Note: ${note}` : updateNotice);
      nextState.lastNotifiedVersion = resolved.version;
      nextState.lastNotifiedTag = tag;
    }

    if (channel !== "extended-stable" && autoEnabled && autoDisabledByExternalSupervisor) {
      params.log.info("auto-update delegated to external supervisor", {
        version: resolved.version,
        tag,
        reason: EXTERNAL_SUPERVISOR_UPDATE_REQUIRED_REASON,
      });
    }

    if (shouldRunAutoUpdate && (channel === "stable" || channel === "beta")) {
      const applyAfterMs =
        channel === "stable"
          ? resolveStableAutoApplyAtMs({ nextState, nowMs: now, version: resolved.version, tag })
          : null;
      if (applyAfterMs !== null && now < applyAfterMs) {
        params.log.info("auto-update deferred (stable rollout window active)", {
          version: resolved.version,
          tag,
          applyAfter: applyAfterMs ? resolveUpdateCheckTimestamp(applyAfterMs) : undefined,
        });
      } else if (recentAttempt && state.autoLastAttemptVersion === resolved.version) {
        params.log.info("auto-update deferred (recent attempt exists)", {
          version: resolved.version,
          tag,
        });
      } else {
        await announceUpdate(target, installStatus, channel, tag);
      }
    }
  } else {
    clearAvailabilityState(nextState);
    if (channel !== "extended-stable") {
      clearAutoState(nextState);
    }
    const retryChannel =
      cmp === 0 && shouldRunAutoUpdate && (channel === "stable" || channel === "beta")
        ? channel
        : undefined;
    const retryOwed =
      retryChannel !== undefined &&
      Boolean(
        detectRespawnSupervisor(process.env, process.platform, {
          includeLinuxOpenClawGatewayServiceMarker: true,
        }),
      ) &&
      (await readOwedPluginRetry());
    if (retryChannel && !isCurrent()) {
      return;
    }
    lifecycle.manualPackageChannel = undefined;
    if (retryChannel && retryOwed) {
      setAvailable(null);
      const { target: _target, ...current } = getUpdateSchedule() ?? initialSchedule;
      setSchedule(current);
      const cooldownEndsAtMs =
        state.autoLastAttemptVersion === VERSION &&
        lastAttemptAt !== null &&
        Number.isFinite(lastAttemptAt)
          ? lastAttemptAt + ONE_HOUR_MS
          : undefined;
      const announced = updateCampaign.getState() !== undefined;
      await announceUpdate(
        { kind: "package", version: VERSION },
        installStatus,
        retryChannel,
        tag,
        {
          canStart: () => cooldownEndsAtMs === undefined || Date.now() >= cooldownEndsAtMs,
          admit: readOwedPluginRetry,
        },
      );
      if (!announced && updateCampaign.getState()) {
        params.log.info("automatic update will retry owed plugin steps", { version: VERSION, tag });
      }
    } else {
      retireUpdateTarget(getUpdateSchedule() ?? initialSchedule, updateCampaign, params);
    }
  }

  await writeState(nextState);
}
