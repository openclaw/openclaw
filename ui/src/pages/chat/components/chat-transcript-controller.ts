import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import {
  getChatSessionScrollPosition,
  saveChatSessionScrollPosition,
  type ChatScrollToEndOptions,
} from "../scroll.ts";
import type { SearchTablePans } from "./chat-search-table-pans.ts";
import type { ChatSessionScrollPosition } from "./chat-transcript-scroll-events.ts";
import type {
  ChatTranscriptSession,
  TranscriptCallbacks,
  TranscriptMessageTarget,
} from "./chat-transcript-session.ts";
import { ChatSessionVirtualizerHost } from "./chat-transcript-virtualizer-host.ts";

export type ChatTranscript = ReturnType<typeof createChatTranscript>;

export function createChatTranscript(
  scrollPaneId: () => string,
  callbacks: TranscriptCallbacks = {},
) {
  let activeSessionKey: string | null = null;
  let sessionVirtualizer: ChatSessionVirtualizerHost | null = null;
  let connected = false;
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get renderedSessionKey(): string | null {
      return activeSessionKey;
    },
    renderSession<T>(sessionKey: string, render: (transcript: ChatTranscriptSession) => T): T {
      if (!sessionVirtualizer || !areUiSessionKeysEquivalent(activeSessionKey, sessionKey)) {
        sessionVirtualizer?.dispose();
        const paneId = scrollPaneId();
        const savedPosition = getChatSessionScrollPosition(paneId, sessionKey);
        const initialOffset = savedPosition?.anchorToEnd
          ? null
          : (savedPosition?.scrollTop ?? null);
        activeSessionKey = sessionKey;
        sessionVirtualizer = new ChatSessionVirtualizerHost(
          publish,
          initialOffset,
          (position) => saveChatSessionScrollPosition(paneId, sessionKey, position),
          callbacks,
        );
        if (connected) {
          sessionVirtualizer.connect();
        }
      }
      return render(sessionVirtualizer);
    },
    get continuesReading(): boolean {
      if (!sessionVirtualizer || sessionVirtualizer.searchReturn.hasPrepend) {
        return false;
      }
      const input = sessionVirtualizer.offsetState;
      return input.touchActive || (input.nativeInputActive && !input.inputTargetsStart);
    },
    get isMaintenanceScroll(): boolean {
      return sessionVirtualizer?.isMaintenanceScroll ?? false;
    },
    get isProgrammaticScroll(): boolean {
      return sessionVirtualizer?.isProgrammaticScroll ?? false;
    },
    get hasMessageRows(): boolean {
      return sessionVirtualizer?.hasMessageRows ?? false;
    },
    get awaitingStartRow(): boolean {
      const key = sessionVirtualizer?.searchReturn.firstMessageKey;
      return Boolean(
        key &&
        sessionVirtualizer?.scrollElement?.scrollTop === 0 &&
        !sessionVirtualizer.messageElements.elements
          .get(key)
          ?.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      );
    },
    get observedScrollTop(): number | null {
      return sessionVirtualizer?.observedScrollTop ?? null;
    },
    get isPositionSettled(): boolean {
      return sessionVirtualizer?.isPositionSettled ?? false;
    },
    get isFramePlaced(): boolean {
      return sessionVirtualizer?.isFramePlaced ?? false;
    },
    scrollToEnd(options: ChatScrollToEndOptions = {}): boolean {
      return sessionVirtualizer?.scrollToEnd(options) ?? false;
    },
    scrollToOffset(
      offset: number,
      onSettled?: (position: ChatSessionScrollPosition) => void,
    ): void {
      sessionVirtualizer?.restoreScrollOffset(offset, onSettled);
    },
    trackSearchTables(pans: SearchTablePans): void {
      if (sessionVirtualizer) {
        sessionVirtualizer.searchReturn.tablePans = pans;
      }
    },
    revealMessage(target: TranscriptMessageTarget): boolean {
      return sessionVirtualizer?.revealMessage(target) ?? false;
    },
    cancelScroll(): void {
      sessionVirtualizer?.cancelScroll();
    },
    get scrollElement(): HTMLDivElement | null {
      return sessionVirtualizer?.scrollElement ?? null;
    },
    get contentElement(): HTMLDivElement | null {
      return sessionVirtualizer?.contentElement ?? null;
    },
    get messageElements() {
      return sessionVirtualizer?.messageElements;
    },
    syncViewportGeometry(): void {
      sessionVirtualizer?.syncViewportGeometry();
    },
    start(this: void): void {
      connected = true;
      sessionVirtualizer?.connect();
    },
    update(this: void): void {
      sessionVirtualizer?.update();
    },
    dispose(this: void): void {
      connected = false;
      sessionVirtualizer?.disconnect();
    },
  };
}
