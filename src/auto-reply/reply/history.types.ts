import type { MediaFact } from "../../media/media-facts.js";

export type ChannelStructuredContextEntry = {
  label: string;
  source?: string;
  type?: string;
  payload: unknown;
  /** Keeps this provider-owned window independent of bounded canonical transcript enrichment. */
  sessionTranscriptMode?: "preserve";
  /** Internal exact-id hints for canonical transcript/live-cache deduplication. */
  sessionTranscriptDedupeMessageIds?: string[];
  /** Internal visible-text hints for legacy assistant rows without transcript ids. */
  sessionTranscriptAssistantTextDedupeKeys?: string[];
};

export type HistoryEntry = {
  sender: string;
  body: string;
  timestamp?: number;
  messageId?: string;
  media?: HistoryMediaEntry[];
  structuredContext?: ChannelStructuredContextEntry[];
};

export type HistoryMediaEntry = Pick<
  MediaFact,
  "contentType" | "durationMs" | "height" | "kind" | "messageId" | "path" | "url" | "width"
>;
