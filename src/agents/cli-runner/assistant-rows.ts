import { markdownToIR } from "../../../packages/markdown-core/src/ir.js";
import { findMarkdownLinkSourceSpans } from "../../../packages/markdown-core/src/link-spans.js";
import { SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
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

function renderedText(text: string): string {
  return markdownToIR(text, { tableMode: "block" }).text.trim();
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
  preserveNativeWrites?: boolean,
) {
  const rows: (CliNativeReply | { interimIndex: number; text: string })[] = [];
  const positions = new Map(replies.map((reply, index) => [reply.externalId, index]));
  let next = 0;
  let extraIndex = parts.length;
  for (const [index, text] of parts.entries()) {
    if (!text) {
      continue;
    }
    const matches: {
      position: number;
      reply: CliNativeReply;
      start: number;
      end: number;
      visible: string;
    }[] = [];
    const links =
      text.includes("](") && idsByPart[index]?.length
        ? findMarkdownLinkSourceSpans(text).flatMap(([start, end]) => {
            if (text[start] !== "[") {
              return [];
            }
            const label = markdownToIR(text.slice(start, end), { tableMode: "block" });
            return label.links.length ? [{ start, end, text: label.text }] : [];
          })
        : [];
    let offset = 0;
    let interimIndex = index;
    const addGap = (gap: string) => {
      if (gap.trim()) {
        rows.push({ interimIndex, text: gap.trim() });
        interimIndex = extraIndex++;
      }
    };
    let afterPart = next;
    for (const id of idsByPart[index] ?? []) {
      const position = positions.get(id);
      if (position === undefined || position < next) {
        continue;
      }
      afterPart = Math.max(afterPart, position + 1);
      const reply = replies[position];
      const fragment = reply?.text.trim();
      if (!reply || !fragment) {
        continue;
      }
      const rawStart = text.indexOf(fragment, offset);
      const visible = renderedText(fragment);
      const link = links.find((span) => span.start >= offset && span.text === visible);
      const useLink =
        link !== undefined &&
        (rawStart < 0 ||
          link.start <= rawStart ||
          links.some((span) => span.start < rawStart && span.end > rawStart));
      const start = useLink ? link.start : rawStart;
      if (start < 0) {
        continue;
      }
      offset = useLink ? link.end : start + fragment.length;
      matches.push({
        position,
        reply: useLink ? { ...reply, text: text.slice(start, offset) } : reply,
        start,
        end: offset,
        visible,
      });
    }
    const last = matches.at(-1);
    const split = last && (matches.length > 1 || last.start > 0 || last.end < text.length);
    const keepWhole =
      split &&
      (!isStandaloneVisibleText(text) ||
        matches.some(
          ({ start, end }) =>
            (start > 0 && !text.endsWith("\n\n", start)) ||
            (end < text.length && !text.startsWith("\n\n", end)),
        ));
    const separate =
      preserveNativeWrites ||
      matches.some(
        ({ reply, position }, i) =>
          reply.phase === "commentary" ||
          reply.requiresSeparateWrite ||
          (i > 0 && matches[i - 1]?.position !== position - 1) ||
          (matches.length > 1 && !reply.messageId) ||
          reply.messageId !== last?.reply.messageId ||
          reply.cliSessionId !== last?.reply.cliSessionId,
      );
    const rendered =
      keepWhole && separate ? markdownToIR(text, { tableMode: "block" }).text : undefined;
    let visibleOffset = 0;
    const addUncovered = (end: number, fragment?: string) => {
      if (rendered === undefined || visibleOffset < 0) {
        addGap(text.slice(offset, end));
        return;
      }
      const start = fragment ? rendered.indexOf(fragment, visibleOffset) : rendered.length;
      if (start < 0) {
        visibleOffset = -1;
        addGap(text.slice(offset, end));
        return;
      }
      const visibleGap = rendered.slice(visibleOffset, start);
      visibleOffset = start + (fragment?.length ?? 0);
      if (visibleGap.trim()) {
        const rawGap = text.slice(offset, end);
        addGap(
          markdownToIR(rawGap.trim(), { tableMode: "block" }).text.trim() === visibleGap.trim()
            ? rawGap
            : visibleGap,
        );
      }
    };
    offset = 0;
    for (const match of matches) {
      rows.push(...replies.slice(next, match.position));
      next = match.position + 1;
      if (keepWhole && !separate) {
        if (match === last) {
          rows.push({
            ...match.reply,
            text,
            ...(matches.length > 1
              ? { coveredNativeIds: matches.slice(0, -1).map(({ reply }) => reply.externalId) }
              : {}),
          });
        }
        offset = text.length;
        continue;
      }
      addUncovered(match.start, match.visible);
      rows.push(match.reply);
      offset = match.end;
    }
    rows.push(...replies.slice(next, afterPart));
    next = afterPart;
    addUncovered(text.length);
  }
  return { rows, remaining: replies.slice(next) };
}

function confirmedTaskEchoIds(
  replies: CliNativeReply[],
  echoes: CliOutput["taskEchoes"],
  mirrored: ReadonlySet<string | undefined>,
) {
  const confirmed = new Set<string>();
  if (!echoes?.length) {
    return confirmed;
  }
  const byId = new Map(replies.map((reply) => [reply.externalId, reply]));
  for (const { text, nativeIds } of echoes) {
    if (!mirrored.has(text)) {
      continue;
    }
    let remaining = renderedText(text);
    const matched: string[] = [];
    for (const id of nativeIds.toReversed()) {
      const reply = byId.get(id);
      if (!reply || reply.phase === "commentary") {
        continue;
      }
      const part = renderedText(prepareAgentRunTerminalReply({ rawText: reply.text }).text);
      if (!part) {
        continue;
      }
      if (!remaining.endsWith(part)) {
        break;
      }
      matched.push(id);
      remaining = remaining.slice(0, -part.length).trimEnd();
      if (!remaining) {
        for (const covered of matched) {
          confirmed.add(covered);
        }
        break;
      }
    }
  }
  return confirmed;
}

function nativeIdentity(reply: CliNativeReply) {
  return {
    cliSessionId: reply.cliSessionId,
    externalId: reply.externalId,
    ...(reply.coveredNativeIds ? { coveredNativeIds: reply.coveredNativeIds } : {}),
  };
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
  nativeIdentity?: Pick<CliNativeReply, "cliSessionId" | "externalId" | "coveredNativeIds">;
  nativeReplies: CliTranscriptRow[];
  sourceReplyCheckpointKey?: string;
} {
  const { output } = params;
  let replies = output.yielded ? [] : [...params.nativeReplies];
  const finalId =
    output.finalNativeId === undefined ? output.resumeCheckpointId : output.finalNativeId;
  if (replies.length && output.messagingToolSourceReplyPayloads?.length) {
    const mirrored = new Set(output.messagingToolSourceReplyPayloads.map((p) => p.text?.trim()));
    const independent = new Set(Object.values(output.answerNativeIds ?? {}).flat());
    if (params.finalMessageText && !params.sourceReplyWasDelivered && finalId) {
      independent.add(finalId);
    }
    const echoes = confirmedTaskEchoIds(replies, output.taskEchoes, mirrored);
    replies = replies.flatMap((reply) => {
      if (output.pendingUserReply && independent.has(reply.externalId)) {
        return [reply];
      }
      if (echoes.has(reply.externalId)) {
        return [{ ...reply, text: SILENT_REPLY_TOKEN }];
      }
      return mirrored.has(reply.text.trim()) ? [] : [reply];
    });
  }
  let prefix: CliTranscriptRow[] = [];
  if (
    params.nativeFallbackParts &&
    !params.sourceReplyWasDelivered &&
    !output.terminalInterruption &&
    !output.yielded
  ) {
    const { rows, remaining } = mergeInterimAnswers(
      replies,
      params.nativeFallbackParts,
      output.answerNativeIds ?? {},
      params.preserveNativeWrites,
    );
    if (params.finalMessageText) {
      prefix = rows;
      replies = remaining;
    } else {
      rows.push(...remaining);
      const last = rows.at(-1);
      if (last && "interimIndex" in last) {
        return { text: last.text, nativeReplies: rows.slice(0, -1) };
      }
      if (last) {
        return {
          text: last.text,
          nativeIdentity: nativeIdentity(last),
          nativeReplies: rows,
        };
      }
    }
  }
  const receipt = params.sourceReplyWasDelivered ? output.sourceReplyCheckpoint : undefined;
  if (
    params.finalMessageText &&
    !params.sourceReplyWasDelivered &&
    output.finalNativeId === null &&
    !output.terminalInterruption &&
    !output.yielded
  ) {
    return { text: params.finalMessageText, nativeReplies: [...prefix, ...replies] };
  }
  const checkpointId = receipt?.resultId ?? finalId;
  const terminal =
    !output.yielded &&
    !output.terminalInterruption &&
    checkpointId &&
    !prefix.some((row) => "externalId" in row && row.externalId === checkpointId) &&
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
    nativeReplies: [
      ...prefix,
      ...(terminal &&
      params.deliveryText &&
      output.preToolText?.length &&
      !params.sourceReplyWasDelivered &&
      !output.terminalInterruption &&
      !output.yielded
        ? includeStreamedNarration(replies, terminal, params.deliveryText, output.preToolText)
        : replies),
    ],
  };
}
