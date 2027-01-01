import type { MediaFact } from "../../media/media-facts.js";

export type HistoryStructuredContextEntry = {
  label: string;
  source?: string;
  type?: string;
  payload: unknown;
};

export type HistoryEntry = {
  sender: string;
  body: string;
  timestamp?: number;
  messageId?: string;
  media?: HistoryMediaEntry[];
  structuredContext?: HistoryStructuredContextEntry[];
};

export type HistoryEntryRecording<T extends HistoryEntry = HistoryEntry> = {
  readonly entry: T;
};

export type HistoryMediaEntry = Pick<
  MediaFact,
  "contentType" | "durationMs" | "height" | "kind" | "messageId" | "path" | "url" | "width"
>;
