import type { Model, ModelRequestHeaders, StreamFn } from "@openclaw/llm-core";
import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringChars,
} from "@openclaw/normalization-core/cjk-chars";
import {
  type AgentCoreCompletionRuntimeDeps,
  consumeAgentCoreStream,
  resolveAgentCoreCompleteFn,
} from "../../runtime-deps.js";
import type { AgentMessage } from "../../types.js";
import { convertToLlm } from "../messages.js";
import { projectSessionEntryMessage } from "../session/session.js";
import {
  type BranchSummaryResult,
  type SessionTreeEntry,
  BranchSummaryError,
  err,
  ok,
  type Result,
} from "../types.js";
import {
  createSummarizationContext,
  SUMMARIZATION_SYSTEM_PROMPT,
} from "./summarization-prompts.js";
import { buildSummaryCheckpointPrompt } from "./summary-checkpoint-prompt.js";
import {
  computeFileLists,
  createFileOps,
  extractFileOpsFromMessages,
  extractSummaryText,
  type FileOperations,
  formatFileOperations,
  mergeSummaryFileOperations,
  serializeConversation,
} from "./utils.js";

/** File-operation details stored on generated branch summary entries. */
export interface BranchSummaryDetails {
  /** Files read while exploring the summarized branch. */
  readFiles: string[];
  /** Files modified while exploring the summarized branch. */
  modifiedFiles: string[];
}

/** Prepared branch content for summarization. */
export interface BranchPreparation {
  /** Messages selected for the branch summary. */
  messages: AgentMessage[];
  /** File operations extracted from the branch. */
  fileOps: FileOperations;
  /** Estimated token count for selected messages. */
  totalTokens: number;
}

/** Minimal tree entry shape needed to compare two session branches. */
export interface BranchPathEntry {
  /** Stable entry id. */
  id: string;
  /** Parent entry id, or null for the session root. */
  parentId: string | null;
}

/** Branch entries selected after comparing old and target paths. */
export interface CollectBranchPathEntriesResult<TEntry extends BranchPathEntry> {
  /** Entries to summarize in chronological order. */
  entries: TEntry[];
  /** Deepest common ancestor between the previous leaf and target entry. */
  commonAncestorId: string | null;
}

/** Collect entries that should be summarized before navigating to a different session tree entry. */
export function collectEntriesForBranchSummaryFromBranches<TEntry extends BranchPathEntry>(
  oldBranch: readonly TEntry[],
  targetBranch: readonly TEntry[],
): CollectBranchPathEntriesResult<TEntry> {
  const oldPath = new Set(oldBranch.map((entry) => entry.id));
  const commonAncestorId = targetBranch.findLast((entry) => oldPath.has(entry.id))?.id ?? null;

  const firstSummarizedIndex =
    commonAncestorId === null
      ? 0
      : oldBranch.findIndex((entry) => entry.id === commonAncestorId) + 1;
  return { entries: oldBranch.slice(firstSummarizedIndex), commonAncestorId };
}

/** Prepare branch entries for summarization within an optional token budget. */
export function prepareBranchEntries(
  entries: SessionTreeEntry[],
  tokenBudget = 0,
): BranchPreparation {
  const messages: AgentMessage[] = [];
  const fileOps = createFileOps();
  const fileMessages: AgentMessage[] = [];
  let totalTokens = 0;
  for (const entry of entries) {
    if (entry.type === "branch_summary" && !entry.fromHook && entry.details) {
      mergeSummaryFileOperations(fileOps, entry.details as BranchSummaryDetails);
    }
  }
  for (const entry of entries.toReversed()) {
    const message = projectSessionEntryMessage(entry);
    if (!message) {
      continue;
    }
    fileMessages.push(message);

    // Budget the summary input, where tool output is bounded and reasoning is omitted.
    const rendered = serializeConversation(convertToLlm([message]));
    const tokens = rendered
      ? Math.ceil(
          (estimateStringChars(rendered) + (totalTokens > 0 ? 2 : 0)) / CHARS_PER_TOKEN_ESTIMATE,
        )
      : 0;
    if (tokenBudget > 0 && totalTokens + tokens > tokenBudget) {
      break;
    }

    messages.push(message);
    totalTokens += tokens;
  }

  extractFileOpsFromMessages(fileMessages.toReversed(), fileOps);
  return { messages: messages.toReversed(), fileOps, totalTokens };
}

const BRANCH_SUMMARY_PREAMBLE = `The user explored a different conversation branch before returning here.
Summary of that exploration:

`;

const BRANCH_SUMMARY_OUTPUT_TOKENS = 2048;
const REASONING_BRANCH_SUMMARY_OUTPUT_TOKENS = 8192;

const BRANCH_SUMMARY_PROMPT = buildSummaryCheckpointPrompt({
  introduction:
    "Create a structured summary of this conversation branch for context when returning later.",
  goal: "[What was the user trying to accomplish in this branch?]",
  constraints:
    '- [Any constraints, preferences, or requirements mentioned]\n- [Or "(none)" if none were mentioned]',
  inProgress: "- [ ] [Work that was started but not finished]",
  blocked: "- [Issues preventing progress, if any]",
  decisions: "- **[Decision]**: [Brief rationale]",
  nextSteps: "1. [What should happen next to continue this work]",
});

