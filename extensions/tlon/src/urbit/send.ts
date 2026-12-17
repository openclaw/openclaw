import { scot, da } from "@urbit/aura";
import {
  createMessageReceiptFromOutboundResults,
  type MessageReceiptPartKind,
} from "openclaw/plugin-sdk/channel-outbound";
import { normalizeTlonPostId } from "../targets.js";
import type { UrbitSSEClient } from "./sse-client.js";
import { markdownToStory, createImageBlock, isImageUrl, type Story } from "./story.js";

type SendStoryParams = {
  api: { poke: (...args: Parameters<UrbitSSEClient["poke"]>) => Promise<unknown> };
  fromShip: string;
  toShip: string;
  story: Story;
  kind?: MessageReceiptPartKind;
};

function createTlonSendReceipt(params: {
  messageId: string;
  conversationId: string;
  root?: string;
  kind: MessageReceiptPartKind;
}) {
  return createMessageReceiptFromOutboundResults({
    results: [
      {
        channel: "tlon",
        messageId: params.messageId,
        conversationId: params.conversationId,
      },
    ],
    threadId: params.root,
    replyToId: params.root,
    kind: params.kind,
  });
}

export async function sendDm({
  text,
  ...params
}: Omit<SendStoryParams, "story" | "kind"> & { text: string }) {
  return sendDmWithStory({ ...params, story: markdownToStory(text), kind: "text" });
}

export async function sendDmWithStory({ toShip, ...params }: SendStoryParams) {
  return sendChatWithStory({ ...params, target: { kind: "dm", ship: toShip } });
}

type SendClubStoryParams = Omit<SendStoryParams, "toShip"> & { clubId: string };

export async function sendClubMessage({
  text,
  ...params
}: Omit<SendClubStoryParams, "story" | "kind"> & { text: string }) {
  return sendClubMessageWithStory({ ...params, story: markdownToStory(text), kind: "text" });
}

export async function sendClubMessageWithStory({ clubId, ...params }: SendClubStoryParams) {
  return sendChatWithStory({ ...params, target: { kind: "club", clubId } });
}

async function sendChatWithStory({
  api,
  fromShip,
  target,
  story,
  kind = "unknown",
}: Omit<SendStoryParams, "toShip"> & {
  target: { kind: "dm"; ship: string } | { kind: "club"; clubId: string };
}) {
  const sentAt = Date.now();
  const idUd = scot("ud", da.fromUnix(sentAt));
  const id = `${fromShip}/${idUd}`;

  const delta = {
    add: {
      memo: {
        content: story,
        author: fromShip,
        sent: sentAt,
      },
      kind: null,
      time: null,
    },
  };

  const diff = { id, delta };
  const conversationId = target.kind === "dm" ? target.ship : `club:${target.clubId}`;

  await api.poke({
    app: "chat",
    mark: target.kind === "dm" ? "chat-dm-action" : "chat-club-action",
    json:
      target.kind === "dm"
        ? { ship: target.ship, diff }
        : { id: target.clubId, diff: { uid: "0v0", delta: { writ: diff } } },
  });

  return {
    channel: "tlon",
    messageId: id,
    receipt: createTlonSendReceipt({ messageId: id, conversationId, kind }),
  };
}

type SendGroupStoryParams = Omit<SendStoryParams, "toShip"> & {
  hostShip: string;
  channelName: string;
  replyToId?: string | null;
};

export async function sendGroupMessage({
  text,
  ...params
}: Omit<SendGroupStoryParams, "story" | "kind"> & { text: string }) {
  return sendGroupMessageWithStory({ ...params, story: markdownToStory(text), kind: "text" });
}

export async function sendGroupMessageWithStory({
  api,
  fromShip,
  hostShip,
  channelName,
  story,
  replyToId,
  kind = "unknown",
}: SendGroupStoryParams) {
  const sentAt = Date.now();

  const root = replyToId == null ? undefined : normalizeTlonPostId(replyToId);
  if (replyToId != null && !root) {
    throw new Error("Use a numeric Tlon root post ID.");
  }
  const formattedReplyId = root ? scot("ud", BigInt(root)) : undefined;

  const memo = { content: story, author: fromShip, sent: sentAt };
  const action = {
    channel: {
      nest: `chat/${hostShip}/${channelName}`,
      action: {
        post: formattedReplyId
          ? { reply: { id: formattedReplyId, action: { add: memo } } }
          : { add: { ...memo, kind: "/chat", blob: null, meta: null } },
      },
    },
  };

  await api.poke({
    app: "channels",
    mark: "channel-action-1",
    json: action,
  });

  const messageId = `${fromShip}/${sentAt}`;
  return {
    channel: "tlon",
    messageId,
    receipt: createTlonSendReceipt({
      messageId,
      conversationId: `${hostShip}/${channelName}`,
      root,
      kind,
    }),
  };
}

export function buildMediaStory(text: string | undefined, mediaUrl: string | undefined): Story {
  const story: Story = [];
  const cleanText = text?.trim() ?? "";
  const cleanUrl = mediaUrl?.trim() ?? "";

  if (cleanText) {
    story.push(...markdownToStory(cleanText));
  }

  if (cleanUrl && isImageUrl(cleanUrl)) {
    story.push(createImageBlock(cleanUrl, ""));
  } else if (cleanUrl) {
    story.push({ inline: [{ link: { href: cleanUrl, content: cleanUrl } }] });
  }

  return story.length > 0 ? story : [{ inline: [""] }];
}
