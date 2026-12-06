import type { Range, Virtualizer } from "@tanstack/virtual-core";
import { extractTranscriptRange } from "./chat-transcript-range.ts";
import { captureChatSessionScrollPosition } from "./chat-transcript-scroll-events.ts";
import type { TranscriptProjectionSource } from "./chat-transcript-session.ts";

type ChatTranscriptPrependAnchor = {
  messageKey: string;
  rowKey: string | null;
  top: number;
  measured?: boolean;
  prepended?: boolean;
  fixed?: boolean;
};
const searchEnd = true;
const tableViewports = (bubble: Element) =>
  bubble.getElementsByClassName("markdown-table__viewport");
type TranscriptMessageKeys = Pick<ReadonlySet<string>, "keys" | "has">;

/** Own the message anchor across projection capture, measurement, and restoration. */
export class TranscriptPrependAnchor {
  messageKeys: TranscriptMessageKeys = new Set();
  syncBeforeCapture: (() => void) | null = null;
  #committedMessageRows: ReadonlyMap<string, string> = new Map();
  #searchReturn: ChatTranscriptPrependAnchor | string | typeof searchEnd | null = null;
  #searchPlacement: "reader" | "end" | null = null;
  #tablePans = new Map<string, { before: number; preview: number }[]>();
  private firstMessageKey: string | undefined;
  private committedToolVisibility?: boolean;
  #source?: TranscriptProjectionSource;
  private firstSourceMessage: unknown;
  #pending: ChatTranscriptPrependAnchor | null = null;

  constructor(
    private readonly messageElements: ReadonlyMap<string, HTMLElement>,
    private readonly onLayoutCorrection: (before: number, after: number) => void,
    private readonly measurePrependedRows: () => boolean,
  ) {}

  /** Stable message identity used to resolve its row in the committed projection. */
  get messageKey(): string | null {
    return this.#pending?.messageKey ?? null;
  }

