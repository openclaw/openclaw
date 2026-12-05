import type { WebClient } from "@slack/web-api";

type SlackCursorResponse = {
  response_metadata?: { next_cursor?: string };
};

// Slack documents an empty cursor as the only normal termination signal. This
// backstop is deliberately far above any plausible channel or user directory.
const SLACK_CURSOR_PAGE_LIMIT = 10_000;

export const SLACK_CONVERSATION_LIST_TYPES = [
  "public_channel",
  "private_channel",
  "mpim",
  "im",
] as const;
export type SlackConversationListType = (typeof SLACK_CONVERSATION_LIST_TYPES)[number];

export const fetchSlackChannelListPage = (
  client: WebClient,
  cursor?: string,
  page: { types?: string; excludeArchived?: boolean; limit?: number } = {},
) =>
  client.conversations.list({
    types: page.types ?? "public_channel,private_channel",
    exclude_archived: page.excludeArchived ?? false,
    limit: page.limit ?? 1000,
    cursor,
  });

type SlackCursorPageSource<TItem, TResponse extends SlackCursorResponse> = {
  fetchPage: (cursor?: string) => Promise<TResponse>;
  collectPageItems: (response: TResponse) => TItem[];
};

export async function* iterateSlackCursorPages<TItem, TResponse extends SlackCursorResponse>(
  params: SlackCursorPageSource<TItem, TResponse>,
): AsyncGenerator<TItem[]> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();

  for (let pageCount = 1; pageCount <= SLACK_CURSOR_PAGE_LIMIT; pageCount += 1) {
    const response = await params.fetchPage(cursor);
    // Inspect the next cursor only if the caller needs another page.
    yield params.collectPageItems(response);
    const nextCursor = response.response_metadata?.next_cursor?.trim() || undefined;
    if (!nextCursor) {
      return;
    }
    if (seenCursors.has(nextCursor)) {
      throw new Error(`Slack cursor pagination repeated a cursor after ${pageCount} pages`);
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  throw new Error(`Slack cursor pagination exceeded ${SLACK_CURSOR_PAGE_LIMIT} pages`);
}

export async function collectSlackCursorPages<TItem, TResponse extends SlackCursorResponse>(
  params: SlackCursorPageSource<TItem, TResponse>,
): Promise<TItem[]> {
  const items: TItem[] = [];
  for await (const page of iterateSlackCursorPages(params)) {
    items.push(...page);
  }
  return items;
}
