import { sleepWithAbort } from "@openclaw/retry";
import type { ChatMetadataParams } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferredCore } from "../../../../src/shared/deferred.js";
import { notifyListeners } from "../../../../src/shared/listeners.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelCatalogResult } from "../../api/types.ts";
import {
  isAgentDatabaseInspectionPendingError,
  resolveGatewayReadRetryDelayMs,
} from "../gateway-availability.ts";
import { modelCatalogParams } from "../model-catalog-cache.ts";
import {
  loadModelCatalog,
  peekModelCatalog,
  subscribeModelCatalogCache,
} from "../model-catalog-store.ts";
import { uiConversationMatches, type UiSessionDefaultsHost } from "../sessions/session-key.ts";
import {
  chatMetadataCache,
  type ChatMetadataEntry,
  type ChatMetadataInvalidation,
  type ChatMetadataPublication,
  type ChatMetadataRequest,
  type ChatMetadataRefresh,
  type ChatMetadataRefreshRecord,
  type ChatMetadataResult,
  type ChatMetadataResponse,
  type ChatMetadataUpdate,
} from "./chat-metadata-cache.ts";

function notifyChatMetadataListeners(entry: ChatMetadataEntry, update: ChatMetadataUpdate): void {
  notifyListeners(Array.from(entry.listeners.keys()), update, (error) =>
    console.error("[chat-metadata] listener error:", error),
  );
}

function metadataScopeKey({ agentId, sessionKey, authProfileId }: ChatMetadataParams): string {
  return JSON.stringify([agentId?.trim() ?? "", sessionKey ?? null, authProfileId ?? null]);
}

const MAX_CACHED_CHAT_METADATA = 64;

function metadataEntryFor(
  client: GatewayBrowserClient,
  params: ChatMetadataParams,
): ChatMetadataEntry {
  const key = metadataScopeKey(params);
  let cache = chatMetadataCache.get(client);
  if (!cache) {
    const entries = new Map<string, ChatMetadataEntry>();
    const invalidate = (
      scope?: ChatMetadataParams,
      sessionDefaults?: UiSessionDefaultsHost,
      {
        sessionOnly = false,
        refreshSessionFacts = sessionOnly || !scope?.sessionKey,
        retireCatalog = false,
        matchesCatalog,
        commandsChanged = true,
        delayMs = 0,
      }: ChatMetadataInvalidation = {},
    ) => {
      const invalidated = Array.from(entries.values()).filter(
        (entry) =>
          (!matchesCatalog || matchesCatalog(entry.scope)) &&
          (!sessionOnly || scope !== undefined || entry.scope.sessionKey !== undefined) &&
          (sessionDefaults && scope?.sessionKey
            ? uiConversationMatches(
                sessionDefaults,
                entry.scope.sessionKey,
                scope.sessionKey,
                scope.agentId,
                entry.scope.agentId,
              )
            : (!scope?.agentId || entry.scope.agentId === scope.agentId) &&
              (!scope?.sessionKey || entry.scope.sessionKey === scope.sessionKey)) &&
          (!scope?.authProfileId || entry.scope.authProfileId === scope.authProfileId),
      );
      for (const entry of invalidated) {
        entry.refreshRevision += 1;
        entry.refreshAfter = delayMs ? Date.now() + delayMs : undefined;
        if (!sessionOnly && commandsChanged) {
          entry.invalidated = true;
          entry.writer = undefined;
          entry.activeRequest?.controller.abort();
        }
      }
      for (const entry of invalidated) {
        notifyChatMetadataListeners(entry, {
          type: "invalidated",
          scope: sessionOnly ? "session" : "full",
          refreshSessionFacts,
          ...(retireCatalog ? { retireCatalog: true } : {}),
        });
        entry.release();
      }
    };
    cache = { entries, invalidate };
    chatMetadataCache.set(client, cache);
  }
  const entries = cache.entries;
  let entry = entries.get(key);
  if (!entry) {
    const catalogScope = modelCatalogParams(params);
    const created: ChatMetadataEntry = {
      scope: params,
      catalogController: new AbortController(),
      listeners: new Map(),
      refreshRevision: 0,
      catalogRevision: 0,
      release: () => {
        if (
          created.listeners.size === 0 &&
          !created.activeRequest &&
          !created.queuedRequest &&
          (!created.result || entries.size > MAX_CACHED_CHAT_METADATA)
        ) {
          created.writer = undefined;
          if (entries.get(key) === created) {
            entries.delete(key);
            stopCatalog();
          }
        }
      },
    };
    const stopCatalog = subscribeModelCatalogCache(
      client,
      (update) => {
        if (update.type === "invalidated") {
          created.catalogRevision += 1;
        }
      },
      () => catalogScope,
    );
    entry = created;
    entries.set(key, entry);
    for (const candidate of entries.values()) {
      if (entries.size <= MAX_CACHED_CHAT_METADATA) {
        break;
      }
      if (candidate !== entry) {
        candidate.release();
      }
    }
  } else {
    entries.delete(key);
    entries.set(key, entry);
  }
  return entry;
}

