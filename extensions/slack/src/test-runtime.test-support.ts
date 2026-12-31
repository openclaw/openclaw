import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import type { ChannelInteractionBindingV1 } from "openclaw/plugin-sdk/session-binding-runtime";
import { setSlackRuntime } from "./runtime.js";

export function installSlackTestRuntime(overrides?: Parameters<typeof createPluginRuntimeMock>[0]) {
  const runtime = createPluginRuntimeMock(overrides);
  setSlackRuntime(runtime);
  return runtime;
}

export function installSlackInteractionTestRuntime(
  overrides?: Parameters<typeof createPluginRuntimeMock>[0],
  capture?: ChannelInteractionBindingV1["captureChannelInteractionTargetV1"],
  canReport?: ChannelInteractionBindingV1["canReportChannelInteractionRefusalV1"],
) {
  const runtime = installSlackTestRuntime(overrides);
  runtime.channel.inbound.buildContext = buildChannelInboundEventContext;
  const binding: ChannelInteractionBindingV1 = {
    captureChannelInteractionTargetV1: capture ?? runtime.system.captureSessionEventTarget,
    canReportChannelInteractionRefusalV1: canReport ?? (() => true),
  };
  Object.assign(runtime.system, binding);
  return runtime;
}
