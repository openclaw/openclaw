import { isContextOverflow } from "@openclaw/ai/internal/runtime";
import { resolveCompletionTokenReservation } from "@openclaw/ai/transports";
import {
  resolveClaudeFable5ModelIdentity,
  type Model,
  type ModelRequestHeaders,
  type SimpleStreamOptions,
  type StreamFn,
} from "@openclaw/llm-core";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringChars,
} from "@openclaw/normalization-core/cjk-chars";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { resolveAgentReasoningOption } from "../../reasoning.js";
import {
  type AgentCoreCompletionRuntimeDeps,
  consumeAgentCoreStream,
  resolveAgentCoreCompleteFn,
} from "../../runtime-deps.js";
import type { AgentMessage, ThinkingLevel } from "../../types.js";
import { convertToLlm } from "../messages.js";
import {
  CompactionError,
  err,
  InvalidSummaryOutputError,
  ok,
  SummaryOutputBudgetError,
  SummaryProviderError,
  type Result,
} from "../types.js";
import {
  createSummarizationContext,
  SUMMARIZATION_SYSTEM_PROMPT,
} from "./summarization-prompts.js";
import {
  extractSummaryText,
  MAX_SUMMARY_INPUT_CHARS,
  serializeConversationWithinBudget,
  type BoundedConversation,
} from "./utils.js";

// Margin for the chars-per-token heuristic and the provider's message framing.
const SUMMARY_WINDOW_SAFETY_MARGIN = 1.2;
const SUMMARY_FRAMING_TOKENS = 1_024;
const OMITTED_ENTRIES_INSTRUCTION =
  "Some conversation entries were left out of this input where marked. Do not guess what they said. Keep facts from the previous summary that the shown entries do not change.";

/**
 * Smallest conversation budget worth a model call when the history must be
 * sampled. Below it the summarizer window cannot hold a useful sample next to
 * the instructions, previous summary and output, so compaction fails and keeps
 * the history.
 */
const MIN_SUMMARY_INPUT_CHARS = 4_000;
/**
 * Provider plugins may still raise the output limit after this request is
 * sized (a minimum output floor, larger thinking budgets). A provider overflow
 * then halves the conversation budget, at most this many times, before
 * compaction fails without retrying the same request.
 */
const MAX_OVERFLOW_SHRINKS = 2;

export interface SummarizationCompletionParams {
  messages: AgentMessage[];
  prompt: string;
  customInstructions?: string;
  previousSummary?: string;
  model: Model;
  maxTokens: number;
  apiKey: string | undefined;
  headers?: ModelRequestHeaders;
  signal?: AbortSignal;
  thinkingLevel?: ThinkingLevel;
  streamFn?: StreamFn;
  runtime?: AgentCoreCompletionRuntimeDeps;
  errorLabel: string;
}

/** Runs one summarization completion and rejects failed or incomplete output. */
export async function runSummarizationCompletion(
  params: SummarizationCompletionParams,
): Promise<Result<string, CompactionError>> {
  let messages: ReturnType<typeof convertToLlm> | undefined;
  return await runSummarizationCompletionFromSource(params, (maxChars) => {
    messages ??= convertToLlm(params.messages);
    return serializeConversationWithinBudget(messages, maxChars);
  });
}

/** Instructions that follow the conversation; a warm request sends them after its own history. */
export function formatSummaryInstructions(params: {
  prompt: string;
  customInstructions?: string;
  previousSummary?: string;
}): string {
  let instructions = "";
  if (params.previousSummary) {
    instructions += `<previous-summary>\n${params.previousSummary}\n</previous-summary>\n\n`;
  }
  instructions += params.prompt;
  // SDK callers also pass generated policy here; the host bounds raw operator focus.
  if (params.customInstructions) {
    instructions += `\n\nAdditional focus: ${params.customInstructions}`;
  }
  return instructions;
}

