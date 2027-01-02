import { listChatRunningSessions } from "../../agents/bash-process-registry.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { isSubagentSessionRow } from "../../shared/session-list-visibility.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { settleSessionEntryExactReplacements } from "./session-accessor.sqlite-replacement-projection.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import { listSessionChildEntriesReadOnly } from "./session-entry-children-read.js";
import {
  readSessionEntryReadOnlyInWorker,
  readSessionEntrySummariesInWorker,
  withSessionStoreReaderInWorker,
} from "./session-entry-read-runtime.js";
import { SqliteSessionMutationConflictError } from "./session-mutation-conflict-error.js";
import { resolveSessionMaintenancePreserveKeys } from "./store-maintenance-preserve-snapshot.js";
import { prepareSessionMaintenancePreservation } from "./store-maintenance-preserve.js";
import { shouldPreserveMaintenanceEntry } from "./store-maintenance.js";
import {
  resolveAllAgentSessionStoreTargetsAsync,
  resolveExistingAgentSessionStoreTargetsAsync,
} from "./targets-runtime.js";
import type { SessionStoreTarget } from "./targets.js";
import { mergeSessionEntryPreserveActivity, type SessionEntry } from "./types.js";

const ARCHIVE_PAGE_SIZE = 32;

type ArchiveScope = SessionStoreTarget & { env?: NodeJS.ProcessEnv; signal?: AbortSignal };
type ArchiveChild = SessionEntrySummary & { parentKey: string };

function isSubagent(sessionKey: string, entry: SessionEntry): boolean {
  return (
    entry.createdIndependently !== true &&
    (isSubagentSessionKey(sessionKey) ||
      (entry.createdVia === "spawn" &&
        Boolean(entry.completionOwnerSessionKey) &&
        isSubagentSessionRow(sessionKey, entry)))
  );
}

function archiveParentKey(sessionKey: string, entry: SessionEntry): string | undefined {
  return isSubagent(sessionKey, entry) ? (entry.spawnedBy ?? entry.parentSessionKey) : undefined;
}

async function archiveSubagentEntries(scope: ArchiveScope, children: readonly ArchiveChild[]) {
  if (children.length === 0) {
    return 0;
  }
  const preservation = await prepareSessionMaintenancePreservation(scope.storePath, {
    env: scope.env,
  });
  const observed = new Map(children.map((child) => [child.sessionKey, child]));
  const unprotected = (entries: SessionEntrySummary[]) => {
    const snapshot = preservation.refreshCandidates(entries.map(({ sessionKey }) => sessionKey));
    if (snapshot.archivingDeferred) {
      return [];
    }
    const preserveKeys = resolveSessionMaintenancePreserveKeys({
      snapshot,
      store: Object.fromEntries(entries.map(({ sessionKey, entry }) => [sessionKey, entry])),
    });
    return entries.filter(
      ({ sessionKey, entry }) =>
        entry.pinnedAt === undefined &&
        entry.pluginOwnerId === undefined &&
        entry.delivery?.kind !== "external" &&
        listChatRunningSessions({ ...scope, sessionKey }).length === 0 &&
        !shouldPreserveMaintenanceEntry({ key: sessionKey, entry, preserveKeys }),
    );
  };
  try {
    let sessionKeys = [...observed.keys()];
    while (sessionKeys.length > 0) {
      scope.signal?.throwIfAborted();
      const becameBusy = new Error("Subagent archive deferred");
      let selected: SessionEntrySummary[] = [];
      try {
        const committed = await settleSessionEntryExactReplacements({
          ...scope,
          sessionKeys,
          update(entries) {
            const archivedAt = Date.now();
            selected = unprotected(
              entries.filter(({ sessionKey, entry }) => {
                const child = observed.get(sessionKey);
                return (
                  child &&
                  entry.sessionId === child.entry.sessionId &&
                  entry.lifecycleRevision === child.entry.lifecycleRevision &&
                  archiveParentKey(sessionKey, entry) === child.parentKey
                );
              }),
            );
            return selected.map(({ sessionKey, entry }) => ({
              sessionKey,
              entry: mergeSessionEntryPreserveActivity(entry, { archivedAt }),
            }));
          },
          assertCommitAllowed() {
            scope.signal?.throwIfAborted();
            const remaining = unprotected(selected);
            if (remaining.length !== selected.length) {
              sessionKeys = remaining.map(({ sessionKey }) => sessionKey);
              throw becameBusy;
            }
          },
        });
        return committed.size;
      } catch (error) {
        if (error !== becameBusy) {
          throw error;
        }
      }
    }
    return 0;
  } finally {
    preservation.dispose();
  }
}

