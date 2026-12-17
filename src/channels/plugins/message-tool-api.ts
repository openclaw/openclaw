import { loadOptionalBundledChannelPublicArtifact } from "./optional-public-artifact.js";
import type { ChannelMessageActionAdapter } from "./types.public.js";

export type ChannelMessageToolDiscoveryAdapter = Pick<
  ChannelMessageActionAdapter,
  "describeMessageTool" | "describeMessageToolAsync"
>;

export function resolveBundledChannelMessageToolDiscoveryAdapter(
  channelId: string,
): ChannelMessageToolDiscoveryAdapter | undefined {
  const api: Partial<ChannelMessageToolDiscoveryAdapter> | undefined =
    loadOptionalBundledChannelPublicArtifact({
      channelId,
      artifactBasename: "message-tool-api.js",
    });
  const describeMessageTool = api?.describeMessageTool;
  if (typeof describeMessageTool !== "function") {
    return undefined;
  }
  return { describeMessageTool, describeMessageToolAsync: api?.describeMessageToolAsync };
}
