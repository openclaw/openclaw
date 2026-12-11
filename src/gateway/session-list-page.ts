import { performance } from "node:perf_hooks";
import {
  resolveNonNegativeIntegerOption,
  resolveOptionalIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { canonicalSessionKeyMigrationRequiredError } from "../config/sessions/session-canonical-row.js";
import { sessionStoreLane } from "../config/sessions/session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabases } from "../config/sessions/session-transcript-worker-runtime.js";
import { SESSIONS_LIST_OWNER_LIMIT } from "../shared/session-list-limits.js";
import { listResidentUserProfileIds } from "../state/user-profile-list.js";
import { resolveCurrentUserProfileDisplay } from "./current-user-profile-display.js";
import { gatewayClientSessionCreator } from "./server-methods/gateway-client-identity.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import type { GatewayClient, GatewayRequestContext } from "./server-methods/types.js";
import {
  addSessionOwnerFacetIdentity,
  sortSessionOwnerFacet,
} from "./session-identity-projection.js";
import type { SessionListDiagnostics } from "./session-list-diagnostics.types.js";
import {
  createPersonalSessionPinRank,
  mergeSessionEntryPages,
  type SessionEntryPair,
} from "./session-list-order.js";
import type { SessionListPageEntry, SessionListPageInput } from "./session-list-page.types.js";
import { awaitSessionProjectionPreparation } from "./session-projection-work.js";
import { prepareSessionRowSharing } from "./session-row-prepared-read.js";
import { prepareSessionRowPublication } from "./session-row-presentation.js";
import type { SessionRowProjection } from "./session-row-projection.js";

export function needsResidentSessionSelection(opts: SessionsListParams) {
  return Boolean(
    opts.activeOnly ||
    opts.subagentView ||
    opts.spawnedBy ||
    opts.search?.trim() ||
    opts.activityPulseBoundaries ||
    opts.activeMinutes !== undefined ||
    opts.hasBoard !== undefined ||
    opts.includeOwnerSessionCounts ||
    opts.includePeople ||
    opts.involvingProfileId ||
    opts.involvingMe ||
    opts.profileRelation?.relationship === "involving",
  );
}

export async function listSessionWorkerPage(params: {
  projection: SessionRowProjection;
  opts: SessionsListParams;
  context?: GatewayRequestContext;
  client?: GatewayClient | null;
  personalPins?: ReadonlyMap<string, number> | null;
  diagnostics?: SessionListDiagnostics;
}) {
  const { projection, opts, client, diagnostics } = params;
  diagnostics?.mark("materialize");
  const waitStarted = performance.now();
  const preparation = { metadataOnly: true, includeCatalog: true, keys: new Map() };
  await awaitSessionProjectionPreparation(
    projection.prepareSelection({ ...preparation, yieldForCatalog: true }),
    () => !projection.membershipPublished,
  );
  if (projection.needsSelectionPreparation(preparation)) {
    return undefined;
  }
  const selected = projection.state.scope(opts);
  const { env, stores: scoped } = projection.scopeStores(selected.paths);
  const stores = scoped.flatMap(({ identity, ...store }) =>
    typeof identity === "string" ? [{ ...store, identity }] : [],
  );
  if (!stores.length || stores.length !== selected.paths.size) {
    return undefined;
  }
  const { cfg } = projection.state;
  const now = Date.now();
  const limit = resolveOptionalIntegerOption(opts.limit, { min: 1 }) ?? 100;
  const offset = resolveNonNegativeIntegerOption(opts.offset, 0);
  const pageEnd = Math.min(offset + limit, Number.MAX_SAFE_INTEGER);
  const viewerId = client === undefined ? undefined : gatewayClientSessionCreator(client)?.id;
  const personalPinned = opts.pinned === true && params.personalPins;
  const ownerLimit =
    !personalPinned && opts.ownerFirst && viewerId && offset === 0
      ? Math.min(limit, SESSIONS_LIST_OWNER_LIMIT)
      : 0;
  const sharing =
    client === undefined
      ? undefined
      : prepareSessionRowSharing(projection.state.policyConfig, client);
  const viewer = sharing?.entryFilter && {
    creatorIds: sharing.creatorIds,
    sessionCap: sharing.creatorIds.length ? sharing.sessionCap : "none",
  };
  const profiles = listResidentUserProfileIds().flatMap((id) => {
    const display = resolveCurrentUserProfileDisplay(id);
    return display.kind === "resolved" ? [[id, display] satisfies [string, typeof display]] : [];
  });
  const base: Omit<
    SessionListPageInput,
    "kind" | "database" | "expectedIdentity" | "rowAgentId" | "excludeKeys"
  > = {
    env: { ...env },
    opts,
    now,
    config: { agents: cfg.agents, acp: cfg.acp, session: cfg.session, gateway: cfg.gateway },
    profiles,
    ownerAgentIds: listAgentIds(cfg),
    ...(selected.configuredAgentIds
      ? { configuredAgentIds: [...selected.configuredAgentIds] }
      : {}),
    ...(viewer ? { viewer } : {}),
    viewerProfileId: viewerId,
    ownerFirstActorId: opts.ownerFirst ? viewerId : undefined,
    personalPins: params.personalPins && [...params.personalPins],
    pageEnd,
    ownerLimit,
  };
  const pages = await withSessionHistoryWorkerDatabases(
    stores.map((store) => ({ ...store.target, path: store.filename, env: base.env })),
    async (readers) => {
      const results = [];
      const sentinels = new Set<string>();
      for (const [index, store] of stores.entries()) {
        const page = await readers[index]!.readListPage({
          ...base,
          rowAgentId: store.agentId,
          excludeKeys: [...sentinels],
          expectedIdentity: { key: `file:${store.identity}`, birthtime: store.birthtime },
        });
        page.sentinels.forEach((key) => sentinels.add(key));
        results.push({ store, page });
      }
      for (const reader of readers) {
        reader.assertCurrent();
      }
      return results;
    },
    sessionStoreLane,
  );
  const targets = new Map<
    string,
    { agentId: string; key: string; storeTarget: { storePath: string } }
  >();
  const owners = new Map<string, (typeof pages)[number]["page"]["ownerFacet"][number]>();
  let totalCount = 0;
  let activityExpiresAt = Infinity;
  for (const { store, page } of pages) {
    totalCount += page.totalCount;
    activityExpiresAt = Math.min(activityExpiresAt, page.activityExpiresAt ?? Infinity);
    page.ownerFacet.forEach((owner) => addSessionOwnerFacetIdentity(owners, owner));
    for (const [key, , agentId] of [...page.entries, ...page.ownerEntries]) {
      const previous = targets.get(key);
      if (previous && previous.storeTarget.storePath !== store.target.storePath) {
        throw canonicalSessionKeyMigrationRequiredError(
          `duplicate rows resolve to canonical session key ${key}`,
        );
      }
      targets.set(key, { agentId, key, storeTarget: { storePath: store.target.storePath } });
    }
  }
  const sortBy = opts.sortBy ?? "updatedAt";
  const rank =
    sortBy === "updatedAt" ? createPersonalSessionPinRank(params.personalPins, now) : undefined;
  const pair = ([key, entry]: SessionListPageEntry): SessionEntryPair => [key, entry];
  const merged = mergeSessionEntryPages(
    pages.map(({ page }) => page.entries.map(pair)),
    pageEnd,
    sortBy,
    rank,
  );
  const owned = ownerLimit
    ? mergeSessionEntryPages(
        pages.map(({ page }) => page.ownerEntries.map(pair)),
        ownerLimit,
        sortBy,
        rank,
      )
    : [];
  const shared = merged.slice(offset);
  const ownedKeys = new Set(owned.map(([key]) => key));
  const nextOffset = offset + shared.length;
  const hasMore = nextOffset < totalCount;
  let prepareSyncMs = 0;
  return {
    select: () => {
      const started = performance.now();
      const syncCpu = diagnostics?.startSyncCpu();
      diagnostics?.mark("storeLoad");
      try {
        return selectPage();
      } finally {
        diagnostics?.finishSyncCpu("prepareThreadCpuMs", syncCpu);
        prepareSyncMs += performance.now() - started;
        diagnostics?.mark("materialize");
      }
    },
    stats: {
      waitStarted,
      yieldCount: 1,
      dirtyRowCount: projection.dirtyRowCount,
      materializedBefore: projection.materializedCount,
      prepareSyncMs: () => prepareSyncMs,
    },
  };
  function selectPage() {
    return {
      now,
      presentation: prepareSessionRowPublication(projection, now)(
        client,
        params.context &&
          createVisibleActiveSessionRunProjector(
            projection.state.rowContext.projectedAgentRuns,
            undefined,
            params.context.resolveGatewayContext,
            projection.physicalPaths,
          ),
      ).getPresentation(),
      prepared: {
        cfg,
        opts,
        modelCatalog: projection.state.modelCatalog,
        storePath: selected.path,
        getTarget: (key: string) => targets.get(key),
      },
      selection: {
        entries: [...owned, ...shared.filter(([key]) => !ownedKeys.has(key))],
        ownerCount: owned.length,
        totalCount,
        ownerFacet: sortSessionOwnerFacet(owners),
        limitApplied: limit,
        offset,
        nextOffset: hasMore ? nextOffset : null,
        hasMore,
        ...(Number.isFinite(activityExpiresAt) ? { activityExpiresAt } : {}),
      },
    };
  }
}
