import { resolveSessionFullAccessConsent } from "../config/sessions/permission-selection.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveSessionCommunicationPolicy,
  type EffectiveSessionCommunicationPolicy,
  type SessionCommunicationPolicy,
} from "./communication-policy.js";

export type CommunicationEndpoint = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  entry: SessionEntry | undefined;
  policyDefaults?: EffectiveSessionCommunicationPolicy;
  createdPolicy?: SessionCommunicationPolicy;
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
    for (const endpoint of endpoints) {
      const entry = endpoint.entry;
      const mode =
        entry?.communication?.[direction] ??
        (endpoint.policyDefaults ??
          resolveSessionCommunicationPolicy({ config: params.config, entry }))[direction];
      const created = endpoint.createdPolicy?.[direction];
      if (mode !== "never" && created === "never") {
        return {
          allowed: false,
          error: `Session communication ${direction} is disabled for ${endpoints[0]?.sessionKey} by the setting it was created with.`,
        };
      }
      if (mode === "never") {
        return {
          allowed: false,
          error:
            `Session communication ${direction} is disabled for ${endpoints[0]?.sessionKey}` +
            (endpoint === endpoints[0] ? "." : " by a session it was created from."),
        };
      }
      if (mode === "ask" || created === "ask") {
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
