import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enAccess = {
  accessPage: {
    role: "Role",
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
    codeModeOff: "Guests on {agents} won't get Code Mode.",
    codeModeNodeBody:
      "Code Mode runs in the Gateway process under Node, so OpenClaw turns it off for invited people. QuickJS gives guests Code Mode and lets their turns share the owner's prompt cache.",
    codeModeQuickjsUnavailable: "QuickJS is selected for {agent} but can't load: {detail}",
    codeModeSwitch: "Switch to QuickJS…",
    codeModeSwitchTitle: "Switch to QuickJS",
    codeModeSwitchBody: "OpenClaw will make this change to the Gateway config:",
    codeModeSwitchActivation:
      "Whether Code Mode is on stays as it is. The change applies to future replies.",
    codeModeSwitchConfirm: "Switch to QuickJS",
    codeModeSwitching: "Switching…",
    codeModeSwitchFailed: "The config wasn't saved. Try again.",
    codeModeQuickjsCannotLoad:
      "QuickJS can't load on this Gateway, so switching isn't offered and these agents keep Node: {detail}",
    codeModeSwitchQuickjsUnavailable:
      "QuickJS can't load on this Gateway right now, so nothing was saved and your agents keep Node. Close this to see why.",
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