function preparePublication(entry: ChatMetadataEntry): ChatMetadataPublication {
  const writer = {};
  entry.writer = writer;
  const isCurrent = () => entry.writer === writer;
  return {
    isCurrent,
    publish: (result) => {
      const metadata =
        "unchanged" in result
          ? entry.result
          : result.commands === undefined
            ? undefined
            : {
                commands: result.commands,
                ...(result.revision ? { revision: result.revision } : {}),
                ...(result.requiredWorkerInferenceProfileId !== undefined
                  ? { requiredWorkerInferenceProfileId: result.requiredWorkerInferenceProfileId }
                  : {}),
              };
      if (!metadata) {
        if (isCurrent()) {
          entry.invalidated = true;
        }
        throw new Error("Couldn’t load session commands. Request the session metadata again.");
      }
      if ("unchanged" in result && metadata.revision !== result.revision) {
        throw new Error("Chat metadata was unchanged without a retained revision.");
      }
      if (isCurrent()) {
        entry.result = metadata;
        entry.invalidated = false;
        notifyChatMetadataListeners(entry, {
          type: "result",
          result: metadata,
        });
      }
      entry.release();
      return metadata;
    },
    fail: (error: unknown) => {
      if (isCurrent()) {
        notifyChatMetadataListeners(entry, { type: "error", error });
      }
      entry.release();
    },
  };
}

function beginChatMetadataRequest(
  client: GatewayBrowserClient,
  entry: ChatMetadataEntry,
  revalidation: boolean,
): Promise<ChatMetadataResult> {
  const current = entry.queuedRequest ?? entry.activeRequest;
  if (
    current?.publication.isCurrent() &&
    !current.controller.signal.aborted &&
    (!revalidation || current.revalidation || current === entry.queuedRequest)
  ) {
    if (revalidation) {
      current.revalidation = true;
    }
    return current.promise;
  }
  const publication = preparePublication(entry);
  const queued = entry.queuedRequest;
  if (queued) {
    if (queued.controller.signal.aborted) {
      queued.controller = new AbortController();
    }
    queued.publication = publication;
    queued.revalidation ||= revalidation;
    notifyChatMetadataListeners(entry, { type: "loading" });
    return queued.promise;
  }
  const { promise, resolve, reject } = createDeferredCore<ChatMetadataResult>();
  const waitsForActiveRequest = entry.activeRequest !== undefined;
  const request: ChatMetadataRequest = {
    controller: new AbortController(),
    promise,
    publication,
    revalidation,
    start: () => {
      const activePublication = request.publication;
      void (async () => {
        try {
          let result: ChatMetadataResponse;
          try {
            if (waitsForActiveRequest) {
              request.controller.signal.throwIfAborted();
            }
            let startupAttempt = 0;
            while (true) {
              if (startupAttempt > 0) {
                request.controller.signal.throwIfAborted();
              }
              try {
                result = await client.request<ChatMetadataResponse>("chat.metadata", {
                  agentId: entry.scope.agentId,
                  includeModels: false,
                  ...(entry.result?.revision ? { ifRevision: entry.result.revision } : {}),
                });
                break;
              } catch (error) {
                if (!isAgentDatabaseInspectionPendingError(error)) {
                  throw error;
                }
                await sleepWithAbort(
                  resolveGatewayReadRetryDelayMs(error, startupAttempt++),
                  request.controller.signal,
                );
              }
            }
          } finally {
            entry.activeRequest = undefined;
            const next = entry.queuedRequest;
            entry.queuedRequest = undefined;
            if (next) {
              entry.activeRequest = next;
              next.start();
            }
          }
          resolve(activePublication.publish(result));
        } catch (error) {
          activePublication.fail(error);
          reject(error);
        } finally {
          entry.release();
        }
      })();
    },
  };
  if (entry.activeRequest) {
    entry.queuedRequest = request;
  } else {
    entry.activeRequest = request;
  }
  notifyChatMetadataListeners(entry, { type: "loading" });
  if (entry.activeRequest === request) {
    request.start();
  }
  return promise;
}

