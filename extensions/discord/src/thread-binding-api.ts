export const defaultTopLevelPlacement = "child" as const;

type TransportContext = Readonly<Record<string, string | number | undefined>>;

export function captureTransportContext({ meta }: { meta?: Record<string, unknown> }) {
  const userId = meta?.discordDmUserId;
  const channelId = meta?.discordDmChannelId;
  return typeof userId === "string" && typeof channelId === "string"
    ? { userId, channelId }
    : undefined;
}

export function resolveDeliveryPlacement({
  intended,
  reported,
  contexts,
}: {
  intended: { to: string; threadId?: string | number | null };
  reported: { targets: readonly string[]; threads: readonly string[] };
  contexts: readonly TransportContext[];
}) {
  if (!contexts.length) {
    return "default" as const;
  }
  const { userId, channelId } = contexts[0]!;
  const to = intended.to.trim().toLowerCase();
  if (
    !userId ||
    !channelId ||
    intended.threadId != null ||
    reported.threads.length ||
    ![`user:${userId}`, `discord:user:${userId}`, `discord:${userId}`, `<@${userId}>`, `<@!${userId}>`].includes(to) ||
    !contexts.every((ctx) => ctx.userId === userId && ctx.channelId === channelId) ||
    !reported.targets.length ||
    !reported.targets.every((target) => target === channelId || target === `channel:${channelId}`)
  ) {
    return undefined;
  }
  return { canonicalTo: `user:${userId}` };
}
