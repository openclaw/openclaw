import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveSlackReplyToMode } from "../../account-reply-mode.js";
import { resolveSlackAccount } from "../../accounts.js";
import { resolveSlackChannelConfig } from "../channel-config.js";
import { resolveSlackChatType } from "../channel-type.js";
import type { SlackMessageHandler } from "../message-handler.js";
import type { SlackBlockActionContext } from "./interactions.block-actions.context.js";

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
  const repliesThread =
    replyToMode !== "off" ||
    (params.auth.channelType === "im" && !eventScope && (await ctx.isSlackAgentView()));
  const threadTs = parsed.threadTs ?? (repliesThread ? parsed.messageTs : undefined);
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
        turnAdoptionLifecycle: {
          admission: "exclusive",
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
