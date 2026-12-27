import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import {
  browserTabKey,
  type BrowserTabSelection,
} from "../../components/browser/browser-target.ts";
import type { ToolCard } from "./chat-types.ts";
import { extractToolCardsCached, resolveToolCardOutcome } from "./tool-cards.ts";

function browserTabCardRevision(card: ToolCard): string | undefined {
  return card.callId ?? card.messageId ?? card.previewRevision;
}

const latestTabsByHistory = new WeakMap<
  readonly unknown[],
  { toolMessages: readonly unknown[]; latest: ReadonlyMap<string, BrowserTabSelection> }
>();
const emptyBrowserTabs: ReadonlyMap<string, BrowserTabSelection> = new Map();

const browserHistoryByHistory = new WeakMap<
  readonly unknown[],
  { toolMessages: readonly unknown[]; result: boolean }
>();

// Saved Claude Code chats keep the browser call but not the tab details of its
// result, so tab previews alone cannot tell that the browser was used.
export function hasBrowserToolHistory(
  messages: readonly unknown[],
  toolMessages: readonly unknown[],
): boolean {
  const cached = browserHistoryByHistory.get(messages);
  if (cached?.toolMessages === toolMessages) {
    return cached.result;
  }
  let result = false;
  outer: for (const source of [messages, toolMessages]) {
    for (const message of source) {
      if (!isRecord(message)) {
        continue;
      }
      for (const card of extractToolCardsCached(message)) {
        if (
          (card.args !== undefined || card.browserTab) &&
          unwrapToolCallForDisplay(card).name === "browser"
        ) {
          result = true;
          break outer;
        }
      }
    }
  }
  browserHistoryByHistory.set(messages, { toolMessages, result });
  return result;
}

export function latestBrowserTabCards(
  messages: readonly unknown[],
  toolMessages: readonly unknown[],
): ReadonlyMap<string, BrowserTabSelection> {
  const cached = latestTabsByHistory.get(messages);
  if (cached?.toolMessages === toolMessages) {
    return cached.latest;
  }
  let latest: Map<string, BrowserTabSelection> | undefined;
  for (const source of [messages, toolMessages]) {
    for (const message of source) {
      if (!isRecord(message)) {
        continue;
      }
      for (const card of extractToolCardsCached(message)) {
        const revision = browserTabCardRevision(card);
        if (card.browserTab && revision && resolveToolCardOutcome(card, false) === "succeeded") {
          const key = browserTabKey(card.browserTab);
          latest ??= new Map();
          latest.delete(key);
          latest.set(key, { tab: card.browserTab, revision });
        }
      }
    }
  }
  const result = latest ?? emptyBrowserTabs;
  latestTabsByHistory.set(messages, { toolMessages, latest: result });
  return result;
}
