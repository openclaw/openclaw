import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import type {
  CliJsonlStreamingParserOptions,
  CliOutput,
  CliRestartBlock,
} from "./cli-output-contracts.js";
import { claudeVisibleText, partitionLeadingTaggedReasoning } from "./cli-output-events.js";
import {
  isClaudeToolUseBlockType,
  isGeminiStreamJsonDialect,
  supportsCliJsonlToolEvents,
} from "./cli-output-records.js";
import { withCliRawFinalText } from "./cli-output-results.js";

export const CLI_STREAM_JSON_MISSING_RESULT_ERROR =
  "CLI stream-json output ended without a result event.";

const CLAUDE_INTERRUPTED_RAW_TOOL_PROTOCOL_ERROR =
  "Claude CLI interrupted during raw tool protocol.";

type StreamOutputState = {
  params: CliJsonlStreamingParserOptions;
  texts: readonly string[];
  assistantText: string;
  afterRejection: boolean;
  sessionId: string | undefined;
  usage: CliOutput["usage"];
  resumeCheckpointId: string | undefined;
  rawLines: number;
  sawCustomJsonlEvent: boolean;
  sawGeminiStructuredOutput: boolean;
  claudeStreamJson: boolean;
  finalStreamedMessageText: () => string;
};

type ParsedOutput = CliOutput & { partialOutputRejected?: true };

function interruptedProtocolStart(text: string) {
  const codeRegions = findCodeRegions(text);
  for (const match of text.matchAll(/(?:^|\n)[ \t]*<\/?(?:invoke|parameter)(?=[\s/>]|$)/gu)) {
    if (!isInsideCode(match.index + match[0].lastIndexOf("<"), codeRegions)) {
      return match.index;
    }
  }
  return undefined;
}

export function createClaudeRestartStream() {
  type Text = CliRestartBlock & { first: boolean };
  const blocks: (Text | null)[] = [];
  const tools = new Set<string>();
  const nativeOffsets = new Map<string, number>();
  const current = new Map<number, Text>();
  const emptySlots = new Set<number>();
  let messageStart = 0,
    nextNative = 0,
    nextDelta = 0;
  let pendingInterim: Text | undefined;
  let repeatedRecord = false;
  const start = () => {
    messageStart = blocks.length;
    pendingInterim = undefined;
    current.clear();
    emptySlots.clear();
    nextNative = nextDelta = 0;
  };
  const text = (index: number, value: string, streamed = false) => {
    let block = current.get(index);
    if (!block) {
      block = { text: "", first: !current.size };
      current.set(index, block);
      blocks.push(block);
    }
    block.text = streamed ? block.text + value : value;
    return block;
  };
  const use = (part: Record<string, unknown>) => {
    if (!isClaudeToolUseBlockType(part.type) || typeof part.id !== "string" || tools.has(part.id)) {
      return;
    }
    tools.add(part.id);
    for (let i = blocks.length - 1; i >= messageStart; i--) {
      const previous = blocks[i];
      if (!previous) {
        break;
      }
      previous.phase = "commentary";
    }
    blocks.push(null);
  };
  const trimTail = (includeNative: boolean) => {
    while (blocks.length > messageStart) {
      const last = blocks.at(-1);
      if (!last || (!includeNative && last.nativeIdentity)) {
        break;
      }
      blocks.pop();
    }
  };
  return {
    start,
    event(event: Record<string, unknown>, delta: string | null) {
      const index = typeof event.index === "number" ? event.index : nextDelta;
      if (delta) {
        emptySlots.delete(index);
        text(index, delta, true);
      } else if (event.type === "content_block_start" && isRecord(event.content_block)) {
        emptySlots.add(index);
        use(event.content_block);
        nextDelta = index;
      } else if (event.type === "content_block_stop") {
        nextDelta = index + 1;
      }
    },
    record(content: unknown, cliSessionId: string, externalId: string, identified: boolean) {
      if (!Array.isArray(content)) {
        return;
      }
      let offset = nativeOffsets.get(externalId) ?? nextNative;
      if (identified && content[0]?.type === "text" && emptySlots.has(offset)) {
        let slot = offset;
        while (emptySlots.has(slot)) {
          slot++;
        }
        if (current.has(slot)) {
          offset = slot;
        }
      }
      nativeOffsets.set(externalId, offset);
      for (const [i, part] of content.entries()) {
        if (!isRecord(part)) {
          continue;
        }
        if (part.type !== "text" || typeof part.text !== "string") {
          use(part);
          continue;
        }
        const index = offset + i;
        const last = blocks.at(-1);
        const previous =
          last === pendingInterim || (identified && blocks.length > messageStart)
            ? last
            : undefined;
        if (content.length === 1 && !current.has(index) && previous?.text === part.text) {
          repeatedRecord ||= Boolean(previous.nativeIdentity);
          previous.nativeIdentity ??= { cliSessionId, externalId };
          current.set(index, previous);
        } else {
          text(index, part.text).nativeIdentity = { cliSessionId, externalId };
        }
      }
      pendingInterim = undefined;
      nextNative = Math.max(nextNative, offset + content.length);
    },
    interim(value: string) {
      const last = blocks.length > messageStart && blocks.at(-1);
      if (last && last.nativeIdentity) {
        start();
        return;
      }
      trimTail(false);
      const first = blocks.length === messageStart;
      const completed = { text: value, first };
      blocks.push(completed);
      start();
      pendingInterim = completed;
    },
    reject() {
      trimTail(true);
      start();
    },
    differsFromNative: () => repeatedRecord || blocks.some((b) => b && !b.nativeIdentity),
    snapshot() {
      const visible = blocks.map((b) => {
        if (!b?.first) {
          return b?.text;
        }
        const leading = partitionLeadingTaggedReasoning(b.text, true);
        return leading.pending ? "" : leading.visibleText;
      });
      const rows: CliRestartBlock[] = [];
      let remaining = 0;
      for (const [i, block] of blocks.entries()) {
        if (!block) {
          continue;
        }
        if (block.first || !blocks[i - 1]) {
          let end = i + 1;
          while (blocks[end] && !blocks[end]?.first) {
            end++;
          }
          remaining = interruptedProtocolStart(visible.slice(i, end).join("")) ?? Infinity;
        }
        const part = visible[i]!;
        const accepted = part.slice(0, Math.max(0, remaining)).trimEnd();
        remaining -= part.length;
        if (accepted) {
          rows.push({ text: accepted, phase: block.phase, nativeIdentity: block.nativeIdentity });
        }
      }
      return rows;
    },
  };
}

