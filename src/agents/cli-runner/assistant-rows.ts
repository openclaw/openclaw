import { markdownToIR } from "../../../packages/markdown-core/src/ir.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import type {
  CliInterruptedInterim,
  CliNativeReply,
  CliOutput,
  CliPreToolText,
} from "../cli-output-contracts.js";
import { missingMessageBoundarySeparator } from "../cli-output-records.js";
import { omitCliPreToolText } from "../cli-output-results.js";
import { cliNativeReplyKey } from "./assistant-identity.js";

function includeStreamedNarration(
  replies: CliNativeReply[],
  delivery: string,
  observations: CliPreToolText[],
  terminal?: Pick<CliNativeReply, "cliSessionId" | "externalId" | "text">,
): (CliNativeReply | CliPreToolText)[] {
  if (terminal && (!terminal.text || delivery === terminal.text)) {
    return replies;
  }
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

export function resolveCliRestartAssistantRows(params: {
  output: CliOutput;
  nativeReplies: Iterable<CliNativeReply>;
  suppressFinal: boolean;
  privateCompletion?: boolean;
}) {
  const { output } = params;
  const replies = [...params.nativeReplies];
  const mirrored = new Set(
    output.messagingToolSourceReplyPayloads?.map((reply) => reply.text?.trim()),
  );
  const visible = (text: string) => !mirrored.has(text.trim());
  if (!replies.length) {
    const text = output.textParts?.filter(visible).join("\n\n") ?? output.text;
    return { text: !params.suppressFinal && visible(text) ? text : "", nativeReplies: [] };
  }
  const rows =
    !params.privateCompletion && output.preToolText?.length
      ? includeStreamedNarration(
          replies,
          (output.streamedTextParts ?? output.textParts)?.join("\n\n") ?? output.text,
          output.preToolText,
        )
      : replies;
  const ordered: (
    | CliNativeReply
    | CliPreToolText
    | (CliInterruptedInterim & { text: string; start: number })
  )[] = [];
  let index = 0;
  for (const part of output.interruptedInterims ?? []) {
    const text = output.textParts?.[part.partIndex] ?? "";
    const streamed = output.streamedTextParts?.[part.partIndex];
    const omittedNotes = streamed !== undefined && streamed !== text;
    const delivered = !visible(text);
    let start = 0;
    const appendGap = (end: number) => {
      const gap = text.slice(start, end).replace(/^\n+|\n+$/gu, "");
      if (!delivered && !params.suppressFinal && gap.trim() && visible(gap)) {
        ordered.push({ ...part, text: gap, start });
      }
    };
    while (index < rows.length && (rows[index]?.line ?? 0) <= part.line) {
      const row = rows[index++]!;
      const excluded = omittedNotes && ("offset" in row || row.phase === "commentary");
      if (excluded) {
        const retained = omitCliPreToolText(row.text, "");
        if (retained && text.startsWith(retained, start)) {
          start += retained.length;
        }
      }
      const at = excluded ? -1 : text.indexOf(row.text, start);
      if (at >= 0) {
        appendGap(at);
        start = at + row.text.length;
      }
      if ((!delivered || at < 0) && visible(row.text)) {
        ordered.push(row);
      }
    }
    appendGap(text.length);
  }
  let tail = output.pendingNativeText ?? "";
  const lastNativeLine = replies.at(-1)?.line ?? 0;
  for (const row of rows.slice(index)) {
    if ("offset" in row && row.line > lastNativeLine && tail.startsWith(row.text)) {
      tail = tail.slice(row.text.length);
    }
    if (visible(row.text)) {
      ordered.push(row);
    }
  }
  return { text: !params.suppressFinal && visible(tail) ? tail : "", nativeReplies: ordered };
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
        ? includeStreamedNarration(replies, params.deliveryText, output.preToolText, terminal)
        : replies,
  };
}
