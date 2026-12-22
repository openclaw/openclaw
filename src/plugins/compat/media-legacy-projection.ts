import type { PluginCompatRecord } from "./types.js";

export const MEDIA_LEGACY_PROJECTION_COMPAT_RECORD = {
  code: "media-legacy-projection",
  status: "removal-pending",
  owner: "sdk",
  deprecated: "2026-07-24",
  warningStarts: "2026-07-24",
  removeAfter: "2026-10-01",
  replacement:
    "ordered `MsgContext.media` / `InboundMediaFacts[]`; typed hook `media` and `originalMedia`; `Attachment*` template variables; and `openclaw/plugin-sdk/media-local-roots`; retain until a clean published-plugin artifact sweep verifies that the legacy media surfaces have no readers",
  docsPath: "/plugins/sdk-migration#media-legacy-projection",
  surfaces: [
    "MsgContext MediaPath/MediaUrl/MediaType and plural/staging fields",
    "openclaw/plugin-sdk/agent-media-payload",
    "ChannelInboundMediaPayload and buildChannelInboundMediaPayload",
    "MediaPayload and buildMediaPayload",
    "message hook mediaPath/mediaUrl/mediaType and plural/original metadata aliases",
    "MediaPath/MediaUrl/MediaType/MediaDir template variables",
  ],
  diagnostics: [
    "TypeScript @deprecated annotations naming the facts-first replacement",
    "plugin boundary report compatibility inventory with the approved removeAfter date",
    "SDK, hook, and media template migration documentation",
  ],
} as const satisfies PluginCompatRecord;
