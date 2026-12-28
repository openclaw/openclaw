import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enRoles = {
  rolesPage: {
    title: "Roles",
    editHint:
      "Role edits take effect when you select Save. People whose access changes reconnect automatically.",
    adminOnly:
      "Only administrators can manage roles. Ask an administrator to give you a role with Gateway admin access. If nobody can, run openclaw config unset gateway.roles.default on the Gateway host to stop applying roles to everyone.",
    loading: "Loading roles…",
    loadFailed: "Couldn’t load roles.",
    peopleLoadFailed: "Couldn’t load who has each role.",
    deleteSelfNeedsAdmin:
      "You have this role. Move people to a role with administrator access, or you would lose access before the role is deleted.",
    empty:
      "No roles yet. Without roles, everyone who signs in has the access their connection grants.",
    newPeople: "New people",
    defaultRole: "Role for people without one",
    defaultRoleDescription:
      "Anyone who signs in without an assigned role or GitHub mapping gets this role.",
    defaultRoleNone: "None (roles not enforced)",
    enableDefaultTitle: "Turn on roles for everyone",
    enableDefaultDescription:
      "People without an assigned role or GitHub mapping get {role}, and their connections reconnect. Choose who stays an administrator first.",
    enableDefaultAdmins: "Keep these people as administrators ({role})",
    enableDefaultCreateAdmin:
      "Keep these people as administrators: a {role} role with full access will be created",
    enableDefaultYou: "You → {role}",
    enableDefaultNoAdminRole:
      "No role here can manage roles, and the names admin and administrator are taken. Create a role with Gateway admin access first.",
    enableDefaultSave: "Turn on roles",
    enableDefaultSaving: "Turning on roles…",
    githubMappings: "GitHub mappings",
    githubMappingsDescription: "Roles given to GitHub logins before their first sign-in.",
    githubMappingsCount: "{count} logins",
    rolesHeading: "Roles",
    newRole: "New role",
    defaultBadge: "Default",
    adminBadge: "Admin",
    peopleCount: "{count} people",
    peopleCountOne: "1 person",
    back: "Roles",
    duplicate: "Duplicate",
    assignPeople: "Assign people",
    summaryTitle: "What this role allows",
    summaryDescription:
      "Session modes, the agent’s tool policy and sandboxes can narrow this further.",
    ownSessions: "In their own sessions",
    othersSessions: "In other people’s sessions",
    summaryStart: "Start sessions with {agents}",
    summaryAnyAgent: "any agent",
    summaryNoAgents: "no agents",
    summaryCannotStart: "Can’t start sessions",
    summarySandboxed: "Every session runs in their own sandbox",
    summaryInheritSandbox: "Sessions follow the agent’s sandbox setting",
    summaryAdmin: "Change Gateway settings, roles and secrets",
    summaryNone: "Can’t see anyone else’s sessions, even when invited",
    summaryInvited: "See a session only after someone invites them",
    summaryInvitedAccess: "Each invitation can give them up to {access}",
    summaryInvitedTurns: "Their turns run with {permission} permission and {count} tools",
    summaryView: "Read every session, never send",
    summaryReadAll: "Read every session",
    summaryInvitationsUpTo: "Invitations up to {access}",
    summarySuggest: "Read every session and suggest messages",
    summaryWrite: "Work in anyone’s session, like its owner",
    summaryPrivate: "Drafts and incognito sessions stay private",
    peopleHeading: "People with this role",
    peopleEmpty: "Nobody has this role.",
    sourceAssigned: "Assigned",
    sourceGithubLogin: "GitHub mapping",
    sourceDefault: "Default role",
    sessionsHeading: "Sessions",
    others: "Other people’s sessions",
    sandbox: "Sandbox their own sessions",
    sandboxRequired:
      "Sessions they start always run in a sandbox of their own. Sessions they’re invited to keep that session’s setup.",
    sandboxInherit: "Sessions they start follow the agent’s sandbox setting.",
    agents: "Agents",
    agentsDescription: "Which agents they can start sessions with and run.",
    allAgents: "All agents, including ones added later",
    invitedHeading: "When invited to a session",
    invitedDescription:
      "Applies only in sessions someone invites them to. The session’s own mode and sandbox still apply.",
    invitedUnused:
      "These settings apply when Other people’s sessions is “Only when invited”, “Read all” or “Suggest in all”.",
    invitations: "Invitations can raise their access",
    invitationsDescription:
      "In sessions someone invites them to, they get the invitation’s level instead of their usual access.",
    maxInvitedAccess: "Most an invitation can give them",
    maxInvitedAccessDescription: "Each invitation picks a level up to this one.",
    invitedPermission: "Agent permission on their turns",
    invitedPermissionDescription: "Never more than the session’s own mode.",
    tools: "Tools on their turns",
    toolsDescription:
      "{count} tools. The agent’s own tool policy and each tool’s checks still apply.",
    toolsDefault: "Default tools",
    toolsCustom: "Only these tools",
    toolsDefaultHint:
      "Every default participant tool, including defaults added by later OpenClaw versions.",
    toolsCustomHint: "Exactly the tools you tick. Later defaults won’t be added.",
    toolAdded: "Added",
    toolsLockedHint:
      "Tools that act as the agent or owner, such as sending channel messages, changing Gateway settings or reaching other sessions, are never available to someone invited into a session.",
    execWarning:
      "Not an operating-system sandbox. Unless the session runs in a sandbox, a command can reach anything the Gateway’s user can.",
    publishWarning:
      "Publishes through the Gateway’s shared GitHub account, credited to this person.",
    scopesHeading: "Gateway permissions",
    scopesDescription: "The most this role can do anywhere. Each connection can hold less.",
    adminWarning:
      "Administrators can change any role, including their own, and session limits don’t apply to them.",
    removeHeading: "Remove role",
    deleteRole: "Delete this role",
    deleteDefault: "This is the role for people without one. Choose another default first.",
    deletePeople: "Its {count} people move to a role you choose first.",
    deleteNobody: "Nobody has this role.",
    delete: "Delete",
    unsaved: "Unsaved changes",
    unsavedReconnect: "Saving reconnects {count} people with this role.",
    unsavedReconnectOne: "Saving reconnects 1 person with this role.",
    unsavedNobody: "Nobody has this role yet.",
    discard: "Discard",
    save: "Save",
    saving: "Saving…",
    saved: "Role saved.",
    saveFailed: "Couldn’t save the role.",
    issueNoAgents:
      "Select at least one agent. People with this role can’t start sessions or run agents without one.",
    issueNoScopes:
      "Select at least one Gateway permission. People with this role can’t connect without one.",
    issuesTitle: "Fix this before saving",
    errors: {
      changed:
        "Someone changed this role after you opened it. Reload to see their change; your edits are kept until you discard them.",
      exists: "A role with that name already exists.",
      missing: "OpenClaw couldn’t find this role.",
      default: "The default role can’t be deleted. Choose another default first.",
      invalid: "Check the highlighted settings.",
    },
    reload: "Reload",
    createTitle: "New role",
    createDescription: "Start from a preset. You can change every setting afterwards.",
    name: "Role name",
    nameHint: "Lowercase letters, digits, - or _, starting with a letter. People see this name.",
    nameInvalid:
      "Start with a lowercase letter (a–z). Use 1–64 characters: a–z, 0–9, hyphens, or underscores.",
    create: "Create role",
    presetGuest: "Guest",
    presetGuestDescription: "Only sessions they’re invited to, up to Send. Always sandboxed.",
    presetOperator: "Operator",
    presetOperatorDescription: "Works in any session. No Gateway settings.",
    presetAdmin: "Administrator",
    presetAdminDescription: "Everything, including Gateway settings and roles.",
    presetBlank: "Minimal",
    presetBlankDescription: "Reads only their own sessions. Add what they need.",
    duplicateTitle: "Duplicate {role}",
    duplicateDescription: "Copies every setting. Change what differs afterwards.",
    moveToCopy: "Move people to the copy (optional)",
    moveHint: "Moved people reconnect with the new role. Everyone else keeps theirs.",
    assignTitle: "Assign people to {role}",
    assignDescription: "Each person you pick reconnects with this role.",
    searchPeople: "Search people",
    alreadyHasRole: "Already {role}",
    assign: "Assign",
    assignCount: "Assign {count}",
    assignFailed: "Couldn’t confirm the role assignment for {name}.",
    retryAssign: "Retry assignment",
    createdNotAssigned:
      "{role} was created, but not everyone you chose has it yet. Retry, or close and use Assign people on {role}.",
    permanentTitle: "Make {name}’s tools permanent",
    permanentDescription:
      "Copies {role}, {name}’s current role, and adds the tools they were allowed in a session. Change other settings afterwards.",
    permanentDescriptionNoRole:
      "Copies {name}’s current role and adds the tools they were allowed in a session.",
    permanentLoading: "Loading people…",
    permanentUnknownPerson:
      "This person isn’t in the people list anymore, so their role can’t be copied.",
    permanentNoRole: "{name} has no role to copy. Turn on roles or assign them one first.",
    permanentTools: "Tools added on their invited turns",
    permanentAssign: "Assign the new role",
    permanentSubmit: "Create a role for {name}",
    permanentAddSubmit: "Add {tools} to {name}’s role",
    permanentDescriptionInPlace:
      "Only {name} has {role}, so the tools they were allowed in a session are added to it. Every other setting stays the same.",
    permanentClearsHint:
      "Once the role includes these tools, {name}’s matching allowances in this session are removed. Work they have running isn’t interrupted.",
    permanentClearFailed:
      "Role updated; session allowances couldn’t be removed. Retry, or revoke them in Session details.",
    permanentRetryClear: "Retry removing allowances",
    deleteTitle: "Delete {role}?",
    deleteMoveTo: "Move its people to",
    deleteLast: "At least one role must remain. Create another role before deleting this one.",
    deleteChooseReplacement: "Choose a replacement role",
    deleteMappings: "{count} GitHub mappings point at this role. They move too.",
    deleteConfirm: "Move people and delete",
    cancel: "Cancel",
  },
  rolesScopes: {
    sessionsRead: {
      label: "Read sessions they can access",
      description: "Open, search and follow sessions this role can see.",
    },
    sessionsWrite: {
      label: "Work in sessions they can access",
      description: "Start sessions and send messages where the session rules allow it.",
    },
    questions: {
      label: "Answer agent questions",
      description: "Reply when an agent asks a person for input.",
    },
    approvals: {
      label: "Approve agent actions",
      description: "Approve or deny commands and plugin actions waiting for a person.",
    },
    talk: { label: "Talk mode", description: "Have voice conversations with agents." },
    talkSecrets: {
      label: "Talk settings with secrets",
      description: "Read Talk configuration including its credentials.",
    },
    read: {
      label: "See the whole Gateway",
      description: "Read every page: usage, channels, agents, logs and settings.",
    },
    write: {
      label: "Change everyday things",
      description: "Send messages, use tools and edit non-admin settings.",
    },
    cron: {
      label: "Manage their automations",
      description: "Create and edit automations they own.",
    },
    pairing: { label: "Pair devices", description: "Approve new browsers, phones and nodes." },
    shareRead: {
      label: "Read shared sessions",
      description: "Read sessions shared from another Gateway.",
    },
    shareSteer: {
      label: "Steer shared sessions",
      description: "Send into sessions shared from another Gateway.",
    },
    admin: {
      label: "Administer the Gateway",
      description: "Everything, including roles, Gateway settings, restarts and secrets.",
    },
  },
  rolesTools: {
    read: "Read files",
    write: "Write files",
    edit: "Edit files",
    apply_patch: "Apply patches",
    ls: "List folders",
    exec: "Run commands",
    process: "Manage running commands",
    sessions_spawn: "Start hidden helpers",
    sessions_yield: "Wait for helpers",
    github_publish: "Publish pull requests",
    skills_search: "Find skills",
    skills_read: "Read skills",
    web_search: "Web search",
    web_fetch: "Fetch web pages",
    tool_search: "Find tools",
    tool_describe: "Describe tools",
    dispatch_action: "Run discovered tools",
  },
  rolesOptions: {
    others: {
      none: {
        label: "Never",
        description: "Only their own sessions. Invitations don’t open anything.",
      },
      invited: {
        label: "Only when invited",
        description: "Other sessions stay hidden until someone invites them.",
      },
      view: {
        label: "Read all",
        description: "Can read every session, but can’t send or change one unless invited.",
      },
      suggest: {
        label: "Suggest in all",
        description: "Can read every session and suggest messages for the owner to send.",
      },
      write: { label: "Work in all", description: "Can work in anyone’s session, like its owner." },
    },
    access: {
      read: { label: "Read", description: "Follow along" },
      suggest: { label: "Suggest", description: "Propose messages" },
      send: { label: "Send", description: "Talk to the agent" },
    },
    permission: {
      readOnly: {
        label: "Read-only",
        description: "The agent can look but can’t change files or run commands that write.",
      },
      guarded: {
        label: "Ask first",
        description: "The session’s creator approves each command before it runs.",
      },
      workspace: {
        label: "Workspace",
        description:
          "Commands run after the reviewer checks them. Files stay in the session’s folder.",
      },
      full: { label: "Full", description: "No extra limit beyond the session’s own mode." },
    },
  },
} satisfies TranslationMap;

export const registerRolesEnglish = Object.assign(
  () => {
    Object.assign(en, enRoles);
  },
  { catalog: enRoles },
);
