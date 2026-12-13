import { AgentSelectionRequiredError, resolveSoleAgentId } from "../agents/agent-scope.js";
import { getRuntimeConfig } from "../config/io.js";
import type { SessionEntry } from "../config/sessions.js";
import type { SessionTranscriptRuntimeTarget } from "../config/sessions/session-accessor.types.js";
import type { OpenClawConfig } from "../config/types.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { resolvePreferredSessionKeyForSessionIdMatches } from "../sessions/session-id-resolution.js";
import { resolveChatRunOwnerAgentId } from "./chat-run-owner.js";
import { tryResolveRunLookupAgentId } from "./session-request-agent.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

function sessionKeyMatchesAgent(sessionKey: string, agentId: string, cfg: OpenClawConfig): boolean {
  const normalizedAgentId = normalizeAgentId(agentId);
  const parsed = parseAgentSessionKey(sessionKey);
  if (!parsed && sessionKey.trim().toLowerCase().startsWith("agent:")) {
    return false;
  }
  try {
    return (
      resolveSessionStoreIdentity({ cfg, sessionKey, agentId, preserveQualifiedAddress: true })
        .agentId === normalizedAgentId
    );
  } catch (error) {
    if (error instanceof AgentSelectionRequiredError) {
      return false;
    }
    throw error;
  }
}

export function resolveSessionForRun(
  runId: string,
  opts: { agentId?: string; projection?: Pick<SessionRowProjection, "findBySessionId"> } = {},
): Pick<SessionTranscriptRuntimeTarget, "sessionKey" | "agentId"> | undefined {
  const context = getAgentRunContext(runId);
  if (context && !context.sessionKey) {
    return undefined;
  }
  const explicitAgentId = opts.agentId?.trim() ? normalizeAgentId(opts.agentId) : undefined;
  const cached = context?.sessionKey;
  const cachedAgentId = resolveChatRunOwnerAgentId(context ?? {});
  if (cached) {
    if (!cachedAgentId) {
      return undefined;
    }
    if (!explicitAgentId) {
      return { sessionKey: cached, agentId: cachedAgentId };
    }
  }
  const cfg = getRuntimeConfig();
  const requestedAgentId =
    explicitAgentId ?? tryResolveRunLookupAgentId(cfg) ?? resolveSoleAgentId(cfg);
  if (
    cached &&
    (!context?.agentId?.trim() || cachedAgentId === requestedAgentId) &&
    sessionKeyMatchesAgent(cached, requestedAgentId, cfg)
  ) {
    return { sessionKey: cached, agentId: cachedAgentId ?? requestedAgentId };
  }
  const matches: Array<{ key: string; entry: SessionEntry; agentId: string }> = [];
  for (const row of opts.projection?.findBySessionId({
    sessionId: runId,
    agentId: requestedAgentId,
    federated: true,
  }) ?? []) {
    const entry = row.sharingEntry ?? row.entry;
    if (
      entry?.sessionId === runId &&
      (!explicitAgentId || row.agentId === explicitAgentId) &&
      sessionKeyMatchesAgent(row.key, row.agentId, cfg)
    ) {
      matches.push({ key: row.key, entry, agentId: row.agentId });
    }
  }
  const storeKey = resolvePreferredSessionKeyForSessionIdMatches(
    matches.map(({ key, entry }) => [key, entry]),
    runId,
  );
  const selected = matches.find(({ key }) => key === storeKey);
  return selected ? { sessionKey: selected.key, agentId: selected.agentId } : undefined;
}
