import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enApprovals = {
  execApproval: {
    watcherApprovalScope:
      "Approval applies to this saved watcher. Source changes or reactivation may require approval again.",
    startWatcher: "Start watching",
    saveWatcher: "Save watcher change",
    cancelWatcher: "Cancel",
    scope: {
      standingGrant:
        'Always allow runs this exact command for "{automation}" without asking, until revoked (revocable)',
      jobTerm: "Job “{automation}” · Standing grant term: until revoked",
      jobTermDays: "Job “{automation}” · Standing grant term: {count} days (revocable)",
      standingGrantDays:
        'Always allow runs this exact command for "{automation}" without asking, for {count} days (revocable)',
      messageSend: "Sends to {count} recipient(s) via {target}",
      payment: "Pays {amount} {currency} to {target}",
      externalPost: "Posts externally to {target}",
      participantSessionGrant:
        "Allow for this session lets {participant} use {tool} on their later messages here, until revoked or the session is reset",
    },
    expiresIn: "expires in {time}",
    expired: "expired",
    execApprovalNeeded: "Command approval needed",
    pluginApprovalNeeded: "Plugin approval needed",
    requestedBySession: "Approval requested by session {session}",
    requestedDuringTurn: "For {name}’s turn",
    participantWaiting: "Waiting for the session creator’s approval.",
    pending: "{count} pending",
    morePending: "{count} more pending",
    reviewRequest: "Review approval from {agent}: {command}",
    reviewChange: "Review change",
    decisionRequest: "{decision}: {command}",
    allowOnce: "Allow once",
    alwaysAllow: "Always allow",
    alwaysAllowHere: "Always allow here",
    alwaysAllowForDay: "Always allow ({days} day)",
    alwaysAllowForDays: "Always allow ({days} days)",
    allowForSession: "Allow for this session",
    reviewOnly: en.execApproval.reviewOnly,
    viewOnly: "View only",
    offline: "Disconnected",
    gone: "Expired or no longer available",
    allowedAlways: "Always allowed",
    allowedForSession: "Allowed for this session",
    allowedForLaterRuns: "Allowed for later runs too",
    decisionNotSaved: "Your decision wasn’t saved. Choose again.",
    decisionUnconfirmed: "Couldn’t check whether your decision was saved.",
    decisionChecking: "Checking whether your decision was saved…",
    checkAgain: "Check again",
    deny: "Deny",
    details: "Details",
    showAllArguments: "Show all",
    showAllArgumentsFailed: "Couldn’t load the full arguments. Try again, or open Details.",
    requestDetails: "Request details",
    agentRunCommand: "{agent} wants to run a command",
    inSession: "in “{session}”",
    agentStartWatcher: "{agent} wants to start “{name}”",
    agentChangeWatcher: "{agent} wants to change “{name}”",
    labels: {
      host: "Runs on",
      thisComputer: "This computer",
      sandbox: "Sandbox",
      node: "Device",
      session: "Session",
      directory: "Directory",
      envOverrides: "Environment overrides",
      resolved: "Resolved",
      security: "Security",
      scope: "Scope",
      lastError: "Last error",
      ask: "Ask",
    },
  },
  approvalPage: {
    brandName: "OpenClaw",
    eyebrow: "Admin approval",
    loadingTitle: "Loading approval…",
    loadingDescription: "Checking the current approval state with the Gateway.",
    accessRequiredTitle: "Approval access required",
    accessRequiredDescription: "You don’t have permission to view approvals. Required scope:",
    unavailableTitle: "Couldn’t load approval",
    unavailableDescription:
      "Check the approval link and your access. Choose Open OpenClaw to go to chat.",
    connectionErrorTitle: "Disconnected",
    connectionErrorDescription: "Reconnect to review this approval and record a decision.",
    evidenceUnavailableTitle: "Complete request unavailable",
    evidenceUnavailableDescription:
      "Refresh to load the exact pending change before approving it. You can still deny this request.",
    retry: "Try again",
    execTitle: "Command approval",
    watcherTitle: "Watcher approval: {name}",
    watcherChangeTitle: "Watcher change: {name}",
    watcherLifetime:
      "If saved and enabled, this watcher runs after you leave this session, until stopped. It is configured to restart automatically after interruptions.",
    watcherAllowed:
      "This proposal was approved. Approval alone does not confirm that the change was saved or the watcher started. Check its current status in Automations.",
    watcherNotCreated: "This proposal did not create a watcher.",
    watcherNotChanged:
      "This proposal did not save the change. It did not stop or change the existing watcher.",
    pending: "Waiting for your decision",
    pendingDescription: "Review the request carefully. Only the first recorded decision applies.",
    creatorOnlyDecision: "Only the session creator can decide this request.",
    approvedHere: "Approved here",
    deniedHere: "Denied here",
    resolvedElsewhereDescription:
      "A decision was already recorded, either elsewhere or by an earlier attempt.",
    approved: "Approved",
    denied: "Denied",
    expired: "Expired",
    cancelled: "Canceled",
    allowedOnceDescription: "The operation was approved for this request only.",
    allowedAlwaysDescription: "The operation was approved with the always-allow decision.",
    allowedForSessionDescription:
      "The call was allowed, and this participant can use the tool on their later messages in this session.",
    deniedDescription: "This request is closed. It didn’t approve the action.",
    expiredDescription: "This approval request expired without a recorded decision.",
    cancelledDescription: "This approval request was canceled and can no longer be used.",
    summaryLabel: "Summary",
    commandLabel: "Command",
    requestLabel: "Request details",
    nodeLabel: "Device",
    expiresLabel: "Expires",
    resolvedLabel: "Resolved",
    actionsLabel: "Approval decisions",
    resolvingDecision: "Recording {decision}…",
    safeToClose: "You can close this page.",
    openControlUi: "Open OpenClaw",
  },
  standingGrants: {
    title: "Standing grants",
    description:
      "Always allow on an automation approval creates a standing grant for that exact command. Revoking it makes the next occurrence ask again.",
    historyTitle: "Approval history",
    empty: "No standing grants yet.",
    stateUntilRevoked: "Until revoked",
    stateExpiresIn: "Expires in {count}d",
    stateExpired: "Expired",
    stateRevoked: "Revoked",
    revoke: "Revoke",
    revoking: "Revoking…",
    columns: {
      uses: "Uses",
    },
  },
  approvalHistory: {
    loading: "Loading approval history…",
    loadingMore: "Loading…",
    loadMore: "Load more",
    empty: "No resolved approvals in the last 30 days.",
    offline: "Reconnect to load approval history.",
    invalidResponse: "Couldn’t load approval history. Try again.",
    unknown: "Unknown",
    fields: {
      kind: "Kind",
      source: "Source",
      session: "Session",
      resolver: "Resolver",
      reason: "Reason",
    },
    kinds: {
      exec: "Command",
      plugin: "Plugin",
      systemAgent: "System agent",
    },
    statuses: {
      allowed: "Allowed",
      denied: "Denied",
      expired: "Expired",
      cancelled: "Canceled",
    },
    decisions: {
      allowOnce: "Allow once",
      allowAlways: "Always allow",
      allowForSession: "Allow for this session",
    },
    reasons: {
      user: "User decision",
      timeout: "Timed out",
      malformedVerdict: "Approval response not accepted",
      noRoute: "No place to send the approval request",
      runAborted: "Reply stopped",
      gatewayRestart: "Gateway restart",
      storageCorrupt: "Storage corrupt",
    },
  },
} satisfies TranslationMap;

export const registerApprovalsEnglish = Object.assign(
  () => {
    Object.assign(en.approvalPage, enApprovals.approvalPage);
    Object.assign(en.standingGrants, enApprovals.standingGrants);
    Object.assign(en.approvalHistory, enApprovals.approvalHistory);
    const { labels, scope, ...execApproval } = enApprovals.execApproval;
    Object.assign(en.execApproval, execApproval);
    Object.assign(en.execApproval.labels, labels);
    Object.assign(en.execApproval.scope, scope);
  },
  { catalog: enApprovals },
);
