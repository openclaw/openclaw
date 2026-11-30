import { hashCliReseedPrompt } from "../agents/cli-runner/reseed-envelope.js";
import type { CliSessionReseedReceipt } from "../config/sessions/cli-session-binding.types.js";

export type ClaudeCliProjectEntry = {
  type?: unknown;
  subtype?: unknown;
  content?: unknown;
  summary?: unknown;
  timestamp?: unknown;
  uuid?: unknown;
  parentUuid?: unknown;
  logicalParentUuid?: unknown;
  compactMetadata?: { trigger?: unknown };
  isSidechain?: unknown;
  isMeta?: unknown;
  isCompactSummary?: unknown;
  isVisibleInTranscriptOnly?: unknown;
  origin?: unknown;
  message?: {
    role?: unknown;
    content?: unknown;
    model?: unknown;
    stop_reason?: unknown;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      cache_read_input_tokens?: unknown;
      cache_creation_input_tokens?: unknown;
    };
  };
};

// Claude keeps compact summaries and transcript-only rows as visible harness
// context. isMeta rows are private injections and never reach this projection.
export function isClaudeCliVisibleHarnessContext(entry: ClaudeCliProjectEntry): boolean {
  return entry.isCompactSummary === true || entry.isVisibleInTranscriptOnly === true;
}

export function resolveClaudeCliPromptTextCandidates(
  entry: ClaudeCliProjectEntry,
  content: string | unknown[],
): { text: string; blockIndex?: number }[] {
  if (entry.isMeta === true || isClaudeCliVisibleHarnessContext(entry)) {
    return [];
  }
  if (typeof content === "string") {
    return [{ text: content }];
  }
  if (
    content.some(
      (item) =>
        item !== null && typeof item === "object" && "type" in item && item.type === "tool_result",
    )
  ) {
    return [];
  }
  return content.flatMap((item, blockIndex) =>
    item !== null &&
    typeof item === "object" &&
    "type" in item &&
    item.type === "text" &&
    "text" in item &&
    typeof item.text === "string"
      ? [{ text: item.text, blockIndex }]
      : [],
  );
}

// Claude can commit the native summary before the CLI result reaches OpenClaw.
// Follow only the receipted first prompt, its reply, attachment links, and the
// manual compact boundary. A later turn with identical text is not evidence.
export function trackClaudeCompactionSeed(
  seed: Pick<CliSessionReseedReceipt, "promptHash" | "omittedAssistantId" | "omittedSummaryId">,
) {
  let inspectedPrompt = false;
  let phase: "prompt" | "reply" | "boundary" | undefined;
  let tip: string | undefined;
  let summaryId: string | undefined;
  return {
    observe(entry: ClaudeCliProjectEntry): boolean {
      if (entry.isSidechain === true || typeof entry.uuid !== "string" || !entry.uuid) {
        return false;
      }
      const id = entry.uuid;
      if (phase && entry.type === "attachment" && entry.parentUuid === tip) {
        tip = id;
      } else if (
        phase === "reply" &&
        entry.type === "system" &&
        entry.subtype === "compact_boundary" &&
        entry.compactMetadata?.trigger === "manual" &&
        entry.logicalParentUuid === tip
      ) {
        phase = "boundary";
        tip = id;
      } else if (entry.isMeta !== true && entry.type === "user" && entry.message?.role === "user") {
        if (entry.isCompactSummary === true) {
          if (phase === "boundary" && entry.parentUuid === tip) {
            summaryId = id;
            phase = undefined;
          }
          // A copied transcript may begin at the summary, without the seed chain.
          return id === (summaryId ?? seed.omittedSummaryId);
        }
        const content = entry.message.content;
        if (!inspectedPrompt && (typeof content === "string" || Array.isArray(content))) {
          const candidates = resolveClaudeCliPromptTextCandidates(entry, content);
          if (candidates.length) {
            inspectedPrompt = true;
            if (
              candidates.length === 1 &&
              hashCliReseedPrompt(candidates[0]!.text) === seed.promptHash
            ) {
              phase = "prompt";
              tip = id;
            }
          }
        }
      } else if (
        phase === "prompt" &&
        id === seed.omittedAssistantId &&
        entry.type === "assistant" &&
        entry.message?.role === "assistant" &&
        entry.message.model !== "<synthetic>" &&
        entry.parentUuid === tip
      ) {
        phase = "reply";
        tip = id;
        return true;
      }
      return false;
    },
    get summaryId() {
      return summaryId;
    },
  };
}
