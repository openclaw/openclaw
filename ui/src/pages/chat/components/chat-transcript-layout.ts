import type { JSX } from "@solidjs/web";
import { createContext } from "solid-js";
import type { ApplicationContext } from "../../../app/context.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import type { TranscriptMessageElements } from "./chat-transcript-message-elements.ts";
import type { GuardedTranscriptItem } from "./chat-transcript-render-guard.ts";

export type TranscriptContent = GuardedTranscriptItem | JSX.Element;

export type TranscriptRow<T = unknown> = {
  compactActivity?: true;
  estimatedSize?: number;
  minHeight?: number;
  streaming?: boolean;
} & (
  | { kind: "item"; key: string; item: T }
  | { kind: "content"; key: string; content: TranscriptContent }
);

export type TranscriptWindow = {
  start: number;
  end: number;
  tail: number;
  gap: number;
  above: number;
};

export type TranscriptLayoutProps = {
  applicationContext?: ApplicationContext;
  messageElements: TranscriptMessageElements;
  rows: readonly TranscriptRow[];
  getContent: (index: number) => TranscriptContent;
  window: TranscriptWindow;
  retainedIndex: number | null;
  retainedOffset: number;
  header: { content: JSX.Element; height: number } | null;
  scrollElementRef: (element?: Element) => void;
  captureInteractionResize: (event: Event) => void;
  initialPositionPending: () => boolean;
  presented: PresentationValue;
  onCommit: () => void;
};

export const TranscriptRowKeyContext = createContext<() => string | undefined>(() => undefined);

/** A prepared/forecast row may mount resources but has not been shown to the reader. */
export const TranscriptReadPresentation = createContext<() => boolean>(() => false);
