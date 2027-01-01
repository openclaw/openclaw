import { buildPlainChannelMetadata } from "openclaw/plugin-sdk/context-visibility-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";

export function resolveSlackRoomContextHints(params: {
  isRoomish: boolean;
  channelInfo?: { topic?: string; purpose?: string };
  channelConfig?: { systemPrompt?: string | null } | null;
}): {
  channelMetadata?: ReturnType<typeof buildPlainChannelMetadata>;
  groupSystemPrompt?: string;
} {
  const channelMetadata = params.isRoomish
    ? buildPlainChannelMetadata({
        source: "slack",
        label: "Slack channel description",
        entries: [params.channelInfo?.topic, params.channelInfo?.purpose],
      })
    : undefined;

  return {
    channelMetadata,
    groupSystemPrompt: params.isRoomish
      ? normalizeOptionalString(params.channelConfig?.systemPrompt)
      : undefined,
  };
}
