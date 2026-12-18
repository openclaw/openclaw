import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type {
  PresenceDelta,
  PresenceReset,
} from "../../packages/gateway-protocol/src/presence-deltas.js";
import {
  getSystemPresenceKey,
  getSystemPresencePersonalOwner,
  type SystemPresence,
} from "../infra/system-presence.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { canAccessPersonalNode } from "./server-methods/nodes-policy.js";
import type { GatewayWsClient, PresenceDeliverySnapshot } from "./server/ws-types.js";

export function acceptsPresenceDeltas(client: Pick<GatewayWsClient, "connect">): boolean {
  return hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.PRESENCE_DELTAS);
}

export function createPresenceReset(
  source: SystemPresence[],
  presence: SystemPresence[],
  version: number,
  client: GatewayClient | null = null,
): PresenceReset {
  return { reset: true, version, presence, keys: visiblePresenceKeys(source, client) };
}

function visiblePresenceKeys(source: SystemPresence[], client: GatewayClient | null): string[] {
  return source
    .filter((row) => canAccessPersonalNode(getSystemPresencePersonalOwner(row), client))
    .map(getSystemPresenceKey);
}

export type PresenceDelivery = {
  fragment: Buffer;
  snapshot: PresenceDeliverySnapshot;
  mode: "delta" | "reset";
};

const publications = new WeakMap<
  SystemPresence[],
  {
    version: number;
    audiences: WeakMap<
      SystemPresence[],
      {
        reset?: string | PresenceDelivery;
        keys: string[];
        snapshot: PresenceDeliverySnapshot;
        deltas: WeakMap<PresenceDeliverySnapshot, PresenceDelivery>;
      }
    >;
  }
>();
const PAYLOAD_PREFIX = ',"payload":';

export type PreparePresenceProjection = (
  presence: SystemPresence[],
) => (client: GatewayWsClient) => SystemPresence[];

export function createPresenceBroadcast(
  payload: { presence: SystemPresence[] },
  prepare: PreparePresenceProjection | undefined,
  encode: (name: "payload", value: unknown) => string,
) {
  if (!prepare) {
    throw new Error("presence recipient projection unavailable");
  }
  const ownedPayload =
    Object.isFrozen(payload) &&
    Reflect.ownKeys(payload).length === 1 &&
    Object.getOwnPropertyDescriptor(payload, "presence")?.value !== undefined;
  const project = prepare(payload.presence);
  let fragments: Map<SystemPresence[], Buffer> | undefined;
  return (client: GatewayWsClient, stateVersion?: { presence?: number }) => {
    const projected = ownedPayload ? undefined : { ...payload, presence: project(client) };
    const presence = projected?.presence ?? project(client);
    const version = acceptsPresenceDeltas(client) ? stateVersion?.presence : undefined;
    if (version !== undefined) {
      return preparePresenceDelivery(client, payload.presence, presence, version);
    }
    if (projected && (Object.keys(projected).length !== 1 || "toJSON" in projected)) {
      return encode("payload", projected);
    }
    let fragment = fragments?.get(presence);
    if (!fragment) {
      fragment = Buffer.from(encode("payload", projected ?? { presence }));
      (fragments ??= new Map()).set(presence, fragment);
    }
    return fragment;
  };
}

export function preparePresenceDelivery(
  client: GatewayWsClient,
  source: SystemPresence[],
  presence: SystemPresence[],
  version: number,
): PresenceDelivery {
  let publication = publications.get(source);
  if (!publication || publication.version !== version) {
    publication = { version, audiences: new WeakMap() };
    publications.set(source, publication);
  }
  const { audiences } = publication;
  let audience = audiences.get(presence);
  if (!audience) {
    const keys = visiblePresenceKeys(source, client);
    const rows = new Map<string, SystemPresence>();
    keys.forEach((key, index) => rows.set(key, presence[index]!));
    audience = {
      keys,
      snapshot: { version, rows },
      deltas: new WeakMap(),
    };
    audiences.set(presence, audience);
  }
  const previous = client.presenceSnapshot;
  let delivery = previous ? audience.deltas.get(previous) : undefined;
  if (delivery) {
    return delivery;
  }
  const { keys, snapshot } = audience;
  const resetText = () => JSON.stringify({ reset: true, version, presence, keys });
  if (previous) {
    const { rows } = snapshot;
    const delta: PresenceDelta = {
      base: previous.version,
      version,
      upsert: [],
      remove: [],
      order: keys,
    };
    for (const key of previous.rows.keys()) {
      if (!rows.has(key)) {
        delta.remove.push(key);
      }
    }
    for (const [key, row] of rows) {
      const before = previous.rows.get(key);
      if (!before) {
        delta.upsert.push({ key, presence: row });
      } else if (before !== row) {
        const previousFields: Record<string, unknown> = before;
        const currentFields: Record<string, unknown> = row;
        const set: Partial<SystemPresence> = {};
        const unset: string[] = [];
        for (const [field, value] of Object.entries(currentFields)) {
          if (
            value !== undefined &&
            value !== previousFields[field] &&
            JSON.stringify(value) !== JSON.stringify(previousFields[field])
          ) {
            Object.defineProperty(set, field, { value, enumerable: true });
          }
        }
        for (const [field, value] of Object.entries(previousFields)) {
          if (value !== undefined && currentFields[field] === undefined) {
            unset.push(field);
          }
        }
        if (Object.keys(set).length > 0 || unset.length > 0) {
          delta.upsert.push({ key, set, unset });
        }
      }
    }
    const deltaJSON = JSON.stringify(delta);
    const deltaBytes = Buffer.byteLength(deltaJSON);
    const reset = audience.reset;
    if (
      deltaBytes < presence.length * '{"ts":0,"text":""}'.length ||
      deltaBytes <
        (typeof reset === "object"
          ? reset.fragment.length - PAYLOAD_PREFIX.length
          : Buffer.byteLength(reset ?? (audience.reset = resetText())))
    ) {
      delivery = {
        fragment: Buffer.from(`${PAYLOAD_PREFIX}${deltaJSON}`),
        snapshot,
        mode: "delta",
      };
    }
  }
  if (!delivery) {
    if (typeof audience.reset !== "object") {
      audience.reset = {
        fragment: Buffer.from(`${PAYLOAD_PREFIX}${audience.reset ?? resetText()}`),
        snapshot,
        mode: "reset",
      };
    }
    delivery = audience.reset;
  }
  if (previous) {
    audience.deltas.set(previous, delivery);
  }
  return delivery;
}
