import type { CliNativeReply, CliOutput, CliPreToolText } from "../cli-output-contracts.js";
import { missingMessageBoundarySeparator } from "../cli-output-records.js";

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

function includeStreamedNarration(
  replies: CliNativeReply[],
  terminal: Pick<CliNativeReply, "cliSessionId" | "externalId" | "text">,
  delivery: string,
  observations: CliPreToolText[],
): (CliNativeReply | CliPreToolText)[] {
  const atOffset = new Map(observations.map((part) => [part.offset, part]));
  const rows: (CliNativeReply | CliPreToolText)[] = [];
  let offset = 0;
  const consume = (text: string, final: boolean) => {
    const separator = missingMessageBoundarySeparator(
      delivery.slice(Math.max(0, offset - 2), offset),
      text,
    );
    const next = offset + separator.length + text.length;
    if (
      !delivery.startsWith(separator + text, offset) ||
      (final
        ? next !== delivery.length
        : next < delivery.length && delivery[next] !== "\n" && !text.endsWith("\n\n"))
    ) {
      return false;
    }
    offset = next;
    return true;
  };
  const earlier = replies.filter(
    (reply) =>
      reply.cliSessionId !== terminal.cliSessionId || reply.externalId !== terminal.externalId,
  );
  for (let index = 0; index <= earlier.length; index++) {
    const native = earlier[index];
    const text = native?.text ?? terminal.text;
    for (;;) {
      const observed = atOffset.get(offset) ?? atOffset.get(offset + 1) ?? atOffset.get(offset + 2);
      const differentOccurrence =
        observed?.messageId &&
        native?.messageId &&
        observed.messageId !== native.messageId &&
        observed.text === native.text;
      if (!differentOccurrence && consume(text, !native)) {
        break;
      }
      if (
        !observed?.text ||
        !consume(observed.text, false) ||
        offset !== observed.offset + observed.text.length
      ) {
        return replies;
      }
      rows.push(observed);
    }
    if (native) {
      rows.push(native);
    }
  }
  return rows;
}

/**
 * Claude saves each completed text record as its own native row. Each keeps a canonical row
 * by that identity, so history retains it after the native session rotates. The run row holds
 * the final message, or only text an interruption cut off before any native record held it.
 */
export function resolveCliAssistantRows(params: {
  output: CliOutput;
  finalMessageText?: string;
  deliveryText?: string;
  cliSessionId?: string;
  nativeReplies: Iterable<CliNativeReply>;
  sourceReplyWasDelivered: boolean;
}): {
  text: string;
  nativeIdentity?: Pick<CliNativeReply, "cliSessionId" | "externalId">;
  nativeReplies: (CliNativeReply | CliPreToolText)[];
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
    nativeReplies:
      terminal &&
      params.deliveryText &&
      output.preToolText?.length &&
      !params.sourceReplyWasDelivered &&
      !output.terminalInterruption &&
      !output.yielded
        ? includeStreamedNarration(replies, terminal, params.deliveryText, output.preToolText)
        : replies,
  };
}
