import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { resolveGoogleChatThread } from "./thread-target.js";

export function normalizeGoogleChatReplyTarget(params: {
  payload: ReplyPayload;
  space: string;
  sourceMessageName?: string;
  replyThreadName?: string;
}): ReplyPayload {
  const replyTo = params.payload.replyToId;
  const replyToId =
    params.sourceMessageName && replyTo === params.sourceMessageName
      ? params.replyThreadName
      : resolveGoogleChatThread(params.space, undefined, replyTo);
  return replyToId === replyTo ? params.payload : { ...params.payload, replyToId };
}
