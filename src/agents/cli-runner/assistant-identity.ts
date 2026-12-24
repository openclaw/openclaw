import type { CliNativeReply, CliOutput } from "../cli-output-contracts.js";

/** Recovery attempts and the final correction share the run's cumulative transcript row. */
export function cliAssistantItemId(runId: string): string {
  return `cli-assistant:${runId}`;
}

/** Runner and command fallback share the same accounting row on replay. */
export function cliUsageItemId(runId: string): string {
  return `cli-usage:${runId}`;
}

/** Completed native answers retain the same key for deduplication and transcript retries. */
export function cliInterimAssistantItemId(
  runId: string,
  nativeIdentity: { cliSessionId: string; externalId: string },
): string {
  return `${cliAssistantItemId(runId)}:interim:${nativeIdentity.cliSessionId}:${nativeIdentity.externalId}`;
}

/** Silent accounting has its own retry key and must never carry visible text or a phase. */
export function resolveCliTranscriptItem(
  runId: string,
  params: {
    interim?: true;
    nativeIdentity?: { cliSessionId: string; externalId: string };
    text: string;
    phase?: "commentary";
    stopReason: string;
  },
  usageOnly: boolean,
) {
  const idempotencyKey = usageOnly
    ? cliUsageItemId(runId)
    : params.interim && params.nativeIdentity
      ? cliInterimAssistantItemId(runId, params.nativeIdentity)
      : cliAssistantItemId(runId);
  const content = usageOnly
    ? []
    : [
        {
          type: "text" as const,
          text: params.text,
          ...(params.phase && params.stopReason === "stop"
            ? {
                textSignature: JSON.stringify({
                  v: 1,
                  id: idempotencyKey,
                  phase: params.phase,
                }),
              }
            : {}),
        },
      ];
  return { idempotencyKey, content };
}

/**
 * Claude saves each completed text record as its own native row. Each keeps a canonical row
 * by that identity, so history retains it after the native session rotates. The run row holds
 * the final message, or only text an interruption cut off before any native record held it.
 */
export function resolveCliAssistantRows(params: {
  output: CliOutput;
  finalMessageText?: string;
  cliSessionId?: string;
  nativeReplies: Iterable<CliNativeReply>;
  sourceReplyWasDelivered: boolean;
}): {
  text: string;
  nativeIdentity?: Pick<CliNativeReply, "cliSessionId" | "externalId">;
  nativeReplies: CliNativeReply[];
  sourceReplyCheckpointKey?: string;
} {
  const { output } = params;
  // A paused turn keeps its progress row. Dispatch owns source-reply mirrors.
  const mirrored = new Set(output.messagingToolSourceReplyPayloads?.map((p) => p.text?.trim()));
  const replies = output.yielded
    ? []
    : [...params.nativeReplies].filter((reply) => !mirrored.has(reply.text.trim()));
  const receipt = params.sourceReplyWasDelivered ? output.sourceReplyCheckpoint : undefined;
  const checkpointId = receipt?.resultId ?? output.resumeCheckpointId;
  const terminal =
    !output.yielded &&
    !output.terminalInterruption &&
    checkpointId &&
    params.cliSessionId &&
    (params.finalMessageText || receipt)
      ? {
          text: params.finalMessageText ?? "",
          cliSessionId: params.cliSessionId,
          externalId: checkpointId,
        }
      : !params.sourceReplyWasDelivered && !output.pendingNativeText
        ? replies.at(-1)
        : undefined;
  return {
    // Dispatch owns source-reply transcript mirrors and their idempotency keys.
    text: params.sourceReplyWasDelivered
      ? ""
      : (terminal?.text ?? (replies.length ? (output.pendingNativeText ?? "") : output.text)),
    ...(terminal
      ? { nativeIdentity: { cliSessionId: terminal.cliSessionId, externalId: terminal.externalId } }
      : {}),
    ...(terminal && receipt ? { sourceReplyCheckpointKey: receipt.mirrorKey } : {}),
    nativeReplies: replies,
  };
}