/** Generate a summary for abandoned branch entries. */
export async function generateBranchSummary(
  entries: SessionTreeEntry[],
  options: {
    model: Model;
    headers?: ModelRequestHeaders;
    runtime?: AgentCoreCompletionRuntimeDeps;
    streamFn?: StreamFn;
    customInstructions?: string;
    apiKey: string;
    signal: AbortSignal;
    /** Replace the default prompt with custom instructions instead of appending them. */
    replaceInstructions?: boolean;
    /** Tokens reserved for prompt and model output. Defaults to 16384. */
    reserveTokens?: number;
  },
): Promise<Result<BranchSummaryResult, BranchSummaryError>> {
  const {
    model,
    apiKey,
    headers,
    signal,
    customInstructions,
    replaceInstructions,
    reserveTokens = 16384,
  } = options;
  const instructions =
    replaceInstructions && customInstructions
      ? customInstructions
      : BRANCH_SUMMARY_PROMPT +
        (customInstructions ? `\n\nAdditional focus: ${customInstructions}` : "");
  const promptPrefix = "<conversation>\n";
  const promptSuffix = `\n</conversation>\n\n${instructions}`;
  const fixedInputTokens = Math.ceil(
    estimateStringChars(`${SUMMARIZATION_SYSTEM_PROMPT}${promptPrefix}${promptSuffix}`) /
      CHARS_PER_TOKEN_ESTIMATE,
  );
  const contextWindow = model.contextWindow || 128000;
  const defaultSummaryOutputTokens = model.reasoning
    ? REASONING_BRANCH_SUMMARY_OUTPUT_TOKENS
    : BRANCH_SUMMARY_OUTPUT_TOKENS;
  const maxSummaryOutputTokens = Math.min(
    defaultSummaryOutputTokens,
    Math.max(1, Math.floor(contextWindow / 4)),
    model.maxTokens > 0 ? model.maxTokens : defaultSummaryOutputTokens,
  );
  // Preserve usable caller reservations; only an impossible reservation may
  // fall back before its nonpositive budget disables history bounds entirely.
  const usableReserveTokens =
    reserveTokens < contextWindow ? reserveTokens : Math.floor(contextWindow / 2);
  const effectiveReserveTokens = Math.max(
    maxSummaryOutputTokens + fixedInputTokens,
    usableReserveTokens,
  );
  const tokenBudget = contextWindow - effectiveReserveTokens;
  if (tokenBudget <= 0) {
    return err(
      new BranchSummaryError(
        "summarization_failed",
        "Branch summary instructions and output reservation exceed the model context window.",
      ),
    );
  }

  const { messages, fileOps } = prepareBranchEntries(entries, tokenBudget);
  const conversationText = serializeConversation(convertToLlm(messages));
  if (!conversationText) {
    const hasVisibleHistory = entries.some((entry) => {
      const message = projectSessionEntryMessage(entry);
      return message && serializeConversation(convertToLlm([message])).length > 0;
    });
    if (hasVisibleHistory) {
      return err(
        new BranchSummaryError(
          "summarization_failed",
          "The latest branch content cannot fit beside the summary instructions and output. Reduce the focus instructions or select a larger context window.",
        ),
      );
    }
    return ok({ summary: "No content to summarize", readFiles: [], modifiedFiles: [] });
  }
  const promptText = `${promptPrefix}${conversationText}${promptSuffix}`;

  const context = createSummarizationContext(promptText);
  const streamOptions = { apiKey, headers, signal, maxTokens: maxSummaryOutputTokens };
  const response = options.streamFn
    ? await consumeAgentCoreStream(options.streamFn(model, context, streamOptions), options.runtime)
    : await resolveAgentCoreCompleteFn(options.runtime)(model, context, streamOptions);
  // Usage belongs to the completed provider request even when its summary is invalid.
  options.runtime?.internalUsageSink?.(response.usage);
  if (response.stopReason === "aborted") {
    return err(
      new BranchSummaryError("aborted", response.errorMessage || "Branch summary aborted"),
    );
  }
  if (response.stopReason === "error") {
    return err(
      new BranchSummaryError(
        "summarization_failed",
        `Branch summary failed: ${response.errorMessage || "Unknown error"}`,
      ),
    );
  }

  if (response.stopReason === "length") {
    return err(
      new BranchSummaryError(
        "summarization_failed",
        "Branch summary failed: summary truncated at the output token limit",
      ),
    );
  }

  const summaryText = extractSummaryText(response);
  if (summaryText === undefined) {
    return err(
      new BranchSummaryError(
        "summarization_failed",
        "Branch summary failed: model returned no summary text",
      ),
    );
  }

  const { readFiles, modifiedFiles } = computeFileLists(fileOps);
  return ok({
    summary: BRANCH_SUMMARY_PREAMBLE + summaryText + formatFileOperations(readFiles, modifiedFiles),
    readFiles,
    modifiedFiles,
  });
}
