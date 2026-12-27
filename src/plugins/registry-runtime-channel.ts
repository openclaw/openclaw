import { createHostChannelInboundEventContextBuilder } from "../channels/inbound-event/host-context-builder.js";
import { createHostChannelIngressRuntime } from "../channels/message-access/runtime.js";
import { assertSessionEntryPatchAuthority } from "../config/sessions/session-entry-patch-authority.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import {
  claimChannelGatewayContext,
  isChannelRecordSuperseded,
} from "./channel-gateway-root-slots.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { isPluginRecordActive, revokePluginRecord } from "./registry-lifecycle.js";
import type { PluginRegistryState } from "./registry-state.js";
import type { PluginRecord } from "./registry-types.js";
import { getGatewayContextResolver } from "./runtime/gateway-context-binding.js";
import type { PluginRuntime } from "./runtime/types.js";

type BuildContextParams = Parameters<PluginRuntime["channel"]["inbound"]["buildContext"]>[0];
type BuiltContext = ReturnType<PluginRuntime["channel"]["inbound"]["buildContext"]>;

export function createRegisteredChannelRuntimeResolver(
  state: PluginRegistryState,
  readChannel: (record: PluginRecord) => PluginRuntime["channel"],
) {
  const { registry, registryParams } = state;
  const registeredChannelRuntime = new WeakMap<PluginRecord, PluginRuntime["channel"]>();
  const registeredRuntimeRecordById = new Map<string, PluginRecord>();
  const registeredAdmissionOwnerByRecord = new WeakMap<
    PluginRecord,
    { isLive: () => boolean; dispose: () => void }
  >();

  const resolveRecordChannelRuntime = (record: PluginRecord): PluginRuntime["channel"] => {
    const cached = registeredChannelRuntime.get(record);
    const cachedOwner = registeredAdmissionOwnerByRecord.get(record);
    if (cached && cachedOwner?.isLive() === true) {
      return cached;
    }
    // A superseded owner stays restorable: its successor may still roll back.
    if (cachedOwner && !isChannelRecordSuperseded(record)) {
      cachedOwner.dispose();
      registeredAdmissionOwnerByRecord.delete(record);
    }
    const channel = readChannel(record);
    if (
      (record.origin !== "bundled" && record.trustedOfficialInstall !== true) ||
      !registry.channels.some((entry) => entry.pluginId === record.id) ||
      !isPluginRecordActive(registry, record) ||
      isChannelRecordSuperseded(record)
    ) {
      return channel;
    }
    let closed = false;
    const ownsLiveRegistrySlot = () =>
      !closed &&
      !isChannelRecordSuperseded(record) &&
      registeredRuntimeRecordById.get(record.id) === record &&
      isPluginRecordActive(registry, record);
    const previousRecord = registeredRuntimeRecordById.get(record.id);
    if (previousRecord && previousRecord !== record) {
      registeredAdmissionOwnerByRecord.get(previousRecord)?.dispose();
      registeredAdmissionOwnerByRecord.delete(previousRecord);
      revokePluginRecord(registry, previousRecord);
    }
    registeredRuntimeRecordById.set(record.id, record);
    const scopedGatewayContext = claimChannelGatewayContext({
      resolveGatewayContext: getGatewayContextResolver(registryParams.runtime.subagent),
      registry,
      record,
      ownsLiveRegistrySlot,
    });
    const owner = Object.freeze({
      channelId: record.id,
      resolveGatewayContext: scopedGatewayContext,
      isLive: ownsLiveRegistrySlot,
    });
    registeredAdmissionOwnerByRecord.set(record, {
      isLive: owner.isLive,
      dispose: () => {
        closed = true;
      },
    });
    const buildHostContext = createHostChannelInboundEventContextBuilder(
      channel.inbound.buildContext,
      owner,
    );
    function buildContext(
      params: BuildContextParams & { resolveSupplementalMedia: true },
    ): Promise<BuiltContext>;
    function buildContext(params: BuildContextParams): BuiltContext;
    function buildContext(params: BuildContextParams): BuiltContext | Promise<BuiltContext> {
      return buildHostContext(params);
    }
    const inbound = {
      ...channel.inbound,
      ingress: createHostChannelIngressRuntime(owner),
      buildContext,
    };
    const scoped = {
      ...channel,
      inbound,
      turn: inbound,
    } satisfies PluginRuntime["channel"];
    registeredChannelRuntime.set(record, scoped);
    return scoped;
  };

  return {
    resolve: resolveRecordChannelRuntime,
    resolveInteractionOwner(record: PluginRecord) {
      if (
        record.id !== "slack" ||
        !registry.channels.some(
          (entry) => entry.pluginId === record.id && entry.plugin.id === record.id,
        )
      ) {
        return undefined;
      }
      const instance = getPluginInstance(record);
      if (!instance) {
        return undefined;
      }
      resolveRecordChannelRuntime(record);
      const owner = registeredAdmissionOwnerByRecord.get(record);
      if (!owner?.isLive()) {
        return undefined;
      }
      return {
        instance,
        id: record.id,
        origin: record.origin,
        trustedOfficialInstall: record.trustedOfficialInstall,
        assertCurrent() {
          if (!owner.isLive()) {
            throw new Error("The channel registration for this interaction has ended.");
          }
        },
      };
    },
    revoke: (pluginId: string, record: PluginRecord) => {
      revokePluginRecord(registry, record);
      registeredAdmissionOwnerByRecord.get(record)?.dispose();
      registeredAdmissionOwnerByRecord.delete(record);
      if (registeredRuntimeRecordById.get(pluginId) === record) {
        registeredRuntimeRecordById.delete(pluginId);
      }
    },
  };
}