export function resolveCliStreamOutput(
  state: StreamOutputState & {
    output: CliOutput | null;
    parseErrorText: string;
    diagnosticUsage?: CliOutput["diagnosticUsage"];
    pendingNativeText?: string;
  },
): ParsedOutput | null {
  const { output, sessionId, usage, diagnosticUsage, parseErrorText } = state;
  if (parseErrorText) {
    return {
      text: "",
      sessionId,
      usage,
      ...(diagnosticUsage ? { diagnosticUsage } : {}),
      errorText: parseErrorText,
    };
  }
  const current = output ?? resolveIncompleteCliStreamOutput(state);
  const pending = claudeVisibleText(state.pendingNativeText ?? "");
  return current && (diagnosticUsage || pending)
    ? {
        ...current,
        ...(diagnosticUsage ? { diagnosticUsage } : {}),
        ...(pending ? { pendingNativeText: pending } : {}),
      }
    : current;
}

function resolveIncompleteCliStreamOutput(state: StreamOutputState): ParsedOutput | null {
  const {
    params,
    texts,
    assistantText,
    sessionId,
    usage,
    resumeCheckpointId,
    rawLines,
    sawCustomJsonlEvent,
    sawGeminiStructuredOutput,
    claudeStreamJson,
    finalStreamedMessageText,
  } = state;
  if (rawLines === 0) {
    return null;
  }
  let text = texts.join("\n");
  if (sawCustomJsonlEvent ? !text.trim() : supportsCliJsonlToolEvents(params)) {
    text = assistantText;
  }
  const settle = (o: CliOutput) => withCliRawFinalText(o, finalStreamedMessageText());
  const partialOutput = { text: text.trim(), sessionId, usage };
  if (claudeStreamJson) {
    if (state.afterRejection && !partialOutput.text) {
      return {
        ...partialOutput,
        errorText: "Claude CLI stopped before rewriting a Stop-hook-rejected reply.",
        partialOutputRejected: true,
      };
    }
    if (interruptedProtocolStart(text) !== undefined) {
      return {
        ...partialOutput,
        text: "",
        errorText: CLAUDE_INTERRUPTED_RAW_TOOL_PROTOCOL_ERROR,
        partialOutputRejected: true,
      };
    }
  }
  if (sawCustomJsonlEvent || partialOutput.text) {
    return settle({
      ...partialOutput,
      ...(!sawCustomJsonlEvent && resumeCheckpointId ? { resumeCheckpointId } : {}),
    });
  }
  if (isGeminiStreamJsonDialect(params) && sawGeminiStructuredOutput) {
    return partialOutput;
  }
  if (supportsCliJsonlToolEvents(params)) {
    return {
      ...partialOutput,
      errorText: CLI_STREAM_JSON_MISSING_RESULT_ERROR,
    };
  }
  return null;
}
