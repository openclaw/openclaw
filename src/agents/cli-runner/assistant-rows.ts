import { markdownToIR } from "../../../packages/markdown-core/src/ir.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import type { CliNativeReply, CliOutput, CliPreToolText } from "../cli-output-contracts.js";
import { missingMessageBoundarySeparator } from "../cli-output-records.js";
import { cliNativeReplyKey } from "./assistant-identity.js";

function includeStreamedNarration(
  replies: CliNativeReply[],
  terminal: Pick<CliNativeReply, "text"> &
    Partial<Pick<CliNativeReply, "cliSessionId" | "externalId">>,
  delivery: string,
  observations: CliPreToolText[],
  flushed: readonly CliNativeReply[] = [],
): (CliNativeReply | CliPreToolText)[] {
  if (!terminal.text || delivery === terminal.text) {
    return replies;
  }
  const terminalKey =
    terminal.cliSessionId && terminal.externalId
      ? cliNativeReplyKey({
          cliSessionId: terminal.cliSessionId,
          externalId: terminal.externalId,
        })
      : undefined;
  const late = [...flushed, ...replies].filter(
    (reply) => reply.sourceText !== undefined && cliNativeReplyKey(reply) !== terminalKey,
  );
  const textByMessage = new Map<string, string>();
  for (const { messageId, sourceText } of late) {
    if (messageId && sourceText !== undefined) {
      textByMessage.set(messageId, (textByMessage.get(messageId) ?? "") + sourceText);
    }
  }
  const unkeyed = late.filter((reply) => !reply.messageId);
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
      recorded.length > 0 &&
      !(messageId && textByMessage.get(messageId)?.includes(recorded)) &&
      !(messageId ? unkeyed : late).some((reply) => reply.sourceText?.trimEnd() === recorded)
    );
  });
  return missing.length
    ? [...replies, ...missing].toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0))
    : replies;
}

function isStandaloneVisibleText(text: string): boolean {
  const prepared = prepareAgentRunTerminalReply({ rawText: text });
  if (
    prepared.terminalReply.disposition !== "visible" ||
    prepared.text !== text ||
    prepared.terminalReply.text !== text
  ) {
    return false;
  }
  const ir = markdownToIR(text, { tableMode: "block" });
  return ir.text === text && !ir.styles.length && !ir.links.length && !ir.listItems?.length;
}