export function isSubagentArchiveProtectionConflict(error: unknown): boolean {
  return (
    error instanceof SqliteSessionMutationConflictError &&
    (error.operationLabel === "personal session pins changed" ||
      error.operationLabel === "unfinished GitHub publications changed")
  );
}

export async function archiveSubagentDescendants(params: {
  cfg: OpenClawConfig;
  root?: { agentId: string; sessionKey: string };
  roots?: readonly { agentId: string; sessionKey: string }[];
  onError?: (error: unknown, scope: { store: SessionStoreTarget; stage: "read" | "write" }) => void;
}): Promise<void> {
  const { cfg, onError } = params;
  const initialRoots = params.roots ?? (params.root ? [params.root] : []);
  if (initialRoots.length === 0) {
    return;
  }
  const stores = await resolveAllAgentSessionStoreTargetsAsync(cfg);
  const pending: string[] = [];
  const seen = new Set<string>();
  const unqualifiedRootAgents = new Map<string, Set<string>>();
  for (const root of initialRoots) {
    if (!parseAgentSessionKey(root.sessionKey)) {
      let agents = unqualifiedRootAgents.get(root.sessionKey);
      if (!agents) {
        agents = new Set<string>();
        unqualifiedRootAgents.set(root.sessionKey, agents);
      }
      agents.add(root.agentId);
    }
    if (!seen.has(root.sessionKey)) {
      seen.add(root.sessionKey);
      pending.push(root.sessionKey);
    }
  }
  const errors: unknown[] = [];
  const recordError = (
    error: unknown,
    scope: { store: SessionStoreTarget; stage: "read" | "write" },
  ) => {
    if (onError) {
      onError(error, scope);
    } else {
      errors.push(error);
    }
  };
  for (let offset = 0; offset < pending.length;) {
    const parents = pending.slice(offset, offset + ARCHIVE_PAGE_SIZE);
    const parentSet = new Set(parents);
    offset += parents.length;
    const storeMatches = await Promise.allSettled(
      stores.map(async (store) => ({
        store,
        children: await listSessionChildEntriesReadOnly(
          { ...store, sessionKey: "", projection: "list" },
          parents,
        ),
      })),
    );
    const activeByStore: Array<{ store: SessionStoreTarget; active: ArchiveChild[] }> = [];
    for (const [storeIndex, settled] of storeMatches.entries()) {
      if (settled.status === "rejected") {
        recordError(settled.reason, { store: stores[storeIndex]!, stage: "read" });
        continue;
      }
      const { store, children } = settled.value;
      const active: ArchiveChild[] = [];
      for (const child of children) {
        const { sessionKey, entry } = child;
        const parentKey = archiveParentKey(sessionKey, entry);
        if (!parentKey || !parentSet.has(parentKey) || seen.has(sessionKey)) {
          continue;
        }
        if (!parseAgentSessionKey(parentKey)) {
          const allowedAgents = unqualifiedRootAgents.get(parentKey);
          if (allowedAgents && !allowedAgents.has(store.agentId)) {
            continue;
          }
        }
        seen.add(sessionKey);
        pending.push(sessionKey);
        if (entry.archivedAt === undefined) {
          active.push({ ...child, parentKey });
        }
      }
      if (active.length > 0) {
        activeByStore.push({ store, active });
      }
    }
    for (const { store, active } of activeByStore) {
      for (let start = 0; start < active.length; start += ARCHIVE_PAGE_SIZE) {
        const page = active.slice(start, start + ARCHIVE_PAGE_SIZE);
        try {
          try {
            await archiveSubagentEntries(store, page);
          } catch (error) {
            if (!isSubagentArchiveProtectionConflict(error)) {
              throw error;
            }
            await archiveSubagentEntries(store, page);
          }
        } catch (error) {
          recordError(error, { store, stage: "write" });
        }
      }
    }
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Subagent descendant archive failed for multiple stores");
  }
}

