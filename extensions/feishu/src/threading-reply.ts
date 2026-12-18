export function normalizeFeishuNativeMessageId(
  value: string | number | null | undefined,
): string | undefined {
  if (value == null) {
    return undefined;
  }
  const id = typeof value === "number" ? String(value) : value.trim();
  return id.startsWith("om_") ? id : undefined;
}

export function resolveFeishuReplyTransport({
  replyToId,
  threadId,
}: {
  replyToId?: string | null;
  threadId?: string | number | null;
}) {
  return {
    replyToId: normalizeFeishuNativeMessageId(replyToId) ?? null,
    threadId: threadId ?? null,
  };
}
