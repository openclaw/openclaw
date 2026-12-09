import { createPluginRuntimeCapabilityLease } from "./capability-lease.js";
import type { PluginRuntimeCapabilityLease } from "./capability-lease.js";
import { getBoundLegacyPluginSdkResourceHost } from "./legacy-sdk-resource-host.js";
import type { PluginInstanceHandle } from "./plugin-instance-scope.js";
import { getInProcessGatewayRequestContext } from "./runtime/gateway-request-scope.js";
import { withPluginServiceSchedulerBinding } from "./service-scheduler-binding.js";
import { createPluginServiceSchedulerRunner } from "./service-scheduler-context.js";
import { createPluginServiceScheduler } from "./service-scheduler.js";
import type { PluginServiceSchedulerV1 } from "./service-scheduler.types.js";
import { withPluginCliAcceptedCallOwner } from "./service-session-work.accepted-call-binding.js";
import type { PluginServiceAcceptedCallWork } from "./service-session-work.accepted-call.types.js";

export function withPluginCliServiceScheduler<T>(instance: PluginInstanceHandle, run: () => T): T {
  const host = getBoundLegacyPluginSdkResourceHost();
  const owner = instance.owner;
  let scheduler: PluginServiceSchedulerV1 | undefined;
  let lease: PluginRuntimeCapabilityLease | undefined;
  let settlement: AbortController | undefined;
  const acceptedCalls = new WeakMap<object, Map<string, Promise<PluginServiceAcceptedCallWork>>>();
  // Programmatic registration can build a command tree without admitting timed work.
  const binding =
    host && owner
      ? () => {
          host.assertOpen();
          instance.lifecycle.signal.throwIfAborted();
          if (!instance.hasActiveCall || !instance.acceptingCalls || owner.revoked) {
            throw new Error("Plugin CLI scheduler requires its active plugin invocation");
          }
          if (!scheduler) {
            lease = createPluginRuntimeCapabilityLease("plugin CLI");
            const activeLease = lease;
            const activeSettlement = new AbortController();
            settlement = activeSettlement;
            scheduler = host.run(
              () =>
                createPluginServiceScheduler(
                  host.scheduler,
                  createPluginServiceSchedulerRunner({ ...owner, instance, lease: activeLease }),
                ).scheduler,
            );
            const scope = scheduler;
            const close = async () => {
              try {
                scope.beginClose();
                await scope.stop();
              } finally {
                activeSettlement.abort();
                activeLease.revoke();
              }
            };
            host.adopt(scope, { release: close });
            instance.lifecycle.onDispose(close);
          }
          return scheduler;
        }
      : undefined;
  return withPluginServiceSchedulerBinding(binding, () =>
    withPluginCliAcceptedCallOwner(
      binding
        ? async (serviceId) => {
            const current = binding();
            const activeLease = lease;
            const settlementSignal = settlement?.signal;
            if (
              !activeLease ||
              !settlementSignal ||
              !owner ||
              owner.revoked ||
              !owner.registry.services.some(
                (entry) => entry.pluginId === instance.pluginId && entry.id === serviceId,
              )
            ) {
              throw new Error("CLI accepted-call work requires its registered service");
            }
            const context = getInProcessGatewayRequestContext();
            if (!context) {
              throw new Error("CLI accepted-call work requires its local state admission");
            }
            let calls = acceptedCalls.get(context);
            if (!calls) {
              calls = new Map();
              acceptedCalls.set(context, calls);
            }
            let accepted = calls.get(serviceId);
            if (!accepted) {
              const registry = owner.registry;
              accepted = import("./service-session-work.accepted-calls.js").then((module) =>
                module.createPluginServiceAcceptedCallWork({
                  pluginId: instance.pluginId,
                  serviceId,
                  registry,
                  lease: activeLease,
                  signal: current.signal,
                  settlementSignal,
                  isStopping: () => !instance.acceptingCalls,
                  resolveGatewayContext: () => context,
                }),
              );
              calls.set(serviceId, accepted);
            }
            return accepted;
          }
        : undefined,
      run,
    ),
  );
}
