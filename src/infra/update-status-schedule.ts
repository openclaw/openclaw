import type { UpdateScheduleState } from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { VERSION } from "../version.js";
import { racePromiseWithAbortSignal } from "./abort-signal.js";
import { isTruthyEnvValue } from "./env.js";
import { isGatewayExternallySupervised } from "./gateway-supervision.js";
import { compareSemverStrings } from "./npm-registry-spec.js";
import {
  normalizeUpdateChannel,
  resolveEffectiveUpdateChannel,
  type UpdateChannel,
} from "./update-channels.js";
import { currentUpdateCheckLifecycle } from "./update-check-lifecycle.js";
import { resolveNpmChannelTag } from "./update-check.js";
import {
  resolveGitScheduleStatus,
  resolveStartupInstallStatus,
  withUpdateInstallStatus,
} from "./update-install-status.js";
import { UPDATE_NETWORK_TIMEOUT_MS } from "./update-network-budget.js";
import { canRunDevGitCampaign, resolveDevGitUpdate } from "./update-startup-refresh.js";
import {
  getUpdateSchedule,
  resolveHostUpdateSchedule,
  setUpdateScheduleCache,
  setUpdateAvailableCache,
  retireUpdateTarget,
  withoutUpdateCampaign,
} from "./update-status-state.js";

export function getGatewayUpdateSchedule(
  cfg: OpenClawConfig,
  channel: UpdateChannel,
): UpdateScheduleState {
  const schedule = getUpdateSchedule();
  const lifecycle = currentUpdateCheckLifecycle();
  const install = lifecycle.installStatus;
  const host = resolveHostUpdateSchedule(channel, install?.status);
  if (host) {
    return host;
  }
  const campaign = lifecycle.campaign?.getState();
  const facts =
    schedule &&
    (schedule.channel === channel || (campaign && schedule.campaign?.id === campaign.id))
      ? withoutUpdateCampaign(schedule)
      : { channel };
  const result = {
    ...facts,
    autoEnabled:
      Boolean(cfg.update?.auto?.enabled) &&
      cfg.update?.checkOnStart !== false &&
      !isTruthyEnvValue(process.env.OPENCLAW_NO_AUTO_UPDATE),
    ...(campaign ? { campaign } : {}),
  };
  return install && (install.status.error?.timeoutMs || install.status.installKind === "immutable")
    ? withUpdateInstallStatus(result, install.status, true, install.installReceipt, install.root)
    : result;
}

