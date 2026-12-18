import type {
  BrowserMeetingMode,
  BrowserMeetingPluginTypes,
} from "openclaw/plugin-sdk/meeting-plugin-entry";

export type ZoomMeetingsMode = BrowserMeetingMode;

export type ZoomMeetingsManualActionReason =
  | "zoom-login-required"
  | "zoom-admission-required"
  | "zoom-permission-required"
  | "zoom-audio-choice-required"
  | "zoom-camera-required"
  | "zoom-microphone-required"
  | "zoom-passcode-required"
  | "zoom-captcha-required"
  | "zoom-session-conflict"
  | "browser-control-unavailable";

type ZoomMeetingsPluginTypes = BrowserMeetingPluginTypes<
  ZoomMeetingsManualActionReason,
  "zoom-microphone-muted",
  { meetingEnded?: boolean }
>;
export type ZoomMeetingsSpeechBlockedReason = ZoomMeetingsPluginTypes["SpeechBlockedReason"];
export type ZoomMeetingsTranscriptSnapshot = ZoomMeetingsPluginTypes["TranscriptSnapshot"];
export type ZoomMeetingsChromeHealth = ZoomMeetingsPluginTypes["ChromeHealth"];
