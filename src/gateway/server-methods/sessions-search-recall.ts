import type {
  SessionsSearchParams,
  SessionsSearchResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveSessionToolContext } from "../../agents/tools/sessions-helpers.js";
import { getRuntimeConfigSnapshotMetadata } from "../../config/runtime-snapshot.js";
import { isPrivateSessionHiddenFromSync } from "../../config/sessions/private-session.js";
import { resolvePersistedSessionStoreOwner } from "../../config/sessions/session-store-owner.js";
import { compareSessionTranscriptSearchHits } from "../../config/sessions/session-transcript-search-policy.js";
import { measureSessionSearchPhase } from "../../config/sessions/session-transcript-search-timing.js";
import { searchSessionTranscripts } from "../../config/sessions/session-transcript-search.js";
import type { SessionTranscriptSearchResult } from "../../config/sessions/session-transcript-search.types.js";
import {
  resolveConfiguredSessionStoreTargets,
  type SessionStoreTarget,
} from "../../config/sessions/targets.js";
import {
  createSessionVisibilityDecisionChecker,
  type SessionCreatorReads,
  type SessionVisibilityDecisionMode,
  type SessionVisibilityDecisionRow,
  isPrivateSessionAudience,
} from "../../plugin-sdk/session-visibility-internal.js";
import {
  createAgentToAgentPolicy,
  resolveSessionToolsVisibility,
} from "../../plugin-sdk/session-visibility.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  toProjectedSessionSharingTarget,
  withReadySessionRows,
  type SessionRowReadView,
} from "../session-row-prepared-read.js";
import { hasEntry, type SelectionRow } from "../session-row-projection-record.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { prepareProjectedSessionSharing } from "../session-sharing.js";
import { isSessionChildOf } from "../session-utils-core.js";
import type { GatewayClient } from "./types.js";

type SearchHit = SessionTranscriptSearchResult["hits"][number];

type SearchPagePolicy<T> = {
  getPage: (source: T) => SessionTranscriptSearchResult;
  compare: (left: SearchHit, right: SearchHit) => number;
  identity: (hit: SearchHit) => string;
};

const recallPagePolicy: SearchPagePolicy<{ page: SessionTranscriptSearchResult }> = {
  getPage: ({ page }) => page,
  compare: compareSessionTranscriptSearchHits,
  identity: (hit) => JSON.stringify([hit.sessionKey, hit.sessionId, hit.messageId]),
};

