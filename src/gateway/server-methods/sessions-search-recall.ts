import type {
  SessionsSearchParams,
  SessionsSearchResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveSessionToolContext } from "../../agents/tools/sessions-helpers.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import { compareSessionTranscriptSearchHits } from "../../config/sessions/session-transcript-search-policy.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import {
  resolveConfiguredSessionStoreTargets,
  type SessionStoreTarget,
} from "../../config/sessions/targets.js";
import {
  createSessionVisibilityDecisionChecker,
  isPrivateSessionAudience,
} from "../../plugin-sdk/session-visibility-internal.js";
import {
  createAgentToAgentPolicy,
  resolveSessionToolsVisibility,
} from "../../plugin-sdk/session-visibility.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  toProjectedSessionSharingTarget,
  withReadySessionRows,
  type SessionRowReadView,
} from "../session-row-prepared-read.js";
import { hasEntry, type SelectionRow } from "../session-row-projection-record.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { prepareProjectedSessionSharing } from "../session-sharing.js";
import { resolveSessionChildOwners } from "../session-utils-core.js";
import type { GatewayClient } from "./types.js";

/** Recall searches transcript indexes first; current owners authorize only matching keys. */
export async function searchRecallSessionTranscripts(params: {
  query: string;
  limit?: number;
  recall: NonNullable<SessionsSearchParams["recall"]>;
  projection: SessionRowProjection;
  client?: GatewayClient | null;
  onResult: (result: SessionsSearchResult) => void;
}): Promise<void> {
  const { projection, recall } = params;
  const metadata = { metadataOnly: true };
  const prepareTargets = () =>
    withReadySessionRows(
      projection,
      () => [],
      (read) => {
        const scope = projection.state.scope({});
        const configured = resolveConfiguredSessionStoreTargets(read.state.cfg, process.env);
        // Shared stores retain each configured logical agent; discovery belongs to topology admission.
        const targets = [
          ...configured,
          ...scope.targets.filter((target) => !scope.ownerAgentIds.has(target.agentId)),
        ].filter((target) =>
          read
            .physicalPaths(target.storePath, target.agentId)
            .some((path) => scope.paths.has(path)),
        );
        return { targets, revision: projection.sharingRevision };
      },
    );
  const authorize = (
    target: SessionStoreTarget,
    keys: string[],
    read: SessionRowReadView,
    select: (key: string) => SelectionRow | undefined,
  ) => {
    const { cfg, policyConfig, rowContext } = read.state;
    const context = resolveSessionToolContext({
      config: cfg,
      agentId: recall.requesterAgentId,
      agentSessionKey: recall.requesterSessionKey,
      sandboxed: recall.sandboxed,
    });
    const restrictToSpawned = context.restrictToSpawned || recall.restrictToSpawned;
    const now = Date.now();
    const subagentRuns = rowContext.subagentRuns.atTime(now);
    const sharing =
      params.client === undefined
        ? undefined
        : prepareProjectedSessionSharing({
            cfg: policyConfig,
            client: params.client,
            isMember: ({ agentId, storePath, storeKey }, id) =>
              read.hasMembership(storePath, storeKey, id, agentId),
          });
    // Creator reads land in the requester's transcript: only a private one may receive them.
    const requesterRow = select(context.effectiveRequesterKey);
    const creatorReads =
      context.restrictToSpawned &&
      sharing?.identity &&
      requesterRow?.entry &&
      isPrivateSessionAudience(requesterRow.entry)
        ? {
            visibility: resolveSessionToolsVisibility(cfg),
            privateAudience: true,
            config: cfg,
          }
        : undefined;
    const checker = (
      visibility: typeof context.sessionVisibility,
      mainSessionKey: string | undefined,
      a2aPolicy: typeof context.a2aPolicy,
    ) =>
      createSessionVisibilityDecisionChecker({
        action: "history",
        defaultAgentId: recall.requesterAgentId,
        requesterAgentId: recall.requesterAgentId,
        requesterSessionKey: context.effectiveRequesterKey,
        mainSessionKey,
        visibility,
        a2aPolicy,
        creatorReads,
      });
    const current = checker(context.sessionVisibility, context.mainSessionKey, context.a2aPolicy);
    const requested = recall.visibility
      ? checker(
          recall.visibility,
          recall.mainSessionKey,
          createAgentToAgentPolicy({ tools: { agentToAgent: recall.agentToAgent } }),
        )
      : undefined;
    return keys.map((key) => {
      if (isIncognitoSessionKey(key) || key === "unknown") {
        return false;
      }
      if (!parseAgentSessionKey(key)) {
        const owner = resolvePersistedSessionStoreOwnerForKey(cfg, key);
        if (
          key !== "global" ||
          target.agentId !== recall.requesterAgentId ||
          restrictToSpawned ||
          (owner.kind !== "none" &&
            (owner.kind !== "configured" || owner.agentId !== target.agentId))
        ) {
          return false;
        }
      }
      // Global has no agent prefix: authorize the physical transcript owner, not
      // another store's federated copy of the same sentinel.
      const physical = key === "global" ? projection.capture({ ...target, key }) : undefined;
      const row = key === "global" ? (hasEntry(physical) ? physical : undefined) : select(key);
      if (
        !row ||
        row.entry.incognito ||
        row.selection.isPhantom ||
        row.selection.isCronRun ||
        sharing?.canReadTarget(toProjectedSessionSharingTarget(row)) === false
      ) {
        return false;
      }
      const childOwnerSessionKeys = resolveSessionChildOwners({
        key,
        entry: row.entry,
        now,
        subagentRuns,
      });
      const facts = {
        key,
        agentId: row.agentId,
        childOwnerSessionKeys,
        // Same Gateway decision as the row's projected sharingRole that the agent tools read.
        requesterCreated:
          creatorReads !== undefined &&
          sharing?.roleForTarget(toProjectedSessionSharingTarget(row)) === "owner",
        chatType: row.entry.chatType,
      };
      // Rows the requester created reach the owner's creator check instead of the spawn-tree filter.
      if (
        restrictToSpawned &&
        !facts.requesterCreated &&
        key !== context.effectiveRequesterKey &&
        !childOwnerSessionKeys.includes(context.effectiveRequesterKey)
      ) {
        return false;
      }
      return current.check(facts).allowed && requested?.check(facts).allowed !== false;
    });
  };
  const filter = (target: SessionStoreTarget, keys: string[]) =>
    withReadySessionRows(
      projection,
      () => keys.map((key) => ({ ...target, key })),
      (read) =>
        projection.withExactEntrySelection((select) => authorize(target, keys, read, select)),
      metadata,
    );
  const limit = params.limit ?? 10;
  for (let attempt = 0; attempt < 2; attempt++) {
    const { targets, revision } = await prepareTargets();
    const pages: Array<{
      target: SessionStoreTarget;
      page: Awaited<ReturnType<typeof searchSessionTranscripts>>;
    }> = [];
    for (const target of targets) {
      const page = await searchSessionTranscripts(
        { ...target, query: params.query, limit },
        undefined,
        (keys) => filter(target, keys),
      );
      pages.push({ target, page });
    }
    const published = await withReadySessionRows(
      projection,
      () =>
        pages.flatMap(({ target, page }) =>
          page.hits
            .filter((hit) => !isIncognitoSessionKey(hit.sessionKey) && hit.sessionKey !== "unknown")
            .map((hit) => ({
              agentId: target.agentId,
              storePath: target.storePath,
              key: hit.sessionKey,
            })),
        ),
      (read) => {
        // Worker pages and their counts belong to the same disclosure facts as the response.
        if (revision !== projection.sharingRevision) {
          return false;
        }
        const current = projection.withExactEntrySelection((select) =>
          pages.filter(({ target, page }) =>
            authorize(
              target,
              page.hits.map((hit) => hit.sessionKey),
              read,
              select,
            ).every(Boolean),
          ),
        );
        if (revision !== projection.sharingRevision) {
          return false;
        }
        const results = current
          .flatMap(({ page }) => page.hits)
          .toSorted(compareSessionTranscriptSearchHits);
        const seen = new Set<string>();
        const unique = results.filter((hit) => {
          const key = JSON.stringify([hit.sessionKey, hit.sessionId, hit.messageId]);
          if (seen.has(key)) {
            return false;
          }
          seen.add(key);
          return true;
        });
        const archivedTranscriptsExcluded = current.reduce(
          (sum, { page }) => sum + (page.archivedTranscriptsExcluded ?? 0),
          0,
        );
        params.onResult({
          results: unique.slice(0, limit),
          ...(current.some(({ page }) => page.indexing) ? { indexing: true } : {}),
          ...(archivedTranscriptsExcluded ? { archivedTranscriptsExcluded } : {}),
          ...(unique.length > limit || current.some(({ page }) => page.truncated)
            ? { truncated: true }
            : {}),
        });
        return true;
      },
      metadata,
    );
    if (published) {
      return;
    }
  }
  throw new Error("Session search scope changed while reading; retry the request");
}
