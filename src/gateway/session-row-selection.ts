import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionsListParams } from "../../packages/gateway-protocol/src/index.js";
import { isConfiguredGatewaySessionEntry } from "../config/sessions/combined-store-gateway.js";
import { canonicalSessionKeyMigrationRequiredError } from "../config/sessions/session-canonical-key.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { recordSessionRowPartitionRevision } from "../infra/gateway-work-metrics.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  projectSessionOwner,
  projectSessionPersonalProfileIds,
  projectSessionRelatedProfileIds,
  projectSessionProfileInvolvements,
  resolveSessionProfileId,
  sessionProfileReferencePrefix,
} from "./session-identity-projection.js";
import {
  compareSessionEntryPairs,
  sortAndLimitSessionEntries,
  type SessionEntryPair,
} from "./session-list-order.js";
import {
  identity as rowIdentity,
  type SelectionRow as SelectionTarget,
  type SelectionChange,
  type FactsChange,
} from "./session-row-projection-record.js";
import { sameActivityFacetFacts, sameSelectionFacts } from "./session-row-selection-facts.js";
import type { SessionListRowContext } from "./session-utils-contracts.js";
import { matchesSessionArchiveFilter } from "./session-utils-core.js";

const sentinel = (key: string) => key === "global" || key === "unknown";
type SelectionScope = {
  path: string;
  paths: ReadonlyMap<string, number>;
  agentId?: string;
  configuredAgentIds?: ReadonlySet<string>;
  ownerAgentIds: ReadonlySet<string>;
};
const EMPTY_KEYS: ReadonlySet<string> = Object.freeze(new Set<string>());
type IndexedTarget = { row: SelectionTarget; pair: SessionEntryPair };
type SelectionOrderFilter = {
  archived: SessionsListParams["archived"];
  excludeSubagents: boolean;
};

function matchesSelectionOrder({ row }: IndexedTarget, filter: SelectionOrderFilter) {
  return (
    (!filter.excludeSubagents || !row.selection.isSubagent) &&
    matchesSessionArchiveFilter(row.entry, filter.archived)
  );
}

type SessionRowSelectionSource = {
  onFactsChange(listener: (change: FactsChange) => void): void;
  onSelectionChange(listener: (change: SelectionChange) => void): void;
  onMembershipChange(listener: (sessionKey?: string) => void): void;
};

function rawSessionPeople(entry: SessionEntry): Set<string> {
  const profiles = new Set<string>();
  const creator = sessionCreatorProfileId(entry.createdActor);
  const owner = entry.owner?.actor;
  const ownerId = owner?.type === "human" ? normalizeOptionalString(owner.id) : undefined;
  if (creator) {
    profiles.add(creator);
    const normalized = normalizeOptionalString(creator);
    if (normalized) {
      profiles.add(normalized);
    }
  }
  if (ownerId) {
    profiles.add(ownerId);
  }
  for (const { identity } of entry.participants ?? []) {
    if (identity.type === "profile") {
      profiles.add(identity.id);
    }
  }
  return profiles;
}

export function isSelectionRowInScope(
  cfg: OpenClawConfig,
  scope: SelectionScope,
  row: SelectionTarget,
  canonicalConfiguredIds = false,
) {
  return (
    scope.paths.has(row.storeTarget.storePath) &&
    (!scope.agentId || row.agentId === scope.agentId) &&
    (!scope.configuredAgentIds ||
      (canonicalConfiguredIds &&
        scope.configuredAgentIds.has(row.selection.parsedKey?.agentId ?? "")) ||
      isConfiguredGatewaySessionEntry(cfg, scope.configuredAgentIds, row.key, row.entry))
  );
}

function duplicateSelectionKey(key: string) {
  return canonicalSessionKeyMigrationRequiredError(
    `duplicate rows resolve to canonical session key ${key}`,
  );
}

export function selectUniqueSessionRow(
  cfg: OpenClawConfig,
  scope: SelectionScope,
  rows: readonly SelectionTarget[],
) {
  let winner: SelectionTarget | undefined;
  for (const row of rows) {
    if (!isSelectionRowInScope(cfg, scope, row)) {
      continue;
    }
    if (winner) {
      throw duplicateSelectionKey(row.key);
    }
    winner = row;
  }
  return winner;
}