export function peekChatMetadata(
  client: GatewayBrowserClient,
  scope: ChatMetadataParams,
): ChatMetadataResult | undefined {
  const entry = chatMetadataCache.get(client)?.entries.get(metadataScopeKey(scope));
  return entry?.invalidated ? undefined : entry?.result;
}

export function subscribeChatMetadata(
  client: GatewayBrowserClient,
  scope: ChatMetadataParams,
  listener: (update: ChatMetadataUpdate) => void,
  isActive: () => boolean = () => true,
): () => void {
  const entry = metadataEntryFor(client, scope);
  entry.listeners.set(listener, isActive);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0) {
      entry.activeRequest?.controller.abort();
      entry.queuedRequest?.controller.abort();
      entry.catalogController.abort();
    }
    if ((scope.sessionKey || scope.authProfileId) && entry.listeners.size === 0) {
      entry.refreshRevision += 1;
      entry.writer = undefined;
    }
    entry.refresh?.start();
    entry.release();
  };
}

function loadChatMetadata(
  client: GatewayBrowserClient,
  scope: ChatMetadataParams,
): Promise<ChatMetadataResult> {
  const entry = metadataEntryFor(client, scope);
  if (entry.result && !entry.invalidated) {
    return Promise.resolve(entry.result);
  }
  return beginChatMetadataRequest(client, entry, false);
}

export function revalidateChatMetadata(
  client: GatewayBrowserClient,
  scope: ChatMetadataParams,
): Promise<ChatMetadataResult> {
  return beginChatMetadataRequest(client, metadataEntryFor(client, scope), true);
}

export function publishChatWorkerProfile(
  client: GatewayBrowserClient,
  scope: ChatMetadataParams,
  profileId: string | undefined,
): void {
  notifyChatMetadataListeners(metadataEntryFor(client, scope), {
    type: "worker-profile",
    profileId,
  });
}

export function beginChatMetadataPublication(
  client: GatewayBrowserClient,
  scope: ChatMetadataParams,
) {
  const entry = metadataEntryFor(client, scope);
  const { isCurrent, publish } = preparePublication(entry);
  const revision = ++entry.refreshRevision;
  let pending = true;
  notifyChatMetadataListeners(entry, { type: "loading", startup: true });
  const finishWorkerProfile = (update: ChatMetadataUpdate) => {
    if (pending && entry.refreshRevision === revision) {
      pending = false;
      notifyChatMetadataListeners(entry, update);
    }
  };
  return {
    isCurrent,
    publish,
    publishWorkerProfile(profileId: string | undefined) {
      finishWorkerProfile({ type: "worker-profile", profileId });
    },
    failWorkerProfile() {
      finishWorkerProfile({ type: "worker-profile-failed" });
    },
  };
}

export function retireChatMetadataRefresh(client: GatewayBrowserClient, scope: ChatMetadataParams) {
  const entry = metadataEntryFor(client, scope);
  entry.catalogRevision += 1;
  entry.refreshAfter = undefined;
  const previous = entry.refresh;
  entry.refresh = undefined;
  previous?.start();
}

