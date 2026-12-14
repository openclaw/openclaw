import type { Static } from "typebox";
import type { DevicePairRequestedEventSchema } from "../../packages/gateway-protocol/src/schema/devices.js";
import type { DeviceAuthTokenSummary } from "../infra/device-pairing-tokens.js";
import type { PairedDeviceApprovalKind } from "../infra/device-pairing.types.js";

type DevicePairRequestedEvent = Static<typeof DevicePairRequestedEventSchema>;

export type DeviceTokenSummary = Pick<DeviceAuthTokenSummary, "role"> &
  Partial<Omit<DeviceAuthTokenSummary, "role">>;

export type PendingDevice = Pick<DevicePairRequestedEvent, "requestId" | "deviceId"> &
  Partial<Omit<DevicePairRequestedEvent, "requestId" | "deviceId">>;

export type PairedDevice = Omit<PendingDevice, "requestId" | "silent" | "isRepair" | "ts"> & {
  operatorLabel?: string;
  tokens?: DeviceTokenSummary[];
  approvedVia?: PairedDeviceApprovalKind;
  connected?: boolean;
  managedBy?: "openclaw-id";
  createdAtMs?: number;
  approvedAtMs?: number;
  lastSeenAtMs?: number;
  nodeSurface?: { displayName?: string };
  pendingNodeSurface?: { requestId: string; displayName?: string; remoteIp?: string };
};

export type DevicePairingList = {
  pending: PendingDevice[];
  paired: PairedDevice[];
};
