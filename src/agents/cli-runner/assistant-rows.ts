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
  sourceReplyCheckpointKey?: string;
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
  const receipts = new Map<string, NonNullable<CliOutput["messagingToolSourceReplyPayloads"]>>();
  let maxLength = replacements?.length ? Infinity : 0;
  for (const payload of output.messagingToolSourceReplyPayloads ?? []) {
    const text = payload.text?.trim();
    if (text) {
      const matches = receipts.get(text) ?? [];
      matches.push(payload);
      receipts.set(text, matches);
      maxLength = Math.max(maxLength, text.length);
    }
  }
  const checkpoint = output.sourceReplyCheckpoint;
  const confirmed =
    checkpoint &&
    output.messagingToolSourceReplyPayloads?.find(
      (receipt) => receipt.idempotencyKey === checkpoint.mirrorKey,
    );
  const deliveredText = confirmed?.text?.trim();
  const boundary =
    checkpoint &&
    output.restartSegments?.findIndex((segment) =>
      segment.ranges.some((range) => range.deliveryResultId === checkpoint.resultId),
    );
  let delivered: { segment: CliReplySegment; start: number; end: number } | undefined;
  const consume = (text: string) => {
    const value = text.trim();
    const matches = receipts.get(value);
    if (!matches) {
      return undefined;
    }
    const at = matches.findIndex((receipt) => !delivered || receipt !== confirmed);
    const receipt = at >= 0 ? matches.splice(at, 1)[0] : undefined;
    if (matches.length === 0) {
      receipts.delete(value);
    }
    return receipt;
  };
  if (!output.restartSegments) {
    if (consume(output.text)) {
      return { text: "" };
    }
    const tail = replies.size ? (output.pendingNativeText ?? "") : output.text;
    return resolveCliAssistantRows({
      output: { ...output, text: tail, messagingToolSourceReplyPayloads: undefined },
      nativeReplies: [...replies.values()].filter((reply) => !consume(reply.text)),
      sourceReplyWasDelivered: Boolean(consume(tail)),
    });
  }
  const rows: (CliNativeReply | CliRestartText)[] = [];
  const written = new Set<string>();
  const heldAnswers = new Map<number, CliReplySegment>();
  if (receipts.size) {
    for (const { heldIndex, text, ranges } of output.restartSegments) {
      if (heldIndex !== undefined) {
        const answer = heldAnswers.get(heldIndex) ?? { text, ranges: [] };
        answer.ranges.push(...ranges);
        heldAnswers.set(heldIndex, answer);
      }
    }
  }
  const receiptText = (segment: CliReplySegment, start = 0, end = segment.text.length) =>
    applyPluginTextReplacements(segment.text.slice(start, end).trimEnd(), replacements).trim();
  const boundIds = new Set<string>();
  const bindReceipt = (
    receipt: NonNullable<typeof confirmed>,
    segment: CliReplySegment,
    start: number,
    end: number,
  ) => {
    if (receipt.transcriptOwner && receipt.idempotencyKey) {
      const ids = segment.ranges.flatMap((range) => {
        if (range.start < start || range.end > end) {
          return [];
        }
        const covered = range.coveredExternalIds ?? (range.externalId ? [range.externalId] : []);
        return covered.filter((id) => !boundIds.has(id));
      });
      const lastId =
        ids.at(-1) ??
        (receipt === confirmed
          ? segment.ranges.findLast((range) => range.start < end && range.end > start)?.externalId
          : undefined);
      const last = lastId && replies.get(lastId);
      if (last) {
        const cliCoveredExternalIds = ids.filter(
          (id) => replies.get(id)?.cliSessionId === last.cliSessionId,
        );
        for (const id of cliCoveredExternalIds) {
          boundIds.add(id);
        }
        rows.push({
          position: String(start),
          text: "",
          timestamp: last.timestamp,
          sourceReplyCheckpointKey: receipt.idempotencyKey,
          nativeIdentity: {
            cliSessionId: last.cliSessionId,
            cliCoveredExternalIds,
            externalId:
              checkpoint?.mirrorKey === receipt.idempotencyKey
                ? checkpoint.resultId
                : last.externalId,
          },
        });
      }
    }
  };
  const matchReceipt = (segment: CliReplySegment, start = 0, end = segment.text.length) => {
    if (delivered?.segment === segment && start === delivered.start && end === delivered.end) {
      return true;
    }
    if (!receipts.size) {
      return false;
    }
    const receipt = consume(receiptText(segment, start, end));
    if (!receipt) {
      return false;
    }
    bindReceipt(receipt, segment, start, end);
    return true;
  };
  const receiptEnd = (
    segment: CliReplySegment,
    i: number,
    start: number,
    matches = matchReceipt,
  ) => {
    for (let j = i; j < segment.ranges.length; j++) {
      const range = segment.ranges[j]!;
      if (range.kind === "commentary") {
        break;
      }
      for (const end of cliReplyReceiptEnds(range)) {
        if (end <= start) {
          continue;
        }
        if (segment.text.slice(start, end).trim().length > maxLength) {
          return start;
        }
        if (matches(segment, start, end)) {
          return end;
        }
      }
    }
    return start;
  };
  if (deliveredText && boundary !== undefined && boundary >= 0) {
    const resultRange = output.restartSegments[boundary]!.ranges.find(
      (range) => range.deliveryResultId === checkpoint?.resultId,
    );
    const matches = (segment: CliReplySegment, start = 0, end = segment.text.length) =>
      (segment !== output.restartSegments?.[boundary] || !resultRange || end <= resultRange.end) &&
      receiptText(segment, start, end) === deliveredText;
    for (let index = boundary; index >= 0 && !delivered; index--) {
      const segment = output.restartSegments[index]!;
      if (matches(segment)) {
        const owner =
          segment.heldIndex === undefined ? segment : heldAnswers.get(segment.heldIndex)!;
        delivered = { segment: owner, start: 0, end: owner.text.length };
        break;
      }
      for (let i = segment.ranges.length - 1; i >= 0; i--) {
        const start = segment.ranges[i]!.start;
        const end = receiptEnd(segment, i, start, matches);
        if (end > start) {
          delivered = { segment, start, end };
          break;
        }
      }
    }
  }
  let deliveredHeld: number | undefined;
  for (const [index, segment] of output.restartSegments.entries()) {
    const answer = heldAnswers.get(index);
    const atDelivery =
      delivered && (delivered.segment === segment || delivered.segment === answer)
        ? delivered
        : undefined;
    if (atDelivery && confirmed) {
      bindReceipt(confirmed, atDelivery.segment, atDelivery.start, atDelivery.end);
    }
    if (answer && matchReceipt(answer)) {
      deliveredHeld = index;
    }
    if (
      segment.heldIndex !== undefined
        ? segment.heldIndex === deliveredHeld
        : (atDelivery || segment.ranges.some((range) => range.kind !== "commentary")) &&
          matchReceipt(segment)
    ) {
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
        const first = ids?.[0];
        const native = first && replies.get(first);
        rows.push({
          text,
          position: `${index}:${start}`,
          ...(native &&
            ids && {
              nativeIdentity: {
                cliSessionId: native.cliSessionId,
                externalId: native.externalId,
                ...(ids.length > 1 && { cliCoveredExternalIds: ids.slice(1) }),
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
    restart: true as const,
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
