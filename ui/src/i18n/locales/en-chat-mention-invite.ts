import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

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
      inviteCreated: "Invitation for {email}",
      inviteCopy: "Copy link",
      inviteShare: "Send this link privately so they can ask to join. It expires {expiry}.",
      inviteOffline: "Reconnect to check this invitation.",
      inviteWaiting: "Their request is waiting for approval.",
      inviteApproved: "Their request was approved.",
      inviteDenied: "This invitation was denied.",
      inviteExpired: "This invitation has expired.",
      inviteUnavailable: "This invitation is no longer available.",
      inviteLookupFailed: "Could not check whether you can mention this person. Try again.",
      inviteRefreshFailed: "Could not update this invitation. Try again.",
      inviteMention: "Mention them",
      inviteNotMentionable: "This person is not available to mention in this conversation.",
    },
  },
} satisfies TranslationMap;

export const registerChatMentionInviteEnglish = Object.assign(() => mergeCatalog(en, catalog), {
  catalog,
});
