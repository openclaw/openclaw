import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enSidebarAttention = {
  attention: {
    reefFriend: "Friend request from @{peer}",
    reefInbound: "Review message from @{peer}",
    reefOutbound: "Review message to @{peer}",
    reefInboundGroup: "{count} messages from @{peer} need review",
    reefOutboundGroup: "{count} messages to @{peer} need review",
    dismissItem: "Dismiss {item}",
    dismissShown: "Dismiss shown",
    emptyTitle: "No requests or alerts yet.",
    issues: "Notifications",
    issueCount: "{count} notification",
    issueCountPlural: "{count} notifications",
    newCount: "{count} new notification",
    newCountPlural: "{count} new notifications",
    newRow: "New",
    tabs: {
      label: "Notification categories",
      all: "All",
      approvals: "Approvals",
      mentions: "Mentions",
      plugins: "Plugins",
      system: "System",
    },
    gatewayHealth: {
      nodeTitle: "Gateway Node.js security patch",
      nodeDetail: "Running Node.js {version} · Upgrade recommended",
      nodeRecommendation: "Running {version} · Recommended {recommended}+",
      stateDiskTitle: "Gateway disk space is critical",
      stateDiskDetail: "{free} free on the state volume",
      stateDiskFact:
        "Check what’s using space on the Gateway state volume. Identify safe ways to free space without deleting sessions, backups, or configuration.",
      overloadTitle: "Gateway overload",
      overloadDetail: "High event loop load for at least 1 minute",
      overloadFact:
        "Check which work is delaying the Gateway event loop. Review active tasks and CPU usage before interrupting any work.",
      watcherTitle: "Configuration watcher failed",
      watcherDetail: "File changes may not take effect",
      watcherFact:
        "Check why the Gateway stopped watching its configuration file. Verify the file is accessible and watch limits aren’t exhausted.",
      channelAuth: "{channel} authentication failed",
      channelAuthDetail: "A configured credential is unavailable",
      channelAuthFact:
        "Check which {channel} accounts need authentication. Verify credential availability without printing secrets.",
      channelIngress: "{channel} can’t receive messages",
      channelIngressDetail: "Incoming message processing is unavailable",
      channelIngressFact:
        "Check the {channel} incoming message queue and storage access. Preserve pending messages and verify delivery after recovery.",
      channelRecovery: "{channel} recovery stopped",
      channelRecoveryDetail: "Automatic reconnect is no longer running",
      channelRecoveryFact:
        "Check why {channel} stopped reconnecting. Verify account access and the connection before retrying.",
      pluginsTitle: "Gateway plugin problems",
      pluginsDetail: "Some plugins failed or are unavailable",
      pluginsFact:
        "Check which plugins failed to load, stopped working, or could not be verified. Some features may be unavailable.",
      investigate: "Investigate",
      repair: "Plan a fix",
      investigateQuestion:
        "Investigate this Gateway alert using only read-only checks you’re authorized to run. Explain the impact and recommend next steps. If you can’t verify something, tell me what to check. Don’t make any changes.\n\n{alert}\n{facts}",
      repairQuestion:
        "Help me plan a fix for this Gateway alert. Use only authorized read-only checks. If you can’t verify something, tell me what to check. Outline the safest steps, risks, and how to verify recovery. Stop at the plan and wait for my separate approval before making any changes.\n\n{alert}\n{facts}",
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
    plugins: {
      open: "Open",
      mute: "Mute {plugin}",
      muted: "{plugin} is muted",
      unmute: "Unmute",
      unmutePlugin: "Unmute {plugin}",
      loading: "Loading plugin notifications…",
      refresh: "Refresh plugin notifications",
      error: "Couldn’t update plugin notifications. Refresh or try again.",
      emptyTitle: "Nothing from your plugins.",
      emptyBody: "Plugins can tell you here when they need you or have an update.",
    },
    outbox: {
      conversation: "Conversation",
      failed: "Couldn’t send your message.",
      held: "Your message needs review",
      heldGroup: "{count} of your messages need review",
      failedGroup: "Couldn’t send {count} messages.",
      commandFailedGroup: "Couldn’t complete {count} commands.",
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
  () => Object.assign(en.attention, enSidebarAttention.attention),
  { catalog: enSidebarAttention },
);
