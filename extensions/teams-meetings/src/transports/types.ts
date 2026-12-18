import type {
  BrowserMeetingMode,
  BrowserMeetingPluginTypes,
} from "openclaw/plugin-sdk/meeting-plugin-entry";

export type TeamsMeetingsMode = BrowserMeetingMode;

export type TeamsMeetingsManualActionReason =
  | "teams-login-required"
  | "teams-admission-required"
  | "teams-permission-required"
  | "teams-audio-choice-required"
  | "teams-camera-required"
  | "teams-microphone-required"
  | "teams-session-conflict"
  | "browser-control-unavailable";

type TeamsMeetingsPluginTypes = BrowserMeetingPluginTypes<
  TeamsMeetingsManualActionReason,
  "teams-microphone-muted"
>;
export type TeamsMeetingsSpeechBlockedReason = TeamsMeetingsPluginTypes["SpeechBlockedReason"];
export type TeamsMeetingsTranscriptSnapshot = TeamsMeetingsPluginTypes["TranscriptSnapshot"];
export type TeamsMeetingsChromeHealth = TeamsMeetingsPluginTypes["ChromeHealth"];
