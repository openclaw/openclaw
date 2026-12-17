import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";

export function normalizeXReplyTarget(target: string): string | undefined {
  const normalized = target.trim();
  const id = /^(?:x:)?(\d+)$/i.exec(normalized)?.[1];
  if (id) {
    return id;
  }
  const url = URL.parse(normalized);
  return url?.protocol === "https:" && url.hostname === "x.com" && !url.username && !url.password
    ? /^\/[^/]+\/status\/(\d+)\/?$/.exec(url.pathname)?.[1]
    : undefined;
}

export function resolveXThreadReply({
  target,
  threadId,
  replyTo,
}: {
  target: string;
  threadId?: string | number | null;
  replyTo?: string | null;
}) {
  const postId = normalizeXReplyTarget(target);
  if (!postId || (replyTo != null && postId !== normalizeXReplyTarget(replyTo))) {
    throw new PlatformMessageNotDispatchedError(
      "Use one X reply target, x:<postId> or https://x.com/<handle>/status/<postId>.",
      { cause: undefined, retryable: false },
    );
  }
  if (threadId == null) {
    return { target: postId };
  }
  const root = String(threadId).trim();
  if (!/^\d+$/u.test(root) || (typeof threadId === "number" && !Number.isSafeInteger(threadId))) {
    throw new PlatformMessageNotDispatchedError(
      "Pass the X conversation ID as a string of digits.",
      { cause: undefined, retryable: false },
    );
  }
  return { target: postId, threadId: root };
}
