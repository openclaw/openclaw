import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enAccess = {
  accessPage: {
    role: "Role",
    people: "People",
    members: "Members",
    joinAs: "Will join as {name}",
    linkedNode: "Linked to an owner device",
    linkedNodeRemoval:
      "This device stops running tools for the claw but stays signed in. Turn tools on again from that device to reconnect it.",
    linkedNodeReview:
      "This node replaces tool access for its linked owner device. Removing that device also disconnects this node.",
    noMembers: "No members to show.",
    changeRole: "Change role",
    yourDevices: "Your devices",
    memberDevicesLabel: "{name}'s devices",
    currentDevice: "This device",
    enrolled: "Added {date}",
    allAccess: "All remote access",
    requestGone: "This join request is no longer available.",
    invitations: "Invitations",
    revokeInvite: "Revoke invitation",
    inviteExpiry: "{role} · expires {date}",
    requestIdentity: "Account: {account} · Device: {device}",
    compareMember:
      "Compare this code with the person you invited. Approve only if the account and code match.",
    compareNode: "Compare the entire code with the node’s terminal. Approve only if they match.",
    deny: "Deny",
    approveMatching: "Codes match — approve",
    kitSave: "Save recovery kit",
    kitReplace: "Get a new recovery kit",
    kitReplaceEffect: "Your old kit stops working.",
    kitClear: "Turn off recovery kit",
    kitClearEffect: "Your kit stops working, and you won’t have one until you make a new one.",
    kitClearMemberEffect:
      "Their kit stops working, and they won’t have one until they make a new one.",
    kitClearConfirm: "Turn off this recovery kit",
    kitBrowserHandoff:
      "To save a recovery kit or get a new one, open {hostname} in a browser approved for your account. Go to People → Remote access → Your devices.",
    kitHelp: "Use your kit to add a device without waiting for approval.",
    kitMisuse: "If someone else used your recovery kit, removing the device isn’t enough.",
    kitMisuseWhat: "What to do",
    kitMisuseOwner:
      "Reset remote access on the computer that runs this claw. Until then, the kit still works.",
    kitMisuseMember:
      "Get a new recovery kit first, or turn yours off, so the old one stops working. Then remove the device, or ask the claw’s owner to.",
    deviceRequests: "Waiting for your approval",
    deviceRequestOwn: "A new device wants to use your account",
    deviceRequestMember: "{name} wants to use a new device",
    deviceRequestCompare: "Compare its code before you approve. Expires at {time}.",
    deviceRequestReview: "Review request",
    deviceRequestFailed: "The code check didn’t open. Try again, or reload the page.",
    kitFailed: "The kit could not be registered. Check your account and start again.",
    kitPopup: "Allow pop-ups for this claw to save your recovery kit.",
    kitRegistered: "Your new recovery kit is ready to use.",
    administrator: "Administrator access",
    noAdministrator: "No administrator access",
    invitedAccess: "Only sessions they’re invited to · Can be invited up to {level}",
    invitedPermission: "Participant permission: {mode}",
    permissions: {
      "read-only": "Read only",
      guarded: "Guarded",
      workspace: "Workspace",
      full: "Full",
    },
    invitationLevels: {
      read: "Read",
      suggest: "Suggest",
      send: "Send",
    },
    sessions: {
      invited: "Only sessions they’re invited to",
      none: "No access to other people's sessions",
      view: "Read other people's sessions",
      suggest: "Read and suggest changes to other people's sessions",
      write: "Read and change other people's sessions",
    },
    sandboxRequired: "Sandbox required",
    ownSandboxRequired: "Sandbox required for their own sessions",
    sandboxInherited: "Sandbox follows agent settings",
    sandboxNotReady: "Required sandbox unavailable",
    sandboxNeeded: "The {role} role needs a sandbox.",
    sandboxEngineUnavailable: "OpenClaw can’t check this role’s sandbox with {engine}.",
    sandboxImageMissing: "The image this role needs to start its sandbox is missing.",
    sandboxAskBody: "OpenClaw can set this up for you.",
    sandboxAsk: "Ask OpenClaw to set it up",
    sandboxAsked:
      "OpenClaw is working on this in the chat beside this page. When it's done, check again to invite people with this role.",
    sandboxAskFailed: "Couldn't start a chat with OpenClaw. Try again.",
    sandboxCheckAgain: "Check again",
    codeModeOff: "Guests can't use Code Mode with {agent} yet",
    codeModeOffBody:
      "{agent} runs code directly on this computer, so guests can't use Code Mode. Switch {agent} to the sandboxed runner to let them.",
    codeModeOffBodyPlural:
      "{agents} run code directly on this computer, so guests can't use Code Mode. Switch them to the sandboxed runner to let guests use it.",
    codeModeRunnerUnavailable:
      "The sandboxed runner isn't available on this Gateway, so guests can't use Code Mode here.",
    codeModeDetails: "Details",
    codeModeSwitch: "Turn on for guests…",
    codeModeSwitchTitle: "Let guests use Code Mode?",
    codeModeSwitchBody:
      "{agent} will run code in a sandbox (QuickJS) instead of directly on this computer. Your replies work the same way. Takes effect from the next reply.",
    codeModeSwitchBodyPlural:
      "{agents} will run code in a sandbox (QuickJS) instead of directly on this computer. Your replies work the same way. Takes effect from the next reply.",
    codeModeSwitchShowChange: "Show config change",
    codeModeSwitchConfirm: "Turn on",
    codeModeSwitching: "Turning on…",
    codeModeSwitchFailed: "The config wasn't saved. Try again.",
    codeModeSwitchQuickjsUnavailable:
      "The sandboxed runner isn't available on this Gateway, so nothing changed.",
    codeModeSwitchCheckFailed:
      "OpenClaw couldn't check QuickJS before saving, so nothing was saved. Try again.",
    codeModeSwitchAgentsChanged:
      "These agents changed since this page loaded. Close this and check again before switching.",
    noRoles:
      "No roles are defined on this claw. Add a role in gateway.roles.definitions before inviting someone.",
    invalidRoleName:
      "You can’t invite someone with this role because of its name. Choose another role, or have this role renamed in the config file to 1–64 characters (a–z, 0–9, hyphens, or underscores), starting with a letter.",
    noUsableRoles:
      "No roles have a valid member role name. Use 1–64 lowercase letters, digits, - or _, starting with a letter, in gateway.roles.definitions.",
    adminConfirm:
      "The {role} role has administrator access. Administrators can change Gateway settings, manage devices and approvals, and access connected services. Only invite someone you trust with this claw.",
    adminInvite: "Confirm administrator invite",
    cancel: "Cancel",
    blocked: "Blocked",
    undefinedRole:
      "The role {role} is not defined on this claw. An administrator can assign another role in Settings → Team → Roles to restore access.",
    yourRole: "Your role: {role}",
  },
} satisfies TranslationMap;

export const registerAccessEnglish = Object.assign(
  () => Object.assign(en.accessPage, enAccess.accessPage),
  { catalog: enAccess },
);
