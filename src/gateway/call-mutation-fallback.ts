import { isGatewayCredentialsRequiredError } from "./call.js";
import { isGatewayTransportError } from "./transport-error.js";

export function resolveGatewayMutationFallback(params: {
  error: unknown;
  localTarget: boolean;
}): "unreachable" | "credentials-required" | "non-local" | undefined {
  const { error, localTarget } = params;
  const reason =
    isGatewayTransportError(error) && error.kind === "closed" && error.code === undefined
      ? "unreachable"
      : isGatewayCredentialsRequiredError(error)
        ? "credentials-required"
        : undefined;
  return reason && !localTarget ? "non-local" : reason;
}