export async function reconcileSubagentArchivePage(params: {
  cfg: OpenClawConfig;
  store: SessionStoreTarget;
  afterSessionKey?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  reportOnly?: true;
}): Promise<{ nextSessionKey?: string; archived: number; unresolved: number; samples: string[] }> {
  const { cfg, store, afterSessionKey, env, signal } = params;
  const page = await withSessionStoreReaderInWorker(
    { ...store, env },
    ({ reader, database, continuation }) =>
      reader.readEntryPage(
        {
          ...store,
          agentId: database.agentId,
          storePath: database.path,
          env: database.env,
          projection: "list",
          includeParticipants: false,
          hydrateSkillPromptRefs: false,
          activeSubagentCandidates: ARCHIVE_PAGE_SIZE,
          afterSessionKey,
        },
        continuation,
        undefined,
        undefined,
        signal,
      ),
    { dataOnly: true },
  );
  const localParentKeys = new Set(
    page.entries.flatMap(({ sessionKey, entry }) => {
      const parentKey = archiveParentKey(sessionKey, entry);
      const agentId = parseAgentSessionKey(parentKey ?? "")?.agentId;
      return parentKey && (!agentId || agentId === store.agentId) ? [parentKey] : [];
    }),
  );
  const localParents =
    localParentKeys.size > 0
      ? new Map(
          (
            await readSessionEntrySummariesInWorker({
              ...store,
              env,
              sessionKeys: [...localParentKeys],
              includeParticipants: false,
            })
          ).map(({ sessionKey, entry }) => [sessionKey, entry]),
        )
      : new Map<string, SessionEntry>();
  const batchParents = new Map<string, Promise<SessionEntry | undefined>>();
  const ownerStores = new Map<string, Promise<readonly SessionStoreTarget[]>>();
  const readAncestor = (sessionKey: string): Promise<SessionEntry | undefined> => {
    let read = batchParents.get(sessionKey);
    if (!read) {
      read = (async () => {
        signal?.throwIfAborted();
        const agentId = parseAgentSessionKey(sessionKey)?.agentId;
        if (agentId === undefined || agentId === store.agentId) {
          const local = localParentKeys.has(sessionKey)
            ? localParents.get(sessionKey)
            : await readSessionEntryReadOnlyInWorker({
                ...store,
                sessionKey,
                env,
                projection: "list",
              });
          if (local || agentId === undefined) {
            return local;
          }
        }
        let targets = ownerStores.get(agentId);
        if (!targets) {
          targets = resolveExistingAgentSessionStoreTargetsAsync(cfg, agentId, env);
          ownerStores.set(agentId, targets);
        }
        for (const target of await targets) {
          const entry = await readSessionEntryReadOnlyInWorker({
            ...target,
            sessionKey,
            env,
            projection: "list",
          });
          if (entry) {
            return entry;
          }
        }
        return undefined;
      })();
      batchParents.set(sessionKey, read);
    }
    return read;
  };
  const eligible: ArchiveChild[] = [];
  let unresolved = 0;
  const samples: string[] = [];
  const recordUnresolved = (sessionKey: string) => {
    unresolved += 1;
    if (samples.length < 5) {
      samples.push(sessionKey);
    }
  };
  for (const child of page.entries) {
    signal?.throwIfAborted();
    const { sessionKey, entry } = child;
    if (!isSubagent(sessionKey, entry)) {
      continue;
    }
    const parentKey = archiveParentKey(sessionKey, entry);
    if (!parentKey) {
      recordUnresolved(sessionKey);
      continue;
    }
    const seen = new Set([sessionKey]);
    for (let key: string | undefined = parentKey; key && !seen.has(key);) {
      seen.add(key);
      const parent = await readAncestor(key);
      if (!parent) {
        if (key === parentKey) {
          recordUnresolved(sessionKey);
        }
        break;
      }
      if (params.reportOnly) {
        break;
      }
      if (parent.archivedAt !== undefined) {
        eligible.push({ ...child, parentKey });
        break;
      }
      key = archiveParentKey(key, parent);
    }
  }
  return {
    nextSessionKey: page.nextSessionKey,
    archived: params.reportOnly
      ? 0
      : await archiveSubagentEntries({ ...store, env, signal }, eligible),
    unresolved,
    samples,
  };
}
