import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/schema/error-codes.js";

export function isStaleGatewayAgentRuntimeIdentityRejection(error: unknown): boolean {
  const message = formatErrorMessage(error);
  return (
    message.includes(
      "gateway rejected required agent runtime identity auth field; refusing to retry without it",
    ) ||
    (message.includes("invalid connect params") &&
      message.includes("/auth") &&
      message.includes("unexpected property 'agentRuntimeIdentityToken'"))
  );
}

export function isStaleGatewayNodeInvokeTurnSourceRejection(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== "GatewayClientRequestError") {
    return false;
  }
  const requestError = asNullableRecord(error);
  if (requestError?.gatewayCode !== ErrorCodes.INVALID_REQUEST) {
    return false;
  }
  const details = asNullableRecord(requestError.details);
  if (details?.nodeCommandDispatched !== false) {
    return false;
  }
  const message = formatErrorMessage(error);
  if (!message.includes("invalid node.invoke params:")) {
    return false;
  }
  return ["turnSourceChannel", "turnSourceTo", "turnSourceAccountId", "turnSourceThreadId"].some(
    (field) => message.includes(`unexpected property '${field}'`),
  );
}

export function readGatewayNodeInvokePolicyDenial(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== "GatewayClientRequestError") {
    return undefined;
  }
  const details = asNullableRecord(asNullableRecord(error)?.details);
  return details?.policyDenied === true && details.nodeCommandDispatched === false
    ? error.message
    : undefined;
}

export function staleGatewayAgentRuntimeIdentityError(cause: unknown): Error {
  return new Error(
    [
      "The running Gateway is from an older OpenClaw build and rejected current agent runtime connection metadata.",
      "Restart the Gateway with `openclaw gateway restart`, then retry.",
    ].join(" "),
    { cause },
  );
}
