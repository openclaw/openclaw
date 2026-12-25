import { markdownToIR } from "../../../packages/markdown-core/src/ir.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import type { CliNativeReply, CliOutput, CliPreToolText } from "../cli-output-contracts.js";
import { missingMessageBoundarySeparator } from "../cli-output-records.js";
import { cliNativeReplyKey } from "./assistant-identity.js";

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
  const late = replies.filter(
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

export type CliTranscriptRow =
  | CliNativeReply
  | CliPreToolText
  | { interimIndex: number; text: string };

function mergeInterimAnswers(
  replies: CliNativeReply[],
  parts: string[],
  idsByPart: NonNullable<CliOutput["answerNativeIds"]>,
) {
  const rows: (CliNativeReply | { interimIndex: number; text: string })[] = [];
  const positions = new Map(replies.map((reply, index) => [reply.externalId, index]));
  let next = 0;
  let extraIndex = parts.length;
  for (const [index, text] of parts.entries()) {
    if (!text) {
      continue;
    }
    let offset = 0;
    let interimIndex = index;
    const addGap = (gap: string) => {
      if (gap.trim()) {
        rows.push({ interimIndex, text: gap.trim() });
        interimIndex = extraIndex++;
      }
    };
    for (const id of idsByPart[index] ?? []) {
      const position = positions.get(id);
      if (position === undefined || position < next) {
        continue;
      }
      const reply = replies[position];
      const fragment = reply?.text.trim();
      if (!reply || !fragment || reply.phase === "commentary") {
        continue;
      }
      const start = text.indexOf(fragment, offset);
      if (start < 0) {
        continue;
      }
      rows.push(...replies.slice(next, position));
      addGap(text.slice(offset, start));
      rows.push(reply);
      next = position + 1;
      offset = start + fragment.length;
    }
    addGap(text.slice(offset));
  }
  rows.push(...replies.slice(next));
  return rows;
}

export function resolveCliAssistantRows(params: {
  output: CliOutput;
  finalMessageText?: string;
  nativeFallbackParts?: string[];
  deliveryText?: string;
  cliSessionId?: string;
  nativeReplies: Iterable<CliNativeReply>;
  preserveNativeWrites?: boolean;
  sourceReplyWasDelivered: boolean;
}): {
  text: string;
  nativeIdentity?: Pick<CliNativeReply, "cliSessionId" | "externalId">;
  nativeReplies: CliTranscriptRow[];
  sourceReplyCheckpointKey?: string;
} {
  const { output } = params;
  let replies = output.yielded ? [] : [...params.nativeReplies];
  if (replies.length && output.messagingToolSourceReplyPayloads?.length) {
    const mirrored = new Set(output.messagingToolSourceReplyPayloads.map((p) => p.text?.trim()));
    const independent = new Set(Object.values(output.answerNativeIds ?? {}).flat());
    replies = replies.filter(
      (reply) =>
        (output.pendingUserReply && independent.has(reply.externalId)) ||
        !mirrored.has(reply.text.trim()),
    );
  }
  if (
    params.nativeFallbackParts &&
    !params.sourceReplyWasDelivered &&
    !output.terminalInterruption &&
    !output.yielded
  ) {
    const rows = mergeInterimAnswers(
      replies,
      params.nativeFallbackParts,
      output.answerNativeIds ?? {},
    );
    const last = rows.at(-1);
    if (last && "interimIndex" in last) {
      return { text: last.text, nativeReplies: rows.slice(0, -1) };
    }
    if (last) {
      return {
        text: last.text,
        nativeIdentity: { cliSessionId: last.cliSessionId, externalId: last.externalId },
        nativeReplies: rows,
      };
    }
  }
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
  let persistedText = terminal?.text;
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
    if (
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
  const fallbackText = output.pendingUserReply
    ? (params.finalMessageText ?? output.text)
    : output.text;
  return {
    text: params.sourceReplyWasDelivered
      ? ""
      : (persistedText ?? (replies.length ? (output.pendingNativeText ?? "") : fallbackText)),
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
