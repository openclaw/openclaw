import { createHash } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { loadOrCreateProcessDeviceIdentityAsync } from "../infra/device-identity-async.js";
import {
  apnsRegistrationQueue,
  captureRelayPublication,
  StaleRelayRegistrationError,
} from "../infra/push-apns-relay-recovery.js";
import {
  ApnsRegistrationPairingChangedError,
  registerApnsRegistration,
} from "../infra/push-apns.js";
import { resolveApnsRelayConfigFromEnv } from "../infra/push-apns.relay.js";
import type { NodeEventContext } from "./server-node-events-types.js";
import { formatForLog } from "./ws-log.js";

export type NodeApnsRegistrationAuthority = {
  resolveApnsRegistrationGeneration?: () => string | null | Promise<string | null>;
  assertApnsRegistrationCurrent?: () => void;
};

export function registerNodeApnsEvent(
  ctx: Pick<NodeEventContext, "logGateway" | "agentFinishedPushVersions" | "getRuntimeConfig">,
  nodeId: string,
  obj: Record<string, unknown>,
  authority: NodeApnsRegistrationAuthority | undefined,
) {
  return apnsRegistrationQueue.enqueue(nodeId, () =>
    applyNodeApnsEvent(ctx, nodeId, obj, authority),
  );
}

async function applyNodeApnsEvent(
  ctx: Pick<NodeEventContext, "logGateway" | "agentFinishedPushVersions" | "getRuntimeConfig">,
  nodeId: string,
  obj: Record<string, unknown>,
  authority: NodeApnsRegistrationAuthority | undefined,
): Promise<
  | "pairing-changed"
  | "registration_failed"
  | "registered"
  | "revoked"
  | StaleRelayRegistrationError["reason"]
> {
  const transport = normalizeLowercaseStringOrEmpty(obj.transport) || "direct";
  const topic = typeof obj.topic === "string" ? obj.topic : "";
  const environment = obj.environment;
  try {
    const expectedPairingGeneration = await authority?.resolveApnsRegistrationGeneration?.();
    if (!expectedPairingGeneration) {
      ctx.logGateway.warn(
        `push apns register rejected node=${nodeId}: stale or invalidated pairing session`,
      );
      return "pairing-changed";
    }
    if (obj.revokeOnly === true) {
      if (obj.agentFinished !== false || !ctx.agentFinishedPushVersions) {
        return "registration_failed";
      }
      authority?.assertApnsRegistrationCurrent?.();
      ctx.agentFinishedPushVersions.delete(nodeId);
      return "revoked";
    }
    const gatewayDeviceId = normalizeOptionalString(obj.gatewayDeviceId) ?? "";
    if (transport === "relay") {
      const currentGatewayDeviceId = (await loadOrCreateProcessDeviceIdentityAsync()).deviceId;
      if (!gatewayDeviceId || gatewayDeviceId !== currentGatewayDeviceId) {
        ctx.logGateway.warn(
          `push relay register rejected node=${nodeId}: gateway identity mismatch`,
        );
        return "registration_failed";
      }
    }
    authority?.assertApnsRegistrationCurrent?.();
    if (obj.agentFinished === false) {
      ctx.agentFinishedPushVersions?.delete(nodeId);
    }
    const recovery = captureRelayPublication(nodeId, gatewayDeviceId, expectedPairingGeneration);
    const legacyRelay =
      recovery && transport === "relay" && !normalizeOptionalString(obj.relayOrigin)
        ? resolveApnsRelayConfigFromEnv(process.env, ctx.getRuntimeConfig?.().gateway)
        : undefined;
    const registration = await registerApnsRegistration({
      nodeId,
      ...(transport === "relay"
        ? {
            transport: "relay",
            relayHandle: typeof obj.relayHandle === "string" ? obj.relayHandle : "",
            sendGrant: typeof obj.sendGrant === "string" ? obj.sendGrant : "",
            installationId: typeof obj.installationId === "string" ? obj.installationId : "",
            distribution: obj.distribution,
            relayOrigin: obj.relayOrigin,
            tokenDebugSuffix: obj.tokenDebugSuffix,
          }
        : { transport: "direct", token: typeof obj.token === "string" ? obj.token : "" }),
      topic,
      environment,
      expectedPairingGeneration,
      ...(transport === "relay" && recovery
        ? {
            admitCandidate: (candidate) =>
              recovery.admit(candidate, legacyRelay?.ok ? legacyRelay.value.baseUrl : undefined),
          }
        : {}),
      ...(authority?.assertApnsRegistrationCurrent
        ? { assertCurrent: authority.assertApnsRegistrationCurrent }
        : {}),
    });
    recovery?.replaced();
    const versions = ctx.agentFinishedPushVersions;
    if (obj.agentFinished === true && versions) {
      const destinationHash = createHash("sha256")
        .update(
          JSON.stringify([
            expectedPairingGeneration,
            registration.transport,
            registration.topic,
            registration.environment,
            registration.transport === "relay"
              ? [registration.relayOrigin, registration.installationId, registration.relayHandle]
              : registration.token,
          ]),
        )
        .digest("hex");
      const current = versions.get(nodeId);
      if (current?.destinationHash === destinationHash) {
        current.version = registration.updatedAtMs;
      } else {
        versions.set(nodeId, { destinationHash, version: registration.updatedAtMs });
      }
    } else {
      versions?.delete(nodeId);
    }
  } catch (err) {
    if (err instanceof StaleRelayRegistrationError) {
      ctx.logGateway.warn(
        "APNs relay registration rejected: reconnect iOS with notifications enabled; verify delivery after renewal",
      );
      return err.reason;
    }
    if (err instanceof ApnsRegistrationPairingChangedError) {
      ctx.logGateway.warn(
        `push apns register rejected node=${nodeId}: stale or invalidated pairing session`,
      );
      return "pairing-changed";
    }
    ctx.logGateway.warn(`push apns register failed node=${nodeId}: ${formatForLog(err)}`);
    return "registration_failed";
  }
  return "registered";
}
