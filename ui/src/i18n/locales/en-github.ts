import type { TranslationMap } from "../lib/types.ts";
import { en } from "./en.ts";

const enGitHub = {
  sessionHovercard: {
    ariaLabel: en.sessionHovercard.ariaLabel,
    agentNotepad: "Task progress",
    linkedChannel: en.sessionHovercard.linkedChannel,
    viaAccount: "Via {account}",
    topicNumber: "Topic {id}",
    sessionParticipants: "In this session",
    chatKinds: {
      direct: "Direct chat",
      group: "Group chat",
      channel: "Channel",
      thread: "Thread",
      topic: "Topic",
    },
    attributionOther: "& {count} other",
    attributionOthers: "& {count} others",
    moreParticipantsLabel: en.sessionHovercard.moreParticipantsLabel,
    projectLabel: en.sessionHovercard.projectLabel,
    workspaceLabel: en.sessionHovercard.workspaceLabel,
    branchLabel: en.sessionHovercard.branchLabel,
    runsOn: en.sessionHovercard.runsOn,
    machineCpu: en.sessionHovercard.machineCpu,
    machineMemory: en.sessionHovercard.machineMemory,
    pullRequests: "Pull requests",
    githubPreviews: "GitHub previews",
    issueLinkLabel: "Open issue {reference}: {title}",
    editGitHubLink: "Edit GitHub issue link",
    editGitHubLinkHint:
      "Paste a GitHub issue URL to set or replace the link. Leave it empty to remove the link.",
    invalidGitHubIssueUrl: "Enter a GitHub issue URL, or leave it empty to remove the link.",
    taskBranch: "Task branch: {branch}",
    stateUnavailable: "Status unavailable",
    morePullRequests: "{count} more",
    states: {
      open: "Open",
      draft: "Draft",
      merged: "Merged",
      closed: "Closed",
    },
    checks: {
      passing: "CI checks passing",
      failing: "CI checks failing",
      failingCount: "{count} failing",
      pending: "CI checks running",
    },
  },
  chat: {
    pullRequests: {
      linkLabel: "Pull request {reference}: {title}",
      createPr: "Create PR",
      createPrLabel: "{label} for {branch}",
      publishPr: "Publish PR",
      publishing: "Publishing…",
      creating: "Creating…",
      retryPublication: "Retry publication",
      openPublishedPr: "Open PR",
      actions: "Actions for pull request {reference}",
      dismiss: "Dismiss pull request {reference}",
      dismissBranch: "Hide {branch} for this session",
      open: en.chat.pullRequests.open,
      draft: en.chat.pullRequests.draft,
      merged: en.chat.pullRequests.merged,
      closed: en.chat.pullRequests.closed,
      checks: "CI",
      checksPassing: "CI checks passing",
      checksFailing: "CI checks failing",
      checksPending: "CI checks running",
      ciMonitoring: "CI monitoring",
      openChecks: "Open checks on GitHub",
      checksPassed: "Passed",
      countOne: "1 pull request",
      countMany: "{count} pull requests",
      ciSummaryOne: "1 pull request with CI: {parts}",
      ciSummaryMany: "{count} pull requests with CI: {parts}",
      ciSummaryItem:
        "{reference}: {state} ({passed} passed, {failed} failed, {running} running, {skipped} skipped)",
      checksFailed: "Failed",
      checksRunning: "Running",
      checksSkipped: "Skipped",
      checksTitle: "Checks",
      automationNoChecks: "No CI checks reported.",
      codeChanges: "Code changes",
      status: "Status",
      rateLimitedShort: "GitHub is limiting updates. PR info may be outdated.",
      unavailableShort:
        "Couldn’t refresh pull request status. Choose Open on GitHub for the latest.",
      openGitHub: "Open on GitHub",
      viewChecks: "View checks",
      copyLink: "Copy PR link",
      linkCopied: "PR link copied",
      copyFailed: "Couldn’t copy the PR link. Try Copy PR link again, or choose Open on GitHub.",
      hide: "Hide",
      details: "Pull request details",
      changedFiles: "{count} files",
      couldNotUpdate: "Couldn’t refresh this pull request’s status",
      couldNotUpdateMany: "Couldn’t refresh pull request statuses",
      couldNotLoad: "Couldn’t load pull request",
      couldNotLoadMany: "Couldn’t load pull requests",
      tryAgain: "Try again.",
      retry: "Retry",
      empty: "No pull requests yet.",
      rateLimited:
        "GitHub is limiting requests. Pull request status may be out of date until the limit resets.",
      unavailable:
        "Couldn’t refresh pull request status. If you have a pull request link, check GitHub for the latest.",
    },
  },
  githubPublication: {
    title: "Publication",
    publishAsLabel: "Publish as",
    personal: "My GitHub",
    system: "Shared agent account",
    agent: "Own account",
    publishAs: "Publish as @{account}",
    account: "Publication account",
    newAction: en.githubPublication.newAction,
    failedAttempt: "Review failed publication",
    capacity: en.githubPublication.capacity,
    confirm: "Confirm original publication",
    check: "Check publication",
    refresh: "Refresh publication",
    statusFailed: "Couldn’t publish",
    statusConfirm: "Confirmation needed",
    statusRequested: "Publication queued",
    statusPublishing: "Publication in progress",
    statusUnavailable: "Couldn’t load publication status",
    statusUnknown: "Outcome unknown",
    unknown:
      "OpenClaw can’t confirm whether GitHub completed the publication. If you select Retry publication, it uses the original request and account.",
    target: "Pull request: {repository} \u2192 {base}",
    pushTarget: "Push: {repository} \u00b7 {branch}",
    snapshot: "Original accepted snapshot",
    head: "HEAD",
    index: "Index tree",
    workspace: "Workspace tree",
    dispatched: "GitHub {kind} was dispatched; its remote outcome may still be unknown.",
    observed: "GitHub {kind} was observed. Disconnecting does not undo this effect.",
    effectLink: "View GitHub effect",
    effectPush: "push",
    effectPullRequest: "pull request",
    personalWorkspace:
      "Wait for work to finish and bring it back to the computer running OpenClaw to publish with My GitHub.",
    unidentified: "Sign in with a personal profile to use My GitHub.",
    sharedUnavailable: {
      unavailable:
        "No GitHub account is available on the computer running OpenClaw. Sign in with gh auth login on the computer running OpenClaw, or add an account in Settings \u2192 Profile \u2192 GitHub accounts. My GitHub is separate and optional.",
      changed: "The shared GitHub account changed. Reload and try publishing again.",
      rate_limited:
        "GitHub’s rate limit is blocking account verification. Wait, then select Refresh publication instead of reconnecting.",
      unverified:
        "Couldn’t verify the shared GitHub account. Select Refresh publication to check again, or ask an admin to check the account.",
      unsupported_workspace:
        "This session needs its own workspace with a supported GitHub repository to publish a pull request here. Reconnecting GitHub won’t help.",
      unknown:
        "Couldn’t verify the publishing account. Reload and try again, or check gh auth status on the computer running OpenClaw. Accounts in Settings are optional; My GitHub is separate.",
    },
  },
} satisfies TranslationMap;

export const registerGitHubEnglish = Object.assign(
  () => {
    Object.assign(en.sessionHovercard.states, enGitHub.sessionHovercard.states);
    Object.assign(en.sessionHovercard.checks, enGitHub.sessionHovercard.checks);
    Object.assign(en.sessionHovercard, enGitHub.sessionHovercard, {
      states: en.sessionHovercard.states,
      checks: en.sessionHovercard.checks,
    });
    Object.assign(en.chat.pullRequests, enGitHub.chat.pullRequests);
    Object.assign(en.githubPublication, enGitHub.githubPublication);
  },
  { catalog: enGitHub },
);
