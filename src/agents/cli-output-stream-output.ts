import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import type {
  CliJsonlStreamingParserOptions,
  CliOutput,
  CliRestartBlock,
} from "./cli-output-contracts.js";
import { claudeVisibleText } from "./cli-output-events.js";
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
  const blocks: CliRestartBlock[] = [];
  const tools = new Map<string, Extract<CliRestartBlock, { kind: "tool" }>>();
  const nativeOffsets = new Map<string, number>();
  const current = new Map<number, Extract<CliRestartBlock, { kind: "text" }>>();
  const emptySlots = new Set<number>();
  let messageId: string | undefined;
  let previousId: string | undefined;
  let messageStart = 0;
  let nextNative = 0;
  let nextDelta = 0;
  const start = (id?: string) => {
    messageId = id;
    messageStart = blocks.length;
    current.clear();
    emptySlots.clear();
    nextNative = nextDelta = 0;
  };
  const text = (index: number, value: string, streamed = false) => {
    let block = current.get(index);
    if (!block) {
      const position = blocks.length;
      block = { kind: "text", messageId, index, position, text: "", previousId };
      current.set(index, block);
      blocks.push(block);
    }
    block.text = streamed ? block.text + value : value;
    return block;
  };
  const use = (index: number, part: Record<string, unknown>) => {
    if (!isClaudeToolUseBlockType(part.type) || typeof part.id !== "string") {
      return undefined;
    }
    const toolUseId = part.id;
    const prior = tools.get(toolUseId);
    if (prior) {
      return prior;
    }
    for (let i = blocks.length - 1; i >= messageStart; i--) {
      const previous = blocks[i]!;
      if (previous.kind === "tool") {
        break;
      }
      previous.phase = "commentary";
    }
    const position = blocks.length;
    const block: CliRestartBlock = { kind: "tool", messageId, index, position, toolUseId };
    tools.set(toolUseId, block);
    blocks.push(block);
    return block;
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
        use(index, event.content_block);
        nextDelta = index;
      } else if (event.type === "content_block_stop") {
        nextDelta = index + 1;
      }
    },
    record(content: unknown, cliSessionId: string, externalId: string) {
      if (!Array.isArray(content)) {
        return;
      }
      let offset = nativeOffsets.get(externalId) ?? nextNative;
      if (messageId && content[0]?.type === "text" && emptySlots.has(offset)) {
        let slot = offset;
        while (emptySlots.has(slot)) {
          slot++;
        }
        if (current.has(slot)) {
          offset = slot;
        }
      }
      nativeOffsets.set(externalId, offset);
      for (const [cliBlockIndex, part] of content.entries()) {
        if (!isRecord(part)) {
          continue;
        }
        const index = offset + cliBlockIndex;
        const block =
          part.type === "text" && typeof part.text === "string"
            ? text(index, part.text)
            : use(index, part);
        if (block) {
          block.native = { cliSessionId, externalId, cliBlockIndex };
        }
      }
      previousId = externalId;
      nextNative = Math.max(nextNative, offset + content.length);
    },
    result(toolUseId: string, resultId: string) {
      const block = tools.get(toolUseId);
      if (block) {
        block.resultId = resultId;
        previousId = resultId;
      }
    },
    interim(value: string) {
      const last = blocks.at(-1);
      if (!last || blocks.length === messageStart || last.kind === "tool") {
        text(nextNative, value);
      } else if (!last.native) {
        last.text = value;
      }
    },
    reject() {
      while (blocks.length > messageStart && blocks.at(-1)?.kind !== "tool") {
        blocks.pop();
      }
      start();
    },
    needsSnapshot: () => blocks.some((block) => block.kind === "tool" || !block.native),
    snapshot() {
      const visible = blocks.map((b) =>
        b.kind === "text" ? claudeVisibleText(b.text) : undefined,
      );
      let remaining: number | undefined;
      return blocks.flatMap<CliRestartBlock>((block, i) => {
        if (block.kind === "tool") {
          remaining = undefined;
          return block;
        }
        if (remaining === undefined) {
          let end = i;
          while (visible[end] !== undefined) {
            end++;
          }
          const range = visible.slice(i, end).join("\n");
          remaining = interruptedProtocolStart(range) ?? Infinity;
        }
        const part = visible[i]!;
        const accepted = part.slice(0, Math.max(0, remaining)).trimEnd();
        remaining -= part.length + 1;
        return accepted ? Object.assign({}, block, { text: accepted }) : [];
      });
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
