import { normalizeAgentId } from "../../routing/session-key.js";
import type { SessionTranscriptInstance } from "./session-accessor.sqlite-contract.js";
import type {
  MemorySessionSelectors,
  MemorySessionTarget,
} from "./session-memory-targets.types.js";
import type { SessionParticipantIdentity } from "./session-participant-identity.js";

export function projectSessionMetadata(
  instance: SessionTranscriptInstance,
  participants: SessionParticipantIdentity[] = [],
): MemorySessionTarget {
  return {
    agentId: instance.agentId,
    sessionId: instance.sessionId,
    sessionKey: instance.sessionKey,
    ...(instance.provenanceKnown && instance.entry.pluginOwnerId
      ? { pluginOwnerId: instance.entry.pluginOwnerId }
      : {}),
    resolution: "live",
    ...instance.sourceMetadata,
    participants,
  };
}

export function unresolvedMemorySessionTarget(
  agentId: string,
  sessionId: string,
): MemorySessionTarget {
  return {
    agentId,
    sessionId,
    resolution: "unresolved",
    hookExternalContentSource: null,
    channel: null,
    accountId: null,
    chatType: null,
    participants: [],
  };
}

export function resolveMemorySessionSince(
  since: MemorySessionSelectors["since"],
): number | undefined {
  const resolved = typeof since === "string" ? Date.parse(since) : since;
  if (resolved !== undefined && !Number.isFinite(resolved)) {
    throw new Error(`Invalid memory session date: ${since}`);
  }
  return resolved;
}

export function hasMemorySessionSelectors(params: MemorySessionSelectors): boolean {
  const hasOtherSelectors = Boolean(
    params.sessionIds?.length || params.hookSources?.length || params.participants?.length,
  );
  if (params.channelScope && hasOtherSelectors) {
    throw new Error("Channel and chat type cannot be combined with other memory selectors.");
  }
  return Boolean(params.channelScope) || hasOtherSelectors;
}

export function selectMemorySessionTargets(
  params: MemorySessionSelectors,
  source: {
    instances: readonly SessionTranscriptInstance[];
    participants: ReadonlyMap<string, readonly SessionParticipantIdentity[]>;
    archives: readonly { sessionId: string; sessionKey: string; createdAt: number }[];
  },
): MemorySessionTarget[] {
  const sessionIds = new Set(params.sessionIds);
  const hookSources = new Set(params.hookSources);
  const participants = new Set(params.participants);
  const { channelScope } = params;
  const since = resolveMemorySessionSince(params.since);
  const resolvedSelectors = new Set<string>();
  const targets = new Map<string, MemorySessionTarget>();
  const instances = source.instances
    .filter((instance) => instance.agentId === normalizeAgentId(params.agentId))
    .toSorted(
      (left, right) =>
        left.sourceMetadata.createdAt - right.sourceMetadata.createdAt ||
        left.sessionId.localeCompare(right.sessionId),
    );
  for (const instance of instances) {
    const identities = [...(source.participants.get(instance.sessionKey) ?? [])];
    const { channel, chatType, hookExternalContentSource } = instance.sourceMetadata;
    const matches = channelScope
      ? channel &&
        chatType &&
        channel === channelScope.channel &&
        chatType === channelScope.chatType
      : sessionIds.has(instance.sessionId) ||
        sessionIds.has(instance.sessionKey) ||
        (hookExternalContentSource && hookSources.has(hookExternalContentSource)) ||
        identities.some((identity) => participants.has(identity.id));
    if (!matches) {
      continue;
    }
    resolvedSelectors.add(instance.sessionId);
    resolvedSelectors.add(instance.sessionKey);
    if (since === undefined || instance.sourceMetadata.createdAt >= since) {
      targets.set(instance.sessionId, projectSessionMetadata(instance, identities));
    }
  }
  if (!sessionIds.size) {
    return [...targets.values()];
  }
  for (const archive of source.archives) {
    resolvedSelectors.add(archive.sessionId);
    resolvedSelectors.add(archive.sessionKey);
    if (targets.has(archive.sessionId) || (since !== undefined && archive.createdAt < since)) {
      continue;
    }
    targets.set(archive.sessionId, {
      agentId: params.agentId,
      sessionId: archive.sessionId,
      sessionKey: archive.sessionKey,
      resolution: "archived",
      hookExternalContentSource: null,
      channel: null,
      accountId: null,
      chatType: null,
      createdAt: archive.createdAt,
      participants: [],
    });
  }
  for (const sessionId of sessionIds) {
    if (!resolvedSelectors.has(sessionId)) {
      targets.set(sessionId, unresolvedMemorySessionTarget(params.agentId, sessionId));
    }
  }
  return [...targets.values()];
}
