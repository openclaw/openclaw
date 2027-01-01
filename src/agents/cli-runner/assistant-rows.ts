import { markdownToIR } from "../../../packages/markdown-core/src/ir.js";
import type { PluginTextReplacement } from "../../plugins/cli-backend.types.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import type {
  CliNativeReply,
  CliOutput,
  CliPreToolText,
  CliRestartBlock,
} from "../cli-output-contracts.js";
import { missingMessageBoundarySeparator } from "../cli-output-records.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { cliNativeReplyKey } from "./assistant-identity.js";

type RestartRow = Omit<
  Parameters<typeof import("./cli-run-transcript.js").persistCliAssistantTranscript>[0],
  "runParams" | "modelId" | "stopReason"
>;

export function resolveCliRestartRows(
  output: CliOutput,
  replies: ReadonlyMap<string, CliNativeReply>,
  replacements?: PluginTextReplacement[],
): RestartRow[] {
  if (!output.restartBlocks) {
    return [...replies.values()].map((reply, restartPosition) => {
      const { text, phase, cliSessionId, externalId } = reply;
      return { text, phase, restartPosition, nativeIdentity: { cliSessionId, externalId } };
    });
  }
  const rows: RestartRow[] = [];
  type Native = NonNullable<CliRestartBlock["native"]>;
  const carriers = new Map<string, { last?: Native; leading: string[] }>();
  let previousTool: string | undefined;
  for (const block of output.restartBlocks) {
    const { position: restartPosition, native } = block;
    const key = native && cliNativeReplyKey(native);
    const group = key ? (carriers.get(key) ?? { leading: [] }) : undefined;
    if (key && group) {
      carriers.set(key, group);
    }
    if (block.kind === "tool") {
      if (group) {
        const ids = group.last ? (group.last.cliToolUseIds ??= []) : group.leading;
        ids.push(block.toolUseId);
      }
      const nativeIdentity = native;
      previousTool = nativeIdentity?.externalId;
      const checkpoint = output.deliveryCheckpoints?.find(
        ({ nativeIdentity: id }) =>
          id.cliToolUseId === block.toolUseId &&
          id.externalId === block.resultId &&
          id.cliSessionId === nativeIdentity?.cliSessionId &&
          id.cliAssistantId === nativeIdentity.externalId,
      );
      if (checkpoint) {
        rows.push({ text: "", restartPosition, ...checkpoint });
      }
      continue;
    }
    const text = applyPluginTextReplacements(block.text, replacements);
    if (text.trim()) {
      const nativeIdentity = native && { ...native };
      if (group && nativeIdentity) {
        if (group.leading.length) {
          nativeIdentity.cliToolUseIds = group.leading.splice(0);
        }
        group.last = nativeIdentity;
      }
      const { phase, previousId: restartPreviousId } = block;
      const restartDelta = nativeIdentity ? undefined : block;
      const restartToolId = restartDelta && previousTool;
      const origin = { restartPosition, restartSessionId: output.sessionId, restartPreviousId };
      rows.push({ ...origin, restartToolId, restartDelta, text, phase, nativeIdentity });
    }
    previousTool = undefined;
  }
  return rows;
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
