import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { AgentSelectionRequiredError } from "../../agents/agent-scope.js";
import { OperatorRefusalError } from "../operator-refusal.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { formatForLog } from "../ws-log.js";
import { TalkRelayCapacityError } from "./relay-session-lifecycle.js";

export function talkRequestError(
  error: unknown,
  projection: "client" | "session" | "legacy-relay" = "client",
) {
  const classify = projection !== "legacy-relay";
  if (classify && error instanceof SessionMutationAuthorizationChangedError) {
    return error.error;
  }
  if (classify && error instanceof OperatorRefusalError) {
    return errorShape(ErrorCodes.FORBIDDEN, error.message);
  }
  const message = formatForLog(error);
  if (classify && error instanceof TalkRelayCapacityError) {
    return errorShape(ErrorCodes.UNAVAILABLE, message, {
      retryable: true,
      details: { code: "TALK_SESSION_CAPACITY" },
    });
  }
  const invalidRequest = classify && error instanceof AgentSelectionRequiredError;
  return errorShape(
    invalidRequest ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
    message,
    !invalidRequest && projection !== "client"
      ? { details: { talkIssue: { code: "realtime_unavailable", message, phase: "request" } } }
      : undefined,
  );
}
