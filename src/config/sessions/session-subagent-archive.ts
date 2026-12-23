import { listChatRunningSessions } from "../../agents/bash-process-registry.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { captureMemoryExactSessionReader } from "./session-accessor.memory-exact-read.js";
import { patchSessionEntryCore } from "./session-accessor.sqlite-entry.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import { listSessionChildEntriesReadOnly } from "./session-entry-children-read.js";
import {
  readSessionEntryReadOnlyInWorker,
  readSessionEntrySummariesInWorker,
  withSessionStoreReaderInWorker,
} from "./session-entry-read-runtime.js";
import { archiveParentKey, isSubagent } from "./session-idle-archive.js";
import { resolveSessionMaintenancePreserveKeys } from "./store-maintenance-preserve-snapshot.js";
import { prepareSessionMaintenancePreservation } from "./store-maintenance-preserve.js";
import { shouldPreserveMaintenanceEntry } from "./store-maintenance.js";
import {
  resolveAllAgentSessionStoreTargetsAsync,
  resolveExistingAgentSessionStoreTargetsAsync,
} from "./targets-runtime.js";
import type { SessionStoreTarget } from "./targets.js";
import type { SessionEntry } from "./types.js";

const ARCHIVE_PAGE_SIZE = 32;

type ArchiveScope = SessionStoreTarget & { env?: NodeJS.ProcessEnv; signal?: AbortSignal };
type ArchiveChild = SessionEntrySummary & { parentKey: string };

export function shouldPreserveArchiveChild(
  preservation: Awaited<ReturnType<typeof prepareSessionMaintenancePreservation>> | undefined,
  agentId: string,
  sessionKey: string,
  current: SessionEntry,
) {
  const snapshot = preservation?.refreshCandidates([sessionKey]);
  return (
    current.pinnedAt !== undefined ||
    current.pluginOwnerId !== undefined ||
    current.delivery?.kind === "external" ||
    snapshot?.archivingDeferred === true ||
    listChatRunningSessions({ agentId, sessionKey }).length > 0 ||
    shouldPreserveMaintenanceEntry({
      key: sessionKey,
      entry: current,
      preserveKeys: snapshot
        ? resolveSessionMaintenancePreserveKeys({
            snapshot,
            store: { [sessionKey]: current },
          })
        : undefined,
    })
  );
}

async function archiveSubagentEntries(scope: ArchiveScope, children: readonly ArchiveChild[]) {
  if (children.length === 0) {
    return 0;
  }
  const preservation = await prepareSessionMaintenancePreservation(scope.storePath, {
    env: scope.env,
  });
  let archived = 0;
  const becameBusy = new Error("Subagent archive deferred");
  try {
    for (const { sessionKey, entry, parentKey } of children) {
      scope.signal?.throwIfAborted();
      const target = { ...scope, sessionKey };
      const isProtected = (current: SessionEntry) =>
        shouldPreserveArchiveChild(preservation, scope.agentId, sessionKey, current);
      let candidate: SessionEntry | undefined;
      const archivedAt = Date.now();
      try {
        const updated = await patchSessionEntryCore(
          target,
          (current) => {
            if (
              current.sessionId !== entry.sessionId ||
              current.lifecycleRevision !== entry.lifecycleRevision ||
              archiveParentKey(sessionKey, current) !== parentKey ||
              isProtected(current)
            ) {
              return null;
            }
            candidate = current;
            return { archivedAt };
          },
          {
            signal: scope.signal,
            preserveActivity: true,
            skipMaintenance: true,
            requireWriteSuccess: true,
            assertCommitAllowed() {
              if (candidate && isProtected(candidate)) {
                throw becameBusy;
              }
            },
          },
        );
        if (candidate && updated?.archivedAt === archivedAt) {
          archived += 1;
        }
      } catch (error) {
        if (error !== becameBusy) {
          throw error;
        }
      }
    }
  } finally {
    preservation.dispose();
  }
  return archived;
}

export function createArchiveDiscovery(cfg: OpenClawConfig, roots: readonly string[]) {
  let stores: ReturnType<typeof resolveAllAgentSessionStoreTargetsAsync> | undefined;
  const pages = new Map<SessionStoreTarget, Map<number, Promise<SessionEntrySummary[]>>>();
  return {
    stores: () => (stores ??= resolveAllAgentSessionStoreTargetsAsync(cfg)),
    children(store: SessionStoreTarget, parents: readonly string[]) {
      const read = (keys: readonly string[]) =>
        listSessionChildEntriesReadOnly({ ...store, sessionKey: "", projection: "list" }, keys);
      const index = parents.length === 1 ? roots.indexOf(parents[0]!) : -1;
      if (index < 0) {
        return read(parents);
      }
      const offset = index - (index % ARCHIVE_PAGE_SIZE);
      let byOffset = pages.get(store);
      if (!byOffset) {
        byOffset = new Map();
        pages.set(store, byOffset);
      }
      let page = byOffset.get(offset);
      if (!page) {
        page = read(roots.slice(offset, offset + ARCHIVE_PAGE_SIZE));
        byOffset.set(offset, page);
      }
      return page;
    },
  };
}

export async function visitArchiveDescendants(params: {
  cfg: OpenClawConfig;
  root: { agentId: string; sessionKey: string };
  discovery?: ReturnType<typeof createArchiveDiscovery>;
  memoryStorePath?: string;
  visit: (store: SessionStoreTarget, children: readonly ArchiveChild[]) => Promise<void>;
}): Promise<void> {
  const { cfg, root, discovery, memoryStorePath } = params;
  const memory = memoryStorePath
    ? captureMemoryExactSessionReader({ ...root, storePath: memoryStorePath })
    : undefined;
  if (memoryStorePath && !memory) {
    throw new Error("Incognito session owner unavailable");
  }
  const stores = memoryStorePath
    ? [{ agentId: root.agentId, storePath: memoryStorePath }]
    : await (discovery?.stores() ?? resolveAllAgentSessionStoreTargetsAsync(cfg));
  const pending = [root.sessionKey];
  const seen = new Set(pending);
  for (let offset = 0; offset < pending.length;) {
    const parents = pending.slice(offset, offset + ARCHIVE_PAGE_SIZE);
    offset += parents.length;
    for (const store of stores) {
      const children = memory
        ? memory.children(parents, "list")
        : await (discovery?.children(store, parents) ??
            listSessionChildEntriesReadOnly(
              { ...store, sessionKey: "", projection: "list" },
              parents,
            ));
      const active: ArchiveChild[] = [];
      for (const child of children) {
        const { sessionKey, entry } = child;
        const parentKey = archiveParentKey(sessionKey, entry);
        if (
          !parentKey ||
          !parents.includes(parentKey) ||
          seen.has(sessionKey) ||
          (!parseAgentSessionKey(parentKey) && store.agentId !== root.agentId)
        ) {
          continue;
        }
        seen.add(sessionKey);
        pending.push(sessionKey);
        if (entry.archivedAt === undefined || discovery) {
          active.push({ ...child, parentKey });
        }
      }
      for (let start = 0; start < active.length; start += ARCHIVE_PAGE_SIZE) {
        await params.visit(store, active.slice(start, start + ARCHIVE_PAGE_SIZE));
      }
    }
  }
}

export async function archiveSubagentDescendants(params: {
  cfg: OpenClawConfig;
  root: { agentId: string; sessionKey: string };
}): Promise<void> {
  await visitArchiveDescendants({
    ...params,
    visit: async (store, children) => {
      await archiveSubagentEntries(store, children);
    },
  });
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
