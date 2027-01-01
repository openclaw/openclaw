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
  for (const match of text.matchAll(/(?:^|\n)[ \t]*<(?:invoke|parameter)(?=[\s/>]|$)/gu)) {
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
  const current = new Map<number, CliRestartBlock>();
  let messageId: string | undefined;
  let previousId: string | undefined;
  let messageStart = 0;
  let nextNative = 0;
  let nextDelta = 0;
  const start = (id?: string) => {
    messageId = id;
    messageStart = blocks.length;
    current.clear();
    nextNative = nextDelta = 0;
  };
  const put = (block: CliRestartBlock) => {
    current.set(block.index, block);
    blocks.push(block);
    return block;
  };
  const text = (index: number, value: string, streamed: boolean) => {
    const previous = current.get(index);
    if (previous?.kind === "text") {
      previous.text = streamed ? previous.text + value : value;
      return previous;
    }
    const position = blocks.length;
    return put({ kind: "text", messageId, index, position, text: value, previousId });
  };
  const tool = (index: number, toolUseId: string) => {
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
    return put(block);
  };
  return {
    start,
    event(event: Record<string, unknown>) {
      const index = typeof event.index === "number" ? event.index : nextDelta;
      if (event.type === "content_block_start" && isRecord(event.content_block)) {
        const block = event.content_block;
        if (isClaudeToolUseBlockType(block.type) && typeof block.id === "string") {
          tool(index, block.id);
        }
        nextDelta = index;
      } else if (
        event.type === "content_block_delta" &&
        isRecord(event.delta) &&
        event.delta.type === "text_delta" &&
        typeof event.delta.text === "string"
      ) {
        text(index, event.delta.text, true);
      } else if (event.type === "content_block_stop") {
        nextDelta = index + 1;
      }
    },
    record(content: unknown, cliSessionId: string, externalId: string) {
      if (!Array.isArray(content)) {
        return;
      }
      const offset = nativeOffsets.get(externalId) ?? nextNative;
      nativeOffsets.set(externalId, offset);
      let anchor: CliRestartBlock["native"];
      let leading: string[] = [];
      for (const [cliBlockIndex, part] of content.entries()) {
        if (!isRecord(part)) {
          continue;
        }
        const index = offset + cliBlockIndex;
        const block =
          part.type === "text" && typeof part.text === "string"
            ? text(index, part.text, false)
            : isClaudeToolUseBlockType(part.type) && typeof part.id === "string"
              ? tool(index, part.id)
              : undefined;
        if (block) {
          block.native = { cliSessionId, externalId, cliBlockIndex };
          if (block.kind === "text") {
            anchor = block.native;
            if (leading.length) {
              anchor.cliToolUseIds = leading;
              leading = [];
            }
          } else if (anchor) {
            (anchor.cliToolUseIds ??= []).push(block.toolUseId);
          } else {
            leading.push(block.toolUseId);
          }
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
      return block?.position;
    },
    interim(value: string) {
      if (blocks.length === messageStart || blocks.at(-1)?.kind === "tool") {
        text(nextNative, value, false);
      }
    },
    reject() {
      while (blocks.length > messageStart && blocks.at(-1)?.kind !== "tool") {
        blocks.pop();
      }
      start();
    },
    snapshot() {
      const snapshot: CliRestartBlock[] = [];
      for (const block of blocks) {
        if (block.kind === "tool") {
          snapshot.push({ ...block });
          continue;
        }
        const visible = claudeVisibleText(block.text);
        const cut = interruptedProtocolStart(visible);
        const accepted = visible.slice(0, cut).trimEnd();
        if (accepted) {
          snapshot.push({ ...block, text: accepted });
        }
      }
      return snapshot;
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
