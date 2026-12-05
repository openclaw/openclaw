import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

// Keep the existing key namespace for translated wiki copy.
const enDreaming = {
  dreaming: {
    wiki: {
      previewFallbackTitle: "Wiki page",
      close: "Close",
      loadingPage: "Loading wiki page…",
      insightsTab: "Imported insights",
      wikiTab: "Memory wiki",
      insightsExplainer:
        "Imported conversations by topic, to review before any of it becomes durable memory.",
      wikiExplainer:
        "Compiled pages, claims, open questions, and contradictions the system can search.",
      knowledgeExplainer: "Browse this agent’s Knowledge records and review compiled wiki pages.",
      searchKnowledge: "Search Knowledge records",
      browseKnowledge: "Browse Knowledge",
      loadingInsights: "Loading imported insights…",
      noInsights: "No imported insights yet",
      noInsightsHint:
        "Run a ChatGPT import with apply to surface clustered imported insights here.",
      candidateSignals: "Potentially useful signals",
      corrections: "Corrections or revisions",
      importDetails: "Import details",
      startedWith: "Started with:",
      endedOn: "Ended on:",
      messages: "Messages:",
      riskReasons: "Risk reasons:",
      labels: "Labels:",
      openSourcePage: "Open source page",
      loadingWiki: "Loading memory wiki…",
      emptyWiki: "No compiled wiki pages yet",
      noCards: "No overview cards yet",
      claims: "Claims",
      openQuestions: "Open questions",
      contradictions: "Contradictions",
      pageDetails: "Page details",
      wikiPage: "Wiki page:",
      id: "Id:",
      openWikiPage: "Open wiki page",
      unavailable: "Memory wiki is not enabled",
      unavailablePluginPrefix: "Imported insights and the memory wiki come from the bundled",
      unavailablePluginSuffix: "plugin.",
      enablePrefix: "Enable",
      enableSuffix: ", then refresh.",
      openConfig: "Open config",
      counts: {
        pageOne: "{count} page",
        pages: "{count} pages",
        claimRowOne: "{count} claim row",
        claimRows: "{count} claim rows",
        openQuestionOne: "{count} open question",
        openQuestions: "{count} open questions",
        contradictionOne: "{count} contradiction",
        contradictions: "{count} contradictions",
        chatOne: "{count} conversation",
        chats: "{count} conversations",
        sensitive: "{count} sensitive",
        signalOne: "{count} signal",
        signals: "{count} signals",
        messages: "{count} messages",
        userMessages: "{count} user",
        assistantMessages: "{count} assistant",
      },
      sectionPageSummary: "{label}: {count}",
      questionCountOnPages: "{questionCount} on {pageCount}",
      risk: {
        needsReview: "needs review",
        low: "low risk",
        medium: "medium risk",
        high: "high risk",
        unknown: "unknown risk",
      },
      pageNotFound: "No wiki page found for {lookup}.",
      previewTruncated: "Showing the first chunk of this page.",
      previewTruncatedWithTotal: "Showing the first chunk of this page ({count} total lines).",
      boundedResults: "Showing the newest {returned} of {total} items.",
      withheldDigestOne: "{count} digest was withheld pending review.",
      withheldDigests: "{count} digests were withheld pending review.",
      noContent: "No wiki content available.",
    },
  },
} satisfies TranslationMap;

export const registerDreamingEnglish = Object.assign(
  () => {
    en.dreaming = enDreaming.dreaming;
  },
  { catalog: enDreaming },
);
