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
  validateSystemsHistoryParams,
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
import { tryReadDiskSpace } from "../../infra/disk-space.js";
import { setLegacyHeartbeatsEnabled } from "../../infra/heartbeat-compat.js";
import { getLastHeartbeatEvent } from "../../infra/heartbeat-events.js";
import { readHostFreeMemoryBytes } from "../../infra/host-memory.js";
import { getMachineDisplayName } from "../../infra/machine-name.js";
import { tryReadDiskAvailableWithPurgeable } from "../../infra/macos-purgeable-disk.js";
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
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { monotonicNow } from "../../shared/monotonic-time.js";
import { hasGatewayAdminScope } from "../operator-scopes.js";
import {
  acceptsPresenceDeltas,
  createPresenceDeliverySnapshot,
  createPresenceReset,
} from "../presence-delivery.js";
import { createPresenceRecipientProjection } from "../presence-projection.js";
import { getGatewayProcessInstanceId } from "../process-instance.js";
import { supportsPurgeableDisk } from "../purgeable-disk-delivery.js";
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
const STATE_DISK_SNAPSHOT_MS = 30_000;
const PURGEABLE_READING_MAX_AGE_MS = 120_000;
type StateDiskSnapshot = {
  stateDir: string;
  expiresAt: number;
  disk: ReturnType<typeof tryReadDiskSpace>;
  withPurgeable?: { bytes: number; expiresAt: number };
};
let stateDiskSnapshot: StateDiskSnapshot | undefined;
const cpuInfoSnapshot = (() => {
  const cpus = os.cpus();
  return { cpuCount: cpus.length, cpuModel: cpus[0]?.model.trim() || undefined };
})();

function resolveCachedAdvertisedLanHost(): Promise<string | null> {
  advertisedLanHostPromise ??= resolveAdvertisedLanHostCore().catch(() => null);
  return advertisedLanHostPromise;
}

function readStateDiskSnapshot(stateDir: string): StateDiskSnapshot {
  const now = monotonicNow();
  const previous = stateDiskSnapshot?.stateDir === stateDir ? stateDiskSnapshot : undefined;
  if (previous && now < previous.expiresAt) {
    return previous;
  }
  const disk = tryReadDiskSpace(stateDir);
  const snapshot: StateDiskSnapshot = {
    stateDir,
    disk,
    expiresAt: now + STATE_DISK_SNAPSHOT_MS,
    withPurgeable: previous?.withPurgeable,
  };
  stateDiskSnapshot = snapshot;
  if (disk?.totalBytes != null) {
    void tryReadDiskAvailableWithPurgeable(stateDir, {
      availableBytes: disk.availableBytes,
      totalBytes: disk.totalBytes,
    }).then((bytes) => {
      snapshot.withPurgeable =
        bytes === undefined
          ? undefined
          : { bytes, expiresAt: monotonicNow() + PURGEABLE_READING_MAX_AGE_MS };
    });
  }
  return snapshot;
}

function completedPurgeableReading({ disk, withPurgeable }: StateDiskSnapshot): number | undefined {
  return disk &&
    withPurgeable &&
    monotonicNow() < withPurgeable.expiresAt &&
    withPurgeable.bytes > disk.availableBytes
    ? withPurgeable.bytes
    : undefined;
}

async function collectSystemInfo(
  context: GatewayRequestContext,
  includePaths: boolean,
  includePurgeableDisk: boolean,
): Promise<SystemInfoResult> {
  const { cpuCount, cpuModel } = cpuInfoSnapshot;
  const [oneMinute = 0, fiveMinutes = 0, fifteenMinutes = 0] = os.loadavg();
  const loadAverage: [number, number, number] = [oneMinute, fiveMinutes, fifteenMinutes];
  const stateDir = resolveStateDir();
  const stateDisk = readStateDiskSnapshot(stateDir);
  const { disk } = stateDisk;
  const config = context.getRuntimeConfig();
  const port = resolveGatewayPort(config);
  const [lanAddress, disks] = await Promise.all([
    resolveCachedAdvertisedLanHost(),
    includePaths ? readSystemDisks() : undefined,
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

  const machineName = await getMachineDisplayName();
  const diskAvailableWithPurgeableBytes = includePurgeableDisk
    ? completedPurgeableReading(stateDisk)
    : undefined;
  return {
    machineName,
    hostname: os.hostname(),
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    osLabel: resolveRuntimeOsLabel(),
    ...(lanAddress ? { lanAddress } : {}),
    port,
    runtime: process.versions.bun
      ? "bun"
      : process.release.name === "node" && process.versions.node
        ? "node"
        : undefined,
    nodeVersion: process.version,
    pid: process.pid,
    processInstanceId: getGatewayProcessInstanceId(),
    uptimeMs: Math.round(process.uptime() * 1000),
    hostUptimeMs: Math.round(os.uptime() * 1000),
    cpuCount,
    ...(cpuModel ? { cpuModel } : {}),
    ...(loadAverage.some((value) => value !== 0) ? { loadAverage } : {}),
    memoryTotalBytes: os.totalmem(),
    memoryFreeBytes: readHostFreeMemoryBytes(),
    ...readGatewayProcessVitals(context.getEventLoopHealth),
    disks: !includePaths
      ? undefined
      : (disks ??
        (disk?.totalBytes != null && disk.totalBytes > 0
          ? [{ path: stateDir, totalBytes: disk.totalBytes, availableBytes: disk.availableBytes }]
          : undefined)),
    ...(disk?.totalBytes != null
      ? {
          diskTotalBytes: disk.totalBytes,
          diskAvailableBytes: disk.availableBytes,
          ...(diskAvailableWithPurgeableBytes !== undefined
            ? { diskAvailableWithPurgeableBytes }
            : {}),
          ...(includePaths ? { diskPath: stateDir } : {}),
        }
      : {}),
    defaultAgentUtilityModel,
  };
}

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
      const reset = createPresenceReset(source, presence, getPresenceVersion());
      if (client.presenceDeferred) {
        respond(true, reset, undefined, undefined, () => {
          const snapshot = createPresenceDeliverySnapshot(reset.keys, presence, reset.version);
          client.presenceSnapshot = snapshot;
          client.presenceDeferred = false;
          return (error) => {
            if (error && client.presenceSnapshot === snapshot) {
              client.presenceSnapshot = undefined;
              client.presenceDeferred = true;
            }
          };
        });
        return;
      }
      client.presenceSnapshot = undefined;
      respond(true, reset, undefined);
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
        supportsPurgeableDisk(client?.connect?.caps),
      ),
      undefined,
    );
  },
  "systems.history": ({ params, respond, context }) => {
    if (!assertValidParams(params, validateSystemsHistoryParams, "systems.history", respond)) {
      return;
    }
    respond(true, context.nodeRegistry.hostStatsHistory.read(params, Date.now()), undefined);
  },
  "system-event": async (options) => {
    const { params, respond, context, client } = options;
    if (!assertValidParams(params, validateSystemEventParams, "system-event", respond)) {
      return;
    }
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
    context.publishPresence();
    respond(true, { ok: true }, undefined);
  },
};
