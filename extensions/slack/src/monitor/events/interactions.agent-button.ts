import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveSlackReplyToMode } from "../../account-reply-mode.js";
import { resolveSlackAccount } from "../../accounts.js";
import { resolveSlackChannelConfig } from "../channel-config.js";
import { resolveSlackChatType } from "../channel-type.js";
import type { SlackMessageHandler } from "../message-handler.js";
import type { SlackBlockActionContext } from "./interactions.block-actions.context.js";

/**
 * Delivers an agent-authored button tap that no plugin handled as the tapper's reply in
 * that conversation. Slack's message owner admits it as their typed text would be,
 * addressed to the bot. action_ts names the tap, so a redelivery dedupes as one message.
 * `onAdmitted` runs once the owner has admitted the tap, before the turn starts.
 *
 * Resolves true when the message owner refused the tap without telling the tapper, and
 * undefined when the tap could not be delivered.
 */
export async function deliverSlackAgentButtonTap(params: {
  action: SlackBlockActionContext;
  auth: { channelType?: "im" | "mpim" | "channel" | "group"; channelName?: string };
  text: string;
  senderAuthentication: "verified" | "asserted";
  handleSlackMessage: SlackMessageHandler;
  onAdmitted: () => Promise<void>;
}): Promise<boolean | undefined> {
  const { ctx, eventScope, parsed } = params.action;
  if (!parsed.channelId) {
    return undefined;
  }
  // Slack threads a reply under the source message when the conversation's reply mode
  // is on. A tap has no message of its own, so the button's message anchors it.
  const isRoom = params.auth.channelType === "channel" || params.auth.channelType === "group";
  const replyToMode =
    (isRoom
      ? resolveSlackChannelConfig({
          teamId: eventScope?.teamId ?? ctx.teamId,
          allowUnscoped: ctx.installationIdentity?.kind !== "enterprise",
          channelId: parsed.channelId,
          channelName: params.auth.channelName,
          channels: ctx.channelsConfig,
          channelKeys: ctx.channelsConfigKeys,
          defaultRequireMention: ctx.defaultRequireMention,
          allowNameMatching: ctx.allowNameMatching,
        })?.replyToMode
      : undefined) ??
    resolveSlackReplyToMode(
      resolveSlackAccount({ cfg: ctx.cfg, accountId: ctx.accountId }),
      resolveSlackChatType(params.auth.channelType ?? "channel"),
    );
  const threadTs = parsed.threadTs ?? (replyToMode === "off" ? undefined : parsed.messageTs);
  try {
    return await params.handleSlackMessage(
      {
        type: "message",
        channel: parsed.channelId,
        user: parsed.userId,
        text: params.text,
        ts: normalizeOptionalString(parsed.typedActionWithText.action_ts),
        ...(threadTs ? { thread_ts: threadTs } : {}),
      },
      {
        source: "block_action",
        wasMentioned: true,
        senderAuthentication: params.senderAuthentication,
        eventScope,
        awaitDispatch: true,
        // An interaction is not a durable ingress row, so adoption has nothing to settle.
        // The owner calls onSessionRouted after its gate admits the message and before
        // the turn runs: the tapper sees the button change without waiting for the reply.
        turnAdoptionLifecycle: {
          admission: "exclusive",
          abortSignal: new AbortController().signal,
          onAdopted: () => {},
          onDeferred: () => {},
          onAbandoned: () => {},
          onSessionRouted: params.onAdmitted,
        },
      },
    );
  } catch (error) {
    ctx.runtime.error?.(`slack:interaction agent button failed: ${formatErrorMessage(error)}`);
    return undefined;
  }
}
