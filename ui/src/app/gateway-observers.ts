import type {
  ModelCatalogTarget,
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
import { invalidateModelAuthStatusRequests } from "../lib/model-auth-request-state.ts";
import {
  clearModelCatalogCache,
  beginModelCatalogSnapshot,
  modelCatalogKey,
  modelCatalogParams,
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
  let held:
    | {
        client: NonNullable<ApplicationGatewaySnapshot["client"]>;
        target: string;
        scope: string;
        revision: string;
        catalog: Extract<ModelsSnapshotEvent, { catalog: unknown }>["catalog"];
      }
    | undefined;
  let offered: typeof held;
  const targetKey = (value: ModelCatalogTarget) =>
    JSON.stringify(
      "shortId" in value
        ? ["short", value.agentId, value.shortId, value.slugHint]
        : ["scope", value.agentId, value.sessionKey],
    );
  return {
    captureTarget(value: ModelCatalogTarget | undefined) {
      target = value;
      offered = undefined;
      return value;
    },
    knownRevision(client: NonNullable<ApplicationGatewaySnapshot["client"]>): string | undefined {
      if (!target) {
        return undefined;
      }
      offered = held?.client === client && held.target === targetKey(target) ? held : undefined;
      return offered?.revision ?? "";
    },
    close(retain: boolean) {
      if (!retain || offered) {
        held = undefined;
      }
      offered = target = read = undefined;
    },
    synchronize(previous: ApplicationGatewaySnapshot, next: ApplicationGatewaySnapshot): boolean {
      if (previous.client !== next.client) {
        held = offered = target = read = undefined;
      }
      const connectionChanged = previous.client !== next.client || previous.hello !== next.hello;
      if (
        previous.client &&
        (connectionChanged ||
          previous.selfUser?.id !== next.selfUser?.id ||
          (previous.phase === "connected" && next.phase !== "connected"))
      ) {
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
      read = target ? beginModelCatalogSnapshot(client, scope) : undefined;
      return true;
    },
    receive(
      event: GatewayEventFrame,
      host: UiSessionDefaultsHost & Pick<ApplicationGatewaySnapshot, "client">,
    ): GatewayEventFrame | undefined {
      if (host.client) {
        receiveCronInventoryEvent(host.client, event);
      }
      if (event.event !== "models.snapshot") {
        return event;
      }
      const currentRead = read;
      if (!currentRead) {
        return undefined;
      }
      const reject = () => {
        held = offered = undefined;
        const snapshot = currentRead.cache.snapshot;
        if (snapshot && snapshot.signal === currentRead.signal) {
          snapshot.release();
        }
        return undefined;
      };
      // SAFETY: The negotiated authenticated snapshot carries ModelsSnapshotEvent.
      const publication = event.payload as ModelsSnapshotEvent;
      if (!target || !publication?.target || targetKey(target) !== targetKey(publication.target)) {
        return undefined;
      }
      read = undefined;
      if (
        !publication.scope ||
        typeof publication.scope !== "object" ||
        (publication.scope.sessionKey !== undefined &&
          typeof publication.scope.sessionKey !== "string") ||
        (publication.scope.agentId !== undefined && typeof publication.scope.agentId !== "string")
      ) {
        return reject();
      }
      const scope = publication.scope.sessionKey
        ? resolveUiConversationIdentity(
            host,
            publication.scope.sessionKey,
            publication.scope.agentId,
          )
        : publication.scope;
      const scopeKey = modelCatalogKey(modelCatalogParams(scope));
      const receipt = offered;
      offered = undefined;
      const catalog =
        "unchanged" in publication
          ? publication.unchanged === true &&
            !("catalog" in publication) &&
            receipt &&
            receipt.client === host.client &&
            receipt.revision === publication.revision &&
            receipt.scope === scopeKey
            ? structuredClone(receipt.catalog)
            : undefined
          : publication.catalog;
      held = undefined;
      if (!catalog || !Array.isArray(catalog.models)) {
        return reject();
      }
      const accepted = publishModelCatalogResult(currentRead, scope, catalog);
      if (!accepted) {
        return reject();
      }
      if (host.client && publication.revision && /^[A-Za-z0-9_-]{43}$/.test(publication.revision)) {
        held = {
          client: host.client,
          target: targetKey(target),
          scope: scopeKey,
          revision: publication.revision,
          catalog:
            "unchanged" in publication && receipt ? receipt.catalog : structuredClone(catalog),
        };
      }
      return { ...event, payload: { target: publication.target, scope, catalog } };
    },
  };
}
