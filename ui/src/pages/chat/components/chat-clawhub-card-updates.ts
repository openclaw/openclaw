import { createContext, onSettled } from "solid-js";
import type { ApplicationGateway } from "../../../app/gateway.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type { pluginInstallOperations } from "../../plugins/install-progress.ts";
import type { CardStatus } from "./chat-clawhub-card-status.ts";

const maxPluginCards = 32;

export function createTranscriptPluginCards(gateway: ApplicationGateway) {
  const entries = new Map<string, { status?: CardStatus }>();
  const selections = new Set<string>();
  let stop: (() => void) | undefined;
  onSettled(() => () => stop?.());
  return {
    watch(installations: ReturnType<typeof pluginInstallOperations>) {
      if (!stop) {
        const stopUpdates = subscribeClawHubCardUpdates(gateway, document, () => entries.clear());
        const stopInstallations = installations.subscribe(({ settled }) => {
          if (settled) {
            entries.clear();
          }
        });
        stop = () => {
          stopUpdates();
          stopInstallations();
        };
      }
    },
    select(id: string, sessionKey: string, agentId: string) {
      selections.add(JSON.stringify([sessionKey, agentId, id]));
    },
    isSelected(id: string, sessionKey: string, agentId: string) {
      return selections.has(JSON.stringify([sessionKey, agentId, id]));
    },
    admit(id: string, sessionKey: string, agentId: string, force: boolean) {
      const key = JSON.stringify([sessionKey, agentId, id]);
      const previous = entries.get(key);
      const entry = { status: force ? undefined : previous?.status };
      entries.delete(key);
      entries.set(key, entry);
      if (entries.size > maxPluginCards) {
        entries.delete(entries.keys().next().value!);
      }
      return entry;
    },
  };
}

export const TranscriptPluginCards = createContext<ReturnType<
  typeof createTranscriptPluginCards
> | null>(null);

type CardUpdate = (force: boolean) => void;
type CardUpdates = {
  listeners: Set<CardUpdate>;
  stop: () => void;
};
const owners = new WeakMap<ApplicationGateway, Map<Document, CardUpdates>>();

export function subscribeClawHubCardUpdates(
  gateway: ApplicationGateway,
  document: Document,
  listener: CardUpdate,
): () => void {
  let documents = owners.get(gateway);
  if (!documents) {
    documents = new Map();
    owners.set(gateway, documents);
  }
  let owner = documents.get(document);
  if (!owner) {
    const listeners = new Set<CardUpdate>();
    let client = gateway.snapshot.client;
    let hello = gateway.snapshot.hello;
    let connected = gateway.snapshot.phase === "connected";
    let pluginGeneration = gateway.snapshot.pluginCapabilities?.generation;
    let pendingGatewayUpdate = false;
    const notify = (force: boolean, current: () => boolean) => {
      for (const callback of Array.from(listeners)) {
        if (!current()) {
          return false;
        }
        if (listeners.has(callback)) {
          try {
            callback(force);
          } catch (error) {
            reportError(error);
          }
        }
      }
      return true;
    };
    const stopGateway = gateway.subscribe((snapshot) => {
      const nextConnected = snapshot.phase === "connected";
      const nextPluginGeneration = snapshot.pluginCapabilities?.generation;
      const changed =
        client !== snapshot.client ||
        hello !== snapshot.hello ||
        connected !== nextConnected ||
        pluginGeneration !== nextPluginGeneration;
      client = snapshot.client;
      hello = snapshot.hello;
      connected = nextConnected;
      pluginGeneration = nextPluginGeneration;
      if (changed || pendingGatewayUpdate) {
        pendingGatewayUpdate = true;
        if (notify(false, () => gateway.snapshot === snapshot)) {
          pendingGatewayUpdate = false;
        }
      }
    });
    const activate = () =>
      notify(
        true,
        () => gateway.snapshot.phase === "connected" && document.visibilityState === "visible",
      );
    const stopVisibility = listen(document, "visibilitychange", activate);
    const stopFocus = document.defaultView && listen(document.defaultView, "focus", activate);
    owner = {
      listeners,
      stop: () => {
        stopGateway();
        stopVisibility();
        stopFocus?.();
      },
    };
    documents.set(document, owner);
  }
  const current = owner;
  const entry: CardUpdate = (force) => listener(force);
  current.listeners.add(entry);
  return () => {
    if (current.listeners.delete(entry) && current.listeners.size === 0) {
      current.stop();
      documents.delete(document);
      if (documents.size === 0) {
        owners.delete(gateway);
      }
    }
  };
}
