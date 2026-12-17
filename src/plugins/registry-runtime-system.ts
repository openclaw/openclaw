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
  captureChannelInteractionTargetV1,
  type ChannelInteractionBindingV1,
} from "./runtime/runtime-session-events.js";
import type { PluginRuntime } from "./runtime/types.js";

export function createPluginSystemRuntime(params: {
  state: PluginRegistryState;
  record: PluginRecord;
  system: PluginRuntime["system"];
  currentRegistry: () => PluginRegistry;
  assertRuntimeCurrent: () => void;
  runWithPluginScope: <T>(run: () => T) => T;
}): PluginRuntime["system"] & Partial<ChannelInteractionBindingV1> {
  const {
    state: { registry, registryParams },
    record,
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
  const canCaptureInteraction =
    pluginId === "slack" &&
    (record.origin === "bundled" || record.trustedOfficialInstall) &&
    isPluginRecordActive(registry, record) &&
    registry.channels.some((entry) => entry.pluginId === pluginId && entry.plugin.id === pluginId);
  const interaction: ChannelInteractionBindingV1 | undefined = canCaptureInteraction
    ? {
        captureChannelInteractionTargetV1: (...args) =>
          route(() => captureChannelInteractionTargetV1(...args)),
      }
    : undefined;
  return {
    ...system,
    ...interaction,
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
