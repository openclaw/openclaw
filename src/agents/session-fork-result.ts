import { getReplyPayloadMetadata } from "../auto-reply/reply-payload.js";
import { CONTEXT_OVERFLOW_ERROR_MESSAGE } from "../shared/assistant-error-format.js";
import type { EmbeddedAgentRunResult } from "./embedded-agent-runner/types.js";

export class SessionForkContextLimitError extends Error {
  override name = "SessionForkContextLimitError";
  constructor(readonly recentContextWindow?: number) {
    super(CONTEXT_OVERFLOW_ERROR_MESSAGE);
  }
}

export function assertSessionForkRunSucceeded(
  result: Pick<EmbeddedAgentRunResult, "meta" | "payloads">,
  sideFork = false,
): void {
  const runtimeErrorPayload = result.payloads?.find(
    (payload) => payload.isError && !getReplyPayloadMetadata(payload)?.toolErrorWarning,
  );
  const message =
    result.meta.error?.message.trim() ||
    (result.meta.aborted ? "Session fork model run aborted." : undefined) ||
    runtimeErrorPayload?.text?.trim();
  if (message || runtimeErrorPayload) {
    if (sideFork && result.meta.error?.kind === "context_overflow") {
      throw new SessionForkContextLimitError();
    }
    throw new Error(message || "Session fork model run failed.");
  }
}
