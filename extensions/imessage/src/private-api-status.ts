export type IMessagePrivateApiStatus = {
  available: boolean;
  v2Ready: boolean;
  selectors: Record<string, boolean>;
  rpcMethods: string[];
  cliCapabilities?: {
    sendRichSupportsAttachment?: boolean;
    pollSendSupportsNoComment?: boolean;
    pollSendReturnsPollGuid?: boolean;
  };
  statusMessage?: string;
  error?: string;
};

type PrivateApiCacheEntry = {
  status: IMessagePrivateApiStatus;
  expiresAt: number;
};

const FOUNDATIONAL_RPC_METHODS = new Set<string>([
  "chats.list",
  "messages.history",
  "watch.subscribe",
  "watch.unsubscribe",
  "send",
]);

const bridgeStatusCache = new Map<string, PrivateApiCacheEntry>();

function normalizeCliPath(cliPath?: string | null): string {
  return cliPath?.trim() || "imsg";
}

export function imessageRpcSupportsMethod(
  status: IMessagePrivateApiStatus | undefined,
  method: string,
): boolean {
  if (!status?.available) {
    return false;
  }
  if (status.rpcMethods.length === 0) {
    return FOUNDATIONAL_RPC_METHODS.has(method);
  }
  return status.rpcMethods.includes(method);
}

export function getCachedIMessagePrivateApiStatus(
  cliPath?: string | null,
): IMessagePrivateApiStatus | undefined {
  const key = normalizeCliPath(cliPath);
  const entry = bridgeStatusCache.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt === 0) {
    return entry.status;
  }
  if (entry.expiresAt <= Date.now()) {
    bridgeStatusCache.delete(key);
    return undefined;
  }
  return entry.status;
}

export function invalidateCachedIMessagePrivateApiStatus(cliPath?: string | null): void {
  bridgeStatusCache.delete(normalizeCliPath(cliPath));
}

export function setCachedIMessagePrivateApiStatus(
  cliPath: string,
  status: IMessagePrivateApiStatus,
  expiresAt = 0,
): void {
  bridgeStatusCache.set(normalizeCliPath(cliPath), { status, expiresAt });
}
