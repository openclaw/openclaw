import type {
  BrowserMeetingMode,
  BrowserMeetingPluginTypes,
} from "openclaw/plugin-sdk/meeting-plugin-entry";

export type SlackHuddlesMode = BrowserMeetingMode;

export type SlackHuddlesManualActionReason =
  | "slack-login-required"
  | "slack-admission-required"
  | "slack-permission-required"
  | "slack-audio-choice-required"
  | "slack-camera-required"
  | "slack-microphone-required"
  | "slack-confirmation-required"
  | "slack-huddle-not-active"
  | "slack-session-conflict"
  | "browser-control-unavailable";

type SlackHuddlesPluginTypes = BrowserMeetingPluginTypes<
  SlackHuddlesManualActionReason,
  "slack-microphone-muted"
>;
export type SlackHuddlesSpeechBlockedReason = SlackHuddlesPluginTypes["SpeechBlockedReason"];
export type SlackHuddlesTranscriptSnapshot = SlackHuddlesPluginTypes["TranscriptSnapshot"];
export type SlackHuddlesChromeHealth = SlackHuddlesPluginTypes["ChromeHealth"];
