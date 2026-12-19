import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSidebarAttention = {
  connection: {
    scopeUpgrade: {
      guidance: "Ask an admin to approve this browser in Devices.",
      roleGuidance: "Only admins can manage access. Ask an admin for access.",
      request: "Request admin",
      requesting: "Requesting admin access…",
      requestingAction: "Requesting…",
      pending:
        "Ask an admin to approve this browser in Devices or run {command} on the Gateway. Retry checks the same request. Cancel stops waiting.",
      retry: "Retry",
      cancel: "Cancel",
      rejected: "The admin access request wasn’t approved. Select Retry to request access again.",
      expired: "The admin access request expired. Select Retry to request access again.",
      error: "Couldn’t request admin access. Try again. {error}",
    },
  },
  attention: {
    dismissItem: "Dismiss {item}",
    dismissShown: "Dismiss shown",
    emptyTitle: "No requests or alerts yet.",
    issues: "Notifications",
    issueCount: "{count} notification",
    issueCountPlural: "{count} notifications",
    tabs: {
      label: "Notification categories",
      all: "All",
      approvals: "Approvals",
      mentions: "Mentions",
      system: "System",
    },
    gatewayHealth: {
      nodeTitle: "Gateway Node.js security patch",
      nodeDetail: "Running Node.js {version} · Upgrade recommended",
      nodeRecommendation: "Running {version} · Recommended {recommended}+",
      pluginsTitle: "Gateway plugin problems",
      pluginsDetail: "Some plugins failed or are unavailable",
      pluginsFact:
        "Check which plugins failed to load, stopped working, or could not be verified. Some features may be unavailable.",
      investigate: "Investigate",
      repair: "Guide me through a fix",
      investigateQuestion:
        "Investigate this Gateway alert using read-only checks. Verify the current state on the Gateway host, explain the impact and recommend next steps. Do not make changes or restart anything.\n{facts}",
      repairQuestion:
        "Guide me through fixing this Gateway alert. Verify the current state and installation method on the Gateway host first. Explain the safest steps and how to verify recovery. Ask for explicit approval before making any changes or restarting anything.\n{facts}",
    },
    resetPausedOne: "1 automation paused by the reset",
    resetPaused: "{count} automations paused by the reset",
    resetReview: "Review your automations",
    scriptOffer: "Can run as a script without the model",
    scriptOfferSavings: "Can run as a script and save about {count} tokens per run",
    promptOffer: "Has suggested instructions from its daily review",
    mentions: {
      from: "{sender} mentioned you",
      open: "Open",
      emptyTitle: "No mentions yet.",
      emptyBody: "When someone mentions you in a session, it appears here.",
      retention: "Mentions expire after 7 days.",
      notifications: "Notification settings",
      loading: "Loading mentions…",
      unavailable: "Sign in and connect to the Gateway to see your mentions.",
      refresh: "Refresh mentions",
      error: "Couldn’t update mentions. Refresh or try dismissing again.",
    },
    outbox: {
      conversation: "Conversation",
      failed: "Couldn’t send your message.",
      held: "Your message needs review",
      commandFailed: "Couldn’t complete your command.",
      review: "Review in chat",
      reviewShort: "Review",
      reviewHint: "Open the conversation to review it before trying again.",
      offline: "Disconnected",
      offlineHint: "Reconnect to the Gateway before trying again.",
    },
  },
} satisfies TranslationMap;

export const registerSidebarAttentionEnglish = Object.assign(
  () => {
    Object.assign(en.connection, enSidebarAttention.connection);
    Object.assign(en.attention, enSidebarAttention.attention);
  },
  { catalog: enSidebarAttention },
);
