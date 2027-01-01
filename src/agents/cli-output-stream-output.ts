import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import type { CliJsonlStreamingParserOptions, CliOutput } from "./cli-output-contracts.js";
import { isGeminiStreamJsonDialect, supportsCliJsonlToolEvents } from "./cli-output-records.js";
import { appendCliResultText, withCliRawFinalText } from "./cli-output-results.js";

export const CLI_STREAM_JSON_MISSING_RESULT_ERROR =
  "CLI stream-json output ended without a result event.";

const CLAUDE_INTERRUPTED_RAW_TOOL_PROTOCOL_ERROR =
  "Claude CLI interrupted during raw tool protocol.";

type StreamOutputState = {
  params: CliJsonlStreamingParserOptions;
  texts: readonly string[];
  assistantText: string;
  afterRejection: boolean;
  restart?: boolean;
  pendingNativeText?: string;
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

export function resolveCliStreamOutput(
  state: StreamOutputState & {
    output: CliOutput | null;
    parseErrorText: string;
    diagnosticUsage?: CliOutput["diagnosticUsage"];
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
  let current = output ?? resolveIncompleteCliStreamOutput(state);
  if (output && state.restart && state.assistantText) {
    const tail = resolveIncompleteCliStreamOutput(state)?.text;
    current = tail ? { ...output, ...appendCliResultText(output, tail) } : output;
  }
  const pending = state.pendingNativeText?.trimEnd();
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
    const codeRegions = findCodeRegions(text);
    for (const match of text.matchAll(/(?:^|\n)[ \t]*<(?:invoke|parameter)(?=[\s/>]|$)/gu)) {
      if (!isInsideCode(match.index + match[0].lastIndexOf("<"), codeRegions)) {
        if (state.restart) {
          state.pendingNativeText = state.pendingNativeText?.slice(0, match.index - text.length);
          const prefix = text.slice(0, match.index).trim();
          if (prefix) {
            return { ...partialOutput, text: prefix };
          }
        }
        return {
          ...partialOutput,
          text: "",
          errorText: CLAUDE_INTERRUPTED_RAW_TOOL_PROTOCOL_ERROR,
          partialOutputRejected: true,
        };
      }
    }
    const split = text.length - (state.pendingNativeText?.length ?? 0);
    if (state.restart && resumeCheckpointId && split > 0 && isInsideCode(split, codeRegions)) {
      state.pendingNativeText = undefined;
      const coveredNativeReplies: [string, string][] = [[resumeCheckpointId, text.slice(0, split)]];
      return settle({ ...partialOutput, resumeCheckpointId, coveredNativeReplies });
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
