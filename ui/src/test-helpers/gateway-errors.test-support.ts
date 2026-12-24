import { GatewayRequestError } from "../api/gateway-connect-errors.ts";

export function gatewayRequestError(
  code: string,
  message: string,
  options?: Omit<ConstructorParameters<typeof GatewayRequestError>[0], "code" | "message">,
) {
  return new GatewayRequestError({ code, message, ...options });
}

export function retryableGatewayError(message = "History is temporarily unavailable") {
  return new GatewayRequestError({
    code: "UNAVAILABLE",
    message,
    retryable: true,
    retryAfterMs: 100,
  });
}

export function suspendingGatewayError(message = "Gateway is suspending") {
  return new GatewayRequestError({
    code: "UNAVAILABLE",
    message,
    retryable: true,
    details: { reason: "gateway-suspending", phase: "draining" },
  });
}
