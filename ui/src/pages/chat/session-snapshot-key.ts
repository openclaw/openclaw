import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { readOfflineStorageScope, type OfflineStorageClient } from "../../app/boot-record.ts";
import {
  DEFAULT_MAIN_KEY,
  isUiGlobalSessionKey,
  normalizeAgentId,
  normalizeSessionKeyForUiComparison,
  parseAgentSessionKey,
  resolveUiConfiguredMainKey,
  resolveUiDefaultAgentId,
  resolveUiSelectedGlobalAgentId,
  type UiSessionDefaultsHost,
} from "../../lib/sessions/session-key.ts";

type ChatSnapshotKeyHost = Pick<
  UiSessionDefaultsHost,
  "assistantAgentId" | "agentsList" | "hello"
> & {
  settings?: { gatewayUrl?: string | null };
  client?: OfflineStorageClient | null;
  connected?: boolean;
};

type ChatSnapshotKeyTarget = {
  sessionKey: string;
  agentId?: string | null;
};

const sourceIds = new WeakMap<object, number>();
let nextSourceId = 0;

// Scalar identity distinguishes replacement clients without retaining them.
// Account-backed snapshot keys still use their durable scope below.
export function resolveChatSnapshotSourceId(host: ChatSnapshotKeyHost): number {
  const source = host.client ?? host;
  let id = sourceIds.get(source);
  if (id === undefined) {
    id = ++nextSourceId;
    sourceIds.set(source, id);
  }
  return id;
}

export function resolveChatSnapshotSessionKey(
  host: ChatSnapshotKeyHost,
  target: ChatSnapshotKeyTarget,
): string {
  const parsed = parseAgentSessionKey(target.sessionKey);
  const explicitAgentId = target.agentId?.trim();
  const agentId = explicitAgentId
    ? normalizeAgentId(explicitAgentId)
    : parsed
      ? normalizeAgentId(parsed.agentId)
      : isUiGlobalSessionKey(target.sessionKey)
        ? resolveUiSelectedGlobalAgentId(host)
        : resolveUiDefaultAgentId(host);
  const normalizedSessionKey = normalizeSessionKeyForUiComparison(target.sessionKey);
  const normalized = parsed
    ? normalizedSessionKey.split(":").slice(2).join(":")
    : normalizedSessionKey;
  const configuredMainKey = resolveUiConfiguredMainKey(host);
  const sessionKey =
    isUiGlobalSessionKey(target.sessionKey) ||
    normalized === DEFAULT_MAIN_KEY ||
    normalized === configuredMainKey
      ? DEFAULT_MAIN_KEY
      : normalized;
  return `agent:${agentId}:${sessionKey}`;
}

export function resolveChatSnapshotKey(
  host: ChatSnapshotKeyHost,
  target: ChatSnapshotKeyTarget,
): string {
  return `${resolveChatSnapshotScopeKey(host)}\u0000${resolveChatSnapshotSessionKey(host, target)}`;
}

export function resolveChatSnapshotScopeKey(host: ChatSnapshotKeyHost): string {
  const gateway = host.settings?.gatewayUrl;
  const account = readOfflineStorageScope({ client: host.client });
  if (gateway && account) {
    return `scope:${JSON.stringify([gatewayCredentialScope(gateway), account])}`;
  }
  return `scope:unowned:${resolveChatSnapshotSourceId(host)}`;
}