export function resolveCliAssistantRows(params: {
  output: CliOutput;
  finalMessageText?: string;
  deliveryText?: string;
  cliSessionId?: string;
  nativeReplies: Iterable<CliNativeReply>;
  flushedReplies?: ReadonlyMap<string, CliNativeReply>;
  preserveNativeWrites?: boolean;
  sourceReplyWasDelivered: boolean;
}): {
  text: string;
  nativeIdentity?: Pick<CliNativeReply, "cliSessionId" | "externalId">;
  nativeReplies: (CliNativeReply | CliPreToolText)[];
  sourceReplyCheckpointKey?: string;
} {
  const { output } = params;
  let replies = output.yielded ? [] : [...params.nativeReplies];
  if (replies.length && output.messagingToolSourceReplyPayloads?.length) {
    const mirrored = new Set(output.messagingToolSourceReplyPayloads.map((p) => p.text?.trim()));
    replies = replies.filter((reply) => !mirrored.has(reply.text.trim()));
  }
  const receipt = params.sourceReplyWasDelivered ? output.sourceReplyCheckpoint : undefined;
  const checkpointId = receipt?.resultId ?? output.resumeCheckpointId;
  const flushedCheckpoint = checkpointId ? params.flushedReplies?.get(checkpointId) : undefined;
  const terminal =
    !output.yielded &&
    !output.terminalInterruption &&
    checkpointId &&
    !flushedCheckpoint &&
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
  let persistedText = terminal?.text;
  if (
    !terminal &&
    flushedCheckpoint &&
    !output.yielded &&
    !output.terminalInterruption &&
    !params.sourceReplyWasDelivered &&
    params.finalMessageText &&
    !output.coveredNativeReplies
  ) {
    const finalTrimmed = params.finalMessageText.trimEnd();
    if (
      output.resultAfterCheckpointBoundary ||
      (finalTrimmed !== flushedCheckpoint.text.trimEnd() &&
        finalTrimmed !== flushedCheckpoint.sourceText?.trimEnd())
    ) {
      persistedText = params.finalMessageText;
    }
  }
  if (
    terminal &&
    !params.preserveNativeWrites &&
    !params.sourceReplyWasDelivered &&
    !output.terminalInterruption &&
    params.finalMessageText &&
    params.finalMessageText === (output.rawFinalText ?? output.text).trimEnd() &&
    output.coveredNativeReplies
  ) {
    const covered = new Map(
      output.coveredNativeReplies.map(([externalId, text]) => [
        cliNativeReplyKey({ cliSessionId: terminal.cliSessionId, externalId }),
        text,
      ]),
    );
    const matches = (reply: CliNativeReply) => covered.has(cliNativeReplyKey(reply));
    const parts = replies.filter(matches);
    const flushedCovered = output.coveredNativeReplies.filter(([externalId]) =>
      params.flushedReplies?.has(externalId),
    );
    if (flushedCovered.length > 0 && persistedText) {
      const remainingCovered = output.coveredNativeReplies.filter(
        ([externalId]) => !params.flushedReplies?.has(externalId),
      );
      if (remainingCovered.length === 0) {
        persistedText = "";
      } else {
        const stripLineBreaks = (value: string) => value.replace(/^(?:[ \t]*\r?\n)+/, "");
        const stripFragmentSeparator = (value: string) =>
          /^[ \t]*\r?\n/.test(value) ? stripLineBreaks(value) : value.trimStart();
        let remainder = persistedText;
        let matchedAll = true;
        for (const [, text] of flushedCovered) {
          const trimmed = text.trimEnd();
          if (trimmed && remainder.startsWith(trimmed)) {
            remainder = stripFragmentSeparator(remainder.slice(trimmed.length));
          } else {
            matchedAll = false;
            break;
          }
        }
        persistedText = matchedAll
          ? remainder
          : remainingCovered
              .map(([, text]) => stripLineBreaks(text).trimEnd())
              .filter(Boolean)
              .join("\n\n");
      }
      replies = replies.filter((reply) => !matches(reply));
    } else if (
      (output.rawText !== undefined && output.rawText !== output.text) ||
      parts.some((part) => part.text !== covered.get(cliNativeReplyKey(part))?.trimEnd())
    ) {
      const [label, value] = parts;
      const plainLabel = /^\p{L}+:$/u;
      if (
        parts.length === 2 &&
        label &&
        value?.externalId === terminal.externalId &&
        plainLabel.test(covered.get(cliNativeReplyKey(label)) ?? "") &&
        plainLabel.test(label.text) &&
        value.text === covered.get(cliNativeReplyKey(value))?.trimEnd() &&
        label.text + value.text === terminal.text &&
        isStandaloneVisibleText(terminal.text) &&
        isStandaloneVisibleText(value.text)
      ) {
        persistedText = value.text;
      }
    } else {
      replies = replies.filter((reply) => !matches(reply));
    }
  }
  const anyNative = replies.length || (!output.yielded && params.flushedReplies?.size);
  const recoveryTerminal = terminal ?? (persistedText ? { text: persistedText } : undefined);
  return {
    text: params.sourceReplyWasDelivered
      ? ""
      : (persistedText ?? (anyNative ? (output.pendingNativeText ?? "") : output.text)),
    ...(terminal
      ? { nativeIdentity: { cliSessionId: terminal.cliSessionId, externalId: terminal.externalId } }
      : {}),
    ...(terminal && receipt ? { sourceReplyCheckpointKey: receipt.mirrorKey } : {}),
    nativeReplies:
      recoveryTerminal &&
      params.deliveryText &&
      output.preToolText?.length &&
      !params.sourceReplyWasDelivered &&
      !output.terminalInterruption &&
      !output.yielded
        ? includeStreamedNarration(
            replies,
            recoveryTerminal,
            params.deliveryText,
            output.preToolText,
            [...(params.flushedReplies?.values() ?? [])],
          )
        : replies,
  };
}
