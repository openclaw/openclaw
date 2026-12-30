import type { PluginHookBeforeChannelIngressContext } from "../../plugins/hook-message.types.js";

export async function hasChannelIngressPolicy(): Promise<boolean> {
  const { hasGlobalHooks } = await import("../../plugins/hook-runner-global.js");
  return hasGlobalHooks("before_channel_ingress");
}

export async function prepareChannelIngressEvent(
  event: unknown,
  context: PluginHookBeforeChannelIngressContext,
): Promise<{ event: unknown; assertCurrent: () => void } | undefined> {
  const { getGlobalHookRunner } = await import("../../plugins/hook-runner-global.js");
  return await getGlobalHookRunner()?.runBeforeChannelIngress({ event }, context);
}
