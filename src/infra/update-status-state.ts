import type {
  UpdateAvailable,
  UpdateScheduleState,
} from "../../packages/gateway-protocol/src/index.js";
import { VERSION } from "../version.js";
import type { InstallOwner } from "./install-owner.js";
import type { UpdateCampaignController } from "./update-campaign.js";
import { resolveEffectiveUpdateChannel, type UpdateChannel } from "./update-channels.js";
import type { UpdateCheckResult } from "./update-check.js";

export type { UpdateAvailable } from "../../packages/gateway-protocol/src/index.js";

let updateAvailableCache: UpdateAvailable | null = null;
let updateScheduleCache: UpdateScheduleState | null = null;

export function getUpdateAvailable(): UpdateAvailable | null {
  return updateAvailableCache;
}

export function getUpdateSchedule(): UpdateScheduleState | null {
  return updateScheduleCache;
}

export function hostUpdateSchedule(configChannel: UpdateChannel | null, owner?: InstallOwner) {
  return {
    channel: resolveEffectiveUpdateChannel({
      configChannel,
      installKind: "host",
      currentVersion: VERSION,
    }).channel,
    autoEnabled: false,
    install: { kind: "host", ...(owner ? { owner } : {}) },
  } satisfies UpdateScheduleState;
}

export function resolveHostUpdateSchedule(
  channel: UpdateChannel | null,
  status?: UpdateCheckResult,
) {
  if (status) {
    return status.installKind === "host"
      ? hostUpdateSchedule(channel, status.installOwner)
      : undefined;
  }
  const install = updateScheduleCache?.install;
  return install?.kind === "host" ? hostUpdateSchedule(channel, install.owner) : undefined;
}

export function seedHostUpdateSchedule(
  channel: UpdateChannel | null,
  owner: InstallOwner | null,
): void {
  if (owner) {
    updateAvailableCache = null;
    updateScheduleCache = hostUpdateSchedule(channel, owner);
  } else if (updateScheduleCache?.install?.kind === "host") {
    updateScheduleCache = null;
  }
}

export function withoutUpdateCampaign(schedule: UpdateScheduleState): UpdateScheduleState {
  const { campaign: _campaign, ...rest } = schedule;
  return rest;
}

function withoutUpdateTarget(schedule: UpdateScheduleState): UpdateScheduleState {
  const { target: _target, campaign: _campaign, ...rest } = schedule;
  return rest;
}

function sameUpdateAvailable(a: UpdateAvailable | null, b: UpdateAvailable | null): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.currentVersion === b.currentVersion &&
    a.latestVersion === b.latestVersion &&
    a.channel === b.channel &&
    a.currentSha === b.currentSha &&
    a.upstreamRef === b.upstreamRef &&
    a.upstreamSha === b.upstreamSha &&
    a.repositoryUrl === b.repositoryUrl &&
    a.commitsBehind === b.commitsBehind &&
    JSON.stringify(a.commits) === JSON.stringify(b.commits)
  );
}

export function setUpdateScheduleCache(params: {
  next: UpdateScheduleState;
  onUpdateScheduleChange?: (schedule: UpdateScheduleState) => void;
}): void {
  if (JSON.stringify(updateScheduleCache) === JSON.stringify(params.next)) {
    return;
  }
  updateScheduleCache = params.next;
  params.onUpdateScheduleChange?.(params.next);
}

export function setUpdateAvailableCache(params: {
  next: UpdateAvailable | null;
  onUpdateAvailableChange?: (updateAvailable: UpdateAvailable | null) => void;
}): void {
  if (sameUpdateAvailable(updateAvailableCache, params.next)) {
    return;
  }
  updateAvailableCache = params.next;
  params.onUpdateAvailableChange?.(params.next);
}

export function retireUpdateTarget(
  schedule: UpdateScheduleState,
  campaign: UpdateCampaignController | undefined,
  callbacks: {
    onUpdateAvailableChange?: (updateAvailable: UpdateAvailable | null) => void;
    onUpdateScheduleChange?: (schedule: UpdateScheduleState) => void;
  },
): void {
  try {
    setUpdateAvailableCache({
      next: null,
      onUpdateAvailableChange: callbacks.onUpdateAvailableChange,
    });
    setUpdateScheduleCache({
      next: withoutUpdateTarget(schedule),
      onUpdateScheduleChange: callbacks.onUpdateScheduleChange,
    });
  } finally {
    campaign?.clear();
  }
}
