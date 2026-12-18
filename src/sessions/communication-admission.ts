import { resolveSessionFullAccessConsent } from "../config/sessions/permission-selection.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveSessionCommunicationPolicy } from "./communication-policy.js";
import { parseCronRunScopeSuffix } from "./session-key-utils.js";

export type CommunicationEndpoint = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  entry: SessionEntry | undefined;
};

export type CommunicationApproval = {
  direction: "send" | "receive";
  endpoint: CommunicationEndpoint;
  automatic?: true;
};

export function isSessionCommunicationExempt(params: {
  source: CommunicationEndpoint | undefined;
  target: CommunicationEndpoint | undefined;
  ownedTask: boolean;
}): boolean {
  const { source, target } = params;
  return (
    params.ownedTask ||
    Boolean(
      source?.entry?.sessionId &&
      target?.entry?.sessionId &&
      source.agentId === target.agentId &&
      source.sessionKey === target.sessionKey &&
      source.storePath === target.storePath &&
      source.entry.sessionId === target.entry.sessionId,
    )
  );
}

export function sessionCommunicationParent(
  entry: SessionEntry | undefined,
  includeScheduled = true,
) {
  if (entry?.spawnedBy) {
    return { sessionKey: entry.spawnedBy, sessionId: entry.parentSessionId };
  }
  if (!includeScheduled) {
    return undefined;
  }
  const policy = entry?.cronRunContinuation?.scheduledToolPolicy;
  return (
    entry?.scheduledMemoryParent ??
    (policy?.mode === "account"
      ? { sessionKey: policy.ownerSessionKey, sessionId: undefined }
      : undefined)
  );
}

export function planSessionCommunication(params: {
  config: OpenClawConfig;
  source: readonly CommunicationEndpoint[];
  target: readonly CommunicationEndpoint[];
  ownedTask: boolean;
  sourceFullAccessConsent?: boolean;
}): { allowed: true; approvals: CommunicationApproval[] } | { allowed: false; error: string } {
  if (
    isSessionCommunicationExempt({
      source: params.source[0],
      target: params.target[0],
      ownedTask: params.ownedTask,
    })
  ) {
    return { allowed: true, approvals: [] };
  }
  const approvals: CommunicationApproval[] = [];
  for (const [direction, endpoints] of [
    ["send", params.source],
    ["receive", params.target],
  ] as const) {
    const inheritedDefaults = new Set<CommunicationEndpoint>();
    for (const endpoint of endpoints) {
      const parent = sessionCommunicationParent(endpoint.entry);
      const scope = parseCronRunScopeSuffix(endpoint.sessionKey);
      if (scope.runId) {
        inheritedDefaults.add(endpoint);
        if (parent && parent.sessionKey !== scope.baseSessionKey) {
          const base = endpoints.find(
            (candidate) =>
              candidate.agentId === endpoint.agentId &&
              candidate.sessionKey === scope.baseSessionKey,
          );
          if (base) {
            inheritedDefaults.add(base);
          }
        }
      } else if (parent && !endpoint.entry?.spawnedBy) {
        inheritedDefaults.add(endpoint);
      }
    }
    for (const endpoint of endpoints) {
      const entry = endpoint.entry;
      const mode =
        entry?.communication?.[direction] ??
        (inheritedDefaults.has(endpoint)
          ? "always"
          : resolveSessionCommunicationPolicy({ config: params.config, entry })[direction]);
      if (mode === "never") {
        return {
          allowed: false,
          error:
            "Session communication " + direction + " is disabled for " + endpoint.sessionKey + ".",
        };
      }
      if (mode === "ask") {
        const automatic =
          endpoint === endpoints[0] &&
          resolveSessionFullAccessConsent(endpoint.entry) !== undefined &&
          (direction === "receive" || params.sourceFullAccessConsent === true);
        approvals.push({ direction, endpoint, ...(automatic ? { automatic: true } : {}) });
      }
    }
  }
  return { allowed: true, approvals };
}

export function communicationEndpointBinding(endpoint: CommunicationEndpoint): string {
  return JSON.stringify([
    endpoint.agentId,
    endpoint.sessionKey,
    endpoint.storePath,
    communicationEntryBinding(endpoint.entry),
  ]);
}

export function communicationEntryBinding(entry: SessionEntry | undefined): string {
  return JSON.stringify([
    entry?.sessionId,
    entry?.previousSessionId,
    entry?.lifecycleRevision,
    entry?.archivedAt,
    entry?.communication,
    entry?.permissionMode,
    entry?.fullAccessConsentSessionId,
    entry?.sandbox,
    entry?.sandboxMode,
    entry?.visibility,
    entry?.parentSessionKey,
    entry?.parentSessionId,
    entry?.spawnedBy,
    entry?.scheduledMemoryParent,
    entry?.cronRunContinuation?.scheduledToolPolicy,
    entry?.owner,
    entry?.createdActor,
  ]);
}
