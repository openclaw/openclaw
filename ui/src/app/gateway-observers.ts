import { parseAgentSessionKeyParts } from "@openclaw/session-url-contract";
import type {
  ModelCatalogTarget,
  ModelsListResult,
  ModelsSnapshotEvent,
} from "../../../packages/gateway-protocol/src/index.js";
import type { EventLogEntry } from "../api/event-log.ts";
import type { GatewayEventFrame } from "../api/gateway.ts";
import { invalidateChatMetadataStore } from "../lib/chat/chat-metadata-cache.ts";
import {
  bindCronInventory,
  clearCronInventory,
  receiveCronInventoryEvent,
} from "../lib/cron/inventory-connection.ts";
import {
  invalidateModelAuthStatusRequests,
  modelAuthEventInvalidates,
} from "../lib/model-auth-request-state.ts";
import {
  clearModelCatalogCache,
  modelCatalogEventInvalidation,
  modelCatalogKey,
  modelCatalogParams,
  releaseModelCatalogSnapshot,
  subscribeModelCatalogCache,
  beginModelCatalogSnapshot,
  publishModelCatalogResult,
  type ModelCatalogRead,
  type ModelCatalogReadScope,
} from "../lib/model-catalog-cache.ts";
import {
  resolveUiConversationIdentity,
  type UiSessionDefaultsHost,
} from "../lib/sessions/session-key.ts";
import type { ApplicationGatewaySnapshot } from "./gateway.ts";
import { invalidateUserPreferences } from "./user-prefs-cache.ts";

export function createGatewayEventObserver(options: {
  isAttached: () => boolean;
  isCurrent: () => boolean;
  project: (event: GatewayEventFrame) => GatewayEventFrame | undefined;
  record: (event: GatewayEventFrame) => void;
  listeners: ReadonlySet<(event: GatewayEventFrame) => void>;
}): (event: GatewayEventFrame) => void {
  return (incomingEvent) => {
    if (!options.isAttached()) {
      return;
    }
    const event = options.project(incomingEvent);
    if (!event) {
      return;
    }
    try {
      options.record(event);
    } catch (error) {
      // A broken log observer must not prevent application observers from updating.
      console.error("[gateway] event handler error:", error);
    }
    notifyGatewayObservers(options.listeners, event, "event listener", options.isCurrent);
  };
}

export function notifyGatewayObservers<T>(
  listeners: ReadonlySet<(value: T) => void>,
  value: T,
  errorLabel: string,
  isCurrent?: (value: T) => boolean,
): void {
  // Snapshot membership because callbacks may mutate subscriptions or replace their owner.
  for (const listener of Array.from(listeners)) {
    if (isCurrent && !isCurrent(value)) {
      return;
    }
    try {
      listener(value);
    } catch (error) {
      console.error(`[gateway] ${errorLabel} handler error:`, error);
    }
  }
}

export function createGatewayEventLog() {
  let entries: EventLogEntry[] = [];
  let revision = 0;
  let recoveryScope: string | null = null;
  const retire = () => {
    revision += 1;
    entries = [];
    return entries;
  };
  return {
    get entries(): readonly EventLogEntry[] {
      return entries;
    },
    get revision() {
      return revision;
    },
    clear() {
      entries = [];
    },
    resetConnection() {
      recoveryScope = null;
      return retire();
    },
    bindRecoveryScope(value: string | undefined) {
      const nextScope = value ?? "";
      const changed = recoveryScope !== null && recoveryScope !== nextScope;
      recoveryScope = nextScope;
      return changed ? retire() : null;
    },
    record(event: GatewayEventFrame) {
      entries = [{ ts: Date.now(), event: event.event, payload: event.payload }, ...entries].slice(
        0,
        250,
      );
      return entries;
    },
  };
}

