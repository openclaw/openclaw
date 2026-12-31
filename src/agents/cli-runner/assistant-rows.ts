import { markdownToIR } from "../../../packages/markdown-core/src/ir.js";
import type { PluginTextReplacement } from "../../plugins/cli-backend.types.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import type {
  CliNativeReply,
  CliOutput,
  CliPreToolText,
  CliReplySegment,
} from "../cli-output-contracts.js";
import { missingMessageBoundarySeparator } from "../cli-output-records.js";
import { cliReplyReceiptEnds } from "../cli-output-stream-output.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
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

export type CliRestartText = {
  position: string;
  nativeIdentity?: { cliSessionId: string; externalId: string; cliCoveredExternalIds?: string[] };
  text: string;
  phase?: "commentary";
  timestamp: number;
  tainted?: boolean;
};

export function resolveCliRestartRows(
  output: CliOutput,
  replies: ReadonlyMap<string, CliNativeReply>,
  replacements?: PluginTextReplacement[],
) {
  const receipts = new Map<string, number>();
  let maxLength = replacements?.length ? Infinity : 0;
  for (const payload of output.messagingToolSourceReplyPayloads ?? []) {
    const text = payload.text?.trim();
    if (text) {
      receipts.set(text, (receipts.get(text) ?? 0) + 1);
      maxLength = Math.max(maxLength, text.length);
    }
  }
  const consume = (text: string) => {
    const value = text.trim();
    const count = receipts.get(value);
    if (!count) {
      return false;
    }
    if (count === 1) {
      receipts.delete(value);
    } else {
      receipts.set(value, count - 1);
    }
    return true;
  };
  if (!output.restartSegments) {
    if (consume(output.text)) {
      return { text: "" };
    }
    const tail = replies.size ? (output.pendingNativeText ?? "") : output.text;
    return resolveCliAssistantRows({
      output: { ...output, text: tail, messagingToolSourceReplyPayloads: undefined },
      nativeReplies: [...replies.values()].filter((reply) => !consume(reply.text)),
      sourceReplyWasDelivered: consume(tail),
    });
  }
  const rows: (CliNativeReply | CliRestartText)[] = [];
  const written = new Set<string>();
  const heldAnswers = new Map<number, string>();
  if (receipts.size) {
    for (const { heldIndex, text } of output.restartSegments) {
      if (heldIndex !== undefined) {
        heldAnswers.set(heldIndex, text);
      }
    }
  }
  const receiptEnd = (segment: CliReplySegment, i: number, start: number) => {
    for (let j = i; j < segment.ranges.length; j++) {
      const range = segment.ranges[j]!;
      if (range.kind === "commentary") {
        break;
      }
      for (const end of cliReplyReceiptEnds(range)) {
        if (end <= start) {
          continue;
        }
        const raw = segment.text.slice(start, end);
        if (raw.trim().length > maxLength) {
          return start;
        }
        if (consume(applyPluginTextReplacements(raw.trimEnd(), replacements))) {
          return end;
        }
      }
    }
    return start;
  };
  let deliveredHeld: number | undefined;
  for (const [index, segment] of output.restartSegments.entries()) {
    const answer = heldAnswers.get(index);
    if (answer !== undefined && consume(applyPluginTextReplacements(answer, replacements))) {
      deliveredHeld = index;
    }
    if (segment.heldIndex !== undefined && segment.heldIndex === deliveredHeld) {
      continue;
    }
    let through = 0;
    for (const [i, range] of segment.ranges.entries()) {
      let start = Math.max(range.start, through);
      while (receipts.size && start < range.end) {
        through = receiptEnd(segment, i, start);
        if (through === start) {
          break;
        }
        start = through;
      }
      if (start >= range.end) {
        continue;
      }
      const text = applyPluginTextReplacements(range.text.slice(start - range.start), replacements);
      if (range.kind === "native" || (range.kind === "commentary" && range.externalId)) {
        const reply = range.externalId && replies.get(range.externalId);
        if (reply && !written.has(reply.externalId)) {
          const row = start > range.start ? { ...reply, text } : reply;
          rows.push(range.kind === "commentary" ? { ...row, phase: "commentary" } : row);
          written.add(reply.externalId);
        }
        continue;
      }
      if (text.trim()) {
        const ids = range.coveredExternalIds;
        const last = ids?.at(-1);
        const native = last && replies.get(last);
        rows.push({
          text,
          position: `${index}:${start}`,
          ...(native &&
            ids && {
              nativeIdentity: {
                cliSessionId: native.cliSessionId,
                externalId: native.externalId,
                ...(ids.length > 1 && { cliCoveredExternalIds: ids.slice(0, -1) }),
              },
            }),
          phase: range.kind === "commentary" ? "commentary" : undefined,
          timestamp: range.timestamp,
          tainted: range.tainted,
        });
      }
    }
  }
  return {
    text: "",
    nativeReplies: rows.filter((row) => row.phase !== "commentary" || !consume(row.text)),
  };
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
  return {
    text: params.sourceReplyWasDelivered
      ? ""
      : (persistedText ?? (replies.length ? (output.pendingNativeText ?? "") : output.text)),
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
