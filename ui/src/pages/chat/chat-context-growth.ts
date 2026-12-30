import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptArtifactProvider } from "../../../../packages/agent-core/src/harness/session/transcript-model.js";
import type { ToolCard } from "../../lib/chat/chat-types.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { isContextCompactionMessage } from "./chat-progress.ts";
import { createTranscriptMemo } from "./components/chat-transcript-memo.ts";

type ContextGrowthStep = { source: object; cards: ToolCard[]; tokens: number };
type ContextGrowth = ReadonlyMap<string, { tokens: number; shared: boolean }>;
const growthIndex = createTranscriptMemo<ContextGrowth>();

/** Prompt size of the request that produced a reply, from its recorded context snapshot. */
export function promptTokens(message: Record<string, unknown>): number | undefined {
  const context = asNullableRecord(asNullableRecord(message.usage)?.contextUsage);
  return context?.state === "available" && typeof context.promptTokens === "number"
    ? context.promptTokens
    : undefined;
}

export function contextGrowthSteps(messages: readonly unknown[]) {
  let steps: ContextGrowthStep[] = [];
  let latestStart = 0;
  let open: { source: object; cards: ToolCard[]; prompt: number } | undefined;
  for (const message of messages) {
    const record = asNullableRecord(message);
    if (
      asNullableRecord(record?.["__openclaw"])?.kind === "compaction" ||
      isContextCompactionMessage(message)
    ) {
      steps = [];
      latestStart = 0;
      open = undefined;
    } else if (record?.role === "user") {
      open = undefined;
      latestStart = steps.length;
    } else if (record?.role === "assistant" && !isTranscriptArtifactProvider(record.provider)) {
      // A transcript notice made no model call, so growth spans it.
      const prompt = promptTokens(record);
      if (prompt === undefined) {
        open = undefined;
        continue;
      }
      if (open && prompt > open.prompt) {
        steps.push({ source: open.source, cards: open.cards, tokens: prompt - open.prompt });
      }
      const cards = extractToolCardsCached(message).filter((card) => card.callId);
      open = cards.length ? { source: record, cards, prompt } : undefined;
    }
  }
  return { steps, latestStart };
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
    for (const step of contextGrowthSteps(messages).steps) {
      for (const card of step.cards) {
        if (!reused.has(card.callId!)) {
          growth.set(card.callId!, { tokens: step.tokens, shared: step.cards.length > 1 });
        }
      }
    }
    return growth;
  });
}
