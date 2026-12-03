import type {
  SessionsSearchSemanticHit,
  SessionsSearchSemanticStatus,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveMemorySearchIndexConfig } from "../../agents/memory-search.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MemorySearchHit } from "../../plugins/memory-provider-runtime-types.js";
import { getActiveMemoryProviderCore } from "../../plugins/memory-runtime.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { resolveOperatorRoleAgents } from "../operator-role-policy.js";
import type { GatewayClient } from "./types.js";

/** Memory search caps one request at 50 hits; several passages can share a session. */
const SEMANTIC_CANDIDATES_PER_AGENT = 50;

/** One physical session store and the admitted rows it may return, keyed by transcript id. */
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

export type SemanticSearchOutcome = {
  status: SessionsSearchSemanticStatus;
  pages: SemanticSearchPage[];
};

type AgentOutcome = "disabled" | "failed" | "partial" | "complete";

/**
 * The agent's memory index holds its session transcripts: either `experimental.sessionMemory`
 * with the `sessions` source, or `rememberAcrossConversations` (on by default for single-user
 * installs). Search here reads only that indexed corpus; it never enables or extends indexing.
 */
function sessionMemorySearchEnabled(cfg: OpenClawConfig, agentId: string): boolean {
  try {
    return resolveMemorySearchIndexConfig(cfg, agentId)?.sources.includes("sessions") === true;
  } catch {
    // An agent whose memory secrets are unavailable cannot search; report it as failed.
    return true;
  }
}

/**
 * Maps a provider hit to an admitted session of this store, or drops it.
 * Only current, non-archived transcripts of rows already selected for the caller qualify:
 * the memory index can hold transcripts the caller's roster scope excludes.
 */
function admitHit(
  hit: MemorySearchHit,
  store: SemanticSearchStore,
  parseIdentity: (
    hitPath: string,
  ) => { stem: string; ownerAgentId?: string; archived: boolean } | null,
): SessionsSearchSemanticHit | undefined {
  if (hit.source !== "sessions") {
    return undefined;
  }
  const identity = parseIdentity(hit.reference.id);
  if (!identity || identity.archived) {
    return undefined;
  }
  if (identity.ownerAgentId && identity.ownerAgentId !== normalizeAgentId(store.agentId)) {
    return undefined;
  }
  const sessionKey = store.sessionKeysBySessionId.get(identity.stem);
  if (!sessionKey) {
    return undefined;
  }
  return {
    sessionKey,
    sessionId: identity.stem,
    snippet: hit.excerpt,
    score: typeof hit.score === "number" && Number.isFinite(hit.score) ? hit.score : 0,
  };
}

/**
 * Meaning-based matches from each selected agent's session-memory corpus.
 * Agents without session memory search are skipped. Provider failures never fail the
 * request; they downgrade the status so literal search stays the dependable path.
 */
export async function searchSessionMemoryByMeaning(params: {
  cfg: OpenClawConfig;
  client: GatewayClient | null;
  query: string;
  stores: readonly SemanticSearchStore[];
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<SemanticSearchOutcome> {
  const roleAgents = resolveOperatorRoleAgents(params.client, params.cfg);
  const eligible = params.stores.filter(
    (store) =>
      store.sessionKeysBySessionId.size > 0 &&
      (!roleAgents || roleAgents.includes(store.agentId)) &&
      sessionMemorySearchEnabled(params.cfg, store.agentId),
  );
  if (eligible.length === 0) {
    return { status: "disabled", pages: [] };
  }
  const connect = params.client?.connect;
  if (connect?.role !== "operator" || !params.client?.connId) {
    return { status: "unavailable", pages: [] };
  }
  const scopes = Object.freeze([...(connect.scopes ?? [])]);
  const { extractTranscriptIdentityFromSessionsMemoryHit } =
    await import("../../plugin-sdk/session-transcript-hit.js");
  const byAgent = new Map<string, SemanticSearchStore[]>();
  for (const store of eligible) {
    const stores = byAgent.get(store.agentId) ?? [];
    stores.push(store);
    byAgent.set(store.agentId, stores);
  }
  const results = await Promise.all(
    Array.from(byAgent, async ([agentId, stores]) => {
      let provider: Awaited<ReturnType<typeof getActiveMemoryProviderCore>>["provider"] = null;
      try {
        const acquired = await getActiveMemoryProviderCore({
          cfg: params.cfg,
          agentId,
          // Interactive search shares the agent's resident index manager. One-shot `cli`
          // readers resync before every query, which is too costly per keystroke.
          purpose: "default",
          context: {
            authority: { kind: "operator", scopes, connId: params.client?.connId },
            assertCurrent: params.assertCurrent,
            ...(params.signal ? { signal: params.signal } : {}),
          },
        });
        provider = acquired.provider;
        if (!provider) {
          return { outcome: "failed" as AgentOutcome, pages: [] };
        }
        if (!provider.capabilities.sources.includes("sessions")) {
          return { outcome: "disabled" as AgentOutcome, pages: [] };
        }
        const page = await provider.search({
          query: params.query,
          maxResults: SEMANTIC_CANDIDATES_PER_AGENT,
          sources: ["sessions"],
        });
        params.assertCurrent();
        const pages = stores.map((store) => {
          // Keep the best passage per session; the UI lists sessions, not passages.
          const best = new Map<string, SessionsSearchSemanticHit>();
          for (const hit of page.hits) {
            const admitted = admitHit(hit, store, extractTranscriptIdentityFromSessionsMemoryHit);
            const current = admitted && best.get(admitted.sessionKey);
            if (admitted && (!current || admitted.score > current.score)) {
              best.set(admitted.sessionKey, admitted);
            }
          }
          return { storePath: store.storePath, hits: [...best.values()] };
        });
        return {
          outcome: (page.coverage === "partial" ? "partial" : "complete") as AgentOutcome,
          pages,
        };
      } catch {
        // A stale request must not publish; any other failure only degrades the status.
        params.signal?.throwIfAborted();
        params.assertCurrent();
        return { outcome: "failed" as AgentOutcome, pages: [] };
      } finally {
        await provider?.close().catch(() => undefined);
      }
    }),
  );
  const enabled = results.filter(({ outcome }) => outcome !== "disabled");
  const status: SessionsSearchSemanticStatus =
    enabled.length === 0
      ? "disabled"
      : enabled.every(({ outcome }) => outcome === "failed")
        ? "unavailable"
        : enabled.some(({ outcome }) => outcome !== "complete")
          ? "partial"
          : "ok";
  return { status, pages: results.flatMap(({ pages }) => pages) };
}