type Selection = ReturnType<typeof createSessionRowSelection>;
const sessionRowSelections = new WeakMap<
  SessionRowSelectionSource,
  {
    scopes: Map<SelectionScope, Selection>;
    roster: Set<Selection>;
  }
>();

export function sessionRowSelectionScopes(projection: SessionRowSelectionSource) {
  const previous = sessionRowSelections.get(projection);
  if (previous) {
    return previous;
  }
  const scopes = new Map<SelectionScope, Selection>();
  const roster = new Set<Selection>();
  const retained = { scopes, roster };
  sessionRowSelections.set(projection, retained);
  projection.onFactsChange((change) => {
    for (const selection of roster) {
      selection.invalidatePartition(change.kind === "row" ? change.key : undefined, "facts");
    }
  });
  projection.onMembershipChange((key) => {
    for (const selection of scopes.values()) {
      selection.invalidatePartition(key, "membership");
    }
  });
  projection.onSelectionChange((change) => {
    if (change.kind === "reset") {
      scopes.clear();
      roster.clear();
    } else {
      for (const selection of scopes.values()) {
        selection.change(change);
      }
    }
  });
  return retained;
}

export function createSessionRowSelection(
  cfg: OpenClawConfig,
  scope: SelectionScope,
  activeOnly: boolean,
  getContext: () => SessionListRowContext,
) {
  const groups = new Map<string, Map<string, IndexedTarget>>();
  const winners = new Map<string, IndexedTarget>();
  const sharedPinRank = ([key]: SessionEntryPair) => winners.get(key)?.row.selection.pinnedAt ?? 0;
  const unpinnedRank = () => 0;
  const duplicates = new Set<string>();
  const orders = new Map<
    string,
    SelectionOrderFilter & {
      sortBy: NonNullable<SessionsListParams["sortBy"]>;
      entries: SessionEntryPair[];
      ignoreSharedPins: boolean;
    }
  >();
  let partitions:
    | Array<{
        archived: boolean;
        revision: object;
        invitedRevision?: object;
        rosterRevision?: object;
        activityFacetRevision: object;
        invitedActivityFacetRevision?: object;
        entries: Map<string, SessionEntryPair>;
      }>
    | undefined;
  const partitionFor = (key: string, target: IndexedTarget) => {
    if (!partitions) {
      return undefined;
    }
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
      hash = (Math.imul(hash, 31) + key.charCodeAt(i)) | 0;
    }
    return partitions[(hash & 63) + (target.row.entry.archivedAt !== undefined ? 64 : 0)];
  };
  const personalInvolvements = new Map<string, Set<string>>();
  const relatedInvolvements = new Map<string, Set<string>>();
  const rowInvolvements = new Map<
    string,
    { personal: ReadonlySet<string>; related: ReadonlySet<string> }
  >();
  const changedInvolvements = new Set<string>();
  const creators = new Map<string, Map<string, IndexedTarget>>();
  const creatorOrders = new Map<string, IndexedTarget[]>();
  const updateCreator = (target: IndexedTarget | undefined, remove = false) => {
    const profileId = target && sessionCreatorProfileId(target.row.entry.createdActor);
    if (!target || !profileId) {
      return;
    }
    const entries = creators.get(profileId) ?? new Map<string, IndexedTarget>();
    if (remove) {
      entries.delete(target.row.key);
    } else {
      entries.set(target.row.key, target);
    }
    if (entries.size) {
      creators.set(profileId, entries);
    } else {
      creators.delete(profileId);
    }
    creatorOrders.delete(profileId);
  };
  const compareCreated = (left: IndexedTarget, right: IndexedTarget) =>
    (right.row.entry.updatedAt ?? 0) - (left.row.entry.updatedAt ?? 0) ||
    left.row.key.localeCompare(right.row.key) ||
    scope.paths.get(left.row.storeTarget.storePath)! -
      scope.paths.get(right.row.storeTarget.storePath)! ||
    Buffer.compare(Buffer.from(left.row.key), Buffer.from(right.row.key));
  const assertCanonical = () => {
    for (const key of duplicates) {
      throw duplicateSelectionKey(key);
    }
  };
  const configuredAgentIds = scope.ownerAgentIds;
  const canonicalConfiguredIds =
    scope.configuredAgentIds !== undefined &&
    [...scope.configuredAgentIds].every((id) => normalizeAgentId(id) === id);
  let involvementRevision: object | undefined;
  let activityFacetRevision = {};
  let peopleIndex: Map<string, Set<string>> | undefined;
  const updatePeopleIndex = (key: string, before?: SessionEntry, after?: SessionEntry) => {
    if (!peopleIndex) {
      return;
    }
    const previous = before && rawSessionPeople(before);
    const next = after && rawSessionPeople(after);
    for (const profile of previous ?? EMPTY_KEYS) {
      if (!next?.has(profile)) {
        const keys = peopleIndex.get(profile)!;
        keys.delete(key);
        if (!keys.size) {
          peopleIndex.delete(profile);
        }
      }
    }
    for (const profile of next ?? EMPTY_KEYS) {
      if (!previous?.has(profile)) {
        const keys = peopleIndex.get(profile) ?? new Set<string>();
        keys.add(key);
        peopleIndex.set(profile, keys);
      }
    }
  };
  function indexedPeople() {
    if (!peopleIndex) {
      peopleIndex = new Map();
      for (const [key, target] of winners) {
        updatePeopleIndex(key, undefined, target.row.entry);
      }
    }
    return peopleIndex;
  }
  function* peopleEntries(matches: (profileId: string) => boolean): Iterable<SessionEntryPair> {
    const seen = new Set<string>();
    for (const [profile, keys] of indexedPeople()) {
      if (matches(profile)) {
        for (const key of keys) {
          if (!seen.has(key)) {
            seen.add(key);
            yield winners.get(key)!.pair;
          }
        }
      }
    }
  }
  const removeInvolvement = (key: string) => {
    const previous = rowInvolvements.get(key);
    if (!previous) {
      return;
    }
    for (const [profiles, index] of [
      [previous.personal, personalInvolvements],
      [previous.related, relatedInvolvements],
    ] as const) {
      for (const profileId of profiles) {
        const keys = index.get(profileId)!;
        keys.delete(key);
        if (!keys.size) {
          index.delete(profileId);
        }
      }
    }
    rowInvolvements.delete(key);
  };
  const prepareInvolvements = () => {
    const context = getContext();
    const revision = context.identityProjection?.revision ?? context.userProfileIdentityById;
    if (involvementRevision !== revision) {
      personalInvolvements.clear();
      relatedInvolvements.clear();
      rowInvolvements.clear();
      changedInvolvements.clear();
      for (const key of winners.keys()) {
        changedInvolvements.add(key);
      }
      involvementRevision = revision;
    }
    const identities = context.userProfileIdentityById;
    for (const key of changedInvolvements) {
      const { entry } = winners.get(key)!.row;
      const owner = (context.identityProjection?.owner ?? projectSessionOwner)(
        entry,
        identities,
        cfg,
        configuredAgentIds,
      )?.actor;
      const states = (context.identityProjection?.involvement ?? projectSessionProfileInvolvements)(
        entry,
        identities,
      );
      const related = projectSessionRelatedProfileIds(entry, identities, owner, states);
      const personal = projectSessionPersonalProfileIds(related, states);
      for (const [profiles, index] of [
        [personal, personalInvolvements],
        [related, relatedInvolvements],
      ] as const) {
        for (const profileId of profiles) {
          const keys = index.get(profileId) ?? new Set<string>();
          keys.add(key);
          index.set(profileId, keys);
        }
      }
      if (personal.size || related.size) {
        rowInvolvements.set(key, {
          personal: personal.size ? personal : EMPTY_KEYS,
          related,
        });
      }
    }
    changedInvolvements.clear();
  };
  const keyFor = (row: Pick<SelectionTarget, "key" | "agentId">) =>
    sentinel(row.key) && activeOnly ? JSON.stringify([row.key, row.agentId]) : row.key;
  const update = (id: string, key: string, row?: SelectionTarget, changeScope?: string) => {
    let group = groups.get(key);
    const oldWinner = winners.get(key);
    const eligible = row && isSelectionRowInScope(cfg, scope, row, canonicalConfiguredIds);
    if (!group && oldWinner && rowIdentity(oldWinner.row) !== id) {
      group = new Map([[rowIdentity(oldWinner.row), oldWinner]]);
    }
    let winner: IndexedTarget | undefined = eligible ? { row, pair: [key, row.entry] } : undefined;
    if (group) {
      if (winner) {
        group.set(id, winner);
      } else {
        group.delete(id);
      }
      winner = undefined;
      for (const target of group.values()) {
        if (
          !winner ||
          scope.paths.get(target.row.storeTarget.storePath)! <
            scope.paths.get(winner.row.storeTarget.storePath)!
        ) {
          winner = target;
        }
      }
      if (group.size > 1) {
        groups.set(key, group);
      } else {
        groups.delete(key);
      }
    }
    if (group && group.size > 1 && !sentinel(winner!.row.key)) {
      duplicates.add(key);
    } else {
      duplicates.delete(key);
    }
    if (
      winner &&
      oldWinner &&
      winner !== oldWinner &&
      (oldWinner.row.selectionFactsRevision && winner.row.selectionFactsRevision
        ? rowIdentity(oldWinner.row) === rowIdentity(winner.row) &&
          oldWinner.row.selectionFactsRevision === winner.row.selectionFactsRevision
        : sameSelectionFacts(oldWinner.row, winner.row))
    ) {
      oldWinner.row = winner.row;
      oldWinner.pair[1] = winner.row.entry;
      group?.set(rowIdentity(winner.row), oldWinner);
      return;
    }
    if (winner) {
      winners.set(key, winner);
    } else {
      winners.delete(key);
    }
    if (winner === oldWinner) {
      return;
    }
    updateCreator(oldWinner, true);
    updateCreator(winner);
    updatePeopleIndex(key, oldWinner?.row.entry, winner?.row.entry);
    const partition = winner && partitionFor(key, winner);
    const previousPartition = oldWinner && partitionFor(key, oldWinner);
    const activityFacetChanged =
      previousPartition !== partition ||
      (partition !== undefined && !sameActivityFacetFacts(oldWinner!.row, winner!.row));
    if (activityFacetChanged) {
      activityFacetRevision = {};
    }
    if (previousPartition && previousPartition !== partition) {
      previousPartition.entries.delete(key);
      previousPartition.revision = {};
      previousPartition.invitedRevision = undefined;
      previousPartition.rosterRevision = undefined;
      previousPartition.activityFacetRevision = {};
      previousPartition.invitedActivityFacetRevision = undefined;
      recordSessionRowPartitionRevision(changeScope);
    }
    if (partition) {
      partition.revision = {};
      partition.invitedRevision = undefined;
      partition.rosterRevision = undefined;
      if (activityFacetChanged) {
        partition.activityFacetRevision = {};
        partition.invitedActivityFacetRevision = undefined;
      }
      recordSessionRowPartitionRevision(changeScope);
      partition.entries.set(key, winner!.pair);
    }
    if (involvementRevision) {
      removeInvolvement(key);
      if (winner) {
        changedInvolvements.add(key);
      } else {
        changedInvolvements.delete(key);
      }
    }
    for (const order of orders.values()) {
      const { sortBy, entries, ignoreSharedPins } = order;
      const locate = (pair: SessionEntryPair) => {
        let lo = 0,
          hi = entries.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (compareSessionEntryPairs(entries[mid]!, pair, sortBy, ignoreSharedPins) < 0) {
            lo = mid + 1;
          } else {
            hi = mid;
          }
        }
        return lo;
      };
      if (oldWinner && matchesSelectionOrder(oldWinner, order)) {
        entries.splice(locate(oldWinner.pair), 1);
      }
      if (winner && matchesSelectionOrder(winner, order)) {
        entries.splice(locate(winner.pair), 0, winner.pair);
      }
    }
  };
  return {
    add(row: SelectionTarget) {
      update(rowIdentity(row), keyFor(row), row);
    },
    change(change: Exclude<SelectionChange, { kind: "reset" }>) {
      update(change.id, keyFor(change), change.row, change.scope);
    },
    invalidatePartition(key: string | undefined, change: "membership" | "facts") {
      const invalidate = (part: NonNullable<typeof partitions>[number]) => {
        part.rosterRevision = undefined;
        if (change === "membership") {
          part.invitedRevision = {};
          part.invitedActivityFacetRevision = {};
        }
      };
      if (key === undefined) {
        partitions?.forEach(invalidate);
      } else {
        const target = winners.get(key);
        const part = target && partitionFor(key, target);
        if (part) {
          invalidate(part);
        }
      }
    },
    createdEntries: (profileIds: ReadonlySet<string>): Iterable<SelectionTarget> => {
      assertCanonical();
      const profileOrders = Array.from(profileIds, (profileId) => {
        let entries = creatorOrders.get(profileId);
        if (!entries) {
          entries = [...(creators.get(profileId)?.values() ?? [])].toSorted(compareCreated);
          creatorOrders.set(profileId, entries);
        }
        return { entries, offset: 0 };
      });
      return (function* () {
        for (;;) {
          let selected: (typeof profileOrders)[number] | undefined;
          for (const order of profileOrders) {
            const candidate = order.entries[order.offset];
            if (
              candidate &&
              (!selected || compareCreated(candidate, selected.entries[selected.offset]!) < 0)
            ) {
              selected = order;
            }
          }
          if (!selected) {
            return;
          }
          yield selected.entries[selected.offset++]!.row;
        }
      })();
    },
    read(
      sortBy?: SessionsListParams["sortBy"],
      candidates?: Iterable<Pick<SelectionTarget, "key" | "agentId">>,
      residentOrder?: Iterable<Pick<SelectionTarget, "key" | "agentId" | "storeTarget">>,
      { ignoreSharedPins = false, excludeSubagents = false } = {},
    ) {
      assertCanonical();
      return {
        configuredAgentIds,
        sharedPinRank,
        get partitions() {
          if (candidates) {
            return undefined;
          }
          if (!partitions) {
            partitions = Array.from({ length: 128 }, (_, index) => ({
              archived: index >= 64,
              revision: {},
              activityFacetRevision: {},
              entries: new Map<string, SessionEntryPair>(),
            }));
            for (const [key, target] of winners) {
              partitionFor(key, target)!.entries.set(key, target.pair);
            }
          }
          return partitions;
        },
        entries(this: void, archived: SessionsListParams["archived"]) {
          const orderKey = `${sortBy}:${archived ?? false}:${ignoreSharedPins}:${excludeSubagents}`;
          let entries = !candidates && sortBy && orders.get(orderKey)?.entries;
          if (!entries) {
            const filter = { archived, excludeSubagents };
            entries = [];
            if (residentOrder) {
              for (const row of residentOrder) {
                const target = winners.get(keyFor(row));
                if (
                  target?.row.agentId === row.agentId &&
                  target.row.storeTarget.storePath === row.storeTarget.storePath &&
                  matchesSelectionOrder(target, filter)
                ) {
                  entries.push(target.pair);
                }
              }
            } else {
              const targets = candidates
                ? [...new Set(Array.from(candidates, keyFor))].flatMap(
                    (key) => winners.get(key) ?? [],
                  )
                : winners.values();
              for (const target of targets) {
                if (matchesSelectionOrder(target, filter)) {
                  entries.push(target.pair);
                }
              }
            }
            if (sortBy) {
              const rank =
                sortBy === "updatedAt"
                  ? ignoreSharedPins
                    ? unpinnedRank
                    : sharedPinRank
                  : undefined;
              entries = sortAndLimitSessionEntries(entries, undefined, sortBy, rank);
              if (!candidates) {
                orders.set(orderKey, { ...filter, sortBy, entries, ignoreSharedPins });
              }
            }
          }
          return entries;
        },
        get: (key: string) => winners.get(key)?.row,
        profileIndex: candidates
          ? undefined
          : {
              activityFacetRevision,
              *references(reference: string, visible: (pair: SessionEntryPair) => boolean) {
                const prefix = sessionProfileReferencePrefix(reference);
                for (const [id, keys] of indexedPeople()) {
                  if (id !== reference && !prefix?.test(id)) {
                    continue;
                  }
                  for (const key of keys) {
                    const pair = winners.get(key)!.pair;
                    const entry = pair[1];
                    if (
                      (sessionCreatorProfileId(entry.createdActor) === id ||
                        entry.participants?.some(
                          ({ identity }) => identity.type === "profile" && identity.id === id,
                        )) &&
                      visible(pair)
                    ) {
                      yield pair;
                      break;
                    }
                  }
                }
              },
              entries(profileId: string) {
                const identities = getContext().userProfileIdentityById;
                return peopleEntries((id) => resolveSessionProfileId(id, identities) === profileId);
              },
            },
        involvementKeys(this: void, profileId: string, personal: boolean): ReadonlySet<string> {
          prepareInvolvements();
          return (
            (personal ? personalInvolvements : relatedInvolvements).get(profileId) ?? EMPTY_KEYS
          );
        },
      };
    },
  };
}
