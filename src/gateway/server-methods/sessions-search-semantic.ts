import type {
  SessionsSearchSemanticHit,
  SessionsSearchSemanticStatus,
} from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import { resolveMemorySearchIndexConfig } from "../../agents/memory-search.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type {
  MemoryProviderHandle,
  MemorySearchHit,
} from "../../plugins/memory-provider-runtime-types.js";
import { getActiveMemoryProviderCore } from "../../plugins/memory-runtime.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveOperatorRoleAgents } from "../operator-role-policy.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

/** Memory search caps one request at 50 hits; several passages can share a session. */
const SEMANTIC_CANDIDATES_PER_AGENT = 50;
/** Interactive search must not wait on a slow embedding provider or a first index build. */
const SEMANTIC_AGENT_TIMEOUT_MS = 10_000;
const SEMANTIC_AGENT_CONCURRENCY = 4;

/** A meaning-based passage from one agent's session-memory index, before roster admission. */
type SemanticCandidate = { sessionId: string; snippet: string; score: number };

export type SemanticSearchCandidates = {
  status: SessionsSearchSemanticStatus;
  /** Best passage per transcript id, keyed by normalized agent id. */
  byAgent: ReadonlyMap<string, ReadonlyMap<string, SemanticCandidate>>;
};

/** One physical session store and the rows the caller may see, keyed by transcript id. */
export type SemanticSearchStore = {
  agentId: string;
  storePath: string;
  /** Current transcript id -> session key, for rows the caller may already see. */
  sessionKeysBySessionId: ReadonlyMap<string, string>;
};

export type SemanticSearchPage = {
  storePath: string;
  hits: SessionsSearchSemanticHit[];
};

type AgentOutcome = "disabled" | "failed" | "partial" | "complete";
type Log = Pick<GatewayRequestContext["logGateway"], "warn">;
type TranscriptIdentityParser = (
  hitPath: string,
) => { stem: string; ownerAgentId?: string; archived: boolean } | null;

/**
 * The agent's memory index holds its session transcripts: either `experimental.sessionMemory`
 * with the `sessions` source, or `rememberAcrossConversations` (on by default for single-user
 * installs). Semantic session search uses only this existing configuration.
 */
function sessionMemorySearchEnabled(cfg: OpenClawConfig, agentId: string, log: Log): boolean {
  try {
    return resolveMemorySearchIndexConfig(cfg, agentId)?.sources.includes("sessions") === true;
  } catch (error) {
    // Unreadable memory settings cannot be searched; report the agent as failed.
    log.warn(
      `semantic session search: memory settings for agent ${agentId} unavailable: ${formatErrorMessage(error)}`,
    );
    return true;
  }
}

/**
 * Keeps passages from the agent's own live transcripts. Archived generations, other agents'
 * transcripts and memory notes never become session matches.
 */