/** Reserve within the connected publication before subscribers can supersede the read. */
export function createGatewayMetadataObserver(
  isCurrent: (snapshot: ApplicationGatewaySnapshot) => boolean,
) {
  let target: ModelCatalogTarget | undefined;
  let read: ModelCatalogRead | undefined;
  let retained:
    | {
        targetKey: string;
        identity: string;
        scope: ModelCatalogReadScope;
        revision: string;
        catalog: ModelsListResult;
      }
    | undefined;
  let offeredRevision: string | undefined;
  let stopObserving: (() => void) | undefined;
  const identityKey = ({ client, hello }: ApplicationGatewaySnapshot) => {
    const auth = hello?.auth;
    return client && auth?.recoveryScope
      ? JSON.stringify([
          client.gatewayUrl,
          auth.recoveryScope,
          auth.role,
          auth.scopes,
          auth.profileActivityViewerId,
          auth.sessionCap,
        ])
      : undefined;
  };
  const targetKey = (value: ModelCatalogTarget) =>
    JSON.stringify(
      "shortId" in value
        ? ["short", value.agentId, value.shortId, value.slugHint]
        : ["scope", value.agentId, value.sessionKey],
    );
  return {
    captureTarget(value: ModelCatalogTarget | undefined) {
      const key = value && targetKey(value);
      // Early transport adoption may recapture the same target immediately
      // before hello. Do not forget the token already put on that socket.
      if (!target || targetKey(target) !== key) {
        offeredRevision = undefined;
      }
      if (!key || (retained && retained.targetKey !== key)) {
        retained = undefined;
      }
      target = value;
      return value;
    },
    offerRevision() {
      offeredRevision = retained?.revision;
      return offeredRevision;
    },
    synchronize(previous: ApplicationGatewaySnapshot, next: ApplicationGatewaySnapshot): boolean {
      if (
        previous.client !== next.client ||
        (next.phase !== "connected" && !next.hello) ||
        (next.phase === "connected" &&
          ((retained && retained.identity !== identityKey(next)) ||
            (previous.selfUser?.id !== undefined && previous.selfUser.id !== next.selfUser?.id)))
      ) {
        retained = undefined;
      }
      if (next.phase !== "connected") {
        target = undefined;
        read = undefined;
        offeredRevision = undefined;
      }
      const connectionChanged = previous.client !== next.client || previous.hello !== next.hello;
      if (
        previous.client &&
        (connectionChanged ||
          previous.selfUser?.id !== next.selfUser?.id ||
          (previous.phase === "connected" && next.phase !== "connected"))
      ) {
        // Clearing the active cache at a transport boundary must not evict the
        // conditional basis. It is never visible again without a current receipt.
        stopObserving?.();
        stopObserving = undefined;
        invalidateUserPreferences(previous.client);
        clearCronInventory(previous.client);
        invalidateModelAuthStatusRequests(previous.client);
        clearModelCatalogCache(previous.client);
        invalidateChatMetadataStore(previous.client);
        if (!isCurrent(next)) {
          return false;
        }
      }
      if (next.client && next.hello && next.phase === "connected") {
        bindCronInventory(next.client, next.hello);
        stopObserving ??= subscribeModelCatalogCache(next.client, (update) => {
          if (
            retained &&
            update.type === "invalidated" &&
            update.matches(retained.scope, modelCatalogKey(modelCatalogParams(retained.scope)))
          ) {
            retained = undefined;
          }
        });
      }
      if (
        !next.client ||
        !next.hello ||
        next.phase !== "connected" ||
        (!connectionChanged && previous.phase === "connected")
      ) {
        return true;
      }
      const { client, hello } = next;
      const scope: ModelCatalogReadScope | undefined =
        target && !("shortId" in target)
          ? target.sessionKey
            ? resolveUiConversationIdentity({ hello }, target.sessionKey, target.agentId)
            : {}
          : undefined;
      read = target
        ? beginModelCatalogSnapshot(
            client,
            scope,
            offeredRevision !== undefined,
            client.defersModelCatalog && scope?.sessionKey
              ? (releasingRead) => {
                  if (client.hello !== hello) {
                    releaseModelCatalogSnapshot(releasingRead);
                    return;
                  }
                  void client.request<{ released: boolean }>("models.snapshot.release").then(
                    ({ released }) => {
                      if (!released) {
                        releaseModelCatalogSnapshot(releasingRead);
                      }
                    },
                    () => releaseModelCatalogSnapshot(releasingRead),
                  );
                }
              : undefined,
          )
        : undefined;
      return true;
    },
    receive(
      event: GatewayEventFrame,
      host: ApplicationGatewaySnapshot & UiSessionDefaultsHost,
    ): GatewayEventFrame | undefined {
      if (host.client) {
        receiveCronInventoryEvent(host.client, event);
      }
      if (event.event !== "models.snapshot") {
        const affectedScope = retained?.scope ?? read?.scope;
        if (
          event.event === "config.changed" ||
          modelAuthEventInvalidates(event, affectedScope?.agentId) ||
          modelCatalogEventInvalidation(event, affectedScope)
        ) {
          retained = undefined;
          if (read) {
            releaseModelCatalogSnapshot(read);
            read = undefined;
          }
        } else if (event.event === "sessions.changed") {
          retained = undefined;
        }
        return event;
      }
      const currentRead = read;
      if (!currentRead) {
        return undefined;
      }
      // SAFETY: The negotiated authenticated snapshot carries ModelsSnapshotEvent.
      const publication = event.payload as ModelsSnapshotEvent;
      if (!target || targetKey(target) !== targetKey(publication.target)) {
        return undefined;
      }
      read = undefined;
      const scope = publication.scope.sessionKey
        ? resolveUiConversationIdentity(
            host,
            publication.scope.sessionKey,
            publication.scope.agentId,
          )
        : publication.scope;
      const identity = identityKey(host);
      if ("unchanged" in publication) {
        if (
          !retained ||
          !identity ||
          retained.identity !== identity ||
          offeredRevision !== publication.revision ||
          retained.revision !== publication.revision ||
          modelCatalogKey(modelCatalogParams(retained.scope)) !==
            modelCatalogKey(modelCatalogParams(scope))
        ) {
          retained = undefined;
          releaseModelCatalogSnapshot(currentRead);
          return undefined;
        }
        const accepted = publishModelCatalogResult(currentRead, scope, retained.catalog);
        if (!accepted) {
          retained = undefined;
          releaseModelCatalogSnapshot(currentRead);
        }
        return accepted ? { ...event, payload: { ...publication, scope } } : undefined;
      }
      const canonical =
        !("shortId" in target) &&
        (target.sessionKey
          ? Boolean(parseAgentSessionKeyParts(target.sessionKey)) &&
            scope.sessionKey === target.sessionKey
          : Boolean(target.agentId) && scope.agentId === target.agentId);
      retained =
        identity && canonical && publication.revision && !publication.catalog.refreshFailed
          ? {
              targetKey: targetKey(target),
              identity,
              scope,
              revision: publication.revision,
              catalog: publication.catalog,
            }
          : undefined;
      const accepted = publishModelCatalogResult(currentRead, scope, publication.catalog);
      if (!accepted) {
        retained = undefined;
        releaseModelCatalogSnapshot(currentRead);
      }
      return accepted ? { ...event, payload: { ...publication, scope } } : undefined;
    },
  };
}
