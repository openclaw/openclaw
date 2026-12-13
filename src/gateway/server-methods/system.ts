// System gateway methods expose device and host identity, heartbeat controls,
// presence snapshots, and normalized system events.
import os from "node:os";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import {
  ErrorCodes,
  type SystemInfoResult,
  validateSystemInfoParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { validatePresenceActivityParams } from "../../../packages/gateway-protocol/src/schema/presence.js";
import {
  SYSTEM_PRESENCE_CLEAR_LAST_INPUT_TAG,
  validateSystemEventParams,
} from "../../../packages/gateway-protocol/src/schema/system-event.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { preparedModelRuntimeConfigsMatch } from "../../agents/prepared-model-runtime.js";
import { readUtilityModelSetting } from "../../agents/utility-model-setting.js";
import { resolveUtilityModelRefForAgent } from "../../agents/utility-model.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../../auto-reply/reply/session-event-handoff.js";
import { tryResolveLegacyCompatibilityAgentId } from "../../config/legacy.default-agent-owner.js";
import { resolveGatewayPort, resolveStateDir } from "../../config/paths.js";
import { resolveSystemMainSessionTarget } from "../../config/sessions.js";
import { captureSessionActorStorageOwner } from "../../config/sessions/session-actor-storage-binding.js";
import { resolveAdvertisedLanHostCore } from "../../infra/advertised-lan-host.js";
import { loadOrCreateProcessDeviceIdentityAsync } from "../../infra/device-identity-async.js";
import { publicKeyRawBase64UrlFromPem } from "../../infra/device-identity.js";
import {
  areDiagnosticsEnabledForProcess,
  isDiagnosticsEnabled,
} from "../../infra/diagnostic-events.js";
import { tryReadDiskSpace } from "../../infra/disk-space.js";
import { setLegacyHeartbeatsEnabled } from "../../infra/heartbeat-compat.js";
import { getLastHeartbeatEvent } from "../../infra/heartbeat-events.js";
import { readHostFreeMemoryBytes } from "../../infra/host-memory.js";
import { getMachineDisplayName } from "../../infra/machine-name.js";
import { resolveRuntimeOsLabel } from "../../infra/os-summary.js";
import { readSystemDisks } from "../../infra/system-disks.js";
import {
  resolveSystemEventQueueKey,
  withSystemEventOwner,
} from "../../infra/system-event-ownership.js";
import {
  enqueueSystemEvent,
  enqueueSystemEventWithReceipt,
  isSystemEventContextChanged,
} from "../../infra/system-events.js";
import { listSystemPresence, updateSystemPresence } from "../../infra/system-presence.js";
import { readStuckSessionHealth } from "../../logging/diagnostic-session-state.js";
import { readPendingQueueHealth } from "../../logging/session-pending-queue.js";
import { readSessionTurnHealth } from "../../logging/session-turn-health.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { monotonicNow } from "../../shared/monotonic-time.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import { acceptsPresenceDeltas, createPresenceReset } from "../presence-delivery.js";
import { createPresenceRecipientProjection } from "../presence-projection.js";
import { getGatewayProcessInstanceId } from "../process-instance.js";
import { readPreparedCatalog } from "../server-model-catalog-auth.js";
import { getPresenceVersion } from "../server/health-state.js";
import { readGatewayProcessVitals } from "../server/process-vitals.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestContext, GatewayRequestHandlers } from "./types.js";
import { assertValidParams, defineValidatedGatewayMethod } from "./validation.js";

let advertisedLanHostPromise: Promise<string | null> | null = null;
let stateDiskSnapshot:
  | { stateDir: string; expiresAt: number; disk: ReturnType<typeof tryReadDiskSpace> }
  | undefined;
// CPU identity belongs to this process; os.cpus() also reads every core's live timings.
const cpuInfoSnapshot = (() => {
  const cpus = os.cpus();
  return { cpuCount: cpus.length, cpuModel: cpus[0]?.model.trim() || undefined };
})();

function resolveCachedAdvertisedLanHost(): Promise<string | null> {
  // Route discovery may spawn a platform command. Keep the result process-stable
  // so each visible Settings page does not repeat that work every ten seconds.
  advertisedLanHostPromise ??= resolveAdvertisedLanHostCore().catch(() => null);
  return advertisedLanHostPromise;
}

async function collectSystemInfo(
  context: GatewayRequestContext,
  includeAdminDetails: boolean,
  includeSessionHealth: boolean,
): Promise<SystemInfoResult> {
  const { cpuCount, cpuModel } = cpuInfoSnapshot;
  const [oneMinute = 0, fiveMinutes = 0, fifteenMinutes = 0] = os.loadavg();
  const loadAverage: [number, number, number] = [oneMinute, fiveMinutes, fifteenMinutes];
  const stateDir = resolveStateDir();
  // State-volume stats share the mounted-disk cadence; a new state root invalidates immediately.
  if (
    !stateDiskSnapshot ||
    stateDiskSnapshot.stateDir !== stateDir ||
    monotonicNow() >= stateDiskSnapshot.expiresAt
  ) {
    stateDiskSnapshot = {
      stateDir,
      disk: tryReadDiskSpace(stateDir),
      expiresAt: monotonicNow() + 30_000,
    };
  }
  const { disk } = stateDiskSnapshot;
  const config = context.getRuntimeConfig();
  const port = resolveGatewayPort(config);
  const [lanAddress, disks] = await Promise.all([
    resolveCachedAdvertisedLanHost(),
    includeAdminDetails ? readSystemDisks() : undefined,
  ]);
  const soleAgentId = tryResolveLegacyCompatibilityAgentId(config);
  const defaultAgentUtilityModel: SystemInfoResult["defaultAgentUtilityModel"] =
    await (async () => {
      if (!soleAgentId) {
        return { status: "unavailable" } as const;
      }
      const utilitySetting = readUtilityModelSetting(config, soleAgentId);
      if (utilitySetting.kind === "disabled") {
        return { status: "disabled" } as const;
      }
      const prepared = await readPreparedCatalog(context, soleAgentId);
      const current =
        prepared &&
        prepared.agentId === soleAgentId &&
        preparedModelRuntimeConfigsMatch(prepared.config, config) &&
        prepared.isCurrent();
      const model =
        utilitySetting.kind === "explicit"
          ? utilitySetting.modelRef
          : current
            ? resolveUtilityModelRefForAgent({
                cfg: prepared.config,
                agentId: soleAgentId,
                catalog: prepared,
                metadataSnapshot: prepared.metadataSnapshot,
              })
            : undefined;
      if (!model) {
        return { status: "unavailable" } as const;
      }
      const { resolveUtilityCompletionRuntimeForAgent } =
        await import("../../agents/utility-completion.js");
      const runtime = current
        ? await resolveUtilityCompletionRuntimeForAgent({
            cfg: prepared.config,
            agentId: soleAgentId,
            agentDir: prepared.agentDir,
            workspaceDir: prepared.workspaceDir,
            metadataSnapshot: prepared.metadataSnapshot,
            preparedAuthStore: prepared.authStore,
            preparedRuntimeAuthModes: prepared.authModes,
            preparedRuntimeAuthMaterializations: prepared.authMaterializations,
            pluginRegistry: prepared.pluginRegistry,
            snapshot: prepared,
            isCurrent: prepared.isCurrent,
          })
        : undefined;
      return {
        status: utilitySetting.kind === "explicit" ? "configured" : "auto",
        model,
        ...(runtime ? { runtime } : {}),
      } as const;
    })();

  return {
    machineName: await getMachineDisplayName(),
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    osLabel: resolveRuntimeOsLabel(),
    ...(lanAddress ? { lanAddress } : {}),
    port,
    nodeVersion: process.version,
    pid: process.pid,
    processInstanceId: getGatewayProcessInstanceId(),
    uptimeMs: Math.round(process.uptime() * 1000),
    cpuCount,
    ...(cpuModel ? { cpuModel } : {}),
    ...(loadAverage.some((value) => value !== 0) ? { loadAverage } : {}),
    memoryTotalBytes: os.totalmem(),
    memoryFreeBytes: readHostFreeMemoryBytes(),
    ...readGatewayProcessVitals(context.getEventLoopHealth),
    ...(includeSessionHealth && areDiagnosticsEnabledForProcess() && isDiagnosticsEnabled(config)
      ? {
          sessionHealth: {
            ...readStuckSessionHealth(includeAdminDetails),
            ...readSessionTurnHealth(),
            pendingQueue: readPendingQueueHealth(),
          },
        }
      : {}),
    // Host paths are admin-only, matching the connect snapshot's stateDir gate.
    // Keep the existing state-volume reading when native discovery is unavailable;
    // an empty successful discovery intentionally stays empty.
    disks: !includeAdminDetails
      ? undefined
      : (disks ??
        (disk?.totalBytes != null && disk.totalBytes > 0
          ? [{ path: stateDir, totalBytes: disk.totalBytes, availableBytes: disk.availableBytes }]
          : undefined)),
    ...(disk?.totalBytes != null
      ? {
          diskTotalBytes: disk.totalBytes,
          diskAvailableBytes: disk.availableBytes,
          ...(includeAdminDetails ? { diskPath: stateDir } : {}),
        }
      : {}),
    defaultAgentUtilityModel,
  };
}

/** Gateway handlers for identity, host information, heartbeat toggles, and presence events. */
export const systemHandlers: GatewayRequestHandlers = {
  "gateway.identity.get": async ({ respond }) => {
    const identity = await loadOrCreateProcessDeviceIdentityAsync();
    respond(
      true,
      {
        deviceId: identity.deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      },
      undefined,
    );
  },
  "last-heartbeat": ({ respond }) => {
    respond(true, getLastHeartbeatEvent(), undefined);
  },
  "set-heartbeats": async (options) => {
    const { params, respond, context } = options;
    const enabled = params.enabled;
    if (typeof enabled !== "boolean") {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "invalid set-heartbeats params: enabled (boolean) required",
      );
      return;
    }
    try {
      const authority = readGatewayRequestMutationAuthority(options);
      await setLegacyHeartbeatsEnabled(
        context.getRuntimeConfig(),
        context.cron,
        enabled,
        authority.assertCurrent,
      );
      respond(true, { ok: true, enabled }, undefined);
    } catch (error) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, String(error));
    }
  },
  "presence.activity": defineValidatedGatewayMethod(
    "presence.activity",
    validatePresenceActivityParams,
    ({ client, context, respond }) => {
      context.recordClientActivity?.(client);
      respond(true, { ok: true }, undefined);
    },
  ),
  "system-presence": async (options) => {
    const { respond, client, context, params } = options;
    const projection = getSessionRowProjection(context);
    if (projection?.needsMembershipPreparation()) {
      await projection.prepareMembership();
      readGatewayRequestMutationAuthority(options).assertCurrent();
    }
    const source = listSystemPresence();
    const presence = createPresenceRecipientProjection({
      cfg: context.getRuntimeConfig(),
      presence: source,
      projection,
    })(client);
    if (client && params.snapshot === true && acceptsPresenceDeltas(client)) {
      // The RPC supplies a new client base; the next event must establish its own sent base.
      client.presenceSnapshot = undefined;
      respond(true, createPresenceReset(source, presence, getPresenceVersion()), undefined);
    } else {
      respond(true, presence, undefined);
    }
  },
  "system.info": async ({ params, respond, context, client }) => {
    if (!assertValidParams(params, validateSystemInfoParams, "system.info", respond)) {
      return;
    }
    respond(
      true,
      await collectSystemInfo(
        context,
        hasGatewayAdminScope(client),
        params.includeSessionHealth === true,
      ),
      undefined,
    );
  },
  "system-event": async (options) => {
    const { params, respond, context, client } = options;
    if (!assertValidParams(params, validateSystemEventParams, "system-event", respond)) {
      return;
    }
    // `system-event` is operator.admin-only; role policy rejects node connections before dispatch.
    // Payload classification below selects behavior and is never an authorization boundary.
    const text = normalizeOptionalString(params.text) ?? "";
    if (!text) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "text required");
      return;
    }
    const requestedSessionKey = normalizeOptionalString(params.sessionKey);
    const cfg = context.getRuntimeConfig();
    const requestedOwner = requestedSessionKey
      ? resolveRequestedSessionAgentId(cfg, requestedSessionKey)
      : undefined;
    if (requestedOwner && !requestedOwner.ok) {
      respond(false, undefined, requestedOwner.error);
      return;
    }
    const systemTarget = requestedSessionKey
      ? { agentId: requestedOwner?.agentId, sessionKey: requestedSessionKey }
      : resolveSystemMainSessionTarget(cfg);
    const { agentId: eventOwnerAgentId, sessionKey } = systemTarget;
    const wake = params.wake === true;
    const authority = readGatewayRequestMutationAuthority(options);
    const isNodePresenceLine = text.startsWith("Node:");
    if (wake && isNodePresenceLine) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "wake is not supported for node presence events",
      );
      return;
    }
    if (wake && requestedSessionKey) {
      const requestedAgentId = normalizeAgentId(
        requestedOwner?.agentId ?? resolveAgentIdFromSessionKey(requestedSessionKey),
      );
      const configuredAgentIds = listAgentIds(cfg).map(normalizeAgentId);
      if (!configuredAgentIds.includes(requestedAgentId)) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, `Unknown agent id "${requestedAgentId}"`);
        return;
      }
      // A targeted wake starts a model run. Require a live session
      // so malformed keys cannot create phantom work under agent defaults.
      const memory = captureSessionActorStorageOwner(
        { agentId: requestedAgentId, sessionKey: requestedSessionKey },
        { assertCurrent: authority.assertCurrent, authorize: authority.assertCurrent },
      );
      authority.assertCurrent();
      const targetSession = memory
        ? memory.owner?.readSession(requestedSessionKey, memory.authority)?.entry
        : (
            await loadGatewaySessionEntryReadOnlyInWorker({
              cfg,
              key: requestedSessionKey,
              agentId: requestedAgentId,
              assertActive: authority.assertCurrent,
            })
          ).entry;
      if (!targetSession || targetSession.archivedAt !== undefined) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `Unknown or archived session "${requestedSessionKey}"`,
        );
        return;
      }
    }
    const assertAcceptanceCurrent = () => {
      authority.assertCurrent();
      if (cfg !== context.getRuntimeConfig()) {
        throw new Error("System event configuration changed during admission; retry the request");
      }
    };
    const eventTarget =
      wake && eventOwnerAgentId
        ? await captureSessionEventTargetForHost(eventOwnerAgentId, sessionKey, {
            assertCaptureCurrent: assertAcceptanceCurrent,
          })
        : undefined;
    assertAcceptanceCurrent();
    const reason = params.reason;
    const lastInputSeconds = params.tags?.includes(SYSTEM_PRESENCE_CLEAR_LAST_INPUT_TAG)
      ? null
      : params.lastInputSeconds;
    const presenceUpdate = updateSystemPresence({
      text,
      // Native Mac beacons omit deviceId; use their authenticated connection identity.
      deviceId:
        params.deviceId ??
        (isNodePresenceLine && client?.connect.client.id === GATEWAY_CLIENT_IDS.MACOS_APP
          ? client.connect.device?.id
          : undefined),
      instanceId: params.instanceId,
      host: params.host,
      ip: params.ip,
      mode: params.mode,
      version: params.version,
      platform: params.platform,
      deviceFamily: params.deviceFamily,
      modelIdentifier: params.modelIdentifier,
      lastInputSeconds,
      reason,
      roles: params.roles,
      scopes: params.scopes,
      tags: params.tags,
    });
    if (isNodePresenceLine) {
      // Node presence heartbeats are noisy; only enqueue user-visible system
      // events when routing context or meaningful node metadata changes.
      const next = presenceUpdate.next;
      const changed = new Set(presenceUpdate.changedKeys);
      const reasonValue = next.reason ?? reason;
      const normalizedReason = normalizeLowercaseStringOrEmpty(reasonValue);
      const ignoreReason =
        normalizedReason.startsWith("periodic") ||
        ["heartbeat", "connect", "launch", "instances-refresh"].includes(normalizedReason);
      const hostChanged = changed.has("host");
      const ipChanged = changed.has("ip");
      const versionChanged = changed.has("version");
      const modeChanged = changed.has("mode");
      const reasonChanged = changed.has("reason") && !ignoreReason;
      const hasChanges = hostChanged || ipChanged || versionChanged || modeChanged || reasonChanged;
      if (hasChanges) {
        const contextChanged = isSystemEventContextChanged(
          resolveSystemEventQueueKey(sessionKey, eventOwnerAgentId),
          presenceUpdate.key,
        );
        const parts: string[] = [];
        // Re-state node identity only when the line would otherwise lose
        // routing context or the host/IP changed.
        if (contextChanged || hostChanged || ipChanged) {
          const hostLabel = normalizeOptionalString(next.host) ?? "Unknown";
          const ipLabel = normalizeOptionalString(next.ip);
          parts.push(`Node: ${hostLabel}${ipLabel ? ` (${ipLabel})` : ""}`);
        }
        if (versionChanged) {
          parts.push(`app ${normalizeOptionalString(next.version) ?? "unknown"}`);
        }
        if (modeChanged) {
          parts.push(`mode ${normalizeOptionalString(next.mode) ?? "unknown"}`);
        }
        if (reasonChanged) {
          parts.push(`reason ${normalizeOptionalString(reasonValue) ?? "event"}`);
        }
        const deltaText = parts.join(" · ");
        if (deltaText) {
          const eventOptions = {
            sessionKey,
            contextKey: presenceUpdate.key,
          };
          enqueueSystemEvent(
            deltaText,
            eventOwnerAgentId
              ? withSystemEventOwner(eventOptions, eventOwnerAgentId)
              : eventOptions,
          );
        }
      }
    } else if (wake && eventOwnerAgentId && eventTarget) {
      const receipt = enqueueSessionEventForHost(text, {
        source: "session",
        agentId: eventOwnerAgentId,
        sessionKey,
        expectedTarget: eventTarget,
        createIfMissing: requestedSessionKey ? undefined : true,
        assertAcceptanceCurrent,
      });
      const accepted = await receipt.accepted;
      if (!accepted.ok) {
        throw new Error(accepted.error);
      }
    } else {
      const eventOptions = { sessionKey };
      enqueueSystemEventWithReceipt(
        text,
        eventOwnerAgentId ? withSystemEventOwner(eventOptions, eventOwnerAgentId) : eventOptions,
      );
    }
    // Presence changes are observable even when noisy node heartbeat text is
    // suppressed from the transcript-style system event queue.
    context.publishPresence();
    respond(true, { ok: true }, undefined);
  },
};
