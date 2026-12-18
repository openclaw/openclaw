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
  policyParent?: CommunicationEndpoint;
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
    const overriddenDefaults = new Set<CommunicationEndpoint>();
    for (const run of endpoints) {
      if (run.policyParent && run.entry?.communication?.[direction] !== undefined) {
        const scope = parseCronRunScopeSuffix(run.sessionKey);
        if (scope.runId && scope.baseSessionKey === run.policyParent.sessionKey) {
          overriddenDefaults.add(run.policyParent);
        }
      }
    }
    for (const endpoint of endpoints) {
      const entry = endpoint.entry;
      const mode =
        entry?.communication?.[direction] ??
        (endpoint.policyParent || overriddenDefaults.has(endpoint)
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
