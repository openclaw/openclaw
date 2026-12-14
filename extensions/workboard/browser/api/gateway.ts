import {
  ErrorCodes,
  readMissingScopeError,
} from "@openclaw/gateway-protocol/gateway-error-details";
import type { ControlUiConnection, ControlUiHost } from "openclaw/plugin-sdk/control-ui";

export type GatewayBrowserClient = Pick<ControlUiHost, "request">;

export function isGatewayRequestError(error: unknown): error is Error & {
  code: string;
  gatewayCode: string;
  details?: unknown;
} {
  // Host and plugin have independent module graphs; constructor identity is not a wire contract.
  return error instanceof Error && "gatewayCode" in error && "code" in error;
}

export type WorkboardReadAccess = "read" | "write" | "admin" | null;

export function workboardReadAccess(connection: ControlUiConnection): WorkboardReadAccess {
  if (!connection.connected || !connection.canRead) {
    return null;
  }
  return connection.canAdmin ? "admin" : connection.canWrite ? "write" : "read";
}

export function isWorkboardReadRefused(error: unknown, method: string): boolean {
  return (
    isGatewayRequestError(error) &&
    (error.gatewayCode === ErrorCodes.FORBIDDEN ||
      Boolean(readMissingScopeError(error)) ||
      (error.gatewayCode === ErrorCodes.INVALID_REQUEST &&
        error.message === `unknown method: ${method}`))
  );
}
