import { readPairingConnectErrorDetails } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { readConnectionAuthReason } from "../lib/connection-error.ts";

export const CLEARED_CONNECT_FAILURE = {
  lastError: null,
  lastErrorCode: null,
  lastErrorAuthReason: null,
  lastErrorPairing: null,
} as const;

export function readConnectFailureDetails(details: unknown, startupPending: boolean) {
  return startupPending
    ? { lastErrorAuthReason: null, lastErrorPairing: null }
    : {
        lastErrorAuthReason: readConnectionAuthReason(details),
        lastErrorPairing: readPairingConnectErrorDetails(details),
      };
}
