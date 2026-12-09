import {
  discardExposedChannelLinkCode,
  takeChannelLinkCode,
} from "../../gateway/channel-link-codes.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/account-id.js";
import { UserChannelIdentityConflictError } from "../../state/user-channel-identities.js";
import { changeCanonicalUserChannelIdentity } from "../../state/user-channel-identity-operations.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import type { ReplyPayload } from "../reply-payload.js";
import { readVerifiedChannelRequester } from "../requester-profile.js";
import type { FinalizedRuntimeMsgContext } from "../templating.js";

type ChannelLinkCodeResult = { handled: false } | { handled: true; reply: ReplyPayload };

const reply = (text: string): ChannelLinkCodeResult => ({ handled: true, reply: { text } });

/** Redeem a Control UI link code sent in a direct message; it never reaches the agent. */
export async function tryRedeemChannelLinkCode(
  ctx: FinalizedRuntimeMsgContext,
): Promise<ChannelLinkCodeResult> {
  if (ctx.ChatType !== "direct") {
    discardExposedChannelLinkCode(ctx.commandText);
    return { handled: false };
  }
  const channelId = ctx.OriginatingChannel;
  const accountId = ctx.AccountId ?? DEFAULT_ACCOUNT_ID;
  const requester = readVerifiedChannelRequester(ctx);
  if (
    !channelId ||
    !requester ||
    !ctx.SenderId?.trim() ||
    ctx.SenderIsBot === true ||
    ctx.InternalTurnSource !== undefined ||
    isInternalMessageChannel(ctx.Provider) ||
    (ctx.InputProvenance && ctx.InputProvenance.kind !== "external_user")
  ) {
    return reply(
      "This channel can't verify your account for linking. Ask your Gateway administrator to link it.",
    );
  }
  const target = takeChannelLinkCode(ctx.commandText, { channelId, accountId });
  if (!target) {
    return reply(
      "That link code is invalid or expired for this channel account. Check that you're messaging the account selected in your profile, or create a new code.",
    );
  }
  if (requester.profileId !== null) {
    return reply(
      requester.profileId === target.profileId
        ? "This account is already linked to your profile."
        : "This account is already linked to another profile. Remove that link first or contact your administrator.",
    );
  }
  try {
    await changeCanonicalUserChannelIdentity("link", target.profileId, {
      channelId,
      accountId,
      senderId: ctx.SenderId,
    });
  } catch (error) {
    return reply(
      error instanceof UserChannelIdentityConflictError
        ? "This account is already linked to another profile. Remove that link first or contact your administrator."
        : "Linking didn't complete. Create a new code from your profile and try again.",
    );
  }
  return reply(
    "Linked this account to your profile. You can remove the link from your profile in the Control UI.",
  );
}
