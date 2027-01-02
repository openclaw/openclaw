import { buildChannelMetadata } from "openclaw/plugin-sdk/security-runtime";

export function resolveSlackChannelMetadata(params: {
  isRoomish: boolean;
  channelInfo?: { topic?: string; purpose?: string };
}): ReturnType<typeof buildChannelMetadata> | undefined {
  return params.isRoomish
    ? buildChannelMetadata({
        source: "slack",
        label: "Slack channel description",
        entries: [params.channelInfo?.topic, params.channelInfo?.purpose],
      })
    : undefined;
}
