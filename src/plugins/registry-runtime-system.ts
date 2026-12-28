import { hasActivePluginClaimOwner } from "./hook-runner-global.js";
import type { PluginInstanceHandle } from "./plugin-instance-scope.js";
import {
  capturePluginLifecycleAuthority,
  isPluginRecordActive,
  isPluginRegistryPreparing,
} from "./registry-lifecycle.js";
import type { PluginRegistryState } from "./registry-state.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";
import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "./runtime/gateway-request-scope.js";
import {
  assertInteractionProducer,
  captureChannelInteractionTargetV1,
  type ChannelInteractionBindingV1,
  type ChannelInteractionOwner,
  matchesInteractionProducer,
} from "./runtime/runtime-session-events.js";
import type { PluginRuntime } from "./runtime/types.js";

export function createPluginSystemRuntime(params: {
  state: PluginRegistryState;
  record: PluginRecord;
  interactionOwner: (ChannelInteractionOwner & { instance: PluginInstanceHandle }) | undefined;
  system: PluginRuntime["system"];
  currentRegistry: () => PluginRegistry;
  assertRuntimeCurrent: () => void;
  runWithPluginScope: <T>(run: () => T) => T;
}): PluginRuntime["system"] & Partial<ChannelInteractionBindingV1> {
  const {
    state: { registry, registryParams },
    record,
    interactionOwner,
    system,
    currentRegistry,
    assertRuntimeCurrent,
    runWithPluginScope,
  } = params;
  const pluginId = record.id;
  const route = <T>(run: () => T): T => {
    assertRuntimeCurrent();
    if (isPluginRegistryPreparing(registry) && !isPluginRecordActive(registry, record)) {
      throw new Error(
        `Plugin "${pluginId}" cannot route system events during replacement preparation.`,
      );
    }
    const authority = capturePluginLifecycleAuthority(currentRegistry(), record, {
      scopedRuntime: registryParams.activateGlobalSideEffects === false,
      registration: true,
      admittedRuntime: true,
    });
    const resolveGatewayContext = getGatewayContextResolver(registryParams.runtime);
    const context = resolveGatewayContext?.();
    const assertCurrent = () => {
      if (!authority?.()) {
        throw new Error(`Plugin "${pluginId}" system owner is no longer active.`);
      }
      if (
        resolveGatewayContext &&
        (getGatewayContextResolver(registryParams.runtime) !== resolveGatewayContext ||
          !context ||
          resolveGatewayContext() !== context)
      ) {
        throw new Error(`Plugin "${pluginId}" Gateway owner is no longer active.`);
      }
    };
    assertCurrent();
    return runWithPluginScope(() =>
      withPluginRuntimeGatewayRequestScope(
        {
          ...getPluginRuntimeGatewayRequestScope(),
          isWebchatConnect: () => false,
          resolveGatewayContext,
          assertSystemOwnerCurrent: assertCurrent,
        },
        run,
      ),
    );
  };
  const interaction: ChannelInteractionBindingV1 | undefined = interactionOwner
    ? {
        canReportChannelInteractionRefusalV1: ({ bindingPluginId }) => {
          const caller = getPluginRuntimeGatewayRequestScope();
          return route(() => {
            assertInteractionProducer(getPluginRuntimeGatewayRequestScope(), interactionOwner);
            if (caller?.pluginId && !matchesInteractionProducer(caller, interactionOwner)) {
              return false;
            }
            return !bindingPluginId || !hasActivePluginClaimOwner(bindingPluginId);
          });
        },
        captureChannelInteractionTargetV1: (agentId, sessionKey, source) =>
          route(() =>
            captureChannelInteractionTargetV1(interactionOwner, agentId, sessionKey, {
              context: source.context,
              bindingPluginId: source.bindingPluginId,
              reauthorize: interactionOwner.instance.wrap(source.reauthorize),
            }),
          ),
      }
    : undefined;
  const capturePinned = system.capturePinnedSessionEventTargetV1;
  return {
    ...system,
    ...interaction,
    capturePinnedSessionEventTargetV1: capturePinned
      ? (agentId, sessionKey, sessionId) =>
          route(() => capturePinned(agentId, sessionKey, sessionId))
      : undefined,
    captureSessionEventTarget: (agentId, sessionKey) =>
      route(() => system.captureSessionEventTarget(agentId, sessionKey)),
    enqueueSessionEvent: (...args) => route(() => system.enqueueSessionEvent(...args)),
    enqueueSystemEvent: (...args) => route(() => system.enqueueSystemEvent(...args)),
    captureSessionGeneration: (...args) => route(() => system.captureSessionGeneration(...args)),
    postSessionNotice: (...args) => route(() => system.postSessionNotice(...args)),
    runCommandWithTimeout: (...args) =>
      runWithPluginScope(() => {
        const scope = getPluginRuntimeGatewayRequestScope();
        return withPluginRuntimeGatewayRequestScope(
          {
            ...scope,
            isWebchatConnect: scope?.isWebchatConnect ?? (() => false),
            assertSystemOwnerCurrent: () => {
              scope?.assertSystemOwnerCurrent?.();
              assertRuntimeCurrent();
            },
          },
          () => system.runCommandWithTimeout(...args),
        );
      }),
  } satisfies PluginRuntime["system"];
}
