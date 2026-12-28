export type ChatHistoryPagination = {
  totalMessages?: number;
  displayRevision?: string;
} & (
  | { hasMore: false; completeSnapshot?: true }
  | {
      hasMore: true;
      olderCursor?: string;
      // Cache trimming removes the page edge. Reopen the held source boundary,
      // rather than using a fresh tail's cursor and skipping discarded rows.
      needsBoundary?: true;
      nextOffset?: number;
    }
);

/** A delta cursor is usable only with the transcript already adopted by this pane. */
export type ChatHistoryCursor = {
  cursor: string;
  snapshotKey: string;
  sessionId: string | null;
};

export function samePagination(left: ChatHistoryPagination, right: ChatHistoryPagination): boolean {
  if (
    left.hasMore !== right.hasMore ||
    left.totalMessages !== right.totalMessages ||
    left.displayRevision !== right.displayRevision
  ) {
    return false;
  }
  if (left.hasMore && right.hasMore) {
    return (
      left.nextOffset === right.nextOffset &&
      left.olderCursor === right.olderCursor &&
      left.needsBoundary === right.needsBoundary
    );
  }
  return !left.hasMore && !right.hasMore && left.completeSnapshot === right.completeSnapshot;
}

export function trimmedChatHistoryPagination(
  pagination: ChatHistoryPagination,
): ChatHistoryPagination {
  return {
    hasMore: true,
    needsBoundary: true,
    ...(pagination.displayRevision ? { displayRevision: pagination.displayRevision } : {}),
    ...(pagination.totalMessages !== undefined ? { totalMessages: pagination.totalMessages } : {}),
  };
}
