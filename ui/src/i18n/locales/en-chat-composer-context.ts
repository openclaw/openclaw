import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { registerChatComposerEnglish } from "./en-chat-composer.ts";
import { en } from "./en.ts";

const shared = registerChatComposerEnglish.catalog.chat.composer.contextUsage;
const catalog = {
  chat: {
    composer: {
      contextUsage: {
        title: shared.title,
        percentUsed: shared.percentUsed,
        summary: shared.summary,
        contextWindow: "Context window",
        promptBudget: "Prompt budget",
        latestRun: "Latest run",
        promptCache: "Prompt cache",
        cacheWarmFor: "warm for {time}",
        cacheWarmUntil: "warm until {time}",
        cacheExpired: "expired",
        cacheWarmHint: "Prompt cache time left. Replies sent after it runs out cost more.",
        inputShort: "In",
        runInputExcludingCache: "In (excluding reported cache)",
        outputShort: "Out",
        costShort: "Cost",
        cacheShort: "Cache",
        cacheHitRate: "Prompt tokens read from cache",
        sessionTotal: "Session total",
        unpriced: "Unpriced",
        quotaAccountUnknown: "Quota account unknown",
        openUsage: "Open usage dashboard",
        resets: "Resets {time}",
        runsOut: "Runs out ~{time}",
        runsOutHint: "Runs out around {time} at this pace. Resets {reset}.",
        usageCredits: "Usage credits",
        budgetValue: "{used} of {limit}",
        limitFiveHour: "5-hour",
        limitWeekly: "Weekly",
        limitDaily: "Daily",
        limitHours: "{hours}-hour",
        compact: shared.compact,
        compacting: "Compacting",
        compactDescription: "Summarizes older messages to free up space.",
        compactAfterRun: "Available after this reply finishes.",
      },
    },
  },
} satisfies TranslationMap;

export const registerChatComposerContextEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
