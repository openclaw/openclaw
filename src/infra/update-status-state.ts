import type {
  UpdateAvailable,
  UpdateScheduleState,
} from "../../packages/gateway-protocol/src/index.js";
import { VERSION } from "../version.js";
import type { InstallOwner } from "./install-owner.js";
import type { UpdateCampaignController } from "./update-campaign.js";
import { normalizeUpdateChannel, resolveEffectiveUpdateChannel } from "./update-channels.js";

export type { UpdateAvailable } from "../../packages/gateway-protocol/src/index.js";

let updateAvailableCache: UpdateAvailable | null = null;
let updateScheduleCache: UpdateScheduleState | null = null;

export function getUpdateAvailable(): UpdateAvailable | null {
  return updateAvailableCache;
}

export function getUpdateSchedule(): UpdateScheduleState | null {
  return updateScheduleCache;
}

export function withoutUpdateCampaign(schedule: UpdateScheduleState): UpdateScheduleState {
  const { campaign: _campaign, ...rest } = schedule;
  return rest;
}

function withoutUpdateTarget(schedule: UpdateScheduleState): UpdateScheduleState {
  const { target: _target, campaign: _campaign, ...rest } = schedule;
  return rest;
}

export function hostUpdateSchedule(schedule: UpdateScheduleState, owner?: InstallOwner) {
  const install = { kind: "host" as const, ...(owner ? { owner } : {}) };
  return { ...withoutUpdateTarget(schedule), autoEnabled: false, install };
}
export function resolveHostSchedule(configured?: string | null, owner?: InstallOwner) {
  const input = { configChannel: normalizeUpdateChannel(configured), currentVersion: VERSION };
  const { channel } = resolveEffectiveUpdateChannel({ ...input, installKind: "host" });
  return hostUpdateSchedule({ channel, autoEnabled: false }, owner);
}
export function syncHostUpdateSchedule(owner: InstallOwner | null, configured?: string) {
  const next = owner ? resolveHostSchedule(configured, owner) : null;
  if (next || updateScheduleCache?.install?.kind === "host") {
    updateScheduleCache = next;
  }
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
  // Retire first so clear() cannot republish its old target; always cancel on publication failure.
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
