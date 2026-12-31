import {
  getCanonicalGatewayContextResolver,
  getGatewayContextResolver,
  hasGatewayContextOwner,
} from "../plugins/runtime/gateway-request-scope.js";
import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import type { SessionRuntimeScope } from "./server-methods/shared-types.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
export type { SessionRuntimeScope } from "./server-methods/shared-types.js";

const visibleGatewayOwners = new WeakMap<object, ReadonlySet<GatewayContextResolver>>();

export function setReplyOperationVisibleGatewayOwners(
  operation: ReplyOperation,
  owners: ReadonlySet<GatewayContextResolver> | undefined,
): void {
  if (owners?.size) {
    visibleGatewayOwners.set(operation, owners);
  }
}

export function captureGatewayScopeMatcher(
  resolver: GatewayContextResolver | undefined,
): (owner: object) => boolean {
  const gatewayOwner = resolver && getCanonicalGatewayContextResolver(resolver);
  return (owner) =>
    resolver
      ? Boolean(
          gatewayOwner &&
          (hasGatewayContextOwner(owner, gatewayOwner) ||
            visibleGatewayOwners.get(owner)?.has(gatewayOwner)),
        )
      : getGatewayContextResolver(owner) === undefined;
}

export function captureRuntimeSessionTarget(
  scope: SessionRuntimeScope,
  chat: { sessionKey: string; aliases?: Iterable<string | undefined>; agentId?: string },
) {
  return captureSessionTarget({
    storeScope: scope.storePath,
    physicalPaths: scope.physicalPaths,
    sessionKey: chat.sessionKey,
    aliases: chat.aliases,
    agentId: chat.agentId,
  });
}
