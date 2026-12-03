import type {
  SessionsSearchParams,
  SessionsSearchResult,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  createSessionVisibilityRowChecker,
  resolveSessionToolContext,
} from "../../agents/tools/sessions-helpers.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import { compareSessionTranscriptSearchHits } from "../../config/sessions/session-transcript-search-policy.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import {
  resolveConfiguredSessionStoreTargets,
  type SessionStoreTarget,
} from "../../config/sessions/targets.js";
import { createAgentToAgentPolicy } from "../../plugin-sdk/session-visibility.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import {
  toProjectedSessionSharingTarget,
  withReadySessionRows,
  type SessionRowReadView,
} from "../session-row-prepared-read.js";
import { selectionRow } from "../session-row-projection-record.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { selectUniqueSessionRow } from "../session-row-selection.js";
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
  const authorize = (target: SessionStoreTarget, keys: string[], read: SessionRowReadView) => {
    const { cfg, policyConfig, rowContext } = read.state;
    const context = resolveSessionToolContext({
      config: cfg,
      agentId: recall.requesterAgentId,
      agentSessionKey: recall.requesterSessionKey,
      sandboxed: recall.sandboxed,
    });
    const restrictToSpawned = context.restrictToSpawned || recall.restrictToSpawned;
    const guards = [
      {
        sessionVisibility: context.resolveSessionVisibility(recall.requesterAgentId),
        mainSessionKey: context.mainSessionKey,
        a2aPolicy: context.a2aPolicy,
      },
      ...(recall.visibility
        ? [
            {
              sessionVisibility: recall.visibility,
              mainSessionKey: recall.mainSessionKey,
              a2aPolicy: createAgentToAgentPolicy({
                tools: { agentToAgent: recall.agentToAgent },
              }),
            },
          ]
        : []),
    ].map((policy) =>
      createSessionVisibilityRowChecker({
        action: "history",
        defaultAgentId: recall.requesterAgentId,
        requesterAgentId: recall.requesterAgentId,
        requesterSessionKey: context.effectiveRequesterKey,
        mainSessionKey: policy.mainSessionKey,
        visibility: policy.sessionVisibility,
        a2aPolicy: policy.a2aPolicy,
      }),
    );
    const now = Date.now();
    const subagentRuns = rowContext.subagentRuns.atTime(now);
    const scope = projection.state.scope({});
    const sharing =
      params.client === undefined
        ? undefined
        : prepareProjectedSessionSharing({
            cfg: policyConfig,
            client: params.client,
            isMember: ({ agentId, storePath, storeKey }, id) =>
              read.hasMembership(storePath, storeKey, id, agentId),
          });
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
      const row =
        key === "global"
          ? physical && selectionRow(physical)
          : selectUniqueSessionRow(cfg, scope, projection.selectEntries({ key, sortBy: null }));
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
      if (
        restrictToSpawned &&
        key !== context.effectiveRequesterKey &&
        !childOwnerSessionKeys.includes(context.effectiveRequesterKey)
      ) {
        return false;
      }
      return guards.every(
        (guard) => guard.check({ key, agentId: row.agentId, childOwnerSessionKeys }).allowed,
      );
    });
  };
  const filter = (target: SessionStoreTarget, keys: string[]) =>
    withReadySessionRows(
      projection,
      () => keys.map((key) => ({ ...target, key })),
      (read) => authorize(target, keys, read),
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
        const current = pages.filter(({ target, page }) =>
          authorize(
            target,
            page.hits.map((hit) => hit.sessionKey),
            read,
          ).every(Boolean),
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
