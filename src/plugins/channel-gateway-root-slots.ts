import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import type { PluginRecord } from "./registry-types.js";
import {
  bindGatewayContextResolver,
  getCanonicalGatewayContextResolver,
} from "./runtime/gateway-context-binding.js";

type ChannelSlots = Map<string, symbol[]>;
const slotsByGateway = new WeakMap<object, ChannelSlots>();
const claimByRecord = new WeakMap<PluginRecord, { slots: ChannelSlots; token: symbol }>();

export function releaseGatewayRootChannelSlot(record: PluginRecord): void {
  const claim = claimByRecord.get(record);
  const stack = claim?.slots.get(record.id);
  if (!claim || !stack) {
    return;
  }
  const index = stack.indexOf(claim.token);
  if (index !== -1) {
    stack.splice(index, 1);
  }
  if (!stack.length) {
    claim.slots.delete(record.id);
  }
}

function claimGatewayRootChannelSlot(gatewayRoot: object, record: PluginRecord): void {
  releaseGatewayRootChannelSlot(record);
  const slots = slotsByGateway.get(gatewayRoot) ?? new Map<string, symbol[]>();
  slotsByGateway.set(gatewayRoot, slots);
  const stack = slots.get(record.id) ?? [];
  const token = Symbol("channel-slot");
  stack.push(token);
  slots.set(record.id, stack);
  claimByRecord.set(record, { slots, token });
}

export function isChannelRecordSuperseded(record: PluginRecord): boolean {
  const claim = claimByRecord.get(record);
  return claim !== undefined && claim.slots.get(record.id)?.at(-1) !== claim.token;
}

export function claimChannelGatewayContext(params: {
  resolveGatewayContext: GatewayContextResolver | undefined;
  record: PluginRecord;
  ownsLiveRegistrySlot: () => boolean;
}): GatewayContextResolver | undefined {
  const { resolveGatewayContext, record, ownsLiveRegistrySlot } = params;
  if (!resolveGatewayContext) {
    return undefined;
  }
  const gatewayRoot = getCanonicalGatewayContextResolver(resolveGatewayContext);
  if (gatewayRoot) {
    claimGatewayRootChannelSlot(gatewayRoot, record);
  }
  const scopedGatewayContext: GatewayContextResolver = () =>
    ownsLiveRegistrySlot() ? resolveGatewayContext() : undefined;
  bindGatewayContextResolver(scopedGatewayContext, gatewayRoot);
  return scopedGatewayContext;
}
