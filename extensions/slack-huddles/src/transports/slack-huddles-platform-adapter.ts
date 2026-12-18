import {
  MeetingPlatformAdapter,
  type MeetingBrowserJoinSession,
} from "openclaw/plugin-sdk/meeting-runtime";
import { slackHuddlePageScripts } from "./slack-huddles-page-scripts.js";
import {
  isRecoverableSlackHuddleTab,
  isSameSlackHuddleUrl,
  normalizeSlackHuddleUrl,
  normalizeSlackHuddleUrlForReuse,
} from "./slack-huddles-urls.js";
import type {
  SlackHuddlesChromeHealth,
  SlackHuddlesMode,
  SlackHuddlesTranscriptSnapshot,
} from "./types.js";

export const SLACK_HUDDLES_PLATFORM_ADAPTER = MeetingPlatformAdapter.create<
  MeetingBrowserJoinSession<SlackHuddlesMode>,
  SlackHuddlesMode,
  SlackHuddlesChromeHealth,
  SlackHuddlesTranscriptSnapshot
>({
  id: "slack-huddles",
  displayName: "Slack huddles",
  browserLabel: "Slack huddle",
  logScope: "[slack-huddles]",
  agentConsult: MeetingPlatformAdapter.createDefaultAgentConsult("a private Slack huddle"),
  session: {
    idPrefix: "slack_huddle",
    participantIdentity: (transport) =>
      transport === "chrome-node"
        ? "Slack user in Chrome on a paired node"
        : "Slack user in the OpenClaw Chrome profile",
  },
  nodeCommandName: "slackhuddles.chrome",
  nodeConfigPath: "plugins.entries.slack-huddles.config.chromeNode.node",
  urls: {
    validateAndNormalize: normalizeSlackHuddleUrl,
    normalizeForReuse: normalizeSlackHuddleUrlForReuse,
    isSameMeeting: isSameSlackHuddleUrl,
    isRecoverableTab: isRecoverableSlackHuddleTab,
  },
  ...MeetingPlatformAdapter.createBrowserAdapterOptions({
    displayName: "Slack huddle",
    manualActionReasonPrefix: "slack",
    retryCaptions: false,
    unavailableMessage:
      "Open the OpenClaw browser profile, finish Slack sign-in, admission, or permission prompt, then retry.",
    origin: (meetingUrl) =>
      normalizeSlackHuddleUrlForReuse(meetingUrl) ? "https://app.slack.com" : undefined,
    scripts: slackHuddlePageScripts,
  }),
});
