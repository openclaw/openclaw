import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";

export function isXPostId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9]{1,19}$/.test(value);
}

export function normalizeXReplyTarget(target: string): string | undefined {
  if (typeof target !== "string") {
    return undefined;
  }
  const normalized = target.trim();
  const postId = normalized.replace(/^x:/i, "");
  if (isXPostId(postId)) {
    return postId;
  }
  const url = URL.parse(normalized);
  const id =
    url?.protocol === "https:" && url.hostname === "x.com" && !url.username && !url.password
      ? /^\/[^/]+\/status\/(\d+)\/?$/.exec(url.pathname)?.[1]
      : undefined;
  return isXPostId(id) ? id : undefined;
}

export function resolveXConversationId(threadId: unknown): string | undefined {
  if (threadId == null) {
    return undefined;
  }
  const root =
    typeof threadId === "number" && Number.isSafeInteger(threadId)
      ? String(threadId)
      : typeof threadId === "string"
        ? threadId.trim()
        : undefined;
  if (!isXPostId(root)) {
    throw new PlatformMessageNotDispatchedError(
      "Pass the X conversation ID as a string of 1 to 19 digits.",
      { cause: undefined, retryable: false },
    );
  }
  return root;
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
  const root = resolveXConversationId(threadId);
  return root ? { target: postId, threadId: root } : { target: postId };
}
