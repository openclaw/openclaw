import { asNullableRecord as asObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChannelStreamingConfig, TextChunkMode } from "../config/types.base.js";
import { asBoolean } from "../utils/boolean.js";

export type StreamingCompatEntry = { streaming?: unknown };

export function getChannelStreamingConfigObject(
  entry: StreamingCompatEntry | null | undefined,
): ChannelStreamingConfig | undefined {
  const streaming = asObjectRecord(entry?.streaming);
  return streaming ? (streaming as ChannelStreamingConfig) : undefined;
}

export function resolveChannelStreamingNativeTransport(
  entry: StreamingCompatEntry | null | undefined,
): boolean | undefined {
  return asBoolean(getChannelStreamingConfigObject(entry)?.nativeTransport);
}

export function resolveChannelStreamingChunkMode(
  entry: StreamingCompatEntry | null | undefined,
): TextChunkMode | undefined {
  const mode = getChannelStreamingConfigObject(entry)?.chunkMode;
  return mode === "length" || mode === "newline" ? mode : undefined;
}
