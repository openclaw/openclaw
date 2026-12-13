import type { channelHistoryEdits } from "openclaw/plugin-sdk/reply-history";
import { fetchAllGraphPages, fetchGraphJson } from "./graph.js";
import { htmlToPlainText } from "./inbound.js";
import type { MSTeamsRequestDeadline } from "./request-timeout.js";

export type GraphThreadMessage = {
  id?: string;
  from?: {
    user?: { displayName?: string; id?: string };
    application?: { displayName?: string; id?: string };
  };
  body?: { content?: string; contentType?: string };
  createdDateTime?: string;
};

const MAX_REPLY_PAGES = 50;

function compareThreadMessagesChronologically(
  a: GraphThreadMessage,
  b: GraphThreadMessage,
): number {
  const timeDelta = Date.parse(a.createdDateTime ?? "") - Date.parse(b.createdDateTime ?? "");
  return timeDelta || (a.id ?? "").localeCompare(b.id ?? "");
}

export function stripHtmlFromTeamsMessage(html: string): string {
  return htmlToPlainText(html.replace(/<at[^>]*>(.*?)<\/at>/gi, "@$1"));
}

export async function fetchChannelMessage(
  token: string,
  groupId: string,
  channelId: string,
  messageId: string,
  deadline?: MSTeamsRequestDeadline,
): Promise<GraphThreadMessage | undefined> {
  const path = `/teams/${encodeURIComponent(groupId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`;
  try {
    return await fetchGraphJson<GraphThreadMessage>({
      token,
      path,
      ...(deadline ? { deadline } : {}),
    });
  } catch {
    return undefined;
  }
}

export async function fetchChatMessageText(
  token: string,
  chatId: string,
  messageId: string,
  deadline?: MSTeamsRequestDeadline,
): Promise<string | undefined> {
  const path = `/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`;
  try {
    const msg = await fetchGraphJson<GraphThreadMessage>({
      token,
      path,
      ...(deadline ? { deadline } : {}),
    });
    const raw = msg.body?.content ?? "";
    const text = msg.body?.contentType === "html" ? stripHtmlFromTeamsMessage(raw) : raw.trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

export async function fetchThreadReplies(
  token: string,
  groupId: string,
  channelId: string,
  messageId: string,
  deadline?: MSTeamsRequestDeadline,
): Promise<GraphThreadMessage[]> {
  const path = `/teams/${encodeURIComponent(groupId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/replies?$top=50`;
  const { items, truncated } = await fetchAllGraphPages<GraphThreadMessage>({
    token,
    path,
    maxPages: MAX_REPLY_PAGES,
    ...(deadline ? { deadline } : {}),
  });
  if (truncated) {
    throw new Error("MS Teams thread replies pagination did not reach the newest replies");
  }

  if (items.length <= 50) {
    return items;
  }
  const hasCompleteTimestamps = items.every((item) =>
    Number.isFinite(Date.parse(item.createdDateTime ?? "")),
  );
  if (!hasCompleteTimestamps) {
    throw new Error("MS Teams thread replies have incomplete timestamps");
  }
  return items.toSorted(compareThreadMessagesChronologically).slice(-50);
}

type ThreadContextMessage = {
  message_id?: string;
  sender: string;
  body: string;
};

export function buildThreadContext(
  messages: GraphThreadMessage[],
  currentMessageId?: string,
  edits?: ReturnType<typeof channelHistoryEdits>,
): ThreadContextMessage[] {
  const context: ThreadContextMessage[] = [];
  for (const msg of messages) {
    if (msg.id && msg.id === currentMessageId) {
      continue;
    }
    const sender = msg.from?.user?.displayName ?? msg.from?.application?.displayName ?? "unknown";
    const contentType = msg.body?.contentType ?? "text";
    const rawContent = msg.body?.content ?? "";
    const content =
      contentType === "html" ? stripHtmlFromTeamsMessage(rawContent) : rawContent.trim();
    if (!content) {
      continue;
    }
    const entry = { message_id: msg.id, sender, body: content };
    edits?.track(entry, msg.from?.user?.id ?? msg.from?.application?.id);
    context.push(entry);
  }
  return context;
}
