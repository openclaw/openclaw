import {
  getCanonicalGatewayContextResolver,
  getGatewayContextResolver,
  hasGatewayContextOwner,
} from "../plugins/runtime/gateway-request-scope.js";
import type { RpcSourceRef } from "../sessions/session-controller.rpc-sources.types.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import type { SessionRuntimeScope } from "./server-methods/shared-types.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
export type { SessionRuntimeScope } from "./server-methods/shared-types.js";

/** Capture the Gateway binding, not the mutable context returned by its resolver. */
export function captureGatewayScopeMatcher(
  resolver: GatewayContextResolver | undefined,
): (owner: object) => boolean {
  const gatewayOwner = resolver && getCanonicalGatewayContextResolver(resolver);
  return (owner) =>
    resolver
      ? Boolean(gatewayOwner && hasGatewayContextOwner(owner, gatewayOwner))
      : getGatewayContextResolver(owner) === undefined;
}

/** Address the chat a reader holds; the controller owner maps the reader's store spelling. */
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

/** Abort selection only; read paths use the chat owner lookup through `captureRuntimeSessionTarget`. */
export function captureRpcSourceScopeMatcher(scope: SessionRuntimeScope) {
  const matchesGateway = captureGatewayScopeMatcher(scope.resolveGatewayContext);
  // Admission retains locators; the prepared row owner resolves their physical stores.
  const selected = scope.physicalPaths?.(scope.storePath) ?? [scope.storePath];
  return (ref: RpcSourceRef) =>
    ref.input.target !== undefined &&
    (
      scope.physicalPaths?.(ref.input.target.storeScope, ref.input.target.agentId) ?? [
        ref.input.target.storeScope,
      ]
    ).some((path) => selected.includes(path)) &&
    matchesGateway(ref.input);
}
