import type {
  ModelCatalogTarget,
  ModelsSnapshotEvent,
} from "../../../packages/gateway-protocol/src/index.js";
import type { EventLogEntry } from "../api/event-log.ts";
import { loadGatewayHelloStorage } from "../api/gateway-hello-feature-catalog.ts";
import type { GatewayEventFrame } from "../api/gateway.ts";
import { invalidateChatMetadataStore } from "../lib/chat/chat-metadata-cache.ts";
import {
  bindCronInventory,
  clearCronInventory,
  receiveCronInventoryEvent,
} from "../lib/cron/inventory-connection.ts";
import {
  dropReadyVoice,
  invalidateModelAuthStatusRequests,
} from "../lib/model-auth-request-state.ts";
import {
  clearModelCatalogCache,
  beginModelCatalogSnapshot,
  modelCatalogKey,
  modelCatalogParams,
  publishModelCatalogResult,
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

export function createGatewayMetadataObserver(
  isCurrent: (snapshot: ApplicationGatewaySnapshot) => boolean,
) {
  let target: ModelCatalogTarget | undefined;
  let read: ReturnType<typeof beginModelCatalogSnapshot> | undefined;
  let held:
    | {
        client: ReturnType<typeof beginModelCatalogSnapshot>["client"];
        target: string;
        scope: string;
        revision: string;
        catalog: ModelsSnapshotEvent["catalog"];
      }
    | undefined;
  let offered: typeof held;
  const catalogFields = (value: object | undefined) =>
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((field) => field === undefined || typeof field === "string");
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
      offered =
        held?.client === client && held.target === modelCatalogKey(target) ? held : undefined;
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
        dropReadyVoice(previous.client);
        invalidateModelAuthStatusRequests(previous.client);
        clearModelCatalogCache(previous.client);
        invalidateChatMetadataStore(previous.client);
        if (!isCurrent(next)) {
          return false;
        }
      }
      const { client, hello } = next;
      if (client && hello && next.phase === "connected") {
        bindCronInventory(client, hello);
        if (connectionChanged || previous.phase !== "connected") {
          const scope: ModelCatalogReadScope | undefined =
            target && !("shortId" in target)
              ? target.sessionKey
                ? resolveUiConversationIdentity({ hello }, target.sessionKey, target.agentId)
                : {}
              : undefined;
          read = target ? beginModelCatalogSnapshot(client, scope) : undefined;
        }
      }
      return true;
    },
    receive(
      event: GatewayEventFrame,
      host: UiSessionDefaultsHost & Pick<ApplicationGatewaySnapshot, "client">,
    ): GatewayEventFrame | undefined {
      if (host.client) {
        receiveCronInventoryEvent(host.client, event);
        dropReadyVoice(host.client, event);
      }
      if (event.event !== "models.snapshot") {
        return event;
      }
      // SAFETY: publishConnectModelCatalog supplies models.list rows; below we check target/scope fields, the models array, and the offered receipt without revalidating each row.
      const publication = event.payload as Pick<ModelsSnapshotEvent, "target" | "scope"> & {
        catalog?: ModelsSnapshotEvent["catalog"];
        revision?: unknown;
        unchanged?: unknown;
      };
      const targetKey = target && modelCatalogKey(target);
      if (
        !read ||
        !targetKey ||
        !catalogFields(publication?.target) ||
        targetKey !== modelCatalogKey(publication.target)
      ) {
        return undefined;
      }
      const currentRead = read;
      const receipt = offered;
      read = offered = held = undefined;
      const { scope: incoming, revision } = publication;
      if (catalogFields(incoming)) {
        const scope = incoming.sessionKey
          ? resolveUiConversationIdentity(host, incoming.sessionKey, incoming.agentId)
          : incoming;
        const scopeKey = modelCatalogKey(modelCatalogParams(scope));
        const catalog =
          "unchanged" in publication
            ? publication.unchanged === true &&
              !("catalog" in publication) &&
              receipt &&
              receipt.revision === revision &&
              receipt.scope === scopeKey &&
              structuredClone(receipt.catalog)
            : publication.catalog;
        if (catalog && Array.isArray(catalog.models)) {
          const nextReceipt =
            "unchanged" in publication
              ? receipt
              : typeof revision === "string" && /^[A-Za-z0-9_-]{43}$/.test(revision)
                ? {
                    client: currentRead.client,
                    target: targetKey,
                    scope: scopeKey,
                    revision,
                    catalog: structuredClone(catalog),
                  }
                : undefined;
          const requested = target;
          if (publishModelCatalogResult(currentRead, scope, catalog)) {
            held = nextReceipt;
            if (
              requested &&
              nextReceipt &&
              !("unchanged" in publication) &&
              host.client &&
              host.client === currentRead.client &&
              !catalog.modelSelectionPolicy?.restricted &&
              !catalog.refreshFailed &&
              !catalog.pendingProviders?.length
            ) {
              const client = host.client;
              const auth = client.auth;
              void loadGatewayHelloStorage().then(
                ({ saveModelRevision }) => {
                  if (held === nextReceipt && client.auth === auth) {
                    saveModelRevision(client, requested, nextReceipt.revision);
                  }
                },
                () => undefined,
              );
            }
            return { ...event, payload: { target: publication.target, scope, catalog } };
          }
        }
      }
      currentRead.release();
      return undefined;
    },
  };
}
