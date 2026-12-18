import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  MeetingPlatformAdapter,
  type MeetingBrowserJoinSession,
} from "openclaw/plugin-sdk/meeting-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { asRecord, filterStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { GoogleMeetConfig, GoogleMeetMode } from "../config.js";
import { normalizeMeetUrl } from "../meet-url.js";
import { createMeetWithBrowserProxyOnNode } from "./chrome-create.js";
import { meetTranscriptScript } from "./google-meet-caption-scripts.js";
import {
  meetAudioCaptureScript,
  meetLeaveScript,
  meetStatusScript,
} from "./google-meet-page-scripts.js";
import { GOOGLE_MEET_NODE_COMMAND } from "./google-meet-platform-constants.js";
import {
  forceMeetEnglishUi,
  isEnglishMeetTab,
  isRecoverableMeetTab,
  isSameMeetUrlForReuse,
  normalizeMeetUrlForReuse,
  readMeetAuthUser,
} from "./google-meet-urls.js";
import { buildMeetDtmfSequence, normalizeDialInNumber, prefixDtmfWait } from "./twilio.js";
import type { GoogleMeetChromeHealth, GoogleMeetTranscriptSnapshot } from "./types.js";

type GoogleMeetDialInParams = {
  dialInNumber?: string;
  defaultDialInNumber?: string;
  pin?: string;
  defaultPin?: string;
  dtmfSequence?: string;
  defaultDtmfSequence?: string;
  dtmfDelayMs: number;
};

type GoogleMeetDialInPlan = {
  number?: string;
  pin?: string;
  dtmfSequence?: string;
};

export const GOOGLE_MEET_PLATFORM_ADAPTER = MeetingPlatformAdapter.create<
  MeetingBrowserJoinSession<GoogleMeetMode>,
  GoogleMeetMode,
  GoogleMeetChromeHealth,
  GoogleMeetTranscriptSnapshot,
  { runtime: PluginRuntime; config: GoogleMeetConfig },
  Awaited<ReturnType<typeof createMeetWithBrowserProxyOnNode>>,
  GoogleMeetDialInParams,
  GoogleMeetDialInPlan
>({
  id: "google-meet",
  displayName: "Google Meet",
  browserLabel: "Meet",
  logScope: "[google-meet]",
  agentConsult: MeetingPlatformAdapter.createDefaultAgentConsult("a private Google Meet"),
  session: {
    idPrefix: "meet",
    participantIdentity: (transport) =>
      transport === "twilio"
        ? "Twilio phone participant"
        : transport === "chrome-node"
          ? "signed-in Google Chrome profile on a paired node"
          : "signed-in Google Chrome profile",
  },
  nodeCommandName: GOOGLE_MEET_NODE_COMMAND,
  nodeConfigPath: "plugins.entries.google-meet.config.chromeNode.node",
  urls: {
    validateAndNormalize: normalizeMeetUrl,
    normalizeForReuse: normalizeMeetUrlForReuse,
    isSameMeeting: isSameMeetUrlForReuse,
    buildJoinUrl: (session) => forceMeetEnglishUi(session.url),
    accountHint: readMeetAuthUser,
    isPreferredJoinUrl: isEnglishMeetTab,
    isRecoverableTab: isRecoverableMeetTab,
    localeAction: (tab) => {
      if (!normalizeMeetUrlForReuse(tab.url) || isEnglishMeetTab(tab.url)) {
        return undefined;
      }
      return {
        category: "locale-required",
        reason: "meet-locale-required",
        message:
          "The existing Meet tab is not pinned to English. Open the meeting with ?hl=en, then retry recovery.",
      };
    },
  },
  ...MeetingPlatformAdapter.createBrowserAdapterOptions<
    GoogleMeetMode,
    GoogleMeetChromeHealth,
    GoogleMeetTranscriptSnapshot
  >({
    displayName: "Meet",
    transcriptDisplayName: "Google Meet",
    manualActionReasonPrefix: "meet",
    manualActionReasons: {
      "google-login-required": "login-required",
      "meet-locale-required": "locale-required",
    },
    retryCaptions: false,
    shouldRetryJoinStatus: (health) =>
      health.inCall === true &&
      health.manualAction?.reason === "meet-audio-choice-required" &&
      (health.audioInputRouted !== true || health.audioOutputRouted !== true),
    unavailableMessage:
      "Open the OpenClaw browser profile, finish Google Meet login, admission, or permission prompts, then retry.",
    origin: () => "https://meet.google.com",
    permissions: ["audioCapture", "videoCapture"],
    permissionNotes: ({ allowMicrophone, error, result }) => {
      if (!allowMicrophone) {
        return ["Observe-only mode skips Meet microphone/camera permission grants."];
      }
      if (error) {
        return [
          `Could not grant Meet media permissions automatically: ${formatErrorMessage(error)}`,
        ];
      }
      const unsupportedPermissions = filterStringEntries(asRecord(result).unsupportedPermissions);
      const notes = ["Granted Meet microphone/camera permissions through browser control."];
      if (unsupportedPermissions.includes("speakerSelection")) {
        notes.push("Chrome did not accept the optional Meet speaker-selection permission.");
      }
      return notes;
    },
    scripts: {
      audioCapture: meetAudioCaptureScript,
      status: (params) =>
        meetStatusScript({
          allowMicrophone: params.allowMicrophone,
          autoJoin: params.autoJoin,
          captionSessionId: params.meetingSessionId,
          captureCaptions: params.captureCaptions,
          guestName: params.guestName,
          readOnly: params.readOnly,
        }),
      leaveUrl: meetLeaveScript,
      transcript: meetTranscriptScript,
    },
    statusFields: (parsed) => ({
      leaveReason: typeof parsed.leaveReason === "string" ? parsed.leaveReason : undefined,
    }),
  }),
  create: {
    browser: createMeetWithBrowserProxyOnNode,
  },
  dialIn: {
    buildPlan: (params) => {
      const number = normalizeDialInNumber(params.dialInNumber ?? params.defaultDialInNumber);
      const pin = params.pin ?? params.defaultPin;
      const rawDtmfSequence = buildMeetDtmfSequence({
        pin,
        dtmfSequence: params.dtmfSequence ?? params.defaultDtmfSequence,
      });
      const dtmfSequence =
        params.dtmfSequence || params.defaultDtmfSequence
          ? rawDtmfSequence
          : prefixDtmfWait(rawDtmfSequence, params.dtmfDelayMs);
      return { number, pin, dtmfSequence };
    },
  },
});
