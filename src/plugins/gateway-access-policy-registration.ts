import { types } from "node:util";
import type { GatewayOperatorAccessCause } from "../../packages/gateway-protocol/src/connect-error-details.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { withTimeout } from "../infra/fs-safe.js";
import {
  assertOperatorAccessDecision,
  type OperatorAccessDecision,
} from "../infra/operator-access-decision.js";
import type {
  PluginGatewayAccessAuthority,
  PluginGatewayAccessPolicy,
  PluginGatewayAccessPolicyV2,
} from "./gateway-access-policy.types.js";
import { PluginInstanceUnavailableError } from "./plugin-instance-error.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import { pluginInvocationContext, type PluginInstanceHandle } from "./plugin-instance-scope.js";

const accessInstances = new WeakMap<PluginGatewayAccessAuthority, PluginInstanceHandle>();

/** Sharing a policy result never bypasses the invocation's own plugin admission. */
export function assertBoundGatewayAccessDecision(
  authority: PluginGatewayAccessAuthority,
  decision: OperatorAccessDecision | undefined,
  assertCurrent: () => void,
): void {
  const instance = accessInstances.get(authority);
  if (!instance || !instance.acceptingCalls || instance.owner?.revoked) {
    return assertCurrent();
  }
  const scope = pluginInvocationContext.getStore();
  assertOperatorAccessDecision(decision, assertCurrent, scope, pluginInstanceInvocation.getStore());
}

// Native AbortSignal composition stores internal WeakRefs. Recursively proxying
// those values makes Node's eventual GC cleanup call a retired plugin instance.
const signalRelays = new WeakMap<AbortSignal, () => void>();
const signalRelayCleanup = new FinalizationRegistry<() => void>((release) => release());

function observeNativeAbort(source: AbortSignal, relay: WeakRef<() => void>, token: object) {
  const onAbort = () => {
    try {
      relay.deref()?.();
    } finally {
      release();
    }
  };
  function release() {
    EventTarget.prototype.removeEventListener.call(source, "abort", onAbort);
    signalRelayCleanup.unregister(token);
  }
  EventTarget.prototype.addEventListener.call(source, "abort", onAbort, { once: true });
  return release;
}

function bindAccessSignal(
  signal: AbortSignal,
  instance: PluginInstanceHandle,
  recordFailure: (cause: GatewayOperatorAccessCause) => void,
): AbortSignal {
  if (types.isProxy(signal) || !(signal instanceof AbortSignal)) {
    throw new TypeError("Gateway access authority requires a native AbortSignal");
  }
  const source = AbortSignal.any([signal, instance.lifecycle.signal]);
  const controller = new AbortController();
  const relay = () => {
    recordFailure(
      instance.disposing || instance.lifecycle.signal.aborted
        ? "plugin-lifetime-retired"
        : "grant-revoked",
    );
    let reason: unknown;
    try {
      // Reading/projecting a plugin-owned reason can execute accessors or Proxy
      // traps. It retains ordinary admission even though native cleanup does not.
      instance.run(() => {
        reason = instance.wrap(source.reason);
      });
    } catch {
      reason = new PluginInstanceUnavailableError(instance.pluginId);
    }
    controller.abort(reason);
    signalRelays.delete(controller.signal);
  };
  if (source.aborted) {
    relay();
    return controller.signal;
  }
  const token = {};
  const release = observeNativeAbort(source, new WeakRef(relay), token);
  signalRelays.set(controller.signal, relay);
  signalRelayCleanup.register(relay, release, token);
  return controller.signal;
}

function bindAccessAuthority(
  authority: PluginGatewayAccessAuthority | undefined,
  instance: PluginInstanceHandle,
): PluginGatewayAccessAuthority | undefined {
  if (!authority) {
    return undefined;
  }
  const grantId = authority.grantId;
  if (grantId !== undefined && typeof grantId !== "string") {
    throw new TypeError("Gateway access grant identity must be a string");
  }
  const assertCurrent = () => {
    authority.assertCurrent();
  };
  let failureCause: GatewayOperatorAccessCause | undefined;
  const bound: PluginGatewayAccessAuthority = {
    grantId,
    signal: bindAccessSignal(authority.signal, instance, (cause) => {
      failureCause ??= cause;
    }),
    get failureCause() {
      return failureCause;
    },
    assertCurrent: () => {
      try {
        return instance.run(assertCurrent);
      } catch (error) {
        if (instance.disposing || instance.lifecycle.signal.aborted) {
          failureCause ??= "plugin-lifetime-retired";
        } else if (authority.signal.aborted) {
          failureCause ??= "grant-revoked";
        }
        throw error;
      }
    },
  };
  accessInstances.set(bound, instance);
  return bound;
}

/** Preserve native signals while every plugin callback retains its original owner. */
export function bindPluginGatewayAccessPolicy(
  policy: PluginGatewayAccessPolicy | PluginGatewayAccessPolicyV2,
  instance: PluginInstanceHandle | undefined,
  resolveGatewayContext?: GatewayContextResolver,
): PluginGatewayAccessPolicy {
  if (!instance) {
    if (policy.version === 2) {
      throw new Error("Gateway access-policy lifetime requires a plugin instance");
    }
    return policy;
  }
  if (policy.version === 2) {
    instance.run(() =>
      policy.bindLifetime({
        version: 1,
        terminateGrant: (grantId) => {
          if (!instance.acceptingCalls || instance.owner?.revoked) {
            throw new PluginInstanceUnavailableError(instance.pluginId);
          }
          if (typeof grantId !== "string" || !grantId.trim()) {
            throw new TypeError("Gateway access grant identity must be a nonempty string");
          }
          const context = resolveGatewayContext?.();
          if (!context) {
            throw new Error("Gateway access-policy owner is unavailable");
          }
          return instance.run(async () => {
            try {
              return await withTimeout(
                import("../gateway/chat-abort-stop-work.js").then(({ stopWorkStartedBy }) =>
                  stopWorkStartedBy(context, {
                    gatewayAccessGrant: { pluginId: instance.pluginId, grantId },
                    stopReason: "access-removed",
                  }),
                ),
                30_000,
                "Gateway access-grant Stop deadline elapsed",
              );
            } catch (error) {
              context.logGateway.warn(
                `Access-grant process termination is unconfirmed: ${String(error)}`,
              );
              return { status: "unconfirmed" as const };
            }
          });
        },
      }),
    );
  }
  const bound: PluginGatewayAccessPolicy = {
    authorize(context) {
      return instance.run(() => bindAccessAuthority(policy.authorize(context), instance));
    },
  };
  const resume = instance.run(() => policy.resume);
  if (resume) {
    bound.resume = (context) =>
      instance.run(() => bindAccessAuthority(resume.call(policy, context), instance));
  }
  return bound;
}
