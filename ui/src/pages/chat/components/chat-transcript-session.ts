import type { JSX } from "@solidjs/web";
import type { Virtualizer } from "@tanstack/virtual-core";
import type { ApplicationContext } from "../../../app/context.ts";
import { cancelLayout, scheduleLayout } from "../../../lib/layout-frame.ts";
import type { PresentationValue } from "../../../lib/presentation.ts";
import type { AssistantMessageExpansionState } from "../chat-message-recovery.ts";
import type { ChatReadingBookmark } from "../scroll.ts";
import type { ChatMessageEntryAnimations } from "./chat-message-entry.ts";
import { flushMessageOverflowMeasurements } from "./chat-message-overflow.ts";
import type { TranscriptAnnouncement } from "./chat-transcript-announcement.ts";
import { measureTranscriptRow, readConnectedTranscriptRows } from "./chat-transcript-geometry.ts";
import type {
  ComposerActivityLayout,
  TranscriptLayoutOwner,
} from "./chat-transcript-layout-owner.ts";
import type { TranscriptContent, TranscriptRow } from "./chat-transcript-layout.ts";
import type { TranscriptMessageElements } from "./chat-transcript-message-elements.ts";
import type {
  ChatSessionScrollPosition,
  TranscriptNativeScroll,
} from "./chat-transcript-scroll-events.ts";

export type ChatTranscriptPendingScrollOffset = {
  offset: number;
  observedMaxOffset?: number;
  stableFrames: number;
  zeroMaxFrames: number;
  onSettled?: (position: ChatSessionScrollPosition) => void;
};

export type TranscriptCallbacks = {
  getSessionId?: () => string | null;
  canRestoreBookmark?: () => boolean;
  // False means unavailable; undefined retires one attempt without losing the saved reader.
  restoreBookmark?: (
    bookmark: ChatReadingBookmark,
    isCurrent: () => boolean,
  ) => Promise<boolean | undefined>;
  geometryEventTarget?: HTMLElement;
  getComposerFloat?: () => HTMLElement | null;
  getComposerActivityLayout?: () => ComposerActivityLayout | null;
  onViewportResize?: () => void;
  deferInitialReveal?: () => boolean | void;
  onReaderScroll?: (towardEnd?: boolean, source?: "bookmark") => void;
  onNativeScroll?: (scroll: TranscriptNativeScroll) => void;
  onHistoryIntent?: (event: Event) => void;
  onRequestEnd?: () => void;
  canFollowEnd?: () => boolean;
  hasPendingScrollCommand?: () => boolean;
};

export const CHAT_TRANSCRIPT_ESTIMATED_ROW_PX = 120;
export const CHAT_TRANSCRIPT_OVERSCAN = 1;
export const CHAT_TRANSCRIPT_SCROLL_RESTORE_STABLE_FRAMES = 12;
export const CHAT_TRANSCRIPT_ZERO_MAX_SETTLE_FRAMES = 60;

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
  readonly liveAnnouncementText: string;
  readonly canFollowEnd: boolean;
  readonly scrollElementRef: (element?: Element) => void;
  render<T>(
    rows: readonly TranscriptRow<T>[],
    renderRow: (row: TranscriptRow<T>) => TranscriptContent,
    announcement: TranscriptAnnouncement | null,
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

export type TranscriptRenderSnapshot<T> = {
  rows: readonly TranscriptRow<T>[];
  renderRow: (row: TranscriptRow<T>) => TranscriptContent;
  announcement: TranscriptAnnouncement | null;
  announce: boolean;
  header: TranscriptHeader | null;
  messageRows: ReadonlyMap<string, string>;
  renderKeyRows: ReadonlyMap<string, string>;
  entryKeys: ChatMessageEntryAnimations["projectedKeys"];
  presented: PresentationValue;
  applicationContext?: ApplicationContext;
};

export function createTranscriptPresentation(
  scrollElement: () => HTMLDivElement | null,
  virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  rowElements: () => Iterable<HTMLElement>,
  beforeMeasure: () => void,
  measureRow = measureTranscriptRow,
) {
  const redraw = {};
  let pendingChange: (() => void) | undefined;
  const flushChange = () => {
    const commit = pendingChange;
    if (commit) {
      pendingChange = undefined;
      cancelLayout(redraw);
      commit();
    }
  };
  let resizeOffsetSynced = false;
  const readConnectedRows = (): (() => boolean) | null => {
    flushMessageOverflowMeasurements();
    const apply = readConnectedTranscriptRows(scrollElement(), virtualizer, rowElements());
    return apply
      ? () => {
          beforeMeasure();
          return apply();
        }
      : null;
  };

  const presentation = {
    commitChange(commit: () => void, defer: boolean) {
      pendingChange = commit;
      if (defer) {
        scheduleLayout(redraw, () => flushChange);
      } else {
        flushChange();
      }
    },
    flushChange,
    cancelChange() {
      pendingChange = undefined;
      cancelLayout(redraw);
    },
    measureElement(element: HTMLElement, entry: ResizeObserverEntry | undefined) {
      if (entry && !resizeOffsetSynced) {
        resizeOffsetSynced = true;
        queueMicrotask(() => {
          resizeOffsetSynced = false;
        });
        beforeMeasure();
      } else if (!entry && !virtualizer.targetWindow?.ResizeObserver) {
        beforeMeasure();
      }
      return measureRow(element, entry, virtualizer);
    },
    measureInitialRows(messages: TranscriptMessageElements) {
      const applyRows = readConnectedRows();
      const applyRail = messages.prepareInitialLayout();
      return [applyRows?.() ?? false, applyRail] as const;
    },
    measureRows: () => readConnectedRows()?.() ?? false,
    measureRowsWithoutScrollAdjustment() {
      const adjustScroll = virtualizer.shouldAdjustScrollPositionOnItemSizeChange;
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
      try {
        return presentation.measureRows();
      } finally {
        virtualizer.shouldAdjustScrollPositionOnItemSizeChange = adjustScroll;
      }
    },
    queueRowMeasure() {
      const element = scrollElement();
      scheduleLayout(presentation, () =>
        element === scrollElement() ? (readConnectedRows() ?? undefined) : undefined,
      );
    },
    disconnect() {
      cancelLayout(presentation);
      presentation.cancelChange();
    },
  };
  return presentation;
}
