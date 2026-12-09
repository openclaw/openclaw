import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-operator-authority.types.js";
import type { RequesterOrigin } from "../agents/requester-origin.js";
import type { PluginServiceSessionWorkContextV1 } from "../plugins/service-session-work.types.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

/** Host-only scope. Never assembled from RPC parameters or plugin-owned state. */
export type PluginSessionWorkAuthority = PluginServiceSessionWorkContextV1 & {
  pluginId: string;
  context: GatewayRequestContext;
  assertToolAllowed: (name: string) => void;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  requesterOrigin?: RequesterOrigin;
  toolConstraints?: readonly (readonly string[])[];
  /** Verified provider caller identity narrows voice policy; it is never a principal. */
  voiceCallerRestrictions?: readonly Readonly<{ senderId?: string }>[];
  /** Only the canonical host isolated-completion ingress can redeem this purpose. */
  isolatedCompletion?: true;
};
const current = new AsyncLocalStorage<PluginSessionWorkAuthority>();
const isolatedCompletionRequests = new WeakMap<object, PluginSessionWorkAuthority>();
export const readPluginSessionWorkAuthority = () => current.getStore();
export function runWithPluginSessionWorkAuthority<T>(
  authority: PluginSessionWorkAuthority,
  run: () => T,
): T {
  authority.assertCurrent();
  return current.run(authority, run);
}

/** Scheduled service work must acquire a fresh borrow instead of inheriting a settled one. */
export function runOutsidePluginSessionWorkAuthority<T>(run: () => T): T {
  return current.exit(run);
}

/** Host-created input for the existing isolated-completion owner, never a wire grant. */
export function preparePluginSessionWorkIsolatedCompletionRequest(
  agentId: string,
  pluginId: string,
) {
  const service = current.getStore();
  if (!service?.isolatedCompletion) {
    return undefined;
  }
  service.assertCurrent();
  if (service.pluginId !== pluginId || service.target.agentId !== agentId) {
    throw new Error("Accepted call completion targets another owner");
  }
  const request = { agentId, sessionKey: service.target.sessionKey };
  isolatedCompletionRequests.set(request, service);
  return request;
}

/** Apply the accepted operation's ceiling before any in-process method dispatch. */
export function resolvePluginSessionWorkDispatch({
  method,
  params,
  context,
  scopedPluginId,
  pluginRuntimeOwnerId,
}: {
  method: string;
  params: unknown;
  context: GatewayRequestContext;
  scopedPluginId?: string;
  pluginRuntimeOwnerId?: string;
}): PluginSessionWorkAuthority | undefined {
  const service = readPluginSessionWorkAuthority();
  if (service) {
    service.assertCurrent();
    if (
      context !== service.context ||
      scopedPluginId?.trim() !== service.pluginId ||
      (pluginRuntimeOwnerId !== undefined && pluginRuntimeOwnerId !== service.pluginId)
    ) {
      throw new Error("Accepted service work cannot target another plugin or Gateway");
    }
    const request = isRecord(params) ? params : {};
    const requiredTool =
      method === "tools.invoke"
        ? typeof request.name === "string"
          ? request.name
          : undefined
        : context.getGatewayMethodRegistry?.()?.getSessionAccess?.(method)?.requiredTool;
    const isolatedCompletion =
      method === "agent" && isolatedCompletionRequests.get(request) === service;
    if (!requiredTool && !isolatedCompletion) {
      throw new Error("Accepted service work requires a registered session-tool boundary");
    }
    if (
      request.sessionKey !== service.target.sessionKey ||
      request.agentId !== service.target.agentId
    ) {
      throw new Error("Accepted service work cannot target another conversation");
    }
    if (requiredTool) {
      service.assertToolAllowed(requiredTool);
    }
  }
  return service;
}
