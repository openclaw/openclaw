import { areUiSessionKeysEquivalent } from "../../../lib/sessions/session-key.ts";
import {
  getChatSessionScrollPosition,
  saveChatSessionScrollPosition,
  type ChatScrollToEndOptions,
} from "../scroll.ts";
import type { SearchTablePans } from "./chat-search-table-pans.ts";
import { ChatTranscriptHost } from "./chat-transcript-host.ts";
import type { ChatSessionScrollPosition } from "./chat-transcript-scroll-events.ts";
import type {
  ChatTranscriptSession,
  TranscriptCallbacks,
  TranscriptMessageTarget,
} from "./chat-transcript-session.ts";

export type ChatTranscript = ReturnType<typeof createChatTranscript>;

export function createChatTranscript(
  scrollPaneId: () => string,
  callbacks: TranscriptCallbacks = {},
) {
  let activeSessionKey: string | null = null;
  let host: ChatTranscriptHost | null = null;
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
      if (!host || !areUiSessionKeysEquivalent(activeSessionKey, sessionKey)) {
        host?.dispose();
        const paneId = scrollPaneId();
        const savedPosition = getChatSessionScrollPosition(paneId, sessionKey);
        activeSessionKey = sessionKey;
        host = new ChatTranscriptHost(
          publish,
          savedPosition?.anchorToEnd ? null : (savedPosition ?? null),
          (position) => saveChatSessionScrollPosition(paneId, sessionKey, position),
          callbacks,
        );
        if (connected) {
          host.connect();
        }
      }
      return render(host);
    },
    get continuesReading(): boolean {
      return host?.position.readerActive ?? false;
    },
    get isProgrammaticScroll(): boolean {
      return host?.isProgrammaticScroll ?? false;
    },
    get hasMessageRows(): boolean {
      return host?.hasMessageRows ?? false;
    },
    get startDistance(): number {
      return host?.startDistance ?? 0;
    },
    get readingRow() {
      return host?.readingRow ?? {};
    },
    get isPositionSettled(): boolean {
      return host?.isPositionSettled ?? false;
    },
    get isFramePlaced(): boolean {
      return host?.isFramePlaced ?? false;
    },
    scrollToEnd(options: ChatScrollToEndOptions = {}): boolean {
      return host?.scrollToEnd(options) ?? false;
    },
    scrollToOffset(
      offset: number,
      onSettled?: (position: ChatSessionScrollPosition) => void,
    ): void {
      host?.restoreScrollOffset(offset, onSettled);
    },
    trackSearchTables(pans: SearchTablePans): void {
      if (host) {
        host.searchReturn.tablePans = pans;
      }
    },
    revealMessage(target: TranscriptMessageTarget): boolean {
      return host?.revealMessage(target) ?? false;
    },
    cancelScroll(): void {
      host?.cancelScroll();
    },
    get scrollElement(): HTMLDivElement | null {
      return host?.scrollElement ?? null;
    },
    get messageElements() {
      return host?.messageElements;
    },
    syncViewportGeometry(): void {
      host?.syncViewportGeometry();
    },
    start(this: void): void {
      connected = true;
      host?.connect();
    },
    update(this: void): void {
      host?.update();
    },
    dispose(this: void): void {
      connected = false;
      host?.disconnect();
    },
  };
}
