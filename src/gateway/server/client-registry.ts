import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
  hasGatewayClientCap,
  normalizeGatewayClientName,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { notifyListeners, registerListener } from "../../shared/listeners.js";
import type { GatewayWsClient } from "./ws-types.js";

type IndexedClient = {
  client: GatewayWsClient;
  order: number;
};

const SESSION_SUBSCRIPTION_EVENTS = new Set([
  "chat",
  "chat.side_result",
  "session.observer",
  "session.narration",
  // Mirrors raw agent tool snapshots; fully scoped clients must subscribe for both forms.
  "session.tool",
  "socket.drain",
]);

export class GatewayClientRegistry extends Set<GatewayWsClient> {
  readonly #byConnectionId = new Map<string, IndexedClient>();
  readonly #unscopedSessionEventConnIds = new Set<string>();
  readonly #unscopedStreamConnIds = new Set<string>();
  onChange?: () => void;
  readonly #changeListeners = new Set<() => void>();
  #nextOrder = 0;
  readonly #onRemove?: (client: GatewayWsClient) => void;
  readonly #activeRequests = new Map<GatewayWsClient, number>();
  // Handshake capabilities stay fixed for an operator connection's lifetime.
  unscopedSessionRecipients(event: string, payload: unknown): ReadonlySet<string> | undefined {
    // Talk consumes chat terminals by run ID even outside the visible session.
    if (event === "agent" || (event === "chat" && asOptionalRecord(payload)?.state === "delta")) {
      return this.#unscopedStreamConnIds;
    }
    return SESSION_SUBSCRIPTION_EVENTS.has(event) ? this.#unscopedSessionEventConnIds : undefined;
  }
  // Revocation covers retained requests; presence and fanout still see live transports only.
  get authorityClients(): Iterable<GatewayWsClient> {
    return {
      [Symbol.iterator]: () => new Set([...this, ...this.#activeRequests.keys()]).values(),
    };
  }

  retainRequest(client: GatewayWsClient): () => void {
    this.#activeRequests.set(client, (this.#activeRequests.get(client) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const remaining = this.#activeRequests.get(client)! - 1;
      if (remaining === 0) {
        this.#activeRequests.delete(client);
      } else {
        this.#activeRequests.set(client, remaining);
      }
    };
  }

  constructor(clients?: Iterable<GatewayWsClient>, onRemove?: (client: GatewayWsClient) => void) {
    super();
    this.#onRemove = onRemove;
    for (const client of clients ?? []) {
      this.add(client);
    }
  }

  override add(client: GatewayWsClient): this {
    if (!this.has(client)) {
      this.#byConnectionId.set(client.connId, { client, order: this.#nextOrder++ });
      if (
        (client.connect.role ?? "operator") === "operator" &&
        normalizeGatewayClientName(client.connect.client?.id) !==
          GATEWAY_CLIENT_IDS.BROWSER_COPILOT &&
        !hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS)
      ) {
        this.#unscopedSessionEventConnIds.add(client.connId);
        if (
          !hasGatewayClientCap(
            client.connect.caps,
            GATEWAY_CLIENT_CAPS.SESSION_SCOPED_STREAM_DELTAS,
          )
        ) {
          this.#unscopedStreamConnIds.add(client.connId);
        }
      }
      super.add(client);
      this.onChange?.();
      notifyListeners(this.#changeListeners, undefined);
    }
    return this;
  }

  override delete(client: GatewayWsClient): boolean {
    if (!super.delete(client)) {
      return false;
    }
    this.#onRemove?.(client);
    if (this.#byConnectionId.get(client.connId)?.client === client) {
      this.#byConnectionId.delete(client.connId);
      this.#unscopedSessionEventConnIds.delete(client.connId);
      this.#unscopedStreamConnIds.delete(client.connId);
    }
    this.onChange?.();
    notifyListeners(this.#changeListeners, undefined);
    return true;
  }

  override clear(): void {
    if (this.size === 0) {
      return;
    }
    for (const client of this) {
      this.#onRemove?.(client);
    }
    super.clear();
    this.#byConnectionId.clear();
    this.#unscopedSessionEventConnIds.clear();
    this.#unscopedStreamConnIds.clear();
    this.onChange?.();
    notifyListeners(this.#changeListeners, undefined);
  }

  /** Observes committed connection additions/removals without replacing another owner. */
  subscribeChanges(listener: () => void): () => void {
    return registerListener(this.#changeListeners, listener);
  }

  getByConnectionId(connId: string): GatewayWsClient | undefined {
    return this.#byConnectionId.get(connId)?.client;
  }

  getByConnectionIds(connIds: ReadonlySet<string>): GatewayWsClient[] {
    const indexed: IndexedClient[] = [];
    for (const connId of connIds) {
      const entry = this.#byConnectionId.get(connId);
      if (entry) {
        indexed.push(entry);
      }
    }
    // Targeted fanout keeps authenticated-client insertion order without
    // walking unrelated sockets.
    if (indexed.length > 1) {
      indexed.sort((a, b) => a.order - b.order);
    }
    return indexed.map((entry) => entry.client);
  }
}
