import { markdownToIR, type MarkdownLinkSpan } from "../../../packages/markdown-core/src/ir.js";
import { findMarkdownLinkSourceSpans } from "../../../packages/markdown-core/src/link-spans.js";
import { SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import type { CliNativeReply, CliOutput, CliPreToolText } from "../cli-output-contracts.js";
import { missingMessageBoundarySeparator } from "../cli-output-records.js";
import { cliNativeReplyKey } from "./assistant-identity.js";

function missingStreamedNarration(
  replies: CliNativeReply[],
  terminal: Pick<CliNativeReply, "cliSessionId" | "externalId"> | undefined,
  delivery: string | undefined,
  observations: CliPreToolText[],
): CliPreToolText[] {
  const terminalKey = terminal && cliNativeReplyKey(terminal);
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
  return observations.filter(({ messageId, offset, sourceText, text }) => {
    const end = offset + text.length;
    if (
      !text ||
      (delivery !== undefined &&
        (end >= delivery.length ||
          !delivery.startsWith(text, offset) ||
          missingMessageBoundarySeparator(delivery.slice(Math.max(0, offset - 2), offset), text) ||
          missingMessageBoundarySeparator(text, delivery.slice(end, end + 2))))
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
}
function includeStreamedNarration(replies: CliNativeReply[], missing: CliPreToolText[]) {
  return missing.length
    ? [...replies, ...missing].toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0))
    : replies;
}

function projectLinkLabels(text: string) {
  const links: (MarkdownLinkSpan & { sourceStart: number; sourceEnd: number })[] = [];
  let search = "";
  let offset = 0;
  for (const [sourceStart, sourceEnd] of findMarkdownLinkSourceSpans(text)) {
    if (text[sourceStart] !== "[") {
      continue;
    }
    const label = markdownToIR(text.slice(sourceStart, sourceEnd), { tableMode: "block" });
    const href = label.links[0]?.href;
    if (!href || !label.text) {
      continue;
    }
    search += text.slice(offset, sourceStart);
    const start = search.length;
    search += label.text;
    links.push({ start, end: search.length, href, sourceStart, sourceEnd });
    offset = sourceEnd;
  }
  const sourceOffset = (position: number, nextStart?: number) => {
    const link = links.findLast((candidate) => candidate.start <= position);
    if (!link) {
      return position;
    }
    if (position >= link.end) {
      return link.sourceEnd + position - link.end;
    }
    return position > link.start && nextStart !== undefined && nextStart >= link.end
      ? link.sourceEnd
      : link.sourceStart;
  };
  return { search: search + text.slice(offset), links, sourceOffset };
}

function linksMatch(
  source: readonly MarkdownLinkSpan[],
  fragment: readonly MarkdownLinkSpan[],
  offset: number,
) {
  return fragment.every(({ start, end, href }) =>
    source.some(
      (link) => link.start === start + offset && link.end === end + offset && link.href === href,
    ),
  );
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
  preserveNativeWrites: boolean | undefined,
  narration: CliPreToolText[],
  streamedParts: string[],
  echoNotes: CliPreToolText[],
) {
  const rows: CliTranscriptRow[] = [];
  let startOffset = 0;
  const positions = new Map(replies.map((reply, index) => [reply.externalId, index]));
  let next = 0;
  let extraIndex = parts.length;
  for (const [index, part] of parts.entries()) {
    const partStart = startOffset;
    const streamed = streamedParts[index] ?? part;
    startOffset += streamed.length + 2;
    if (!part) {
      continue;
    }
    while (echoNotes.length && (echoNotes[0]?.beforePart ?? Infinity) <= index) {
      rows.push(echoNotes.shift()!);
    }
    const notes = narration.filter((note) => note.offset >= partStart && note.offset < startOffset);
    let text = part;
    if (text === streamed) {
      for (const note of notes.toReversed()) {
        const at = note.offset - partStart;
        text = (
          text.slice(0, at) + text.slice(at + note.text.length).replace(/^\n{1,2}/u, "")
        ).trimEnd();
      }
    }
    const firstRow = rows.length;
    const matches: {
      position: number;
      reply: CliNativeReply;
      start: number;
      end: number;
      visible: string;
    }[] = [];
    const projection =
      text.includes("](") && idsByPart[index]?.length ? projectLinkLabels(text) : undefined;
    const search = projection?.search ?? text;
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
      const ir = markdownToIR(fragment, { tableMode: "block" });
      const visible = ir.text.trim();
      let start = search.indexOf(fragment, offset);
      let length = fragment.length;
      if (projection && visible && visible !== fragment) {
        let label = search.indexOf(visible, offset);
        while (label >= 0 && (start < 0 || label < start)) {
          if (
            projection.links.some(
              (link) => label < link.end && label + visible.length > link.start,
            ) &&
            linksMatch(projection.links, ir.links, label - ir.text.indexOf(visible))
          ) {
            start = label;
            length = visible.length;
            break;
          }
          label = search.indexOf(visible, label + 1);
        }
      }
      if (start < 0) {
        continue;
      }
      offset = start + length;
      matches.push({ position, reply, start, end: offset, visible });
    }
    if (projection) {
      for (const [i, match] of matches.entries()) {
        match.start = projection.sourceOffset(match.start);
        match.end = projection.sourceOffset(match.end, matches[i + 1]?.start ?? Infinity);
        const source = text.slice(match.start, match.end).trim();
        if (source !== match.reply.text.trim()) {
          match.reply = { ...match.reply, text: source || SILENT_REPLY_TOKEN };
          match.visible = markdownToIR(source, { tableMode: "block" }).text.trim();
        }
      }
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
    const checkpointFragments =
      keepWhole &&
      !separate &&
      matches.length > 1 &&
      matches
        .map(({ position }) => replies[position]?.text)
        .join("")
        .trim() !== text.trim();
    const rendered = keepWhole && separate ? markdownToIR(text, { tableMode: "block" }) : undefined;
    let visibleOffset = 0;
    const addUncovered = (end: number, fragment?: string) => {
      if (rendered === undefined || visibleOffset < 0) {
        addGap(text.slice(offset, end));
        return;
      }
      const start = fragment
        ? rendered.text.indexOf(fragment, visibleOffset)
        : rendered.text.length;
      if (start < 0) {
        visibleOffset = -1;
        addGap(text.slice(offset, end));
        return;
      }
      const gapStart = visibleOffset;
      visibleOffset = start + (fragment?.length ?? 0);
      let gap = rendered.text.slice(gapStart, start);
      if (!gap.trim()) {
        return;
      }
      const raw = text.slice(offset, end);
      if (markdownToIR(raw.trim(), { tableMode: "block" }).text.trim() === gap.trim()) {
        addGap(raw);
        return;
      }
      let sourceEnd = end;
      for (const link of rendered.links.toReversed()) {
        if (link.start < gapStart || link.end > start) {
          continue;
        }
        const span = projection?.links.findLast(
          (candidate) =>
            candidate.sourceStart >= offset &&
            candidate.sourceEnd <= sourceEnd &&
            candidate.href === link.href &&
            projection.search.slice(candidate.start, candidate.end) ===
              rendered.text.slice(link.start, link.end),
        );
        if (span) {
          gap =
            gap.slice(0, link.start - gapStart) +
            text.slice(span.sourceStart, span.sourceEnd) +
            gap.slice(link.end - gapStart);
          sourceEnd = span.sourceStart;
        }
      }
      addGap(gap);
    };
    offset = 0;
    for (const match of matches) {
      rows.push(...replies.slice(next, match.position));
      next = match.position + 1;
      if (keepWhole && !separate) {
        if (checkpointFragments && match !== last) {
          rows.push({ ...match.reply, text: SILENT_REPLY_TOKEN });
        }
        if (match === last) {
          rows.push({
            ...match.reply,
            text,
            ...(!checkpointFragments && matches.length > 1
              ? { coveredNativeIds: matches.slice(0, -1).map(({ reply }) => reply.externalId) }
              : {}),
          });
        }
        offset = text.length;
        continue;
      }
      if (match.end > match.start) {
        addUncovered(match.start, match.visible);
        offset = match.end;
      }
      rows.push(match.reply);
    }
    rows.push(...replies.slice(next, afterPart));
    next = afterPart;
    addUncovered(text.length);
    for (const note of notes.toReversed()) {
      const before = rows.findIndex(
        (row, i) => i >= firstRow && ("interimIndex" in row || (row.line ?? 0) >= note.line),
      );
      rows.splice(before < 0 ? Math.max(firstRow, rows.length - 1) : before, 0, note);
    }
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
  for (const { text, nativeIds, replay } of echoes) {
    if (!replay && !mirrored.has(text)) {
      continue;
    }
    const sent = markdownToIR(text, { tableMode: "block" });
    let remaining = sent.text.trimEnd();
    const matched: string[] = [];
    for (const id of nativeIds.toReversed()) {
      const reply = byId.get(id);
      if (!reply || reply.phase === "commentary") {
        continue;
      }
      const native = markdownToIR(prepareAgentRunTerminalReply({ rawText: reply.text }).text, {
        tableMode: "block",
      });
      const part = native.text.trim();
      if (!part) {
        continue;
      }
      const offset = remaining.length - part.length - native.text.indexOf(part);
      if (!remaining.endsWith(part) || !linksMatch(sent.links, native.links, offset)) {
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
  finalRow?: CliTranscriptRow;
  sourceReplyCheckpointKey?: string;
} {
  const { output } = params;
  let replies = output.yielded ? [] : [...params.nativeReplies];
  const finalId = output.resultOnlyClose ? undefined : output.resumeCheckpointId;
  if (
    replies.length &&
    (output.messagingToolSourceReplyPayloads?.length || output.taskEchoes?.length)
  ) {
    const mirrored = new Set(output.messagingToolSourceReplyPayloads?.map((p) => p.text?.trim()));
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
  const echoNotes = output.taskEchoes?.flatMap((echo) => echo.narration ?? []);
  const narration: CliPreToolText[] = [];
  if (echoNotes?.length && !output.yielded && !output.terminalInterruption) {
    for (const note of missingStreamedNarration(replies, undefined, undefined, echoNotes)) {
      narration.push({ ...note, offset: -note.line });
    }
  }
  let prefix: CliTranscriptRow[] = [];
  let observations = output.preToolText;
  if (
    params.nativeFallbackParts &&
    !params.sourceReplyWasDelivered &&
    !output.terminalInterruption &&
    !output.yielded
  ) {
    const streamedParts =
      output.streamedTextParts ?? output.textParts ?? params.nativeFallbackParts;
    const heldEnd = streamedParts
      .slice(0, params.nativeFallbackParts.findLastIndex(Boolean) + 1)
      .join("\n\n").length;
    const held = observations?.filter((note) => note.offset < heldEnd);
    observations = observations?.filter((note) => note.offset >= heldEnd);
    const { rows, remaining } = mergeInterimAnswers(
      replies,
      params.nativeFallbackParts,
      output.answerNativeIds ?? {},
      params.preserveNativeWrites,
      held?.length && params.deliveryText
        ? missingStreamedNarration(replies, undefined, params.deliveryText, held)
        : [],
      streamedParts,
      narration,
    );
    if (params.finalMessageText) {
      prefix = rows;
      replies = remaining;
    } else {
      rows.push(...includeStreamedNarration(remaining, narration));
      const last = rows.findLast(
        (row) => "interimIndex" in row || ("externalId" in row && row.phase !== "commentary"),
      );
      if (last && last !== rows.at(-1)) {
        return {
          text: last.text,
          nativeReplies: rows,
          finalRow: last,
          ...("externalId" in last && { nativeIdentity: nativeIdentity(last) }),
        };
      }
      if (last && "interimIndex" in last) {
        return { text: last.text, nativeReplies: rows.filter((row) => row !== last) };
      }
      if (last && "externalId" in last) {
        return {
          text: last.text,
          nativeIdentity: nativeIdentity(last),
          nativeReplies: rows,
        };
      }
    }
  }
  const receipt = params.sourceReplyWasDelivered ? output.sourceReplyCheckpoint : undefined;
  const resultOnlyText =
    output.resultOnlyClose &&
    !params.sourceReplyWasDelivered &&
    !output.terminalInterruption &&
    !output.yielded
      ? params.finalMessageText
      : undefined;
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
      : !resultOnlyText && !params.sourceReplyWasDelivered && !output.pendingNativeText
        ? replies.at(-1)
        : undefined;
  const terminalText = resultOnlyText ?? terminal?.text;
  let persistedText = terminalText;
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
  if (
    terminalText &&
    params.deliveryText &&
    params.deliveryText !== terminalText &&
    observations?.length &&
    !params.sourceReplyWasDelivered &&
    !output.terminalInterruption &&
    !output.yielded
  ) {
    narration.push(
      ...missingStreamedNarration(replies, terminal, params.deliveryText, observations),
    );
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
    nativeReplies: [...prefix, ...includeStreamedNarration(replies, narration)],
  };
}
