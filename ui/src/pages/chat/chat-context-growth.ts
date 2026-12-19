import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { ToolCard } from "../../lib/chat/chat-types.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { isContextCompactionMessage } from "./chat-progress.ts";
import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";

export type ContextGrowthStep = { cards: ToolCard[]; tokens: number; latest: boolean };
type ContextGrowth = ReadonlyMap<string, { tokens: number; shared: boolean }>;
const growthIndex = createTranscriptMemo<ContextGrowth>();

/** Prompt size of the request that produced a reply, as its usage reports it. */
export function promptTokens(message: Record<string, unknown>): number | undefined {
  const usage = asNullableRecord(message.usage);
  const context = asNullableRecord(usage?.contextUsage);
  if (context) {
    return context.state === "available" && typeof context.promptTokens === "number"
      ? context.promptTokens
      : undefined;
  }
  // Estimate for replies saved without contextUsage; goes with follow-up f-reply-context-usage.
  const count = (key: string) => (typeof usage?.[key] === "number" ? usage[key] : 0);
  return count("input") + count("cacheRead") + count("cacheWrite") || undefined;
}

export function contextGrowthSteps(messages: readonly unknown[]): ContextGrowthStep[] {
  let steps: ContextGrowthStep[] = [];
  let open: { cards: ToolCard[]; prompt: number } | undefined;
  for (const message of messages) {
    const record = asNullableRecord(message);
    if (
      asNullableRecord(record?.["__openclaw"])?.kind === "compaction" ||
      isContextCompactionMessage(message)
    ) {
      steps = [];
      open = undefined;
    } else if (record?.role === "user") {
      open = undefined;
      for (const step of steps) {
        step.latest = false;
      }
    } else if (record?.role === "assistant" && !isTranscriptArtifactProvider(record.provider)) {
      // A transcript notice made no model call, so growth spans it.
      const prompt = promptTokens(record);
      if (prompt === undefined) {
        open = undefined;
        continue;
      }
      if (open && prompt > open.prompt) {
        steps.push({ cards: open.cards, tokens: prompt - open.prompt, latest: true });
      }
      const cards = extractToolCardsCached(message).filter((card) => card.callId);
      open = cards.length ? { cards, prompt } : undefined;
    }
  }
  return steps;
}

export function indexContextGrowth(messages: readonly unknown[]): ContextGrowth {
  return growthIndex(messages, [], () => {
    const seen = new Set<string>();
    const reused = new Set<string>();
    for (const message of messages) {
      if (asNullableRecord(message)?.role !== "assistant") {
        continue;
      }
      for (const callId of new Set(extractToolCardsCached(message).map((card) => card.callId))) {
        if (!callId) {
          continue;
        }
        if (seen.has(callId)) {
          reused.add(callId);
        }
        seen.add(callId);
      }
    }
    const growth = new Map<string, { tokens: number; shared: boolean }>();
    for (const step of contextGrowthSteps(messages)) {
      for (const card of step.cards) {
        if (!reused.has(card.callId!)) {
          growth.set(card.callId!, { tokens: step.tokens, shared: step.cards.length > 1 });
        }
      }
    }
    return growth;
  });
}
