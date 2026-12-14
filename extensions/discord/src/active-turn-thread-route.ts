import { normalizeOptionalString as normalizeId } from "openclaw/plugin-sdk/string-coerce-runtime";
type ActiveDiscordTurnThreadRoute = {
  accountId?: string;
  sourceChannelId: string;
  sourceMessageId: string;
  adoptedThreadId?: string;
  onThreadAdopted: (threadId: string) => Promise<void> | void;
  onThreadReplyDelivered?: (threadId: string) => void;
  onThreadAdoptionError?: (error: unknown) => void;
};

const activeRoutes = new Map<string, Set<ActiveDiscordTurnThreadRoute>>();

function findSourceRoute(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  sourceChannelId?: string;
  sourceMessageId?: string;
}) {
  const key = normalizeId(params.sessionKey ?? undefined);
  const sourceChannelId = normalizeId(params.sourceChannelId);
  const sourceMessageId = normalizeId(params.sourceMessageId);
  if (key && sourceChannelId && sourceMessageId) {
    return Array.from(activeRoutes.get(key) ?? []).find(
      (candidate) =>
        sourceChannelId === candidate.sourceChannelId &&
        sourceMessageId === candidate.sourceMessageId &&
        (!candidate.accountId || !params.accountId || candidate.accountId === params.accountId),
    );
  }
  return undefined;
}

export function resolveDiscordAdoptedReplyThread(params: Parameters<typeof findSourceRoute>[0]) {
  return findSourceRoute(params)?.adoptedThreadId;
}

export function beginDiscordActiveTurnThreadRoute(
  sessionKey: string | undefined,
  route: ActiveDiscordTurnThreadRoute,
): () => void {
  const key = normalizeId(sessionKey);
  if (!key) {
    return () => {};
  }
  const routes = activeRoutes.get(key) ?? new Set<ActiveDiscordTurnThreadRoute>();
  routes.add(route);
  activeRoutes.set(key, routes);
  return () => {
    routes.delete(route);
    if (routes.size === 0 && activeRoutes.get(key) === routes) {
      activeRoutes.delete(key);
    }
  };
}

export async function notifyDiscordActiveTurnThreadCreated(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  sourceChannelId?: string;
  sourceMessageId?: string;
  threadId?: string;
}): Promise<void> {
  const threadId = normalizeId(params.threadId);
  const route = findSourceRoute(params);
  if (!route || !threadId) {
    return;
  }
  route.adoptedThreadId = threadId;
  try {
    await route.onThreadAdopted(threadId);
  } catch (error) {
    route.onThreadAdoptionError?.(error);
  }
}

export function notifyDiscordActiveTurnThreadReplyDelivered(params: {
  sessionKey?: string | null;
  accountId?: string | null;
  threadId?: string;
}): boolean {
  const key = normalizeId(params.sessionKey ?? undefined);
  const threadId = normalizeId(params.threadId);
  if (!key || !threadId) {
    return false;
  }
  const route = Array.from(activeRoutes.get(key) ?? []).find(
    (candidate) =>
      candidate.adoptedThreadId === threadId &&
      (!candidate.accountId || !params.accountId || candidate.accountId === params.accountId),
  );
  if (!route) {
    return false;
  }
  route.onThreadReplyDelivered?.(threadId);
  return true;
}