function readCandidate(
  hit: MemorySearchHit,
  agentId: string,
  parseIdentity: TranscriptIdentityParser,
): SemanticCandidate | undefined {
  if (hit.source !== "sessions") {
    return undefined;
  }
  const identity = parseIdentity(hit.reference.id);
  if (!identity || identity.archived) {
    return undefined;
  }
  if (identity.ownerAgentId && identity.ownerAgentId !== agentId) {
    return undefined;
  }
  return {
    sessionId: identity.stem,
    snippet: hit.excerpt,
    score: typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0,
  };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * Meaning-based passages from the session-memory index of every agent the request may
 * cover. This runs before the roster selection is held, because embedding a query can be
 * slow; `admitSemanticCandidates` later keeps only passages of rows the caller can see.
 * Provider failures and timeouts downgrade the status instead of failing the request.
 */
export async function searchSessionMemoryCandidates(params: {
  cfg: OpenClawConfig;
  client: GatewayClient | null;
  query: string;
  /** Restricts the search to one agent, as the roster scope does. */
  agentId?: string;
  signal?: AbortSignal;
  log: Log;
}): Promise<SemanticSearchCandidates> {
  const roleAgents = resolveOperatorRoleAgents(params.client, params.cfg)?.map(normalizeAgentId);
  const requested = params.agentId ? normalizeAgentId(params.agentId) : undefined;
  const agentIds = listAgentIds(params.cfg)
    .map(normalizeAgentId)
    .filter(
      (agentId) =>
        (!requested || agentId === requested) &&
        (!roleAgents || roleAgents.includes(agentId)) &&
        sessionMemorySearchEnabled(params.cfg, agentId, params.log),
    );
  if (agentIds.length === 0) {
    return { status: "disabled", byAgent: new Map() };
  }
  const connect = params.client?.connect;
  const connId = params.client?.connId;
  if (connect?.role !== "operator" || !connId) {
    return { status: "unavailable", byAgent: new Map() };
  }
  const scopes = Object.freeze([...(connect.scopes ?? [])]);
  const { extractTranscriptIdentityFromSessionsMemoryHit } =
    await import("../../plugin-sdk/session-transcript-hit.js");
  const outcomes = await mapWithConcurrency(
    agentIds,
    SEMANTIC_AGENT_CONCURRENCY,
    async (agentId): Promise<{ outcome: AgentOutcome; hits?: Map<string, SemanticCandidate> }> => {
      const deadline = AbortSignal.timeout(SEMANTIC_AGENT_TIMEOUT_MS);
      const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
      const lease: { provider?: MemoryProviderHandle } = {};
      try {
        const page = await racePromiseWithAbortSignal(async () => {
          const acquired = await getActiveMemoryProviderCore({
            cfg: params.cfg,
            agentId,
            // Interactive search shares the agent's resident index manager. One-shot `cli`
            // readers resync before every query, which is too costly per keystroke.
            purpose: "default",
            context: {
              authority: { kind: "operator", scopes, connId },
              assertCurrent: () => signal.throwIfAborted(),
              signal,
            },
          });
          const provider = acquired.provider;
          if (!provider) {
            throw new Error(acquired.error ?? "memory provider unavailable");
          }
          lease.provider = provider;
          // Only the legacy memory contract names session transcripts by path; native
          // provider references are opaque and cannot be mapped to a conversation.
          if (
            acquired.adapter !== "legacy" ||
            !provider.capabilities.sources.includes("sessions")
          ) {
            return undefined;
          }
          return await provider.search({
            query: params.query,
            maxResults: SEMANTIC_CANDIDATES_PER_AGENT,
            sources: ["sessions"],
          });
        }, signal);
        if (!page) {
          return { outcome: "disabled" };
        }
        // Keep the best passage per transcript; the UI lists conversations, not passages.
        const hits = new Map<string, SemanticCandidate>();
        for (const hit of page.hits) {
          const candidate = readCandidate(
            hit,
            agentId,
            extractTranscriptIdentityFromSessionsMemoryHit,
          );
          const current = candidate && hits.get(candidate.sessionId);
          if (candidate && (!current || candidate.score > current.score)) {
            hits.set(candidate.sessionId, candidate);
          }
        }
        return { outcome: page.coverage === "partial" ? "partial" : "complete", hits };
      } catch (error) {
        // A cancelled request must not publish a degraded result.
        params.signal?.throwIfAborted();
        params.log.warn(
          `semantic session search: agent ${agentId} memory search failed: ${
            deadline.aborted
              ? `timed out after ${SEMANTIC_AGENT_TIMEOUT_MS} ms`
              : formatErrorMessage(error)
          }`,
        );
        return { outcome: "failed" };
      } finally {
        await lease.provider?.close().catch(() => undefined);
      }
    },
  );
  const byAgent = new Map<string, ReadonlyMap<string, SemanticCandidate>>();
  outcomes.forEach(({ hits }, index) => {
    if (hits) {
      byAgent.set(agentIds[index]!, hits);
    }
  });
  const enabled = outcomes.filter(({ outcome }) => outcome !== "disabled");
  const status: SessionsSearchSemanticStatus =
    enabled.length === 0
      ? "disabled"
      : enabled.every(({ outcome }) => outcome === "failed")
        ? "unavailable"
        : enabled.some(({ outcome }) => outcome !== "complete")
          ? "partial"
          : "ok";
  return { status, byAgent };
}

/**
 * Keeps passages whose transcript is the current transcript of a selected, visible row in
 * the same agent's store. The memory index can hold transcripts the roster scope excludes.
 */
export function admitSemanticCandidates(
  candidates: SemanticSearchCandidates,
  stores: readonly SemanticSearchStore[],
): SemanticSearchPage[] {
  return stores.map((store) => {
    const agentHits = candidates.byAgent.get(normalizeAgentId(store.agentId));
    const hits: SessionsSearchSemanticHit[] = [];
    for (const [sessionId, sessionKey] of store.sessionKeysBySessionId) {
      const candidate = agentHits?.get(sessionId);
      if (candidate) {
        hits.push({ sessionKey, ...candidate });
      }
    }
    return { storePath: store.storePath, hits };
  });
}
