import type { SearchTablePans } from "./chat-search-table-pans.ts";
import { captureChatSessionScrollPosition } from "./chat-transcript-scroll-events.ts";
import type { TranscriptProjectionSource } from "./chat-transcript-session.ts";

type ReaderPlace = { messageKey: string; top: number };
const searchEnd = true;

export class TranscriptSearchReturn {
  messageKeys: ReadonlyMap<string, string> = new Map();
  #committedMessageRows: ReadonlyMap<string, string> = new Map();
  #searchReturn: ReaderPlace | string | typeof searchEnd | null = null;
  #searchPlacement: "reader" | "end" | null = null;
  tablePans?: SearchTablePans;
  firstMessageKey: string | undefined;
  #search: TranscriptProjectionSource["search"] | undefined;
  #firstSourceMessage: WeakRef<object> | undefined;
  #nextFirstSourceMessage: WeakRef<object> | undefined;
  #sourcePrepended = false;

  constructor(
    private readonly messageElements: ReadonlyMap<string, HTMLElement>,
    private readonly returnTo: (place: ReaderPlace & { rowKey: string | null }) => void,
  ) {}

  get returningReader(): boolean {
    return this.#searchPlacement === "reader";
  }

  commitSearchReturn(restoreEnd: () => void): void {
    const end = this.#searchPlacement === "end";
    if (this.#searchPlacement) {
      this.tablePans?.restore(this.messageElements);
      this.tablePans = undefined;
    }
    this.#searchPlacement = null;
    if (end) {
      restoreEnd();
    }
  }

  project(
    messageKeys: ReadonlyMap<string, string>,
    source: TranscriptProjectionSource | undefined,
    element: HTMLDivElement | null,
    following: boolean,
  ): void {
    this.messageKeys = messageKeys;
    const previous = this.#search;
    const first = this.#firstSourceMessage?.deref();
    this.#sourcePrepended = first !== undefined && (source?.messages.indexOf(first) ?? -1) > 0;
    const nextFirst = source?.messages[0];
    this.#nextFirstSourceMessage =
      typeof nextFirst === "object" && nextFirst !== null ? new WeakRef(nextFirst) : undefined;
    const projection = source?.search;
    this.#search = projection ? { query: projection.query, empty: projection.empty } : projection;
    if (previous?.query === projection?.query && previous?.empty === projection?.empty) {
      return;
    }
    this.#searchPlacement = null;
    let position = this.#searchReturn;
    if (typeof position === "string" || (!position && projection && !previous?.empty)) {
      position = this.#searchReturn =
        !position &&
        following &&
        !previous?.query &&
        element &&
        captureChatSessionScrollPosition(element).anchorToEnd
          ? searchEnd
          : this.#capture(element, this.#committedMessageRows, position ?? undefined);
    }
    if (position) {
      this.tablePans?.capture(
        this.messageElements.values(),
        projection?.query ? messageKeys : undefined,
      );
    }
    if (!projection) {
      this.#searchReturn = null;
    }
    if (previous?.query && !projection?.query) {
      if (position === searchEnd) {
        this.#searchPlacement = "end";
      } else if (position && this.messageKeys.has(position.messageKey)) {
        this.returnTo({ ...position, rowKey: this.messageKeys.get(position.messageKey) ?? null });
        this.#searchPlacement = "reader";
      }
    }
  }

  get hasPrepend(): boolean {
    return Boolean(
      this.firstMessageKey &&
      this.firstMessageKey !== this.messageKeys.keys().next().value &&
      (this.messageKeys.has(this.firstMessageKey) || this.#sourcePrepended),
    );
  }

  commit(rows: ReadonlyMap<string, string>): void {
    this.#committedMessageRows = rows;
    this.firstMessageKey = this.messageKeys.keys().next().value;
    this.#firstSourceMessage = this.#nextFirstSourceMessage;
  }

  setSearchReturn(entryId?: string): void {
    if (this.#search) {
      this.tablePans?.clear();
      this.#searchReturn = entryId ?? searchEnd;
    }
  }

  readerMoved(): void {
    if (this.#search?.empty === false) {
      this.tablePans?.clear();
      this.#searchReturn = null;
    }
  }

  clear(): void {
    this.#searchPlacement = null;
  }

  captureBookmark(scrollElement: HTMLDivElement | null) {
    const place = this.#capture(scrollElement, this.#committedMessageRows);
    return place
      ? {
          messageKey: place.messageKey,
          rowKey: this.#committedMessageRows.get(place.messageKey) ?? null,
          offset: place.top,
        }
      : null;
  }

  reset(): void {
    this.clear();
    this.tablePans = undefined;
    this.#searchReturn = null;
    this.firstMessageKey = undefined;
    this.#firstSourceMessage = undefined;
    this.#nextFirstSourceMessage = undefined;
    this.#sourcePrepended = false;
    this.#search = undefined;
    this.messageKeys = new Map();
    this.#committedMessageRows = new Map();
  }

  #capture(
    scrollElement: HTMLDivElement | null,
    next: ReadonlySet<string> | ReadonlyMap<string, string>,
    entryId?: string,
  ): ReaderPlace | null {
    if (!scrollElement) {
      return null;
    }
    const viewport = scrollElement.getBoundingClientRect();
    let first: HTMLElement | undefined;
    let anchor: ReaderPlace | null = null;
    for (const bubble of this.messageElements.values()) {
      const messageKey = bubble.dataset.messageId;
      if (
        !messageKey ||
        (entryId && (bubble.dataset.entryId ?? messageKey) !== entryId) ||
        !next.has(messageKey) ||
        !scrollElement.contains(bubble) ||
        (first && !(first.compareDocumentPosition(bubble) & Node.DOCUMENT_POSITION_PRECEDING))
      ) {
        continue;
      }
      const row = bubble.closest<HTMLElement>(".chat-virtual-row");
      if (row?.dataset.preparedRow === "true") {
        continue;
      }
      const rect = bubble.getBoundingClientRect();
      if (rect.bottom > viewport.top && rect.top < viewport.bottom) {
        first = bubble;
        anchor = { messageKey, top: rect.top - viewport.top };
        if (entryId) {
          break;
        }
      }
    }
    return anchor;
  }
}