/** @internal The host owns requests; a worker may render each budget from its captured source. */
export async function runSummarizationCompletionFromSource(
  params: Omit<SummarizationCompletionParams, "messages">,
  serialize: (maxChars: number) => BoundedConversation | Promise<BoundedConversation>,
): Promise<Result<string, CompactionError>> {
  const instructions = formatSummaryInstructions(params);
  const { model, thinkingLevel, maxTokens, signal, apiKey, headers } = params;
  const options: SimpleStreamOptions = { maxTokens, signal, apiKey, headers };
  const fableReasoning =
    (model.api === "anthropic-messages" || model.api === "bedrock-converse-stream") &&
    resolveClaudeFable5ModelIdentity(model) !== undefined;
  if ((model.reasoning || fableReasoning) && thinkingLevel) {
    options.reasoning = resolveAgentReasoningOption(model, thinkingLevel);
  }
  const completionTokens = resolveCompletionTokenReservation(model, maxTokens, options.reasoning);
  /**
   * Conversation budget for one summary request: the fixed cap, lowered when the
   * summarizer's own window cannot hold it next to the prompt and the largest
   * completion the transport may request.
   */
  const contextWindow = model.contextWindow ?? 0;
  let fullBudget: number;
  if (contextWindow <= 0) {
    fullBudget = MAX_SUMMARY_INPUT_CHARS;
  } else {
    const windowChars =
      ((contextWindow - completionTokens - SUMMARY_FRAMING_TOKENS) * CHARS_PER_TOKEN_ESTIMATE) /
      (SUMMARY_WINDOW_SAFETY_MARGIN * (params.runtime?.internalSummaryInputTokenScale ?? 1));
    const available = Math.floor(
      windowChars -
        estimateStringChars(SUMMARIZATION_SYSTEM_PROMPT) -
        estimateStringChars(`${instructions}\n\n${OMITTED_ENTRIES_INSTRUCTION}`),
    );
    fullBudget = Math.min(MAX_SUMMARY_INPUT_CHARS, available);
  }
  const budgetError = () =>
    err<string, CompactionError>(
      new SummaryOutputBudgetError(
        `${params.errorLabel} needs more room than ${model.provider}/${model.id} has: its ${model.contextWindow}-token window cannot hold the conversation next to the instructions, previous summary and ${completionTokens}-token output. Set agents.defaults.compaction.model to a model with a larger context window.`,
      ),
    );
  // A negative budget means the instructions alone overflow the window.
  if (fullBudget < 0) {
    return budgetError();
  }
  let conversationBudget = fullBudget;
  let response;
  for (let shrink = 0; ; shrink += 1) {
    if (signal?.aborted) {
      return err(new CompactionError("aborted", `${params.errorLabel} aborted`));
    }
    const rendered = serialize(conversationBudget);
    const conversation = isPromiseLike<BoundedConversation>(rendered) ? await rendered : rendered;
    // Source work may await another thread; cancellation must win before a paid request.
    if (signal?.aborted) {
      return err(new CompactionError("aborted", `${params.errorLabel} aborted`));
    }
    const sampled = conversation.omittedEntries > 0 || conversation.trimmedEntries > 0;
    // A history that fits is sent unchanged; only a sample needs the minimum room.
    if (sampled && conversationBudget < MIN_SUMMARY_INPUT_CHARS) {
      return budgetError();
    }
    const omissionNote =
      conversation.omittedEntries > 0 ? `${OMITTED_ENTRIES_INSTRUCTION}\n\n` : "";
    const prefix = "<conversation>\n";
    const context = createSummarizationContext(
      `${prefix}${conversation.text}\n</conversation>\n\n${omissionNote}${instructions}`,
      conversation.dataRanges?.map(({ start, end }) => ({
        start: prefix.length + start,
        end: prefix.length + end,
      })),
    );
    response = params.streamFn
      ? await consumeAgentCoreStream(
          params.streamFn(params.model, context, options),
          params.runtime,
        )
      : await resolveAgentCoreCompleteFn(params.runtime)(params.model, context, options);
    // Usage belongs to the completed provider request even when its summary is invalid.
    params.runtime?.internalUsageSink?.(response.usage);
    if (response.stopReason === "aborted" || !isContextOverflow(response, model.contextWindow)) {
      break;
    }
    // Caller cancellation is terminal; never start another request after it.
    if (signal?.aborted) {
      return err(new CompactionError("aborted", `${params.errorLabel} aborted`));
    }
    if (shrink >= MAX_OVERFLOW_SHRINKS) {
      return budgetError();
    }
    conversationBudget = Math.floor(
      Math.min(conversationBudget, estimateStringChars(conversation.text)) / 2,
    );
  }
  if (response.stopReason === "aborted") {
    return err(
      new CompactionError("aborted", response.errorMessage || `${params.errorLabel} aborted`),
    );
  }
  if (response.stopReason === "error") {
    return err(
      new SummaryProviderError(
        `${params.errorLabel} failed: ${response.errorMessage || "Unknown error"}`,
        response,
      ),
    );
  }

  const summary = extractSummaryText(response);
  if (summary === undefined) {
    if (response.stopReason === "length") {
      return err(
        new SummaryOutputBudgetError(
          `${params.errorLabel} failed: summary output budget (${maxTokens} tokens) was exhausted without visible text for ${model.provider}/${model.id} (model maxTokens: ${model.maxTokens}); set agents.defaults.compaction.thinkingLevel to "off" if supported, or use agents.defaults.compaction.model to select a model that can summarize within this budget`,
        ),
      );
    }
    return err(
      new InvalidSummaryOutputError(`${params.errorLabel} failed: model returned no summary text`),
    );
  }
  if (response.stopReason === "length") {
    return err(
      new InvalidSummaryOutputError(
        `${params.errorLabel} failed: summary truncated at the output token limit`,
      ),
    );
  }

  return ok(summary);
}
