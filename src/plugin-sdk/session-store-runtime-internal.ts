import type { SessionAccessScope } from "../config/sessions/session-accessor.js";
import { projectPublicSessionEntry } from "../config/sessions/session-entry-projection.js";
import {
  readSessionEntryByIdReadOnlyInWorker,
  readSessionEntryReadOnlyInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import {
  deliveryWithoutMirroredTitle,
  directThreadTitleRef,
  sessionThreadTitleRoute,
  type DirectThreadTitleOwner,
} from "../config/sessions/thread-title.js";
import type { InternalSessionEntry, SessionEntry } from "../config/sessions/types.js";

export type SessionStoreReadParams = {
  agentId?: string;
  env?: NodeJS.ProcessEnv;
  hydrateSkillPromptRefs?: boolean;
  readConsistency?: "latest";
  sessionKey: string;
  storePath?: string;
};

export type SessionStoreEntrySummary = {
  sessionKey: string;
  entry: SessionEntry;
};

export async function getSessionEntryAsync(
  params: SessionStoreReadParams & {
    threadTitleFor?: DirectThreadTitleOwner;
  },
): Promise<SessionEntry | undefined> {
  const entry = await readSessionEntryReadOnlyInWorker(toSessionAccessScope(params));
  if (!entry) {
    return undefined;
  }
  const result = structuredClone(projectPluginSessionEntry(entry));
  if (params.threadTitleFor) {
    const route = directThreadTitleRef(params.threadTitleFor);
    if (result.topicName && (!route || route !== sessionThreadTitleRoute(result))) {
      if (result.displayName === result.topicName) {
        delete result.displayName;
      }
      if (result.delivery) {
        result.delivery = deliveryWithoutMirroredTitle(result);
      }
      delete result.topicName;
      delete result.topicNameSource;
      delete result.topicNameRoute;
    }
    const saved = route ? entry.otherThreadTitles?.[route] : undefined;
    if (saved && !result.topicName) {
      result.topicName = saved.topicName;
      result.topicNameSource = saved.topicNameSource;
      result.topicNameRoute = route;
    }
  }
  return result;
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
  const projected = projectPublicSessionEntry(entry);
  if (!projected.topicName) {
    // An omitted title is a read result. An own undefined on a patch requests a clear.
    delete projected.topicName;
    return projected;
  }
  const kind =
    entry.chatType ??
    (entry.delivery?.kind === "external" ? entry.delivery.origin.chatType : undefined);
  if (
    projected.topicNameRoute === undefined &&
    (kind === "direct" || (!kind && sessionThreadTitleRoute({ delivery: entry.delivery })))
  ) {
    // Older topic rows mirrored their name into the origin label. Resolve ownership
    // before exposing a copy so a later echo can never assign it to the current bot.
    const owner = sessionThreadTitleRoute(entry);
    const delivery = deliveryWithoutMirroredTitle(entry);
    if (delivery !== entry.delivery) {
      projected.delivery = delivery;
    }
    projected.topicNameRoute = owner ?? null;
  }
  return projected;
}

export function copyMutableSessionEntry(entry: InternalSessionEntry): SessionEntry;
export function copyMutableSessionEntry(entry: InternalSessionEntry | null): SessionEntry | null;
export function copyMutableSessionEntry(entry: InternalSessionEntry | null): SessionEntry | null {
  if (!entry) {
    return entry;
  }
  const copied = projectPluginSessionEntry(entry);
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
  return copied;
}

export { projectPublicSessionEntryPatch as projectPluginSessionEntryPatch } from "../config/sessions/session-entry-projection.js";
