import { assertAdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import type { PluginCommandDevicePairingV1 } from "../plugins/plugin-command.types.js";
import { captureGatewayContextResolver } from "../plugins/runtime/gateway-context-binding.js";
import { unwrapGatewayMethodDispatchResponse } from "./server-in-process-dispatch.js";
import {
  personalNodeReachForProfile,
  type DeviceSessionAuthz,
} from "./server-methods/device-management-authz.js";
import type { ManualDevicePairingDecision } from "./server-methods/devices.js";
import type { GatewayContextResolver } from "./server-methods/types.js";

/** The host captures admission here; plugins receive operations, never caller-selectable authority. */
export function createCommandDevicePairing(params: {
  operatorAuthority?: AdmittedRunOperatorAuthority;
  channelOwner?: boolean;
  resolveGatewayContext: GatewayContextResolver | undefined;
  assertCurrent: () => void;
}): PluginCommandDevicePairingV1 | undefined {
  const authority = params.operatorAuthority;
  if (authority) {
    assertAdmittedRunOperatorAuthority(authority);
  }
  const channelOwner = params.channelOwner === true;
  const callerScopes = channelOwner ? ["operator.pairing"] : authority ? [...authority.scopes] : [];
  if (!callerScopes.includes("operator.admin") && !callerScopes.includes("operator.pairing")) {
    return undefined;
  }
  // Recovery-source capture uses the accepted token identity, not connect.device.
  const deviceTokenCaller = !channelOwner && authority?.authPolicy?.authMethod === "device-token";
  const callerDeviceId = deviceTokenCaller
    ? (authority.device ?? authority.recoverySnapshot?.device)?.deviceId
    : undefined;
  if (deviceTokenCaller && !callerDeviceId) {
    return undefined;
  }
  const authz: DeviceSessionAuthz = {
    callerDeviceId: callerDeviceId ?? null,
    callerScopes,
    isAdminCaller: callerScopes.includes("operator.admin"),
  };
  const reach =
    channelOwner || authz.isAdminCaller || !authority
      ? undefined
      : personalNodeReachForProfile(authority.profileId);
  const resolveContext = captureGatewayContextResolver(params.resolveGatewayContext);
  if (!resolveContext?.()) {
    return undefined;
  }
  const context = () => {
    params.assertCurrent();
    authority?.signal?.throwIfAborted();
    const current = resolveContext();
    if (!current) {
      throw new Error("Device pairing Gateway is no longer available.");
    }
    return current;
  };
  const decide = async <T>(
    operation: "approve" | "reject",
    requestId: string,
    run: (params: ManualDevicePairingDecision<T>) => Promise<void>,
  ): Promise<T> => {
    const gateway = context();
    let result: T | undefined;
    await run({
      requestId: requestId.trim(),
      authz,
      context: gateway,
      respond: (ok, payload, error) => {
        if (!ok) {
          unwrapGatewayMethodDispatchResponse(`device.pair.${operation}`, { ok, payload, error });
          return;
        }
        result = payload;
      },
      allowNonOperatorRoles: channelOwner,
      reach,
      assertCurrent: () => {
        context();
      },
    });
    if (result === undefined) {
      throw new Error(`Device pairing ${operation} returned no result.`);
    }
    return result;
  };
  return {
    async list() {
      const { listManualDevicePairing } = await import("./server-methods/devices.js");
      return await listManualDevicePairing(authz, context(), reach);
    },
    async approve(requestId) {
      const { approveManualDevicePairing } = await import("./server-methods/devices.js");
      return await decide("approve", requestId, approveManualDevicePairing);
    },
    async reject(requestId) {
      const { rejectManualDevicePairing } = await import("./server-methods/devices.js");
      return await decide("reject", requestId, rejectManualDevicePairing);
    },
  };
}
