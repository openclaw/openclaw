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
    resetPausedOne: "1 automation paused by the reset",
    resetPaused: "{count} automations paused by the reset",
    resetReview: "Review your automations",
    scriptOffer: "Can run as a script without the model",
    scriptOfferSavings: "Can run as a script and save about {count} tokens per run",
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
    modelAuthExpired: "Account needs attention: {providers}",
    authExpired: "Account needs attention",
    signInRequired: "Sign-in required",
    apiKeyRequired: "API key needs attention",
    signIn: "Sign in",
    updateApiKey: "Update API key",
    modelAuthExpiredState: "{status} · {time}",
    modelAuthExpiredWithScope: "{scope} · {status} · {time}",
    reconnect: "Review account",
    alerts: {
      modelAuthExpiredQuestion:
        "These model-provider credentials need attention:\n{facts}\nExplain what expired and how to re-authenticate them.",
    },
  },
} satisfies TranslationMap;

export const registerSidebarAttentionEnglish = Object.assign(
  () => {
    Object.assign(en.connection, enSidebarAttention.connection);
    en.attention = enSidebarAttention.attention;
  },
  { catalog: enSidebarAttention },
);
