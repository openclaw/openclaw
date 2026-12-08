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

function cliNativeReplyKey(reply: Pick<CliNativeReply, "cliSessionId" | "externalId">): string {
  return `${reply.cliSessionId}:${reply.externalId}`;
}

/** Completed native answers retain the same key for deduplication and transcript retries. */
export function cliInterimAssistantItemId(
  runId: string,
  nativeIdentity: { cliSessionId: string; externalId: string },
): string {
  return `${cliAssistantItemId(runId)}:interim:${cliNativeReplyKey(nativeIdentity)}`;
}

function includeStreamedNarration(
  replies: CliNativeReply[],
  terminal: Pick<CliNativeReply, "cliSessionId" | "externalId" | "text">,
  delivery: string,
  observations: CliPreToolText[],
): (CliNativeReply | CliPreToolText)[] {
  if (!terminal.text || delivery === terminal.text) {
    return replies;
  }
  const terminalKey = cliNativeReplyKey(terminal);
  const textByMessage = new Map<string, string>();
  const unkeyed = new Set<string>();
  const nativeTexts = new Set<string>();
  for (const reply of replies) {
    if (cliNativeReplyKey(reply) === terminalKey) {
      continue;
    }
    const { sourceText, messageId } = reply;
    const text = sourceText.trimEnd();
    nativeTexts.add(text);
    if (messageId) {
      textByMessage.set(messageId, (textByMessage.get(messageId) ?? "") + sourceText);
    } else {
      unkeyed.add(text);
    }
  }
  const missing = observations.filter(({ messageId, offset, sourceText, text }) => {
    const end = offset + text.length;
    if (
      !text ||
      end >= delivery.length ||
      !delivery.startsWith(text, offset) ||
      missingMessageBoundarySeparator(delivery.slice(Math.max(0, offset - 2), offset), text) ||
      missingMessageBoundarySeparator(text, delivery.slice(end, end + 2))
    ) {
      return false;
    }
    const recorded = (sourceText ?? text).trimEnd();
    return (
      recorded &&
      (messageId
        ? !textByMessage.get(messageId)?.includes(recorded) && !unkeyed.has(recorded)
        : !nativeTexts.has(recorded))
    );
  });
  return missing.length ? [...replies, ...missing].toSorted((a, b) => a.line - b.line) : replies;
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
  const rows =
    terminal &&
    params.deliveryText &&
    output.preToolText?.length &&
    !params.sourceReplyWasDelivered &&
    !output.terminalInterruption &&
    !output.yielded
      ? includeStreamedNarration(replies, terminal, params.deliveryText, output.preToolText)
      : replies;
  const tools = output.nativeToolTimes;
  let toolIndex = 0;
  return {
    // Dispatch owns source-reply transcript mirrors and their idempotency keys.
    text: params.sourceReplyWasDelivered
      ? ""
      : (terminal?.text ?? (replies.length ? (output.pendingNativeText ?? "") : output.text)),
    ...(terminal
      ? { nativeIdentity: { cliSessionId: terminal.cliSessionId, externalId: terminal.externalId } }
      : {}),
    ...(terminal && receipt ? { sourceReplyCheckpointKey: receipt.mirrorKey } : {}),
    nativeReplies: tools?.length
      ? rows.map((row) => {
          if (!("offset" in row) && !row.timestampFromReceipt) {
            return row;
          }
          while (toolIndex < tools.length && tools[toolIndex]!.line <= row.line) {
            toolIndex++;
          }
          const next = tools[toolIndex];
          return next && row.timestamp > next.timestamp
            ? { ...row, timestamp: next.timestamp }
            : row;
        })
      : rows,
  };
}
