import { mergeCatalog } from "../lib/merge-catalog.ts";
import type { TranslationMap } from "../lib/types.ts";
import { registerChatSessionEnglish } from "./en-chat-session.ts";
import { registerSessionPeopleEnglish } from "./en-session-people.ts";
import { en } from "./en.ts";

const catalog = {
  chat: {
    composer: {
      inviteAs: "Invite {name}",
      inviteLevel: "Invitation level for {name}",
      inviteRead: "Can read",
      inviteSuggest: "Can suggest",
      inviteSend: "Can send",
    },
    sessionSuggestions: {
      more: "+{count} more",
      sendNow: "Send {author}'s suggestion now",
      queue: "Queue {author}'s suggestion",
      edit: "Edit {author}'s suggestion",
      dismiss: "Dismiss {author}'s suggestion",
      typing: "{name} is typing…",
      typingMany: "{names} are typing…",
      typingSeveral: "Several people are typing…",
      typingOthers: "{count} others",
      otherCollaborators: "Other collaborators",
      typingDraftState: "is typing…",
      pausedDraftState: "Draft",
      state: {
        pending: "Pending",
        accepted: "Accepted",
        dismissed: "Dismissed",
      },
    },
    sessionSharing: {
      sharedDescription: "Everyone with access can send",
      readOnlyDescription: "Others can only read",
      suggestDescription: "Others suggest for approval",
      draftDescription: "Creator and admins only",
      linkSharing: "Link sharing",
      anyoneWithLink: "Anyone with the link",
      publicLinkDescription: "Anyone can read without signing in.",
      linkUnavailable: "Link unavailable",
      permissions: "Permissions",
      canRead: "Can read",
      canSuggest: "Can suggest",
      canSend: "Can send",
      searchPeople: "Search people…",
      closeSearch: "Close search",
      noPeopleFound: "No people found.",
      visibility: "Visibility",
      publishDraft: "Publish draft",
      noPeople: "No paired people yet.",
      publicAccess: "Public access",
      notPublic: "Only signed-in people with access can view this session.",
      enablePublicAccess: "Enable public access…",
      disablePublicAccess: "Disable public access",
      copyPublicLink: "Copy public link",
      publicConfirmTitle: "Make this session public?",
      publicConfirmMessage:
        "Anyone with the public link can read existing and future conversation text, including all messages, agent replies, and progress, plus tool names, short argument summaries, and images without signing in.\n\nReasoning, tool-result text, and private dashboards stay hidden. Image contents are not redacted. Review for private information before sharing; disabling access cannot recall downloaded copies.",
      publicConfirmEnable: "Make public",
      publicEnabled: "Public access enabled. Copy the public link from session sharing.",
      publicDisabled: "Public access disabled.",
      workStopUnconfirmed:
        "Access updated. Some previously started commands may still be running. Check the paired worker in Devices.",
      toolGrantsHeading: "Allowed for this session",
      toolGrantBy: "allowed by {name}",
      revokeToolGrant: "Revoke",
      revokeToolGrantLabel: "Revoke {tool} for {name}",
      makeToolGrantsPermanent: "Make permanent…",
      makeToolGrantsPermanentLabel: "Make {name}’s session tools permanent with a role",
    },
  },
} satisfies TranslationMap;

export const registerChatSessionSharingEnglish = Object.assign(
  () => {
    registerChatSessionEnglish();
    registerSessionPeopleEnglish();
    mergeCatalog(en, catalog);
  },
  { catalog },
);
