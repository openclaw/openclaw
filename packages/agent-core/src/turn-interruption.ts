import type { AssistantMessage, Model } from "@openclaw/llm-core";
import { isPendingSplitAnswer } from "@openclaw/llm-core/types";
import { coerceErrorMessage, extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { temporaryAuthorizationFailureKind } from "./errors.js";
import type { AgentEvent, AgentMessage } from "./types.js";

export function canResumeSplitAnswer(
  message: Pick<
    AssistantMessage,
    "stopReason" | "endTurn" | "openclawSplitAnswer" | "openclawToolTurnEnded" | "content"
  >,
  messages: readonly AgentMessage[],
): boolean {
  if (
    !isPendingSplitAnswer(message) ||
    message.openclawToolTurnEnded ||
    (message.endTurn !== false &&
      !(
        message.stopReason === "toolUse" &&
        message.endTurn === undefined &&
        message.content.some((block) => block.type === "toolCall")
      ))
  ) {
    return false;
  }
  const pending = new Set(
    message.content.flatMap((item) => (item.type === "toolCall" ? [item.id] : [])),
  );
  for (let i = messages.length - 2; i >= 0 && pending.size; i--) {
    const row = messages[i];
    if (row?.role !== "toolResult" || !pending.delete(row.toolCallId)) {
      return false;
    }
  }
  return pending.size === 0;
}

export function createFailureMessage(
  model: Model,
  error: unknown,
  aborted: boolean,
): AssistantMessage {
  const errorCode = aborted ? undefined : extractErrorCode(error);
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    stopReason: aborted ? "aborted" : "error",
    errorMessage: coerceErrorMessage(error),
    ...(temporaryAuthorizationFailureKind(errorCode) || errorCode === "persistent_chain_lost"
      ? { errorCode }
      : {}),
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

const INTERRUPTED_TURN_GUIDANCE = `<turn_aborted>
The previous turn was interrupted. Any running background processes may still be active. If any tools or commands were aborted, they may have partially executed.
</turn_aborted>`;

export function isTurnHandoffAbort(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) {
    return false;
  }
  const reason: unknown = signal.reason;
  return (
    typeof reason === "object" &&
    reason !== null &&
    (reason as { turnHandoff?: unknown }).turnHandoff === true
  );
}

export async function appendInterruptedTurnMessage(
  messages: AgentMessage[],
  emit: (event: AgentEvent) => Promise<void> | void,
): Promise<void> {
  const interruption: AgentMessage = {
    role: "custom",
    customType: "openclaw:turn-aborted",
    content: INTERRUPTED_TURN_GUIDANCE,
    display: false,
    timestamp: Date.now(),
  };
  messages.push(interruption);
  await emit({ type: "message_start", message: interruption });
  await emit({ type: "message_end", message: interruption });
}