  /** Keep the retained bubble mounted against the committed, not candidate, row map. */
  extractRange(
    range: Range,
    indexes: ReadonlyMap<string, number>,
    focusedRowKey: string | null,
  ): number[] {
    const anchor = this.#pending;
    const rowKey = anchor && (this.#committedMessageRows.get(anchor.messageKey) ?? anchor.rowKey);
    return extractTranscriptRange(range, indexes, [focusedRowKey, rowKey]);
  }

  get returningReader(): boolean {
    return this.#searchPlacement === "reader";
  }

  commitSearchReturn(restoreEnd: () => void): void {
    const end = this.#searchPlacement === "end";
    if (this.#searchPlacement) {
      for (const bubble of this.messageElements.values()) {
        const key = bubble.dataset.messageId;
        const pans = key && this.#tablePans.get(key);
        if (pans && bubble.isConnected) {
          const tables = tableViewports(bubble);
          pans.forEach(({ before, preview }, index) => {
            const viewport = tables[index];
            if (viewport?.scrollLeft === preview) {
              viewport.scrollLeft = before;
            }
          });
        }
      }
      this.#tablePans.clear();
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
    if (position && projection?.query) {
      for (const bubble of this.messageElements.values()) {
        const key = bubble.dataset.messageId;
        if (key && !messageKeys.has(key)) {
          // Filtering recreates these tables at their initial scroll offset.
          Array.from(tableViewports(bubble)).forEach((table, index) => {
            this.#rememberPan(key, index, table.scrollLeft, 0);
          });
        }
      }
    }
    if (!projection) {
      this.#searchReturn = null;
    }
    if (previous?.query && !projection?.query) {
      if (position === searchEnd) {
        this.#searchPlacement = "end";
      } else if (position && this.messageKeys.has(position.messageKey)) {
        // The saved target belongs to the restored transcript, not the filtered viewport.
        this.#pending = { ...position, fixed: true };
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

  /** Tool visibility can move a message inside a run without changing any row keys. */
  commitRows(rows: ReadonlyMap<string, string>): boolean {
    this.#committedMessageRows = rows;
    const tools = this.#source?.showToolCalls;
    const previous = this.committedToolVisibility;
    this.committedToolVisibility = tools;
    return previous !== undefined && previous !== tools;
  }

  /** Retain a reader through committed history or row-projection changes. */
  capture(
    element: HTMLDivElement | null,
    commanded: boolean,
    readingProjectionChanged = false,
  ): void {
    // The filtered reveal can still be moving when the full projection takes over.
    // Its offset must yield to the fixed return just captured for this commit.
    if (commanded && !this.returningReader) {
      this.#pending = null;
    } else if (this.hasPrepend || readingProjectionChanged) {
      this.retainReader(element);
    }
    this.firstMessageKey = this.messageKeys.keys().next().value;
    this.firstSourceMessage = this.#source?.messages[0];
  }

  /** Retain current geometry without admitting a candidate message projection. */
  retainReader(element: HTMLDivElement | null): boolean {
    // A second projection may commit before measurement settles. Keep the
    // original reader target rather than recapturing an already shifted bubble.
    const retained =
      this.#pending && this.messageKeys.has(this.#pending.messageKey) ? this.#pending : null;
    if (!retained && element) {
      // The DOM can include wheel travel that the offset observer has not delivered yet.
      this.syncBeforeCapture?.();
    }
    const anchor = retained ?? this.#capture(element, this.messageKeys);
    if (anchor) {
      anchor.measured = false;
      anchor.prepended ||= this.hasPrepend;
      this.#pending = anchor;
    }
    return anchor !== null;
  }

  /** Prefix insertion must land before paint; warm replacement joins the native batch. */
  update(
    virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
    rowsMeasured: () => boolean,
    committed = false,
  ): boolean {
    const anchor = this.#pending;
    if (!anchor) {
      return false;
    }
    const ready = anchor.prepended || rowsMeasured();
    if (!ready && !committed) {
      return false;
    }
    const changed = anchor.prepended && this.measurePrependedRows();
    const moved = this.#restore(anchor, virtualizer);
    // Committed geometry can move before all row receipts arrive; retain its target meanwhile.
    if (!ready) {
      return moved;
    }
    if (anchor.measured && !changed && !moved) {
      this.#pending = null;
    }
    anchor.measured = true;
    return true;
  }

  rememberTablePan(viewport: Element, before: number): void {
    const bubble = viewport.closest<HTMLElement>(".chat-bubble");
    const key = bubble?.dataset.messageId;
    if (this.#searchReturn && bubble && key && before !== viewport.scrollLeft) {
      this.#rememberPan(
        key,
        Array.from(tableViewports(bubble)).indexOf(viewport),
        before,
        viewport.scrollLeft,
      );
    }
  }

  #rememberPan(key: string, index: number, before: number, preview: number): void {
    const pans = this.#tablePans.get(key) ?? [];
    const last = pans[index];
    if (last || before !== preview) {
      pans[index] = { before: last?.preview === before ? last.before : before, preview };
      this.#tablePans.set(key, pans);
    }
  }

  /** An explicit message jump or Latest replaces the pre-search reader. */
  setSearchReturn(entryId?: string): void {
    if (this.#source?.search) {
      this.#tablePans.clear();
      this.#searchReturn = entryId ?? searchEnd;
    }
  }

  /** Carry the viewport target with native reader movement, not layout growth. */
  moveWithReader(delta: number, nativeInput = false): void {
    if (nativeInput && this.#source?.search?.empty === false) {
      this.#tablePans.clear();
      this.#searchReturn = null;
    }
    if (this.#pending && !this.#pending.fixed) {
      this.#pending.top -= delta;
    }
  }

  /** Retire pending restoration when the reader or another command takes over. */
  clear(): void {
    this.#searchPlacement = null;
    this.#pending = null;
  }

  /** Drop projection identity when the owning session is disposed. */
  reset(): void {
    this.clear();
    this.#tablePans.clear();
    this.#searchReturn = null;
    this.firstMessageKey = undefined;
    this.committedToolVisibility = undefined;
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
  ): ChatTranscriptPrependAnchor | null {
    if (!scrollElement) {
      return null;
    }
    const viewport = scrollElement.getBoundingClientRect();
    // Only rendered, retained bubbles can anchor the reader; overscan above the
    // viewport and messages removed by the new projection are not candidates.
    // Prepended refs register after retained ones; choose by DOM order, not insertion order.
    let first: HTMLElement | undefined;
    let anchor: ChatTranscriptPrependAnchor | null = null;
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

  /** Reconcile the inner-message anchor after the virtualizer commits its row anchor. */
  #restore(
    anchor: ChatTranscriptPrependAnchor,
    virtualizer: Virtualizer<HTMLDivElement, HTMLElement>,
  ): boolean {
    const element = virtualizer.scrollElement;
    if (!element) {
      return false;
    }
    // Group renderers may replace the bubble at an array index during prepend;
    // resolve its stable render key in the committed DOM, not an old element.
    let target = [...this.messageElements.values()].find(
      (bubble) => bubble.dataset.messageId === anchor.messageKey && element.contains(bubble),
    );
    let top = anchor.top;
    if (!target && anchor.fixed) {
      // Search can fold a tall update whose top was above the viewport.
      const rowKey = this.#committedMessageRows.get(anchor.messageKey);
      if (rowKey) {
        target = virtualizer.elementsCache.get(rowKey);
        top = Math.max(top, 0);
      }
    }
    if (!target) {
      return false;
    }
    const rect = target.getBoundingClientRect();
    // A collapsed preview can keep its bubble but lose the visible part of its height.
    if (anchor.fixed && top + rect.height <= 0) {
      top = 0;
    }
    const delta = rect.top - element.getBoundingClientRect().top - top;
    if (Math.abs(delta) <= 1) {
      return false;
    }
    const before = element.scrollTop;
    const offset = Math.max(
      0,
      Math.min(element.scrollHeight - element.clientHeight, before + delta),
    );
    // A retained message can become unreachable at an edge when provisional rows retire.
    // Reissuing that clamped correction would keep the measurement loop alive forever.
    if (Math.abs(offset - before) <= 1) {
      return false;
    }
    // The scroll owner retires deferred row corrections represented by the DOM.
    // An ignored native write must not keep the measurement loop alive.
    virtualizer.scrollToOffset(offset, { behavior: "instant" });
    // This anchor remeasures the bubble itself. A later exact-landing frame would replay
    // the old offset if the reader scrolled before its native event was delivered.
    virtualizer.cancelScroll();
    const after = element.scrollTop;
    this.onLayoutCorrection(before, after);
    return after !== before;
  }
}
