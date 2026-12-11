import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import {
  isConfiguredGatewaySessionEntry,
  projectGatewaySessionEntry,
} from "../config/sessions/combined-store-gateway.js";
import { isInternalSessionEffectsKey } from "../config/sessions/internal-session-key.js";
import { readSessionEntryCache } from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { assertOpenClawAgentDatabaseIdentity } from "../state/openclaw-agent-db-identity.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { SessionActorProfileIdentity } from "./session-identity-projection.js";
import { filterSessionEntries } from "./session-list-filters.js";
import { createPersonalSessionPinRank, sortAndLimitSessionEntries } from "./session-list-order.js";
import type { SessionListPageInput, SessionListPageResult } from "./session-list-page.types.js";
import { readSessionListSelectionFacts } from "./session-list-target.js";
import { resolveSessionVisibility } from "./session-sharing-policy.js";
import type { SessionListRowContext } from "./session-utils-contracts.js";
import { matchesSessionArchiveFilter } from "./session-utils-core.js";

const sentinel = (key: string) => key === "global" || key === "unknown";

export function readSessionListPage(request: SessionListPageInput): SessionListPageResult {
  const env = cloneEnvWithPlatformSemantics(request.env);
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => {
      assertOpenClawAgentDatabaseIdentity(database, request.expectedIdentity);
      return runSqliteReadSnapshotSync(database.db, () => {
        const snapshot = readSessionEntryCache(database, { cache: true, projection: "list" });
        const kysely = getNodeSqliteKysely<DB>(database.db);
        const boards = new Set(
          tableExists(database.db, "board_widgets")
            ? executeSqliteQuerySync(
                database.db,
                kysely.selectFrom("board_tabs").select("session_key").distinct(),
              ).rows.map((row) => row.session_key)
            : [],
        );
        const members = new Map<string, Set<string>>();
        if (
          request.viewer?.sessionCap === "invited" &&
          tableExists(database.db, "session_members")
        ) {
          for (const row of executeSqliteQuerySync(
            database.db,
            kysely.selectFrom("session_members").select(["session_key", "identity_id"]),
          ).rows) {
            let ids = members.get(row.session_key);
            if (!ids) {
              members.set(row.session_key, (ids = new Set()));
            }
            ids.add(row.identity_id);
          }
        }
        return filterPage(request, snapshot, boards, members);
      });
    },
    { ...request.database, env },
  );
  return result.found
    ? result.value
    : {
        kind: "session-list-page",
        entries: [],
        ownerEntries: [],
        totalCount: 0,
        ownerFacet: [],
        sentinels: [],
      };
}

function filterPage(
  request: SessionListPageInput,
  snapshot: { keys: string[]; entries: Map<string, SessionEntry> },
  boards: ReadonlySet<string>,
  members: ReadonlyMap<string, ReadonlySet<string>>,
): SessionListPageResult {
  const { opts, now } = request;
  const cfg = request.config as OpenClawConfig;
  const profiles = new Map<string, SessionActorProfileIdentity | undefined>(request.profiles);
  const ownerAgentIds = new Set(request.ownerAgentIds);
  const configured = request.configuredAgentIds && new Set(request.configuredAgentIds);
  const excluded = new Set(request.excludeKeys);
  const viewer = request.viewer;
  const creatorIds = new Set(viewer?.creatorIds);
  const agentFilter = opts.agentId ? normalizeAgentId(opts.agentId) : undefined;
  const targets = new Map<
    string,
    {
      agentId: string;
      entry: SessionEntry;
      selection: ReturnType<typeof readSessionListSelectionFacts>;
      hasBoard: boolean;
    }
  >();
  const pairs: Array<[string, SessionEntry]> = [];
  const sentinels: string[] = [];
  for (const key of snapshot.keys) {
    const stored = snapshot.entries.get(key);
    const entry = stored && projectGatewaySessionEntry(cfg, stored);
    if (
      !entry ||
      isInternalSessionEffectsKey(key) ||
      isIncognitoSessionKey(key) ||
      entry.incognito === true
    ) {
      continue;
    }
    if (sentinel(key)) {
      sentinels.push(key);
      if (excluded.has(key)) {
        continue;
      }
    }
    const agentId = normalizeAgentId(parseAgentSessionKey(key)?.agentId ?? request.rowAgentId);
    if (agentFilter && agentId !== agentFilter) {
      continue;
    }
    if (configured && !isConfiguredGatewaySessionEntry(cfg, configured, key, entry)) {
      continue;
    }
    if (viewer) {
      const creator = sessionCreatorProfileId(entry.createdActor);
      const visible =
        (creator !== undefined && creatorIds.has(creator)) ||
        (viewer.sessionCap !== "none" &&
          (viewer.sessionCap !== "invited" ||
            [...(members.get(key) ?? [])].some((id) => creatorIds.has(id))) &&
          resolveSessionVisibility(entry) !== "draft");
      if (!visible) {
        continue;
      }
    }
    const hasBoard = boards.has(key);
    if (opts.hasBoard !== undefined && hasBoard !== opts.hasBoard) {
      continue;
    }
    targets.set(key, {
      agentId,
      entry,
      selection: readSessionListSelectionFacts(key, entry),
      hasBoard,
    });
    pairs.push([key, entry]);
  }
  const personalPins =
    request.personalPins === undefined ? undefined : new Map(request.personalPins ?? []);
  const sortBy = opts.sortBy ?? "updatedAt";
  const personalPinRank = createPersonalSessionPinRank(
    request.personalPins === undefined ? undefined : (personalPins ?? null),
    now,
  );
  const rank = sortBy === "updatedAt" ? personalPinRank : undefined;
  const sorted = sortAndLimitSessionEntries(pairs, undefined, sortBy, rank);
  const filtered = filterSessionEntries(
    {
      cfg,
      opts: { ...opts, agentId: undefined },
      now,
      entries: (archived) =>
        sorted.filter(([, entry]) => matchesSessionArchiveFilter(entry, archived)),
      entriesSorted: true,
      personalPins,
      personalPinRank,
      agentScoped: true,
      getTarget: (key) => targets.get(key),
      configuredAgentIds: ownerAgentIds,
      userProfileIdentityById: profiles,
      getRowContext: () => ({}) as SessionListRowContext,
      restrictProfileReferences: viewer !== undefined,
      viewerProfileId: request.viewerProfileId,
      ownerFirstActorId: request.ownerFirstActorId,
      involvementKeys: () => new Set(),
    },
    { offset: 0, limit: request.pageEnd, ownerLimit: request.ownerLimit },
  );
  const withAgent = ([key, entry]: [string, SessionEntry]) =>
    [key, entry, targets.get(key)!.agentId] as [string, SessionEntry, string];
  return {
    kind: "session-list-page",
    entries: filtered.entries.map(withAgent),
    ownerEntries: filtered.ownerEntries.map(withAgent),
    totalCount: filtered.totalCount,
    ownerFacet: filtered.ownerFacet,
    ...(filtered.activityExpiresAt !== undefined
      ? { activityExpiresAt: filtered.activityExpiresAt }
      : {}),
    sentinels,
  };
}