export function refreshGatewayUpdateStatus(getConfig: () => OpenClawConfig): Promise<void> {
  const cfg = getConfig();
  const lifecycle = currentUpdateCheckLifecycle();
  const pending = lifecycle.refreshes.get(cfg);
  if (pending) {
    return pending;
  }
  const refresh = lifecycle
    .run(async (signal) => {
      const scheduleAtStart = getUpdateSchedule();
      const configured = normalizeUpdateChannel(cfg.update?.channel);
      const channel =
        configured ??
        resolveEffectiveUpdateChannel({
          currentVersion: VERSION,
          ...(await lifecycle.initialize()).status,
        }).channel;
      if (channel !== "dev") {
        const { root, status, installReceipt } = await lifecycle.initialize();
        if ((channel === "stable" || channel === "beta") && status.installKind === "package") {
          const { version, tag, error } = await resolveNpmChannelTag({ channel, signal });
          signal.throwIfAborted();
          if (
            !lifecycle.isCurrent() ||
            normalizeUpdateChannel(getConfig().update?.channel) !== configured
          ) {
            throw new Error("Update check was superseded by another update operation. Try again.");
          }
          const comparison = compareSemverStrings(VERSION, version);
          if (error || !version || comparison === null) {
            throw new Error("The latest npm update could not be checked. Try again.");
          }
          const available =
            comparison < 0
              ? { currentVersion: VERSION, latestVersion: version, channel: tag }
              : null;
          lifecycle.packageRefreshRevision++;
          lifecycle.manualPackageChannel = channel;
          if (!lifecycle.campaign?.getState()) {
            const { target: _target, ...schedule } = getGatewayUpdateSchedule(getConfig(), channel);
            setUpdateScheduleCache({
              next: withUpdateInstallStatus(
                {
                  ...schedule,
                  ...(available
                    ? { target: { kind: "package", version: available.latestVersion } }
                    : {}),
                },
                status,
                false,
                installReceipt,
                root,
              ),
              onUpdateScheduleChange: lifecycle.onUpdateScheduleChange,
            });
          }
          setUpdateAvailableCache({
            next: available,
            onUpdateAvailableChange: lifecycle.onUpdateAvailableChange,
          });
          return;
        }
        if (channel === "stable" && status.installKind === "git" && status.git?.sha) {
          const { root: gitRoot, sha } = status.git;
          const { readPreferredGitChannelTarget } = await import("./update-runner-git-target.js");
          const target = await racePromiseWithAbortSignal(
            readPreferredGitChannelTarget({
              root: gitRoot,
              sha,
              channel,
              timeoutMs: UPDATE_NETWORK_TIMEOUT_MS,
            }),
            signal,
          );
          if (
            !lifecycle.isCurrent() ||
            normalizeUpdateChannel(getConfig().update?.channel) !== configured
          ) {
            throw new Error("Update check was superseded by another update operation. Try again.");
          }
          const latestVersion = target?.tag.slice(1);
          const newer =
            latestVersion && (compareSemverStrings(VERSION, latestVersion) ?? 0) < 0
              ? { currentVersion: VERSION, latestVersion, channel }
              : null;
          lifecycle.packageRefreshRevision++;
          setUpdateScheduleCache({
            next: {
              ...getGatewayUpdateSchedule(getConfig(), channel),
              install: {
                kind: "git",
                ...(target?.sha === sha
                  ? { git: { status: "current", currentSha: sha, upstreamSha: sha } }
                  : {}),
              },
            },
            onUpdateScheduleChange: lifecycle.onUpdateScheduleChange,
          });
          setUpdateAvailableCache({
            next: newer,
            onUpdateAvailableChange: lifecycle.onUpdateAvailableChange,
          });
          return;
        }
        if (status.installKind !== "immutable" && status.installKind !== "host") {
          return;
        }
      }
      const assertCurrent = () => {
        const schedule = getUpdateSchedule();
        const campaign = lifecycle.campaign?.getState();
        if (
          campaign?.state === "applying" ||
          !lifecycle.isCurrent() ||
          signal.aborted ||
          (campaign && (schedule?.channel !== channel || schedule.campaign?.id !== campaign.id)) ||
          (schedule !== scheduleAtStart && schedule?.channel !== channel)
        ) {
          throw new Error("Update check was superseded by another update operation. Try again.");
        }
      };
      assertCurrent();
      const { root, status, installReceipt } = await resolveStartupInstallStatus(true, signal);
      assertCurrent();
      const unavailable =
        status.error ||
        (channel === "dev" && status.installKind === "unknown") ||
        resolveGitScheduleStatus(status, installReceipt, root)?.status === "unavailable";
      const identityUnavailable =
        status.error ||
        status.installKind === "unknown" ||
        (status.installKind === "git" && (!status.git || status.git.error));
      const refreshedChannel = identityUnavailable
        ? channel
        : resolveEffectiveUpdateChannel({
            configChannel: configured,
            currentVersion: VERSION,
            ...status,
          }).channel;
      if (
        (lifecycle.installStatus?.status.error && !status.error) ||
        (!status.error &&
          status.installKind !== "unknown" &&
          (lifecycle.installStatus?.status.installKind !== status.installKind ||
            refreshedChannel !== channel)) ||
        lifecycle.installStatus?.status.installKind === "immutable" ||
        status.installKind === "immutable" ||
        status.installKind === "host"
      ) {
        lifecycle.installStatus = { root, status, installReceipt };
      }
      const schedule = getUpdateSchedule();
      const current =
        schedule?.channel === refreshedChannel
          ? schedule
          : { channel: refreshedChannel, autoEnabled: Boolean(getConfig().update?.auto?.enabled) };
      const next = withUpdateInstallStatus(current, status, true, installReceipt, root);
      const publishSchedule = (published: UpdateScheduleState) =>
        setUpdateScheduleCache({
          next: published,
          onUpdateScheduleChange: lifecycle.onUpdateScheduleChange,
        });
      if (unavailable) {
        if (refreshedChannel !== channel) {
          retireUpdateTarget(next, lifecycle.campaign, lifecycle);
        } else {
          publishSchedule(next);
        }
        throw new Error("The latest Dev update could not be checked. Try again.");
      }
      if (refreshedChannel !== "dev" || status.installKind !== "git") {
        if (status.installKind === "package" && schedule?.target?.kind !== "git") {
          if (schedule?.channel !== refreshedChannel) {
            setUpdateAvailableCache({
              next: null,
              onUpdateAvailableChange: lifecycle.onUpdateAvailableChange,
            });
          }
          publishSchedule(next);
          return;
        }
        retireUpdateTarget(next, lifecycle.campaign, lifecycle);
        return;
      }
      const update = await resolveDevGitUpdate(status, signal);
      assertCurrent();
      lifecycle.installStatus = { root, status, installReceipt };
      const campaign = lifecycle.campaign;
      if (!update) {
        retireUpdateTarget(next, campaign, lifecycle);
        return;
      }
      const autoCampaign =
        getGatewayUpdateSchedule(getConfig(), refreshedChannel).autoEnabled &&
        !isGatewayExternallySupervised() &&
        canRunDevGitCampaign(update.git);
      if (autoCampaign) {
        campaign?.reconcileTarget(update.target);
      } else {
        campaign?.clear();
      }
      // Discovery awaited Git metadata; publish install facts onto the live schedule.
      const live = getUpdateSchedule();
      const published = withUpdateInstallStatus(
        live?.channel === refreshedChannel ? live : current,
        status,
        true,
        installReceipt,
        root,
      );
      if (campaign?.getState()) {
        // An open campaign keeps the commit and preview it announced until it ends.
        publishSchedule(published);
        return;
      }
      setUpdateAvailableCache({
        next: update.available,
        onUpdateAvailableChange: lifecycle.onUpdateAvailableChange,
      });
      publishSchedule({ ...published, target: update.target });
      if (autoCampaign) {
        await lifecycle.announceDevGitUpdate?.(update.target, { root, status, installReceipt });
      }
    })
    .finally(() => {
      if (lifecycle.refreshes.get(cfg) === refresh) {
        lifecycle.refreshes.delete(cfg);
      }
    });
  lifecycle.refreshes.set(cfg, refresh);
  return refresh;
}
