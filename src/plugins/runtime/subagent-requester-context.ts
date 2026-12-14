import { AsyncLocalStorage } from "node:async_hooks";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  normalizeDeliveryContext,
  type DeliveryContext,
} from "../../utils/delivery-context.shared.js";

type PluginSubagentRequesterCapturedIdentity = Readonly<{
  sessionId: string;
  lifecycleRevision?: string;
  continuationChainId?: string;
}>;

export type PluginSubagentRequesterContext = Readonly<{
  sessionKey: string;
  origin: Readonly<DeliveryContext>;
  /** Eagerly captured original requester incarnation at selection time (`null` when unavailable). */
  capturedIdentity?: PluginSubagentRequesterCapturedIdentity | null;
}>;

type PluginSubagentRequesterScope = {
  active: boolean;
  requester: PluginSubagentRequesterContext;
};

const PLUGIN_SUBAGENT_REQUESTER_SCOPE_KEY: unique symbol = Symbol.for(
  "openclaw.pluginSubagentRequesterScope",
);

const pluginSubagentRequesterScope = resolveGlobalSingleton<
  AsyncLocalStorage<PluginSubagentRequesterScope>
>(PLUGIN_SUBAGENT_REQUESTER_SCOPE_KEY, () => new AsyncLocalStorage<PluginSubagentRequesterScope>());

export function createPluginSubagentRequesterContext(params: {
  sessionKey?: string;
  origin?: DeliveryContext;
  capturedIdentity?: PluginSubagentRequesterCapturedIdentity | null;
}): PluginSubagentRequesterContext | undefined {
  const sessionKey = normalizeOptionalString(params.sessionKey);
  const origin = normalizeDeliveryContext(params.origin);
  if (!sessionKey || !origin?.channel || !origin.to) {
    return undefined;
  }
  const capturedIdentity =
    params.capturedIdentity === undefined
      ? undefined
      : params.capturedIdentity === null
        ? null
        : Object.freeze({ ...params.capturedIdentity });
  return Object.freeze({
    sessionKey,
    origin: Object.freeze(origin),
    ...(capturedIdentity !== undefined ? { capturedIdentity } : {}),
  });
}

export async function withPluginSubagentRequesterContext<T>(
  requester: PluginSubagentRequesterContext,
  run: () => Promise<T>,
): Promise<T> {
  const scope: PluginSubagentRequesterScope = { active: true, requester };
  return await pluginSubagentRequesterScope.run(scope, async () => {
    try {
      return await run();
    } finally {
      // Detached hook work must not retain requester authority after the invocation ends.
      scope.active = false;
    }
  });
}

export function resolvePluginSubagentCompletionRequester(
  completionDelivery: unknown,
): PluginSubagentRequesterContext | undefined {
  if (completionDelivery !== undefined && completionDelivery !== "current-requester") {
    throw new Error("Unsupported plugin subagent completionDelivery value.");
  }
  if (completionDelivery === undefined) {
    return undefined;
  }
  const scope = pluginSubagentRequesterScope.getStore();
  const requester = scope?.active === true ? scope.requester : undefined;
  if (!requester) {
    throw new Error(
      'completionDelivery "current-requester" requires an active requester-bound plugin hook invocation.',
    );
  }
  return requester;
}
