import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import type { Snapshot } from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentEffectiveModelPrimary } from "../../agents/agent-scope.js";
import { getRuntimeConfig } from "../../config/io.js";
import { CONFIG_PATH, STATE_DIR } from "../../config/paths.js";
import { getRuntimeConfigAppliedHash } from "../../config/runtime-snapshot.js";
import { resolveAgentMainSessionKey } from "../../config/sessions.js";
import { prepareChildRuntimeViability } from "../../infra/child-runtime-viability.js";
import { listSystemPresence } from "../../infra/system-presence.js";
import { getUpdateAvailable, getUpdateSchedule } from "../../infra/update-status-state.js";
import { getGatewaySuspendAdmissionPhase } from "../../process/gateway-work-admission.js";
import { normalizeMainKey } from "../../routing/session-key.js";
import { resolveGatewayAgentSelectionState } from "../agent-list.js";
import type { GatewayHotReloadStatus } from "../config-reload-status.types.js";
import type { GatewayConfigRevisionProjector } from "../config-revision-token.js";
import { projectUpdateAvailable, projectUpdateSchedule } from "../events.js";
import { isExpiredHealthSummary } from "../health/summary-expiry.js";
import type { ChannelHealthSummary, HealthSummary } from "../health/types.js";
import { createPresenceRecipientProjection } from "../presence-projection.js";
import type { ChannelRuntimeSnapshot } from "../server-channel-runtime.types.js";
import { HEALTH_REFRESH_INTERVAL_MS } from "../server-constants.js";
import type { GatewayCronState } from "../server-cron-contract.js";
import type { GatewayClient } from "../server-methods/types.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import type { GatewayEventLoopHealth } from "./event-loop-health.js";

let presenceVersion = 1;
let healthVersion = 1;
let healthCache: HealthSummary | null = null;
let healthDigest: string | undefined;
let broadcastHealthUpdate: ((snap: HealthSummary) => void) | null = null;

type HealthAudience = "public" | "admin";
type HealthRefreshStrength = "passive" | "probe";
const healthRefreshStates: Record<
  HealthAudience,
  Record<HealthRefreshStrength, Promise<HealthSummary> | null>
> = {
  public: { passive: null, probe: null },
  admin: { passive: null, probe: null },
};

export function buildGatewaySnapshot(opts: {
  client: GatewayClient | null;
  includeSensitive?: boolean;
  includeUpdateDetails?: boolean;
  revisionProjector: GatewayConfigRevisionProjector;
  sessionRowProjection?: SessionRowProjection;
}): Snapshot {
  const cfg = getRuntimeConfig();
  const selection = resolveGatewayAgentSelectionState(cfg);
  const defaultAgentId = selection.defaultId;
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  const scope = cfg.session?.scope ?? "per-sender";
  const mainSessionKey =
    scope === "global" ? "global" : resolveAgentMainSessionKey({ cfg, agentId: defaultAgentId });
  const presenceRows = listSystemPresence({ includeConnectionId: opts.client?.connId });
  const presence = createPresenceRecipientProjection({
    cfg,
    presence: opts.client?.connect.caps?.includes(GATEWAY_CLIENT_CAPS.HELLO_PRESENCE_SELF)
      ? presenceRows.filter((row) => row.connectionId === opts.client?.connId)
      : presenceRows,
    projection: opts.sessionRowProjection,
  })(opts.client);
  const uptimeMs = Math.round(process.uptime() * 1000);
  const includeUpdateDetails = opts.includeUpdateDetails === true;
  const updateAvailable =
    projectUpdateAvailable(getUpdateAvailable(), includeUpdateDetails) ?? undefined;
  const schedule = includeUpdateDetails ? getUpdateSchedule() : null;
  const appliedConfigHash = getRuntimeConfigAppliedHash();
  const snapshot: Snapshot = {
    suspension: { phase: getGatewaySuspendAdmissionPhase() },
    presence,
    health: {},
    stateVersion: { presence: presenceVersion, health: healthVersion },
    uptimeMs,
    appliedConfigHash: appliedConfigHash
      ? opts.revisionProjector.projectResolvedHash(appliedConfigHash)
      : null,
    sessionDefaults: {
      defaultAgentId,
      modelConfigured: Boolean(resolveAgentEffectiveModelPrimary(cfg, defaultAgentId)),
      ownership: selection.ownership,
      selectionRequired: selection.selectionRequired,
      mainKey,
      mainSessionKey,
      scope,
    },
    updateAvailable,
    updateSchedule: schedule
      ? projectUpdateSchedule(schedule, opts.client?.connect.caps)
      : undefined,
  };
  if (opts.includeSensitive === true) {
    snapshot.configPath = CONFIG_PATH;
    snapshot.stateDir = STATE_DIR;
  }
  return snapshot;
}