export function loadChatMetadataRefresh(
  client: GatewayBrowserClient,
  scope: ChatMetadataParams,
  options?: { kind?: "startup" | "metadata"; revalidateMetadata?: () => boolean },
): ChatMetadataRefresh {
  const entry = metadataEntryFor(client, scope);
  if (entry.catalogController.signal.aborted) {
    entry.catalogController = new AbortController();
  }
  peekModelCatalog(client, scope);
  const previous = entry.refresh;
  const sameRefresh =
    previous?.revision === entry.refreshRevision && !previous.controller.signal.aborted;
  const startupOwnsMetadata =
    options?.kind === undefined && sameRefresh && !previous.metadataRequired;
  const metadataRequired =
    (options?.kind !== "startup" && !startupOwnsMetadata) ||
    (sameRefresh && previous.phase === "inactive" && previous.metadataRequired);
  if (previous?.phase === "waiting" && !previous.controller.signal.aborted) {
    previous.metadataRequired ||= metadataRequired;
    previous.revalidateMetadata = options?.revalidateMetadata ?? previous.revalidateMetadata;
    previous.revision = entry.refreshRevision;
    previous.catalogRevision = entry.catalogRevision;
    previous.start();
    return previous;
  }
  if (
    sameRefresh &&
    previous.phase !== "inactive" &&
    previous.catalogRevision === entry.catalogRevision &&
    !options?.revalidateMetadata &&
    (!metadataRequired || previous.metadataRequired || options?.kind === undefined)
  ) {
    return previous;
  }
  const requestedRevision = entry.refreshRevision;
  const requestedCatalogRevision = entry.catalogRevision;
  const startupCatalog =
    sameRefresh &&
    previous.catalogRevision === requestedCatalogRevision &&
    previous.phase !== "inactive" &&
    options?.kind === "metadata"
      ? previous.catalog
      : undefined;
  const catalog = createDeferredCore<ModelCatalogResult | undefined>();
  const commands = createDeferredCore();
  const settleCommands = () => commands.resolve();
  const completed = createDeferredCore();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  const record: ChatMetadataRefreshRecord = {
    controller: entry.catalogController,
    catalog: catalog.promise,
    commandsSettled: commands.promise,
    get commandsRetired() {
      return !entry.writer;
    },
    completed: completed.promise,
    revision: requestedRevision,
    catalogRevision: requestedCatalogRevision,
    phase: "waiting",
    metadataRequired,
    revalidateMetadata: options?.revalidateMetadata,
    isCurrent: () =>
      chatMetadataCache.get(client)?.entries.get(metadataScopeKey(scope)) === entry &&
      record.revision === entry.refreshRevision &&
      record.catalogRevision === entry.catalogRevision,
    start: () => {
      if (record.phase !== "waiting") {
        return;
      }
      clearTimeout(debounceTimer);
      peekModelCatalog(client, scope);
      const current = entry.refresh === record;
      const active =
        current &&
        !record.controller.signal.aborted &&
        Array.from(entry.listeners.values()).some((isActive) => isActive());
      const delay = (entry.refreshAfter ?? 0) - Date.now();
      if (active && delay > 0) {
        debounceTimer = setTimeout(record.start, delay);
        return;
      }
      if (active && record.metadataRequired && entry.queuedRequest) {
        void loadChatMetadata(client, scope);
      }
      const inheritedCatalog =
        requestedRevision === entry.refreshRevision &&
        requestedCatalogRevision === entry.catalogRevision
          ? startupCatalog
          : undefined;
      if (!active) {
        record.phase = "inactive";
        catalog.resolve(undefined);
        commands.resolve();
        completed.resolve();
        entry.release();
        return;
      }
      record.phase = "admitted";
      record.revision = entry.refreshRevision;
      record.catalogRevision = entry.catalogRevision;
      const catalogRead =
        inheritedCatalog ??
        loadModelCatalog(client, { ...scope, signal: record.controller.signal });
      const metadataRead = record.metadataRequired
        ? record.revalidateMetadata?.()
          ? revalidateChatMetadata(client, scope)
          : loadChatMetadata(client, scope)
        : Promise.resolve();
      void catalogRead.then(catalog.resolve, catalog.reject);
      void metadataRead.then(settleCommands, settleCommands);
      void Promise.allSettled([metadataRead, catalog.promise]).then(() => {
        completed.resolve();
        entry.release();
      });
    },
  };
  entry.refresh = record;
  record.start();
  return record;
}
