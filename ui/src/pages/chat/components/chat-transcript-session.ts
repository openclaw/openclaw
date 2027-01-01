import type { JSX } from "@solidjs/web";
import type { ApplicationContext } from "../../../app/context.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import type { AssistantMessageExpansionState } from "../chat-message-recovery.ts";
import type { ChatMessageEntryAnimations } from "./chat-message-entry.ts";
import type {
  TranscriptAnnouncement,
  TranscriptAnnouncementState,
} from "./chat-transcript-announcement.ts";
import type {
  ComposerActivityLayout,
  TranscriptLayoutOwner,
} from "./chat-transcript-layout-owner.ts";
import type { TranscriptContent, TranscriptRow } from "./chat-transcript-layout.ts";
import type { TranscriptMessageElements } from "./chat-transcript-message-elements.ts";

export type TranscriptCallbacks = {
  geometryEventTarget?: HTMLElement;
  getComposerFloat?: () => HTMLElement | null;
  getComposerActivityLayout?: () => ComposerActivityLayout | null;
  onViewportResize?: () => void;
  deferInitialReveal?: () => boolean | void;
  onReaderScroll?: (towardEnd?: boolean) => void;
  onRequestStart?: () => void;
  onRequestEnd?: () => void;
  onNativeScroll?: (event: Event) => void;
  canFollowEnd?: () => boolean;
};

export const CHAT_TRANSCRIPT_ESTIMATED_ROW_PX = 120;

export type TranscriptHeader = {
  content: JSX.Element;
  height: number;
};

type TranscriptSearchProjection = { query: string; empty: boolean } | null;

export type TranscriptProjectionSource = {
  messages: readonly unknown[];
  search: TranscriptSearchProjection;
};

export type TranscriptMessageTarget =
  | string
  | { messageKey: string; matchedKeys?: ReadonlySet<string> };

export type ChatTranscriptSession = {
  readonly layout: Pick<TranscriptLayoutOwner, "viewportResizePending" | "configureRows" | "ready">;
  readonly entryAnimations: ChatMessageEntryAnimations;
  readonly messageElements: TranscriptMessageElements;
  readonly contentElement: HTMLDivElement | null;
  readonly expandedAssistantMessages: Map<string, AssistantMessageExpansionState>;
  readonly liveAnnouncement: TranscriptAnnouncementState["current"];
  needsLiveStreamProse(streamKey: string): boolean;
  syncAnnouncement(announcement: TranscriptAnnouncement | null, announce: boolean): void;
  readonly canFollowEnd: boolean;
  readonly scrollElementRef: (element?: Element) => void;
  render<T>(
    rows: readonly TranscriptRow<T>[],
    renderRow: (row: TranscriptRow<T>) => TranscriptContent,
    announce: boolean,
    header?: TranscriptHeader | null,
    presented?: PresentationValue,
    applicationContext?: ApplicationContext,
  ): HTMLDivElement;
  syncMessageRows(
    messageRowKeysById: ReadonlyMap<string, string>,
    messageRowsByKey: ReadonlyMap<string, string>,
    source?: TranscriptProjectionSource,
  ): void;
  activeMessageId(messageIds: readonly string[]): string | null;
  revealMessage(target: TranscriptMessageTarget): boolean;
  handleFocusIn(event: FocusEvent): void;
  handleFocusOut(event: FocusEvent): void;
};
