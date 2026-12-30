import type { RecordInboundSessionMetaParams } from "../config/sessions/runtime-types.js";
import type { SessionAccessScope } from "../config/sessions/session-accessor.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import {
  projectPublicForkSource,
  projectPublicSessionEntry,
  projectPublicSessionEntryPatch,
} from "../config/sessions/session-entry-projection.js";
import {
  readSessionEntryByIdReadOnlyInWorker,
  readSessionEntryReadOnlyInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions/types.js";

export type SessionStoreReadParams = {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  hydrateSkillPromptRefs?: boolean;
  readConsistency?: "latest";
  sessionKey: string;
  storePath?: string;
};

export type SessionEntryWrite = Omit<SessionEntry, "$creatorSession">;

export type SessionStoreEntrySummary = {
  sessionKey: string;
  entry: SessionEntry;
};

export async function getSessionEntryAsync(
  params: SessionStoreReadParams & {
    expectedOccurrence?: RecordInboundSessionMetaParams["expectedOccurrence"];
  },
): Promise<SessionEntry | undefined> {
  const entry = await readSessionEntryReadOnlyInWorker(toSessionAccessScope(params));
  if (
    entry &&
    params.expectedOccurrence &&
    !isSameSessionOccurrence(entry, params.expectedOccurrence)
  ) {
    return undefined;
  }
  return entry ? structuredClone(projectPluginSessionEntry(entry)) : undefined;
}

export async function getSessionEntryByIdAsync(
  params: Omit<SessionStoreReadParams, "sessionKey"> & {
    sessionId: string;
    orderBy?: "updatedAt";
  },
): Promise<SessionStoreEntrySummary | undefined> {
  const selected = await readSessionEntryByIdReadOnlyInWorker({
    ...toSessionAccessScope({ ...params, sessionKey: "" }),
    sessionId: params.sessionId,
    orderBy: params.orderBy,
  });
  return selected
    ? { sessionKey: selected.sessionKey, entry: projectPluginSessionEntry(selected.entry) }
    : undefined;
}

export function toSessionAccessScope(params: SessionStoreReadParams): SessionAccessScope {
  return {
    sessionKey: params.sessionKey,
    ...(params.agentId !== undefined ? { agentId: params.agentId } : {}),
    ...(params.env !== undefined ? { env: params.env } : {}),
    ...(params.hydrateSkillPromptRefs !== undefined
      ? { hydrateSkillPromptRefs: params.hydrateSkillPromptRefs }
      : {}),
    ...(params.readConsistency !== undefined ? { readConsistency: params.readConsistency } : {}),
    ...(params.storePath !== undefined ? { storePath: params.storePath } : {}),
  };
}

export function projectPluginSessionEntry(entry: InternalSessionEntry): SessionEntry {
  return projectPublicSessionEntry(entry);
}

/** A plugin-owned copy of an entry. The fork's recorded room stays internal, as on reads. */
export function copyMutableSessionEntry<T extends InternalSessionEntry | null>(entry: T): T {
  if (!entry) {
    return entry;
  }
  const copied = { ...entry };
  const pending: object[] = [copied];
  while (pending.length) {
    const parent = pending.pop()!;
    for (const key of Object.keys(parent)) {
      const value: unknown = Reflect.get(parent, key);
      if (value === null || typeof value !== "object") {
        continue;
      }
      const child = Array.isArray(value) ? [...value] : { ...value };
      Reflect.set(parent, key, child);
      pending.push(child);
    }
  }
  if (copied.forkSource) {
    copied.forkSource = projectPublicForkSource(copied.forkSource);
  }
  return copied;
}

export function projectPluginSessionEntryPatch(
  patch: Partial<InternalSessionEntry>,
): Partial<SessionEntryWrite> {
  const { $creatorSession: _hostRecord, ...writable } = projectPublicSessionEntryPatch(patch);
  return writable;
}

export function projectPluginSessionEntryInsert(entry: InternalSessionEntry): SessionEntryWrite {
  const { $creatorSession: _hostRecord, ...writable } = projectPublicSessionEntry(entry);
  return writable;
}
