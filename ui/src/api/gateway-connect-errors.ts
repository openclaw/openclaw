import {
  ConnectErrorDetailCodes,
  formatConnectErrorMessage,
  GatewayProtocolRequestError,
  MIN_CLIENT_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  readConnectErrorDetailCode,
  readGatewayOperatorAccessClose,
  shouldPauseGatewayReconnect,
  type ErrorShape,
  type EventFrame,
  type GatewayProtocolCloseContext,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { NativeGatewayAuthUnavailableError } from "../app/native-gateway-auth.ts";
import { formatConnectionErrorSummary } from "../lib/connection-error.ts";
import { isLoopbackHostname } from "../lib/gateway-locality.ts";
import {
  BROWSER_WEBSOCKET_SECURITY_ERROR_CODE,
  formatBrowserWebSocketConstructorError,
} from "./gateway-browser-socket.ts";

export type GatewayBrowserCloseInfo = {
  code: number;
  reason: string;
  error?: ErrorShape;
  willRetry: boolean;
  busy?: boolean;
};

export class GatewayRequestError extends GatewayProtocolRequestError {
  constructor(error: ErrorShape) {
    const details = enrichProtocolMismatchDetails(error.message, error.details);
    super({
      ...error,
      details,
      message: formatConnectErrorMessage({ message: error.message, details }),
    });
    this.name = "GatewayRequestError";
  }
}

export function createBrowserGatewayRequestError(error: Partial<ErrorShape>): GatewayRequestError {
  return new GatewayRequestError({
    code: error.code ?? "UNAVAILABLE",
    message: error.message ?? "request failed",
    details: error.details,
    retryable: error.retryable,
    retryAfterMs: error.retryAfterMs,
  });
}

export function resolveBrowserNativeAuthError(error: unknown): GatewayRequestError {
  return error instanceof GatewayRequestError
    ? error
    : new GatewayRequestError({
        code: "UNAVAILABLE",
        message: formatConnectionErrorSummary(error),
        retryable: error instanceof NativeGatewayAuthUnavailableError,
      });
}

export type PendingBrowserPairing = { requestId: string; deviceId: string };

export function resolveBrowserPairingEvent(
  event: EventFrame,
  pending: PendingBrowserPairing | null,
) {
  if (event.event !== "device.pair.resolved" || !pending) {
    return undefined;
  }
  const payload = event.payload;
  if (
    !isRecord(payload) ||
    payload.requestId !== pending.requestId ||
    payload.deviceId !== pending.deviceId
  ) {
    return undefined;
  }
  const decision = payload.decision;
  if (decision !== "approved" && decision !== "rejected" && decision !== "expired") {
    return undefined;
  }
  const failure =
    decision === "rejected" || decision === "expired"
      ? new GatewayRequestError({
          code: "NOT_PAIRED",
          message:
            decision === "rejected"
              ? "This browser’s access request was declined."
              : "This browser’s access request expired.",
          details: {
            code:
              decision === "rejected"
                ? ConnectErrorDetailCodes.PAIRING_REJECTED
                : ConnectErrorDetailCodes.PAIRING_EXPIRED,
            ...pending,
            pauseReconnect: true,
          },
        })
      : undefined;
  return { decision, failure };
}

export function toGatewayErrorInfo(error: GatewayRequestError): ErrorShape {
  const { gatewayCode: code, message, details, retryable, retryAfterMs } = error;
  return { code, message, details, retryable, retryAfterMs };
}

export function isTrustedRetryEndpoint(url: string): boolean {
  try {
    const gatewayUrl = new URL(url, window.location.href);
    return (
      isLoopbackHostname(gatewayUrl.hostname) ||
      gatewayUrl.host === new URL(window.location.href).host
    );
  } catch {
    return false;
  }
}

export function resolveBrowserGatewayClose(
  context: GatewayProtocolCloseContext,
  nativeAuthError: GatewayRequestError | null,
  pairingFailure: GatewayRequestError | null,
  pendingDeviceTokenRetry: boolean,
) {
  if (nativeAuthError) {
    return {
      retry: nativeAuthError.retryable,
      notify: true,
      pendingError: nativeAuthError,
    };
  }
  const accessDenial = readGatewayOperatorAccessClose(context.code, context.reason);
  const error =
    pairingFailure ??
    (accessDenial ? new GatewayRequestError(accessDenial) : context.connectFailure?.error);
  const startupDelay = context.connectFailure?.reconnectDelayMs;
  if (startupDelay !== undefined) {
    return { retry: true, notify: true, reconnectDelayMs: startupDelay, pendingError: error };
  }
  const connectError = error instanceof GatewayRequestError ? error : undefined;
  const connectErrorCode = resolveGatewayErrorDetailCode(connectError);
  // This decision drives both scheduling and the store's reconnect rendering.
  const retry =
    connectErrorCode === ConnectErrorDetailCodes.AUTH_TOKEN_MISMATCH
      ? pendingDeviceTokenRetry
      : !shouldPauseGatewayReconnect({
          details: connectError?.details,
          protocolMismatchIsTerminal: true,
        });
  return {
    retry,
    notify: true,
    // A failed liveness probe already proved this socket dead, so replace it at once.
    // The override spends no backoff attempt: a failing replacement backs off as usual.
    reconnectDelayMs: context.reason === "inbound silence probe timeout" ? 0 : undefined,
    pendingError: error,
  };
}

export function notifyBrowserWebSocketError(
  error: Error,
  opts: { url: string; onClose?: (info: GatewayBrowserCloseInfo) => void },
): void {
  const formatted = formatBrowserWebSocketConstructorError(error, opts.url);
  try {
    opts.onClose?.({
      code: 1006,
      reason:
        formatted.code === BROWSER_WEBSOCKET_SECURITY_ERROR_CODE
          ? "security error"
          : "websocket error",
      error: formatted,
      willRetry: false,
    });
  } catch (callbackError) {
    console.error("[gateway] close handler error:", callbackError);
  }
}

function enrichProtocolMismatchDetails(message: string | undefined, details: unknown): unknown {
  if (readConnectErrorDetailCode(details)) {
    return details;
  }
  const range = asOptionalRecord(details);
  const min = range?.minProtocol ?? range?.expectedProtocol;
  const max = range?.maxProtocol ?? range?.expectedProtocol;
  const excludesClient =
    typeof min === "number" &&
    Number.isInteger(min) &&
    min > 0 &&
    typeof max === "number" &&
    Number.isInteger(max) &&
    max >= min &&
    (min > PROTOCOL_VERSION || max < MIN_CLIENT_PROTOCOL_VERSION);
  if (!message?.toLowerCase().includes("protocol mismatch") && !excludesClient) {
    return details;
  }
  return {
    ...range,
    code: ConnectErrorDetailCodes.PROTOCOL_MISMATCH,
    clientMinProtocol: MIN_CLIENT_PROTOCOL_VERSION,
    clientMaxProtocol: PROTOCOL_VERSION,
  };
}

export function resolveGatewayErrorDetailCode(
  error: { details?: unknown } | null | undefined,
): string | null {
  return readConnectErrorDetailCode(error?.details);
}