export function createScopedPluginChannelRuntime(
  channel: PluginRuntime["channel"],
  invokeSelectedRuntime: <T>(run: () => T) => T,
  assertRuntimeCurrent: () => void,
): PluginRuntime["channel"] {
  const hasExecutableCommand = channel.commands?.hasExecutableCommand;
  const inbound = {
    ...channel.inbound,
    run: ((...args: Parameters<typeof channel.inbound.run>) =>
      invokeSelectedRuntime(() => channel.inbound.run(...args))) as typeof channel.inbound.run, // SAFETY: Forward unchanged arguments/results for both generic run overloads.
    runPreparedReply: (...args) =>
      invokeSelectedRuntime(() => channel.inbound.runPreparedReply(...args)),
    dispatch: ((...args: Parameters<typeof channel.inbound.dispatch>) =>
      invokeSelectedRuntime(() =>
        channel.inbound.dispatch(...args),
      )) as typeof channel.inbound.dispatch, // SAFETY: Preserve each routed-turn overload and its result.
    dispatchReply: (...args) => invokeSelectedRuntime(() => channel.inbound.dispatchReply(...args)),
  } satisfies PluginRuntime["channel"]["inbound"];
  return {
    ...channel,
    inbound,
    turn: inbound,
    commands: {
      ...channel.commands,
      ...(hasExecutableCommand
        ? {
            hasExecutableCommand: (...args: Parameters<typeof hasExecutableCommand>) =>
              invokeSelectedRuntime(() => hasExecutableCommand(...args)),
          }
        : {}),
    },
    session: {
      ...channel.session,
      updateLastRoute: (params) =>
        invokeSelectedRuntime(() =>
          params.assertCommitAllowed
            ? channel.session.updateLastRoute(params)
            : channel.session.updateLastRouteWithAuthority({
                ...params,
                authority: { kind: "host", assertCurrent: assertRuntimeCurrent },
              }),
        ),
      updateLastRouteWithAuthority: (params) => {
        assertSessionEntryPatchAuthority(params.authority);
        return invokeSelectedRuntime(() =>
          channel.session.updateLastRouteWithAuthority({
            ...params,
            authority: {
              kind: "source",
              source: composeSessionSourceAssertion(
                [params.authority.kind === "source" ? params.authority.source : undefined],
                (assertSources) => {
                  assertRuntimeCurrent();
                  if (params.authority.kind === "host") {
                    params.authority.assertCurrent();
                  }
                  assertSources();
                },
              ),
            },
          }),
        );
      },
    },
    outbound: {
      ...channel.outbound,
      loadAdapter: (...args) => invokeSelectedRuntime(() => channel.outbound.loadAdapter(...args)),
    },
    threadBindings: {
      setIdleTimeoutBySessionKey: (...args) =>
        invokeSelectedRuntime(() => channel.threadBindings.setIdleTimeoutBySessionKey(...args)),
      setMaxAgeBySessionKey: (...args) =>
        invokeSelectedRuntime(() => channel.threadBindings.setMaxAgeBySessionKey(...args)),
      setIdleTimeoutBySessionKeyAsync: (...args) =>
        invokeSelectedRuntime(() =>
          channel.threadBindings.setIdleTimeoutBySessionKeyAsync(...args),
        ),
      setMaxAgeBySessionKeyAsync: (...args) =>
        invokeSelectedRuntime(() => channel.threadBindings.setMaxAgeBySessionKeyAsync(...args)),
    },
    reply: {
      ...channel.reply,
      dispatchReplyFromConfig: (...args) =>
        invokeSelectedRuntime(() => channel.reply.dispatchReplyFromConfig(...args)),
      dispatchReplyWithBufferedBlockDispatcher: (...args) =>
        invokeSelectedRuntime(() =>
          channel.reply.dispatchReplyWithBufferedBlockDispatcher(...args),
        ),
    },
  } satisfies PluginRuntime["channel"];
}
