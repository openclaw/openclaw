import { buildPlainChannelMetadata } from "openclaw/plugin-sdk/context-visibility-runtime";

export function resolveSlackChannelMetadata(params: {
  isRoomish: boolean;
  channelInfo?: { topic?: string; purpose?: string };
}): ReturnType<typeof buildPlainChannelMetadata> | undefined {
  return params.isRoomish
    ? buildPlainChannelMetadata({
        source: "slack",
        label: "Slack channel description",
        entries: [params.channelInfo?.topic, params.channelInfo?.purpose],
      })
    : undefined;
}
