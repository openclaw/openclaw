import type { AnyChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelThreadingToolContext } from "../../channels/plugins/types.public.js";

export function resolveDeliveryConversations(params: {
  plugin: AnyChannelPlugin | undefined;
  to: string;
  args: Record<string, unknown>;
  toolContext?: ChannelThreadingToolContext;
}): { destination: string; sources: string[]; threadId: unknown } | undefined {
  const { plugin, toolContext } = params;
  const resolve = (to: string, args: Record<string, unknown>) => {
    const selected = { ...args };
    const key = plugin?.messaging?.prepareOutboundConversationPermissionKeys?.({
      to,
      params: selected,
      toolContext,
    })[0];
    return key === undefined ? undefined : { key, threadId: selected.threadId };
  };
  const destination = resolve(params.to, params.args);
  if (!destination) {
    return undefined;
  }
  const aliases = [toolContext?.currentMessagingTarget, toolContext?.currentChannelId].flatMap(
    (source) => (source?.trim() && resolve(source, {})) || [],
  );
  const threaded = aliases.filter((alias) => alias.threadId !== undefined);
  return {
    destination: destination.key,
    sources: (threaded.length > 0 ? threaded : aliases).map((alias) => alias.key),
    threadId: destination.threadId,
  };
}
