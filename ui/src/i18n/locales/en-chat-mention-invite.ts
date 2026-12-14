import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const restartInvitation = "Close this dialog and start a new invitation from the @ menu";

const catalog = {
  chat: {
    mentions: {
      inviteTitle: "Invite someone new",
      inviteBody:
        "They get a link to join this claw. Once you approve them, they see this conversation and your mention.",
      inviteOwnerOnly: "Only an owner browser can invite people. Use an approved owner browser.",
      inviteEmail: "Email address to invite",
      inviteEmailPlaceholder: "name@example.com",
      inviteCreate: "Create invite link",
      inviteConfirmAdmin: "Invite as administrator",
      inviteExistingMember:
        "{name} is already a member of this claw. Close this and mention them from the list instead, or create a new link anyway.",
      inviteAnyway: "Create a new link anyway",
      inviteCreated: "Invite link for {email}",
      inviteCopy: "Copy link",
      inviteRetry: "Retry invitation for {email}",
      inviteRoleUnavailable: `This role changed or is no longer available. ${restartInvitation}.`,
      inviteUnavailable: `This invitation is no longer available. ${restartInvitation} if you still need a link.`,
      inviteRecoveryUnsupported:
        "This version of OpenClaw can’t recover invitation links. Keep this dialog open while you update OpenClaw on the computer running this claw.",
      inviteShare:
        "Send this link privately. Anyone with it can request access, but only you can approve them. It expires {date}.",
      inviteMention: "Mention them",
      inviteNotMentionable:
        "The invite is ready, but they can't be mentioned in this conversation. Their role or this conversation doesn't allow invited people.",
    },
  },
} satisfies TranslationMap;

export const registerChatMentionInviteEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
