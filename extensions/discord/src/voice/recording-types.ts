import type { TranscriptUtterance } from "openclaw/plugin-sdk/transcripts";

export type DiscordVoiceTranscriptCapture = {
  sessionId: string;
  warning?: string;
  /** Explicit stop in progress: nothing new is accepted. */
  stopping?: true;
  /** Accepted writes. Explicit stop calls each to skip unfinished input, then awaits it. */
  readonly drains: Set<() => void | Promise<void>>;
  isCurrent: () => boolean;
  onBatchUnavailable?: () => void;
  onUtterance: (utterance: TranscriptUtterance) => void | Promise<void>;
};

export type DiscordVoiceAudioReceipt = {
  capture: DiscordVoiceTranscriptCapture | undefined;
  recordingEpoch: bigint;
  startedAt: number;
};

export type DiscordVoiceSegmentOutcome =
  | { status: "transcribed"; text: string; conversationAuthorized: Promise<boolean> }
  | { status: "excluded" }
  | { status: "unavailable" }
  | { status: "empty"; conversationAuthorized: Promise<boolean> };
