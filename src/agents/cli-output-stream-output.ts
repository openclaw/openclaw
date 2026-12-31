import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import type {
  CliJsonlStreamingParserOptions,
  CliOutput,
  CliPreToolText,
} from "./cli-output-contracts.js";
import { claudeVisibleText } from "./cli-output-events.js";
import { isGeminiStreamJsonDialect, supportsCliJsonlToolEvents } from "./cli-output-records.js";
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

type InterruptedClaudeSegment = { segmentStart: number; preToolText?: CliPreToolText[] };

type ParsedOutput = CliOutput & { partialOutputRejected?: true };

export function resolveCliStreamOutput(
  state: StreamOutputState & {
    output: CliOutput | null;
    parseErrorText: string;
    diagnosticUsage?: CliOutput["diagnosticUsage"];
    pendingNativeText?: string;
    interrupted?: InterruptedClaudeSegment;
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
  const current =
    state.interrupted && !output?.errorText && !output?.terminalFailure
      ? resolveInterruptedClaudeOutput(state, output, state.interrupted)
      : (output ?? resolveIncompleteCliStreamOutput(state));
  const pending = claudeVisibleText(state.pendingNativeText ?? "");
  return current && (diagnosticUsage || pending)
    ? {
        ...current,
        ...(diagnosticUsage ? { diagnosticUsage } : {}),
        ...(pending ? { pendingNativeText: pending } : {}),
      }
    : current;
}

function resolveInterruptedClaudeOutput(
  state: StreamOutputState,
  output: CliOutput | null,
  { segmentStart, preToolText }: InterruptedClaudeSegment,
): ParsedOutput | null {
  if (output && !state.assistantText.trim()) {
    return output;
  }
  const partial = resolveIncompleteCliStreamOutput(state);
  if (!partial || partial.errorText || partial.terminalFailure) {
    return partial;
  }
  if (!output && !preToolText?.length) {
    return partial;
  }
  const previous = output?.streamedTextParts ?? output?.textParts ?? [];
  const offset = previous.reduce((length, part) => length + part.length + 2, 0) - segmentStart;
  const narration: CliPreToolText[] = [];
  for (const part of preToolText ?? []) {
    if (part.offset >= segmentStart) {
      narration.push(offset ? { ...part, offset: part.offset + offset } : part);
    }
  }
  return withCliRawFinalText(
    {
      ...output,
      ...partial,
      text: output?.text ? [output.text, partial.text].join("\n\n") : partial.text,
      ...(output?.textParts && { textParts: [...output.textParts, partial.text] }),
      ...(narration.length && {
        streamedTextParts: [...previous, state.assistantText],
        preToolText: [...(output?.preToolText ?? []), ...narration],
      }),
    },
    state.finalStreamedMessageText(),
  );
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
        return {
          ...partialOutput,
          text: "",
          errorText: CLAUDE_INTERRUPTED_RAW_TOOL_PROTOCOL_ERROR,
          partialOutputRejected: true,
        };
      }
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
