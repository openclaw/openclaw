import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { NodeListNode } from "../shared/node-list-types.js";

const FIELD = "diskAvailableWithPurgeableBytes";

export function supportsPurgeableDisk(caps: string[] | null | undefined): boolean {
  return hasGatewayClientCap(caps, GATEWAY_CLIENT_CAPS.PURGEABLE_DISK);
}

/** Released clients validate host stats against a closed schema and drop them all on a new field. */
export function nodeForReleasedClient(node: NodeListNode): NodeListNode {
  if (node.hostStats?.[FIELD] === undefined) {
    return node;
  }
  const { [FIELD]: _withPurgeable, ...hostStats } = node.hostStats;
  return { ...node, hostStats };
}

export function hostStatsEventForReleasedClient(event: string, payload: unknown): unknown {
  if (
    event !== "node.hostStats" ||
    !isRecord(payload) ||
    !isRecord(payload.hostStats) ||
    payload.hostStats[FIELD] === undefined
  ) {
    return undefined;
  }
  const { [FIELD]: _withPurgeable, ...hostStats } = payload.hostStats;
  return { ...payload, hostStats };
}
