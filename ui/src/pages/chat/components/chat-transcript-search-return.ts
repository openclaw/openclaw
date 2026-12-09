import type { SearchTablePans } from "./chat-search-table-pans.ts";
import { captureChatSessionScrollPosition } from "./chat-transcript-scroll-events.ts";
import type { TranscriptProjectionSource } from "./chat-transcript-session.ts";

type ReaderPlace = { messageKey: string; rowKey: string | null; top: number };
const searchEnd = true;
type TranscriptMessageKeys = Pick<ReadonlySet<string>, "keys" | "has">;

export class TranscriptSearchReturn {
  messageKeys: TranscriptMessageKeys = new Set();
  #committedMessageRows: ReadonlyMap<string, string> = new Map();
  #searchReturn: ReaderPlace | string | typeof searchEnd | null = null;
  #searchPlacement: "reader" | "end" | null = null;
  tablePans?: SearchTablePans;
  private firstMessageKey: string | undefined;
  #source?: TranscriptProjectionSource;
  private firstSourceMessage: unknown;

  constructor(
    private readonly messageElements: ReadonlyMap<string, HTMLElement>,
    private readonly returnTo: (place: ReaderPlace) => void,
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

  /** Track the source history boundary and the reader to restore after filtering. */
  project(
    messageKeys: TranscriptMessageKeys,
    source: TranscriptProjectionSource | undefined,
    element: HTMLDivElement | null,
    following: boolean,
  ): void {
    this.messageKeys = messageKeys;
    const previous = this.#source?.search;
    this.#source = source;
    const projection = source?.search;
    if (previous?.query === projection?.query && previous?.empty === projection?.empty) {
      return;
    }
    this.#searchPlacement = null;
    let position = this.#searchReturn;
    if (typeof position === "string" || (!position && projection && !previous?.empty)) {
      // Resolve a picked message against the outgoing rows, after its rail jump has landed.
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
        this.returnTo({
          ...position,
          rowKey: this.#committedMessageRows.get(position.messageKey) ?? position.rowKey,
        });
        this.#searchPlacement = "reader";
      }
    }
  }

  /** Whether the next projection inserts history before the committed first message. */
  get hasPrepend(): boolean {
    return Boolean(
      this.firstMessageKey &&
      this.firstMessageKey !== this.messageKeys.keys().next().value &&
      (this.messageKeys.has(this.firstMessageKey) ||
        (this.firstSourceMessage !== undefined &&
          (this.#source?.messages.indexOf(this.firstSourceMessage) ?? -1) > 0)),
    );
  }

  commit(rows: ReadonlyMap<string, string>): void {
    this.#committedMessageRows = rows;
    this.firstMessageKey = this.messageKeys.keys().next().value;
    this.firstSourceMessage = this.#source?.messages[0];
  }

  /** An explicit message jump or Latest replaces the pre-search reader. */
  setSearchReturn(entryId?: string): void {
    if (this.#source?.search) {
      this.tablePans?.clear();
      this.#searchReturn = entryId ?? searchEnd;
    }
  }

  readerMoved(): void {
    if (this.#source?.search?.empty === false) {
      this.tablePans?.clear();
      this.#searchReturn = null;
    }
  }

  clear(): void {
    this.#searchPlacement = null;
  }

  /** Drop projection identity when the owning session is disposed. */
  reset(): void {
    this.clear();
    this.tablePans = undefined;
    this.#searchReturn = null;
    this.firstMessageKey = undefined;
    this.firstSourceMessage = undefined;
    this.#source = undefined;
    this.messageKeys = new Set();
    this.#committedMessageRows = new Map();
  }

  /** Capture a retained message before history or regrouping changes its row. */
  #capture(
    scrollElement: HTMLDivElement | null,
    next: TranscriptMessageKeys,
    entryId?: string,
  ): ReaderPlace | null {
    if (!scrollElement) {
      return null;
    }
    const viewport = scrollElement.getBoundingClientRect();
    // Only rendered, retained bubbles can anchor the reader; overscan above the
    // viewport and messages removed by the new projection are not candidates.
    // Prepended refs register after retained ones; choose by DOM order, not insertion order.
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
        anchor = {
          messageKey,
          rowKey: row?.dataset.virtualRowKey ?? null,
          top: rect.top - viewport.top,
        };
        if (entryId) {
          break;
        }
      }
    }
    return anchor;
  }
}