export function mergeSessionTranscriptSearchPages<T>(
  pages: readonly T[],
  limit: number,
  { getPage, compare, identity }: SearchPagePolicy<T>,
): SessionsSearchResult {
  const hits: SearchHit[] = [];
  let indexing = false;
  let truncated = false;
  let archivedTranscriptsExcluded = 0;
  for (const source of pages) {
    const page = getPage(source);
    hits.push(...page.hits);
    indexing ||= page.indexing;
    truncated ||= page.truncated;
    archivedTranscriptsExcluded += page.archivedTranscriptsExcluded ?? 0;
  }
  let results = hits;
  if (hits.length > 1) {
    results = [];
    const seen = new Set<string>();
    for (const hit of hits.toSorted(compare)) {
      const key = identity(hit);
      if (seen.has(key)) {
        continue;
      }
      if (results.length === limit) {
        truncated = true;
        break;
      }
      seen.add(key);
      results.push(hit);
    }
  }
  return {
    results,
    ...(indexing ? { indexing: true } : {}),
    ...(archivedTranscriptsExcluded ? { archivedTranscriptsExcluded } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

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
        const targets = [
          ...configured,
          ...scope.targets.filter((target) => !scope.ownerAgentIds.has(target.agentId)),
        ].filter((target) =>
          read
            .physicalPaths(target.storePath, target.agentId)
            .some((path) => scope.paths.has(path)),
        );
        return {
          targets,
          physicalPaths: read.physicalPaths,
          revision: projection.disclosureRevision,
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
  let privateCreatorReads: boolean | undefined;
  let current: ReturnType<typeof createSessionVisibilityDecisionChecker>;
  let requested: typeof current | undefined;
  const prepareAuthorization = (
    read: SessionRowReadView,
    select: (key: string, agentQualified?: boolean) => SelectionRow | undefined,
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
      privateCreatorReads = undefined;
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
    const canReadCreated = Boolean(requester && isPrivateSessionAudience(requester.entry));
    if (privateCreatorReads !== canReadCreated) {
      privateCreatorReads = canReadCreated;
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
          creatorReads,
        });
      current = checker(context.sessionVisibility, context.mainSessionKey, context.a2aPolicy);
      requested =
        recall.visibility && requestedPolicy
          ? checker(recall.visibility, recall.mainSessionKey, requestedPolicy)
          : undefined;
    }
    let subagentRuns: typeof rowContext.subagentRuns | undefined;
    let lineage: Parameters<typeof isSessionChildOf>[0] | undefined;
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
        const physical = projection.capture({ ...target, key });
        row = hasEntry(physical) ? physical : undefined;
      } else {
        row = select(key, true);
      }
      if (
        !row ||
        row.entry.incognito ||
        isPrivateSessionHiddenFromSync({
          targetKey: key,
          requesterKey: effectiveRequesterKey,
          readEntry: (sessionKey) =>
            sessionKey === key ? row.entry : select(sessionKey, true)?.entry,
        }) ||
        row.selection.isPhantom ||
        row.selection.isCronRun
      ) {
        return false;
      }
      let requesterCreated = false;
      if (sharing) {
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
      const owned = isSessionChildOf(lineage, effectiveRequesterKey);
      if (restrictToSpawned && !requesterCreated && key !== effectiveRequesterKey && !owned) {
        return false;
      }
      facts.key = key;
      facts.agentId = row.agentId;
      facts.ownerSessionKey = owned ? effectiveRequesterKey : undefined;
      facts.requesterCreated = requesterCreated;
      facts.chatType = row.entry.chatType;
      return (
        current.check(facts, parsedKey).allowed &&
        requested?.check(facts, parsedKey).allowed !== false
      );
    };
  };
  const filter = (target: SessionStoreTarget, keys: string[]) => {
    const distinct = new Set(keys);
    return withReadySessionRows(
      projection,
      () =>
        projection.dirtyRowCount <= distinct.size && !projection.needsSelectionPreparation(metadata)
          ? []
          : Array.from(distinct, (key) => ({ ...target, key })),
      (read) =>
        projection.withExactEntrySelection((select) => {
          const allows = prepareAuthorization(read, select);
          if (distinct.size === keys.length) {
            return keys.map((key) => allows(target, key));
          }
          const allowed = new Set<string>();
          for (const key of distinct) {
            if (allows(target, key)) {
              allowed.add(key);
            }
          }
          return keys.map((key) => allowed.has(key));
        }),
      metadata,
    );
  };
  const limit = params.limit ?? 10;
  for (let attempt = 0; attempt < 2; attempt++) {
    const prepared = await measureSessionSearchPhase("visibilityMs", prepareTargets);
    let revision = prepared.revision;
    const beginRead = () => {
      if (projection.physicalPaths === prepared.physicalPaths) {
        revision = projection.disclosureRevision;
      }
    };
    const pages: Array<{
      target: SessionStoreTarget;
      page: SessionTranscriptSearchResult;
      keys: Set<string>;
    }> = [];
    for (const target of prepared.targets) {
      const page = await searchSessionTranscripts(
        { ...target, query: params.query, limit },
        undefined,
        (keys) => measureSessionSearchPhase("visibilityMs", () => filter(target, keys)),
        pages.length === 0 ? beginRead : undefined,
      );
      const keys = new Set(
        page.hits.flatMap((hit) => [
          hit.sessionKey,
          ...(hit.otherForks ?? []).map((fork) => fork.sessionKey),
        ]),
      );
      pages.push({ target, page, keys });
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
        if (revision !== projection.disclosureRevision) {
          return false;
        }
        const authorizedPages = projection.withExactEntrySelection((select) => {
          const allows = prepareAuthorization(read, select);
          return pages.filter(({ target, keys }) => {
            let allowed = true;
            for (const key of keys) {
              allowed = allows(target, key) && allowed;
            }
            return allowed;
          });
        });
        if (revision !== projection.disclosureRevision) {
          return false;
        }
        params.onResult(
          mergeSessionTranscriptSearchPages(authorizedPages, limit, recallPagePolicy),
        );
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
