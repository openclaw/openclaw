import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";

type ChannelPluginRuntime = typeof import("../../channels/plugins/index.js");

const channelPluginRuntimeLoader = createLazyImportLoader<ChannelPluginRuntime>(
  () => import("../../channels/plugins/index.js"),
);

export async function resolveCronChannelOutputPolicy(
  channel: string | undefined,
  opts?: { deliveryRequested?: boolean },
): Promise<{
  preferFinalAssistantVisibleText: boolean;
  extractMarkdownImages?: boolean;
}> {
  const channelId = normalizeOptionalLowercaseString(channel);
  if (!channelId) {
    return { preferFinalAssistantVisibleText: opts?.deliveryRequested !== true };
  }
  const { getChannelPlugin } = await channelPluginRuntimeLoader.load();
  const outbound = getChannelPlugin(channelId)?.outbound;
  return {
    preferFinalAssistantVisibleText: outbound?.preferFinalAssistantVisibleText === true,
    extractMarkdownImages: outbound?.extractMarkdownImages,
  };
}

export async function resolveCurrentChannelTarget(params: {
  channel?: string;
  to?: string;
  threadId?: string | number | null;
}): Promise<string | undefined> {
  if (!params.to) {
    return undefined;
  }
  const channelId = normalizeOptionalLowercaseString(params.channel);
  if (!channelId) {
    return params.to;
  }
  const { getChannelPlugin } = await channelPluginRuntimeLoader.load();
  return (
    getChannelPlugin(channelId)?.threading?.resolveCurrentChannelId?.({
      to: params.to,
      threadId: params.threadId,
    }) ?? params.to
  );
}
