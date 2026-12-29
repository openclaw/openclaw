import type { ChannelRuntimeSurface } from "openclaw/plugin-sdk/channel-contract";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";

export function createWhatsAppTestChannelRuntime(): ChannelRuntimeSurface {
  return {
    runtimeContexts: createPluginRuntimeMock().channel.runtimeContexts,
    inbound: { buildContext: buildChannelInboundEventContext },
  };
}
