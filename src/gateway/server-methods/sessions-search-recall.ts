import type {
  SessionsSearchParams,
  SessionsSearchResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveSessionToolContext } from "../../agents/tools/sessions-helpers.js";
import { getRuntimeConfigSnapshotMetadata } from "../../config/runtime-snapshot.js";
import { resolvePersistedSessionStoreOwner } from "../../config/sessions/session-store-owner.js";
import { compareSessionTranscriptSearchHits } from "../../config/sessions/session-transcript-search-policy.js";
import { measureSessionSearchPhase } from "../../config/sessions/session-transcript-search-timing.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import {
  resolveConfiguredSessionStoreTargets,
  type SessionStoreTarget,
} from "../../config/sessions/targets.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  createSessionVisibilityDecisionChecker,
  isPrivateSessionAudience,
  resolveSessionChannelScope,
  type SessionCreatorReads,
  type SessionVisibilityDecisionMode,
  type SessionVisibilityDecisionRow,
} from "../../plugin-sdk/session-visibility-internal.js";
import {
  createAgentToAgentPolicy,
  resolveSessionToolsVisibility,
} from "../../plugin-sdk/session-visibility.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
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
  const channelScopeFor = (row: {
    key: string;
    entry: Pick<SessionEntry, "chatType" | "space" | "delivery">;
  }) =>
    resolveSessionChannelScope({
      key: row.key,
      chatType: row.entry.chatType,
      space: row.entry.space,
      origin: sessionDeliveryOrigin(row.entry),
      deliveryContext: deliveryContextFromSession(row.entry),
    });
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
        const requester = read.describe({
          agentId: recall.requesterAgentId,
          key: recall.requesterSessionKey,
        });
        return {
          targets,
          revision: projection.disclosureRevision,
          requester: requester
            ? { sessionId: requester.entry.sessionId, channelScope: channelScopeFor(requester) }
            : undefined,
        };
      },
    );
  const requestedPolicy = recall.visibility
    ? createAgentToAgentPolicy({ tools: { agentToAgent: recall.agentToAgent } })
    : undefined;
  const sharingOwner = {};
  const isMember: Parameters<typeof prepareProjectedSessionSharing>[0]["isMember"] = (
    { storePath, storeKey },
    id,
  ) => projection.hasMembership(storePath, storeKey, id);
  let context: ReturnType<typeof resolveSessionToolContext> | undefined;
  let configPublication: ReturnType<typeof getRuntimeConfigSnapshotMetadata>;
  const prepareAuthorization = (
    read: SessionRowReadView,
    select: (key: string, agentQualified?: boolean) => SelectionRow | undefined,
    requesterChannelScope?: ReturnType<typeof resolveSessionChannelScope>,
  ) => {
    const { cfg, policyConfig, rowContext } = read.state;
    const publication = getRuntimeConfigSnapshotMetadata();
    if (context?.cfg !== cfg || configPublication !== publication) {
      context = resolveSessionToolContext({
        config: cfg,
        agentId: recall.requesterAgentId,
        agentSessionKey: recall.requesterSessionKey,
        sandboxed: recall.sandboxed,
      });
      configPublication = publication;
    }
    const { effectiveRequesterKey, restrictToSpawned: sandboxSpawned } = context;
    const restrictToSpawned = sandboxSpawned || recall.restrictToSpawned;
    const now = Date.now();
    const sharing =
      params.client === undefined
        ? undefined
        : prepareProjectedSessionSharing({
            cfg: policyConfig,
            client: params.client,
            isMember,
            owner: sharingOwner,
          });
    const requester = sandboxSpawned && sharing?.identity && select(effectiveRequesterKey);
    const canReadCreated = Boolean(
      recall.visibility !== "channel" &&
      context.sessionVisibility !== "channel" &&
      requester &&
      isPrivateSessionAudience(requester.entry),
    );
    const creatorReads: SessionCreatorReads | undefined = canReadCreated
      ? { visibility: resolveSessionToolsVisibility(cfg), privateAudience: true, config: cfg }
      : undefined;
    const checker = (
      visibility: SessionVisibilityDecisionMode,
      mainSessionKey: string | undefined,
      a2aPolicy: NonNullable<typeof requestedPolicy>,
    ) =>
      createSessionVisibilityDecisionChecker({
        action: "history",
        defaultAgentId: recall.requesterAgentId,
        requesterAgentId: recall.requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        mainSessionKey,
        visibility,
        a2aPolicy,
        requesterChannelScope,
        creatorReads,
      });
    const current = checker(context.sessionVisibility, context.mainSessionKey, context.a2aPolicy);
    const requested =
      recall.visibility && requestedPolicy
        ? checker(recall.visibility, recall.mainSessionKey, requestedPolicy)
        : undefined;
    let subagentRuns: typeof rowContext.subagentRuns | undefined;
    let lineage: Parameters<typeof resolveSessionChildOwners>[0] | undefined;
    let sharingTarget: ReturnType<typeof toProjectedSessionSharingTarget> | undefined;
    const facts: SessionVisibilityDecisionRow = { key: "" };
    return (target: SessionStoreTarget, key: string) => {
      if (isIncognitoSessionKey(key) || key === "unknown") {
        return false;
      }
      let row: SelectionRow | undefined;
      if (key === "global") {
        if (target.agentId !== recall.requesterAgentId || restrictToSpawned) {
          return false;
        }
        const owner = resolvePersistedSessionStoreOwner(cfg);
        if (
          owner.kind !== "none" &&
          (owner.kind !== "configured" || owner.agentId !== target.agentId)
        ) {
          return false;
        }
        // Global belongs to the worker's physical store.
        const physical = projection.capture({ ...target, key });
        row = hasEntry(physical) ? physical : undefined;
      } else {
        row = select(key, true);
      }
      if (!row || row.entry.incognito || row.selection.isPhantom || row.selection.isCronRun) {
        return false;
      }
      let requesterCreated = false;
      if (sharing) {
        // Both sharing reads borrow the target synchronously within this selection.
        sharingTarget ??= toProjectedSessionSharingTarget(row);
        sharingTarget.agentId = row.agentId;
        sharingTarget.canonicalKey = row.key;
        sharingTarget.storeKey = row.key;
        sharingTarget.storeKeys[0] = row.key;
        sharingTarget.entry = row.entry;
        sharingTarget.storePath = row.storeTarget.storePath;
        if (!sharing.canReadTarget(sharingTarget)) {
          return false;
        }
        requesterCreated = canReadCreated && sharing.roleForTarget(sharingTarget) === "owner";
      }
      lineage ??= {
        key,
        entry: row.entry,
        now,
        get subagentRuns() {
          return (subagentRuns ??= rowContext.subagentRuns.atTime(now));
        },
      };
      const { parsedKey } = row.selection;
      lineage.key = key;
      lineage.parsedKey = parsedKey;
      lineage.entry = row.entry;
      const childOwnerSessionKeys = resolveSessionChildOwners(lineage);
      if (
        restrictToSpawned &&
        !requesterCreated &&
        key !== effectiveRequesterKey &&
        !childOwnerSessionKeys.includes(effectiveRequesterKey)
      ) {
        return false;
      }
      facts.key = key;
      facts.agentId = row.agentId;
      facts.childOwnerSessionKeys = childOwnerSessionKeys;
      facts.requesterCreated = requesterCreated;
      facts.chatType = row.entry.chatType;
      facts.channelScope = channelScopeFor(row);
      return (
        current.check(facts, parsedKey).allowed &&
        requested?.check(facts, parsedKey).allowed !== false
      );
    };
  };
  const targetIdentity = (target: SessionStoreTarget, key: string) =>
    JSON.stringify([target.agentId, target.storePath, key]);
  const limit = params.limit ?? 10;
  const admission = await measureSessionSearchPhase("visibilityMs", prepareTargets);
  const admittedSessionIds = new Map<string, string>();
  const requesterRetained = (read: SessionRowReadView) => {
    const row = read.describe({
      agentId: recall.requesterAgentId,
      key: recall.requesterSessionKey,
    });
    return (
      row !== undefined &&
      row.entry.sessionId === admission.requester?.sessionId &&
      row.entry.archivedAt === undefined &&
      !row.entry.incognito
    );
  };
  const targetRetained = (
    target: SessionStoreTarget,
    key: string,
    sessionId: string | undefined,
    read: SessionRowReadView,
  ) => {
    const admittedSessionId = admittedSessionIds.get(targetIdentity(target, key));
    const row = read.describe({ ...target, key });
    return (
      admittedSessionId !== undefined &&
      sessionId === admittedSessionId &&
      row?.entry.sessionId === admittedSessionId &&
      row.entry.archivedAt === undefined &&
      !row.entry.incognito
    );
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const prepared =
      recall.visibility === "channel" || attempt === 0
        ? admission
        : await measureSessionSearchPhase("visibilityMs", prepareTargets);
    const { targets, requester } = prepared;
    const revision =
      recall.visibility === "channel" && attempt > 0
        ? projection.disclosureRevision
        : prepared.revision;
    const filter = (target: SessionStoreTarget, keys: string[]) => {
      const uniqueKeys = Array.from(new Set(keys));
      return withReadySessionRows(
        projection,
        () => uniqueKeys.map((key) => ({ ...target, key })),
        (read) => {
          if (recall.visibility === "channel" && attempt > 0) {
            // Sharing retries keep the initial authority; only identity and archive fences remain.
            return requesterRetained(read)
              ? keys.map((key) =>
                  targetRetained(
                    target,
                    key,
                    admittedSessionIds.get(targetIdentity(target, key)),
                    read,
                  ),
                )
              : keys.map(() => false);
          }
          const allowed = projection.withExactEntrySelection((select) => {
            const allows = prepareAuthorization(read, select, requester?.channelScope);
            if (uniqueKeys.length === keys.length) {
              return keys.map((key) => allows(target, key));
            }
            const allowedKeys = new Set(uniqueKeys.filter((key) => allows(target, key)));
            return keys.map((key) => allowedKeys.has(key));
          });
          if (recall.visibility === "channel") {
            for (const [index, key] of keys.entries()) {
              if (!allowed[index]) {
                continue;
              }
              const row = read.describe({ ...target, key });
              if (row && row.entry.archivedAt === undefined && !row.entry.incognito) {
                admittedSessionIds.set(targetIdentity(target, key), row.entry.sessionId);
              } else {
                allowed[index] = false;
              }
            }
          }
          return allowed;
        },
        metadata,
      );
    };
    const pages: Array<{
      target: SessionStoreTarget;
      page: Awaited<ReturnType<typeof searchSessionTranscripts>>;
      keys: Set<string>;
    }> = [];
    for (const target of targets) {
      const page = await searchSessionTranscripts(
        { ...target, query: params.query, limit },
        undefined,
        (keys) => measureSessionSearchPhase("visibilityMs", () => filter(target, keys)),
      );
      pages.push({ target, page, keys: new Set(page.hits.map((hit) => hit.sessionKey)) });
    }
    const queries = pages.flatMap(({ target, keys }) =>
      Array.from(keys, (key) => ({ ...target, key })).filter(
        ({ key }) => !isIncognitoSessionKey(key) && key !== "unknown",
      ),
    );
    const published = await withReadySessionRows(
      projection,
      () => queries,
      (read) => {
        // Worker pages and their counts belong to the same disclosure facts as the response.
        if (revision !== projection.disclosureRevision) {
          return false;
        }
        const authorizedPages = projection.withExactEntrySelection((select) => {
          if (recall.visibility !== "channel") {
            const allows = prepareAuthorization(read, select, requester?.channelScope);
            return pages.filter(({ target, keys }) => {
              let allowed = true;
              for (const key of keys) {
                allowed = allows(target, key) && allowed;
              }
              return allowed;
            });
          }
          if (!requesterRetained(read)) {
            return [];
          }
          return pages.map(({ target, page }) => {
            const hits = page.hits.filter((hit) =>
              targetRetained(target, hit.sessionKey, hit.sessionId, read),
            );
            // Worker counts and flags can describe removed rows.
            const authorizedPage: typeof page =
              hits.length === page.hits.length ? page : { hits, indexing: false, truncated: false };
            return { page: authorizedPage };
          });
        });
        if (revision !== projection.disclosureRevision) {
          return false;
        }
        const results = authorizedPages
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
        const archivedTranscriptsExcluded = authorizedPages.reduce(
          (sum, { page }) => sum + (page.archivedTranscriptsExcluded ?? 0),
          0,
        );
        params.onResult({
          results: unique.slice(0, limit),
          ...(authorizedPages.some(({ page }) => page.indexing) ? { indexing: true } : {}),
          ...(archivedTranscriptsExcluded ? { archivedTranscriptsExcluded } : {}),
          ...(unique.length > limit || authorizedPages.some(({ page }) => page.truncated)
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
