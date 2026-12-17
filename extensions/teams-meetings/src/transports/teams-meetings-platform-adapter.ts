import {
  MeetingPlatformAdapter,
  type MeetingBrowserJoinSession,
} from "openclaw/plugin-sdk/meeting-runtime";
import { teamsMeetingPageScripts } from "./teams-meetings-page-scripts.js";
import {
  isRecoverableTeamsMeetingTab,
  isSameTeamsMeetingUrl,
  normalizeTeamsMeetingUrl,
  normalizeTeamsMeetingUrlForReuse,
} from "./teams-meetings-urls.js";
import type {
  TeamsMeetingsChromeHealth,
  TeamsMeetingsMode,
  TeamsMeetingsTranscriptSnapshot,
} from "./types.js";

export const TEAMS_MEETINGS_PLATFORM_ADAPTER = MeetingPlatformAdapter.create<
  MeetingBrowserJoinSession<TeamsMeetingsMode>,
  TeamsMeetingsMode,
  TeamsMeetingsChromeHealth,
  TeamsMeetingsTranscriptSnapshot
>({
  id: "teams-meetings",
  displayName: "Microsoft Teams meetings",
  browserLabel: "Teams meeting",
  logScope: "[teams-meetings]",
  agentConsult: MeetingPlatformAdapter.createDefaultAgentConsult(
    "a private Microsoft Teams meeting",
  ),
  session: {
    idPrefix: "teams_meeting",
    participantIdentity: (transport) =>
      transport === "chrome-node"
        ? "Microsoft Teams guest in Chrome on a paired node"
        : "Microsoft Teams guest in the OpenClaw Chrome profile",
  },
  nodeCommandName: "teamsmeetings.chrome",
  nodeConfigPath: "plugins.entries.teams-meetings.config.chromeNode.node",
  urls: {
    validateAndNormalize: normalizeTeamsMeetingUrl,
    normalizeForReuse: normalizeTeamsMeetingUrlForReuse,
    isSameMeeting: isSameTeamsMeetingUrl,
    isRecoverableTab: isRecoverableTeamsMeetingTab,
  },
  ...MeetingPlatformAdapter.createBrowserAdapterOptions({
    displayName: "Teams",
    transcriptDisplayName: "Microsoft Teams",
    manualActionReasonPrefix: "teams",
    retryCaptions: true,
    unavailableMessage:
      "Open the OpenClaw browser profile, finish the Teams sign-in, admission, or permission prompt, then retry.",
    origin: (meetingUrl) => {
      try {
        const origin = new URL(meetingUrl).origin;
        return origin === "https://teams.microsoft.com" || origin === "https://teams.live.com"
          ? origin
          : undefined;
      } catch {
        return undefined;
      }
    },
    scripts: teamsMeetingPageScripts,
  }),
});
