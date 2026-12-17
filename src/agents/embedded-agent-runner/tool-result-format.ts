import { isMarkdownCapableMessageChannel } from "../../utils/message-channel.js";
import type { RunEmbeddedAgentParams } from "./run/params.js";

/** The run's tool-result format: explicit, else markdown unless its channel is plain-text. */
export function resolveEmbeddedToolResultFormat(
  params: Pick<RunEmbeddedAgentParams, "toolResultFormat" | "messageChannel" | "messageProvider">,
): NonNullable<RunEmbeddedAgentParams["toolResultFormat"]> {
  const channelHint = params.messageChannel ?? params.messageProvider;
  return (
    params.toolResultFormat ??
    (!channelHint || isMarkdownCapableMessageChannel(channelHint) ? "markdown" : "plain")
  );
}