export function getHealthCache(): HealthSummary | null {
  return healthCache && !isExpiredHealthSummary(healthCache) ? healthCache : null;
}

export function getHealthVersion(): number {
  return healthVersion;
}

export function incrementPresenceVersion(): number {
  presenceVersion += 1;
  return presenceVersion;
}

export function getPresenceVersion(): number {
  return presenceVersion;
}

export function setBroadcastHealthUpdate(fn: ((snap: HealthSummary) => void) | null) {
  broadcastHealthUpdate = fn;
}

function healthEventDigest(snap: HealthSummary): string {
  const channel = ({
    authAgeMs: _authAgeMs,
    lastProbeAt: _lastProbeAt,
    lastInboundAt: _lastInboundAt,
    lastOutboundAt: _lastOutboundAt,
    lastTransportActivityAt: _lastTransportActivityAt,
    lastMessageAt: _lastMessageAt,
    lastEventAt: _lastEventAt,
    lastRunActivityAt: _lastRunActivityAt,
    lastDirectDispatchAt: _lastDirectDispatchAt,
    busy: _busy,
    activeRuns: _activeRuns,
    activeRunStartedAt: _activeRunStartedAt,
    accounts,
    ...status
  }: ChannelHealthSummary): unknown => ({
    ...status,
    ...(accounts
      ? {
          accounts: Object.fromEntries(
            Object.entries(accounts).map(([id, value]) => [id, channel(value)]),
          ),
        }
      : {}),
  });
  const sustainedEventLoopDegradation =
    snap.eventLoop?.degraded === true &&
    (snap.eventLoop.degradedSinceMs ?? 0) >= HEALTH_REFRESH_INTERVAL_MS;
  return stableStringify({
    ...snap,
    ts: undefined,
    durationMs: undefined,
    eventLoop: snap.eventLoop
      ? {
          degraded: sustainedEventLoopDegradation,
          reasons: sustainedEventLoopDegradation ? snap.eventLoop.reasons : [],
        }
      : undefined,
    channels: Object.fromEntries(
      Object.entries(snap.channels).map(([id, value]) => [id, channel(value)]),
    ),
    agents: snap.agents.map(({ sessions: _sessions, ...agent }) => agent),
    sessions: undefined,
  });
}

export async function refreshGatewayHealthSnapshot(opts?: {
  probe?: boolean;
  includeSensitive?: boolean;
  getRuntimeSnapshot?: () => ChannelRuntimeSnapshot;
  getEventLoopHealth?: () => GatewayEventLoopHealth | undefined;
  getConfigReloaderHotReloadStatus?: () => GatewayHotReloadStatus | undefined;
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  getCronState?: () => GatewayCronState;
}) {
  const includeSensitive = opts?.includeSensitive === true;
  const audience: HealthAudience = includeSensitive ? "admin" : "public";
  const state = healthRefreshStates[audience];
  const strength: HealthRefreshStrength = opts?.probe === false ? "passive" : "probe";
  const existing = strength === "passive" ? (state.probe ?? state.passive) : state.probe;
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    const { collectGatewayHealthSnapshot } = await import("../health/collector.js");
    let runtimeSnapshot: ChannelRuntimeSnapshot | undefined;
    try {
      runtimeSnapshot = opts?.getRuntimeSnapshot?.();
    } catch {
      runtimeSnapshot = undefined;
    }
    const configReloadHotReloadStatus = opts?.getConfigReloaderHotReloadStatus?.();
    const runtimeObservation = strength === "passive" ? prepareChildRuntimeViability() : undefined;
    const [snap] = await Promise.all([
      collectGatewayHealthSnapshot({
        audience,
        probe: strength === "probe",
        runtimeSnapshot,
        cronState: opts?.getCronState?.(),
        ...(configReloadHotReloadStatus ? { configReloadHotReloadStatus } : {}),
        ...(opts?.getSessionRowProjection
          ? { sessionRowProjection: opts.getSessionRowProjection() }
          : {}),
      }),
      runtimeObservation,
    ]);
    const eventLoop = opts?.getEventLoopHealth?.();
    if (eventLoop) {
      snap.eventLoop = eventLoop;
    }
    if (!includeSensitive && !isExpiredHealthSummary(snap)) {
      const digest = healthEventDigest(snap);
      healthCache = snap;
      if (digest !== healthDigest) {
        healthDigest = digest;
        healthVersion += 1;
        broadcastHealthUpdate?.(snap);
      }
    }
    return snap;
  })().finally(() => {
    state[strength] = null;
  });
  state[strength] = promise;
  return promise;
}
