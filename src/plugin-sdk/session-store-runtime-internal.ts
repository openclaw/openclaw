import type { SessionAccessScope } from "../config/sessions/session-accessor.js";
import {
  projectPublicSessionEntry,
  projectPublicSessionEntryPatch,
} from "../config/sessions/session-entry-projection.js";
import {
  readSessionEntryByIdReadOnlyInWorker,
  readSessionEntryReadOnlyInWorker,
} from "../config/sessions/session-entry-read-runtime.js";
import {
  deliveryWithoutMirroredTitle,
  directThreadTitleRef,
  mayHavePrivateThreadTitle,
  sessionThreadTitleRoute,
  type DirectThreadTitleOwner,
} from "../config/sessions/thread-title.js";
import type {
  InternalSessionEntry,
  SessionEntry as PublicSessionEntry,
} from "../config/sessions/types.js";

export interface SessionEntry extends PublicSessionEntry {
  /** SDK read metadata. A spread edit can be distinguished from an unchanged title replay. */
  readonly topicNameSnapshot?: Readonly<{
    name?: string;
    source?: PublicSessionEntry["topicNameSource"];
    requestedRoute?: string | null;
  }>;
}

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
  return structuredClone(projectPluginSessionEntry(entry, params.threadTitleFor));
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

export function projectPluginSessionEntry(
  entry: InternalSessionEntry,
  threadTitleFor?: DirectThreadTitleOwner,
): SessionEntry {
  const result = projectPublicSessionEntry(entry);
  const privateTitle = mayHavePrivateThreadTitle(entry);
  if (!result.topicName) {
    // An omitted title is a read result. An own undefined on a patch requests a clear.
    delete result.topicName;
  } else if (result.topicNameRoute === undefined && privateTitle) {
    // Match projectSessionDeliveryChange. A legacy title without delivery
    // has an unknown owner, even when a copy supplies its first route.
    const delivery = deliveryWithoutMirroredTitle(entry);
    if (delivery !== entry.delivery) {
      result.delivery = delivery;
    }
    result.topicNameRoute = sessionThreadTitleRoute(entry) ?? null;
  }
  const route = threadTitleFor ? directThreadTitleRef(threadTitleFor) : undefined;
  if (threadTitleFor) {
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
  const blankDirectTopic = !result.topicName && privateTitle && sessionThreadTitleRoute(result);
  if (threadTitleFor || blankDirectTopic || result.topicNameRoute !== undefined) {
    // Even a blank view belongs to the requested route. A subsequent spread
    // must not edit the active bot's title just because this bot has none.
    return {
      ...result,
      topicNameSnapshot: {
        name: result.topicName,
        source: result.topicNameSource,
        ...(threadTitleFor ? { requestedRoute: route ?? null } : {}),
      },
    };
  }
  return result;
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

type PluginSessionPatch<T> = { patch: T; editCopiedTitleSource?: boolean };

export function projectPluginSessionEntryPatch(
  input: SessionEntry,
  replaceEntry?: boolean,
): PluginSessionPatch<PublicSessionEntry>;
export function projectPluginSessionEntryPatch(
  input: Partial<SessionEntry>,
  replaceEntry?: boolean,
): PluginSessionPatch<Partial<PublicSessionEntry>>;
export function projectPluginSessionEntryPatch(
  input: Partial<SessionEntry>,
  replaceEntry?: boolean,
): PluginSessionPatch<Partial<PublicSessionEntry>> {
  const { topicNameSnapshot: snapshot, ...fields } = input;
  const patch = projectPublicSessionEntryPatch(fields);
  // Unlike a partial patch, a replacement drops an omitted destination. A new
  // title must not inherit the outgoing account when there is no delivery.
  if (replaceEntry && !Object.hasOwn(patch, "delivery")) {
    patch.delivery = undefined;
  }
  if (!snapshot) {
    return { patch };
  }
  const editName =
    Object.hasOwn(patch, "topicName") &&
    (snapshot.name === undefined || patch.topicName !== snapshot.name);
  const editSource =
    Object.hasOwn(patch, "topicNameSource") && patch.topicNameSource !== snapshot.source;
  if (!editName && !editSource) {
    return { patch };
  }
  if (
    snapshot.requestedRoute !== undefined &&
    snapshot.requestedRoute !== sessionThreadTitleRoute({ delivery: patch.delivery })
  ) {
    throw new Error("Select the requested topic in delivery before editing its saved title.");
  }
  if (!editName) {
    if (snapshot.name === undefined) {
      // A blank view cannot change the attribution of a title created since the read.
      delete patch.topicNameSource;
      return { patch };
    }
    // Keep the read identity for comparison with the row at commit time.
    return { patch, editCopiedTitleSource: true };
  }
  // A changed value (including an explicit clear) is a write. Drop copied
  // attribution and presentation so the destination owns the new title.
  delete patch.topicNameRoute;
  if (patch.topicNameSource === snapshot.source) {
    delete patch.topicNameSource;
  }
  if (snapshot.name !== undefined && patch.displayName === snapshot.name) {
    delete patch.displayName;
  }
  return { patch };
}
