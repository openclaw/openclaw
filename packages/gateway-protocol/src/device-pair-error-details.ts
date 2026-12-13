import { isProtocolRecord } from "./protocol-value-normalization.js";

export const DevicePairErrorDetailCodes = {
  GATEWAY_LOOPBACK_ONLY: "DEVICE_PAIR_GATEWAY_LOOPBACK_ONLY",
} as const;

export function isDevicePairGatewayLoopbackOnlyError(error: unknown): boolean {
  const details = isProtocolRecord(error) ? error.details : undefined;
  return (
    isProtocolRecord(details) && details.code === DevicePairErrorDetailCodes.GATEWAY_LOOPBACK_ONLY
  );
}
