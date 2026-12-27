import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { SILENT_REPLY_TOKEN, isSilentReplyText } from "../../auto-reply/tokens.js";
import {
  resolveCurrentMessageActionDiscoverySteps,
  runMessageActionDiscoveryAsync,
  type PreparedMessageToolCatalog,
} from "../../channels/plugins/message-action-discovery.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseControlParam } from "../../infra/outbound/message-action-params.js";
import type { SendPayloadParts } from "../../infra/outbound/message-action-send-payload.js";
import { buildMessagePayload } from "../../infra/outbound/message-action-send.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { readToolStringParam } from "./common.js";
import { MessageToolSchema } from "./message-tool-schema.js";

export const NO_REPLY_SEND_SUPPRESSION_REASON = "no_reply_control_token";

const CORE_MESSAGE_TOOL_PARAMS: ReadonlySet<string> = new Set(
  Object.keys(MessageToolSchema.properties),
);
const SILENT_REPLY_TOKEN_LOWER = SILENT_REPLY_TOKEN.toLowerCase();
// Some channel handlers read another body field before message (Telegram content, Feishu text),
// so real text in one of these leaves the send to the sender. Caption is not listed: every
// handler reads a non-empty message before caption, so a caption beside the token is never sent.
const SEND_TEXT_FIELDS = ["message", "text", "content", "SendMessage"] as const;

type NoReplySendRoute = {
  cfg: OpenClawConfig;
  channel?: string;
  preparedMessageToolCatalog?: PreparedMessageToolCatalog;
};

function mayCarrySilentReplyText(args: Record<string, unknown>): boolean {
  return Object.values(args).some(
    (value) => typeof value === "string" && value.toLowerCase().includes(SILENT_REPLY_TOKEN_LOWER),
  );
}

function hasNonTokenText(args: Record<string, unknown>): boolean {
  return SEND_TEXT_FIELDS.some((field) => {
    const value = args[field];
    return typeof value === "string" && value.trim() !== "" && !isSilentReplyText(value);
  });
}

function hasStructuredValue(value: unknown): boolean {
  return typeof value === "object" && value !== null && Object.keys(value).length > 0;
}

function hasChannelPreparedArgument(args: Record<string, unknown>): boolean {
  return Object.entries(args).some(
    ([key, value]) =>
      key !== "components" && !CORE_MESSAGE_TOOL_PARAMS.has(key) && hasStructuredValue(value),
  );
}

// Only a channel that describes its send action without a components argument is known to ignore
// it. A missing channel or description leaves the send to the sender.
async function channelIgnoresComponents(route: NoReplySendRoute): Promise<boolean> {
  const discovered = await runMessageActionDiscoveryAsync(
    resolveCurrentMessageActionDiscoverySteps(route, { includeActions: true, includeSchema: true }),
  );
  return (
    discovered !== null &&
    discovered.actions.includes("send") &&
    !discovered.schemaContributions.some((entry) => Object.hasOwn(entry.properties, "components"))
  );
}

export async function isNoReplyOnlySend(
  args: Record<string, unknown>,
  route: NoReplySendRoute,
): Promise<boolean> {
  if (
    !mayCarrySilentReplyText(args) ||
    hasNonTokenText(args) ||
    readToolStringParam(args, "buffer", { trim: false }) ||
    hasChannelPreparedArgument(args)
  ) {
    return false;
  }
  // MCP transports can hand Discord's components over as a JSON string, which Discord parses.
  if (
    hasStructuredValue(parseControlParam(args.components)) &&
    !(await channelIgnoresComponents(route))
  ) {
    return false;
  }
  let prepared: SendPayloadParts;
  try {
    prepared = await buildMessagePayload({
      actionParams: { ...args },
      input: { cfg: route.cfg, action: "send", params: args, actionOrigin: "message-tool" },
    });
  } catch {
    return false;
  }
  return (
    isSilentReplyText(prepared.message) &&
    !hasReplyPayloadContent({ ...prepared.payload, text: undefined }) &&
    !getReplyPayloadMetadata(prepared.payload)?.tts?.text
  );
}
