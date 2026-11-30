import { hashCliReseedPrompt } from "../agents/cli-runner/reseed-envelope.js";
import type { InternalCliSessionReseedReceipt as CliSessionReseedReceipt } from "../config/sessions/cli-session-binding.types.js";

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
    id?: unknown;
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
  let responseId: string | undefined;
  const parts = new Set<string>();
  let confirmedReply = false;
  let summaryId: string | undefined;
  return {
    observe(entry: ClaudeCliProjectEntry) {
      const id = entry.uuid;
      if (entry.isSidechain === true || typeof id !== "string" || !id) {
        return;
      }
      if (phase && entry.type === "attachment" && entry.parentUuid === tip) {
        tip = id;
      } else if (
        phase === "prompt" &&
        entry.type === "assistant" &&
        entry.message?.role === "assistant" &&
        entry.message.model !== "<synthetic>" &&
        entry.parentUuid === tip
      ) {
        // Claude can split one Messages API response into separate native rows. Only
        // suppress its parts once the chain reaches the exact saved terminal UUID.
        const msgId = entry.message.id;
        if (
          (responseId && msgId !== responseId) ||
          (id !== seed.omittedAssistantId && (typeof msgId !== "string" || !msgId))
        ) {
          phase = undefined;
          return;
        }
        if (typeof msgId === "string") {
          responseId = msgId;
        }
        parts.add(id);
        tip = id;
        if (id === seed.omittedAssistantId) {
          confirmedReply = true;
          phase = "reply";
        }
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
          return;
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
      }
    },
    omits(entry: ClaudeCliProjectEntry) {
      if (typeof entry.uuid !== "string" || entry.isSidechain === true) {
        return false;
      }
      if (entry.type === "assistant") {
        return confirmedReply && parts.has(entry.uuid);
      }
      // A copied transcript may begin at the summary, without the seed chain.
      return (
        entry.type === "user" &&
        entry.isCompactSummary === true &&
        entry.uuid === (summaryId ?? seed.omittedSummaryId)
      );
    },
    get complete() {
      return inspectedPrompt && phase === undefined;
    },
    get summaryId() {
      return summaryId;
    },
  };
}
