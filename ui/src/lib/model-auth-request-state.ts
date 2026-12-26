import type { TalkCatalogResult } from "@openclaw/gateway-protocol";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { createChangeListeners } from "../../../src/shared/listeners.js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../api/gateway.ts";
import type { ModelAuthStatusResult } from "../api/types.ts";

export type ModelAuthRequest = {
  promise: Promise<ModelAuthStatusResult>;
  subscribers: Set<object>;
  refreshAt?: number;
  result?: ModelAuthStatusResult;
};

type ModelAuthRequestState = {
  entries: Map<string, ModelAuthRequest>;
  refreshes: number;
};

export const modelAuthChanges = createChangeListeners();
export const authReads = new WeakMap<GatewayBrowserClient, ModelAuthRequestState>();

export function modelAuthEventInvalidates(
  event: Pick<GatewayEventFrame, "event" | "payload">,
  agentId?: string,
): boolean {
  if (event.event !== "chat.metadata.changed") {
    return false;
  }
  const payload = asNullableRecord(event.payload);
  return (
    payload?.authChanged !== false &&
    (agentId === undefined || typeof payload?.agentId !== "string" || payload.agentId === agentId)
  );
}

export function invalidateModelAuthStatusRequests(
  client: GatewayBrowserClient,
  agentId?: string,
): void {
  const entries = authReads.get(client)?.entries;
  if (agentId === undefined) {
    entries?.clear();
  } else {
    entries?.delete(JSON.stringify([agentId, false]));
    entries?.delete(JSON.stringify([agentId, true]));
  }
  modelAuthChanges.publish();
}

type ReadyVoice = Map<string | undefined, Promise<TalkCatalogResult>>;

const readyVoice = new WeakMap<GatewayBrowserClient, ReadyVoice>();

export function readyVoiceByAgent(client: GatewayBrowserClient): ReadyVoice {
  const agents: ReadyVoice = readyVoice.get(client) ?? new Map();
  readyVoice.set(client, agents);
  return agents;
}

export function dropReadyVoice(client: GatewayBrowserClient, event?: GatewayEventFrame): void {
  if (
    !event ||
    event.event === "config.changed" ||
    event.event === "plugins.changed" ||
    modelAuthEventInvalidates(event)
  ) {
    readyVoice.delete(client);
  }
}
