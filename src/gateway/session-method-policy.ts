import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import type { GatewayClient } from "./server-methods/shared-types.js";

export function isAuthenticatedBrowserOperator(client: GatewayClient | null) {
  return (
    client?.internal?.authenticatedControlUi === true &&
    !client.internal.agentRuntimeIdentity &&
    !client.internal.syntheticClient
  );
}

export function isBrowserSessionStop(
  method: string,
  params: unknown,
  client: GatewayClient | null,
) {
  return isAuthenticatedBrowserOperator(client) && isSessionStopTarget(method, params);
}

export function isSessionStopTarget(method: string, params: unknown) {
  if ((method !== "sessions.abort" && method !== "chat.abort") || !isRecord(params)) {
    return false;
  }
  const key = method === "chat.abort" ? params.sessionKey : params.key;
  if (params.runId === undefined) {
    return (
      hasNonEmptyString(key) &&
      (method === "sessions.abort" ||
        (params.discardPendingInput !== true && params.sessionId === undefined))
    );
  }
  return (
    hasNonEmptyString(params.runId) &&
    (hasNonEmptyString(key) || (method === "sessions.abort" && key === undefined))
  );
}

type SessionMutationTargetField =
  | "key"
  | "sidebarParentKey"
  | "parentSessionKey"
  | "parentKey"
  | "requesterSessionKey"
  | "sessionKey";

type SessionTargetPolicy = {
  fields?: readonly SessionMutationTargetField[];
  queueTarget?: "single" | "patch";
  required?: boolean;
  mayCreate?: boolean;
  readOnly?: boolean;
  profileIndependent?: boolean;
  approval?: boolean;
  runStart?: boolean;
};

const SESSION_TARGET_POLICY_BY_METHOD = new Map<string, SessionTargetPolicy>([
  ["worktrees.recoverFile", { fields: ["sessionKey"], required: true }],
  ["worktrees.restore", { fields: ["sessionKey"] }],
  ["skills.library.activate", { fields: ["sessionKey"], required: true }],
  ["agent", { fields: ["sessionKey"], runStart: true }],
  ["board.event", { fields: ["sessionKey"], required: true }],
  ["board.get", { fields: ["sessionKey"], required: true }],
  ["board.update", { fields: ["sessionKey"], required: true }],
  ["board.widget.grant", { fields: ["sessionKey"], required: true }],
  ["board.widget.put", { fields: ["sessionKey"], required: true }],
  ["chat.imageUpload", { fields: ["sessionKey"], required: true }],
  ["chat.videoUpload", { fields: ["sessionKey"], required: true }],
  ["chat.abort", { queueTarget: "single", fields: ["sessionKey"], required: true }],
  ["chat.inject", { fields: ["sessionKey"], required: true }],
  [
    "chat.send",
    {
      queueTarget: "single",
      fields: ["sessionKey"],
      required: true,
      runStart: true,
      mayCreate: true,
    },
  ],
  ["chat.steerNow", { queueTarget: "single", fields: ["sessionKey"], required: true }],
  ["mcp.app.onboard", { fields: ["sessionKey"], required: true, runStart: true }],
  ["mcp.app.launch", { fields: ["sessionKey"], required: true, runStart: true }],
  ["mcp.app.settings", { fields: ["sessionKey"], required: true, runStart: true }],
  ["mcp.app.mention", { fields: ["sessionKey"], required: true, runStart: true }],
  ["mcp.app.callTool", { fields: ["sessionKey"], required: true, runStart: true }],
  ["mcp.app.removeModelContext", { fields: ["sessionKey"], required: true }],
  ["mcp.app.formResource", { fields: ["sessionKey"], required: true, runStart: true }],
  ["mcp.app.writeResource", { fields: ["sessionKey"], required: true }],
  ["mcp.app.updateModelContext", { fields: ["sessionKey"], required: true }],
  ["message.action", { fields: ["sessionKey"], runStart: true }],
  ["plugins.sessionAction", { fields: ["sessionKey"] }],
  ["openclaw.setup.welcome.start", { fields: ["sessionKey"], required: true, runStart: true }],
  ["progressCard.get", { fields: ["sessionKey"], required: true }],
  ["progressCard.put", { fields: ["sessionKey"], required: true }],
  ["progressCard.refresh", { fields: ["sessionKey"], required: true, runStart: true }],
  ["send", { fields: ["sessionKey"], runStart: true }],
  ["session.discussion.open", { fields: ["sessionKey"], required: true }],
  ["sessions.processes.stop", { fields: ["key"], required: true }],
  ["sessions.subagentRecovery", { fields: ["key", "parentKey"], required: true, runStart: true }],
  ["sessions.abort", { queueTarget: "single", fields: ["key"], required: true }],
  ["sessions.assignOwner", { queueTarget: "single", fields: ["key"], required: true }],
  ["sessions.setInvolvement", { queueTarget: "single", fields: ["key"], readOnly: true }],
  ["sessions.companion.ask", { fields: ["sessionKey"], readOnly: true }],
  ["sessions.companion.reset", { fields: ["sessionKey"], required: true }],
  ["sessions.companion.state", { fields: ["sessionKey"], readOnly: true }],
  ["sessions.compact", { fields: ["key"], required: true }],
  ["sessions.create", { fields: ["key", "parentSessionKey"], mayCreate: true }],
  ["sessions.messages.subscribe", { fields: ["key"], required: true }],
  ["sessions.delete", { fields: ["key"], required: true }],
  ["sessions.dispatch", { fields: ["key"], required: true, runStart: true }],
  ["sessions.files.set", { fields: ["sessionKey"], required: true }],
  ["sessions.github.publish", { fields: ["sessionKey"], required: true }],
  ["sessions.github.action", { fields: ["sessionKey"], required: true }],
  ["sessions.github.confirm", { fields: ["sessionKey"], required: true }],
  ["sessions.fork", { fields: ["sessionKey"], required: true }],
  [
    "sessions.patch",
    { queueTarget: "patch", fields: ["key", "sidebarParentKey"], required: true, mayCreate: true },
  ],
  ["sessions.goal.update", { fields: ["sessionKey"], required: true }],
  ["sessions.goal.clear", { fields: ["sessionKey"], required: true }],
  ["sessions.providerReview.continue", { fields: ["sessionKey"], required: true, runStart: true }],
  ["sessions.pluginPatch", { queueTarget: "single", fields: ["key"], required: true }],
  ["sessions.reset", { fields: ["key"], required: true }],
  ["sessions.rewind", { fields: ["sessionKey"], required: true }],
  ["sessions.send", { fields: ["key"], required: true, runStart: true, mayCreate: true }],
  ["sessions.steer", { queueTarget: "single", fields: ["key"], required: true, runStart: true }],
  ["sessions.steerTarget", { fields: ["sessionKey"], required: true }],
  ["sessions.steerActive", { queueTarget: "single", fields: ["sessionKey"], required: true }],
  ["sessions.branches.switch", { fields: ["sessionKey"], required: true }],
  ["talk.voice.set", { fields: ["sessionKey"] }],
  ["tools.invoke", { fields: ["sessionKey"], runStart: true }],
  ["sessions.move", { fields: ["key"], required: true }],
  ["sessions.reclaim", { fields: ["key"], required: true }],
  ["taskSuggestions.create", { fields: ["sessionKey"], required: true }],
  ["talk.client.close", { fields: ["sessionKey"], required: true, profileIndependent: true }],
  [
    "talk.client.create",
    { fields: ["sessionKey"], profileIndependent: true, runStart: true, mayCreate: true },
  ],
  ["talk.client.say", { fields: ["sessionKey"], required: true, profileIndependent: true }],
  ["talk.client.steer", { fields: ["sessionKey"], required: true, profileIndependent: true }],
  [
    "talk.client.toolCall",
    { fields: ["sessionKey"], required: true, profileIndependent: true, runStart: true },
  ],
  ["talk.client.transcript", { fields: ["sessionKey"], required: true, profileIndependent: true }],
  [
    "talk.session.create",
    { fields: ["sessionKey"], profileIndependent: true, runStart: true, mayCreate: true },
  ],
  ["talk.session.steer", { fields: ["sessionKey"], profileIndependent: true }],
  ["talk.session.appendAudio", { profileIndependent: true }],
  ["talk.session.close", { profileIndependent: true }],
  ["talk.dictation.recovery", { fields: ["sessionKey"], required: true, profileIndependent: true }],
  ["voicecall.initiate", { fields: ["requesterSessionKey"] }],
  ["voicecall.start", { fields: ["requesterSessionKey"] }],
  ["wake", { fields: ["sessionKey"], profileIndependent: true, runStart: true }],
  ["board.action", { required: true }],
  ["sessions.groups.delete", { required: true }],
  ["sessions.groups.rename", { required: true }],
  ["sessions.groups.update", { required: true }],
  ["approval.resolve", { approval: true }],
  ["exec.approval.resolve", { approval: true }],
  ["plugin.approval.resolve", { approval: true }],
]);

const GITHUB_PUBLICATION_READ_METHODS = new Set([
  "sessions.github.options",
  "sessions.github.readiness",
  "sessions.github.status",
]);

const QUEUE_INDEPENDENT_DIRECT_READS = new Set([
  "talk.catalog",
  "board.get",
  "chat.history",
  "controlUi.sessionPullRequests.checks",
  "sessions.processes.list",
  "sessions.describe",
  "sessions.get",
  "sessions.preview",
  "sessions.branches.list",
  "sessions.companion.state",
  "sessions.diff",
  "sessions.files.get",
  "sessions.files.stat",
  "sessions.files.assets",
  "sessions.files.list",
  ...GITHUB_PUBLICATION_READ_METHODS,
  "talk.voice.get",
  "tools.effective",
]);

export function isQueueIndependentSessionRead(method: string) {
  return QUEUE_INDEPENDENT_DIRECT_READS.has(method);
}

const DIRECT_SESSION_READ_METHODS = new Set([
  ...QUEUE_INDEPENDENT_DIRECT_READS,
  "controlUi.sessionPullRequests.subscribe",
  "sessions.companion.ask",
  "sessions.files.download",
  "sessions.files.preview",
  "sessions.files.preview.release",
  "sessions.files.reveal",
  "sessions.messages.unsubscribe",
  "sessions.setInvolvement",
]);

const QUEUE_INDEPENDENT_PANEL_READS = new Set([
  ...QUEUE_INDEPENDENT_DIRECT_READS,
  "agents.files.get",
  "agents.files.list",
  "agents.workspace.get",
  "agents.workspace.list",
  "approval.get",
  "approval.history",
  "artifacts.get",
  "artifacts.list",
  "canvas.document.preview",
  "canvas.document.view",
  "chat.message.get",
  "chat.metadata",
  "config.get",
  "config.schema",
  "config.schema.lookup",
  "controlUi.githubDetail",
  "controlUi.githubPreview",
  "controlUi.linkPreview",
  "controlUi.sessionPreview",
  "cron.get",
  "cron.history",
  "cron.runs",
  "cron.status",
  "diagnostics.lanes",
  "environments.session.status",
  "environments.status",
  "exec.approval.get",
  "exec.approval.grants.list",
  "exec.approval.list",
  "last-heartbeat",
  "mentions.list",
  "node.list",
  "openclaw.approval.list",
  "plugin.approval.list",
  "plugins.list",
  "plugins.uiDescriptors",
  "portal.list",
  "session.discussion.info",
  "session.members.list",
  "session.members.listEvidence",
  "session.reactions.list",
  "session.suggestions.list",
  "sessions.catalog.read",
  "sessions.catalog.resolve",
  "sessions.catalog.route",
  "sessions.groups.list",
  "sessions.search",
  "sessions.usage",
  "sessions.usage.logs",
  "sessions.usage.timeseries",
  "skills.library.list",
  "skills.library.read",
  "terminal.list",
  "users.listModelAccounts",
  "users.mentionable",
  "users.prefs.get",
  "worktrees.list",
  "worktrees.sessionOwners",
]);

export function browserSessionQueueEffect(
  method: string,
  params: Record<string, unknown> | undefined,
) {
  switch (method) {
    case "plugins.controlUi.report":
    case "presence.activity":
    case "session.typing":
    case "system-presence":
      return "start-only";
    case "sessions.subscribe":
      return "roster";
    case "chat.startup":
      if (typeof params?.shortId === "string") {
        return "roster";
      }
      break;
    case "sessions.messages.subscribe":
    case "sessions.messages.unsubscribe":
      return "messages";
    case "sessions.viewers.set":
    case "sessions.observer.visibility":
    case "controlUi.sessionPullRequests.subscribe":
      return method;
    case "sessions.catalog.list":
      if (typeof params?.progressId === "string") {
        return `catalog:${params.progressId}` as const;
      }
      break;
    case "sessions.files.preview":
    case "sessions.files.preview.release":
    case "sessions.files.download":
    case "artifacts.download":
      return "download-grants";
  }
  if (
    QUEUE_INDEPENDENT_PANEL_READS.has(method) ||
    (method === "environments.list" && !params?.runtimeId && !params?.includeDesktopSetup) ||
    (method === "projects.list" && !params?.includeObserved) ||
    (method === "tools.catalog" && params?.includePlugins === false) ||
    (method === "plugins.inspect" && typeof params?.pluginId === "string") ||
    (method === "chat.startup" && typeof params?.sessionKey === "string") ||
    (method === "chat.pendingInputs.own" && params?.inputIds === undefined)
  ) {
    return "read";
  }
  return undefined;
}

const INDIRECT_SESSION_READ_METHODS = new Set([
  "board.widget.appView",
  "board.prompt.authorize",
  "board.data.read",
  "mcp.app.modelContext",
  "mcp.app.subscribeResource",
  "mcp.app.unsubscribeResource",
  "mcp.app.openFile",
  "mcp.app.discover",
  "mcp.app.view",
  "mcp.app.listTools",
  "mcp.app.listResources",
  "mcp.app.listResourceTemplates",
  "mcp.app.readResource",
  "session.discussion.info",
]);

export function isSessionTargetMethod(method: string): boolean {
  return (
    method.startsWith("sessions.") ||
    method === "agent.wait" ||
    SESSION_TARGET_POLICY_BY_METHOD.has(method) ||
    DIRECT_SESSION_READ_METHODS.has(method) ||
    INDIRECT_SESSION_READ_METHODS.has(method)
  );
}

export function isGitHubPublicationReadMethod(method: string): boolean {
  return GITHUB_PUBLICATION_READ_METHODS.has(method);
}

export function isDirectSessionReadMethod(method: string): boolean {
  return DIRECT_SESSION_READ_METHODS.has(method);
}

export function sessionMethodDatabaseAdmission(method: string): "read" | "write" {
  return isDirectSessionReadMethod(method) ||
    method === "sessions.messages.subscribe" ||
    method === "sessions.resolve" ||
    method === "chat.metadata"
    ? "read"
    : "write";
}

const BROWSER_KEYED_SESSION_WRITE = {
  queueTarget: "single",
  fields: ["sessionKey"],
} as const satisfies SessionTargetPolicy;

export function sessionQueueTargetPolicy(
  method: string,
): Readonly<Pick<SessionTargetPolicy, "queueTarget" | "fields">> | undefined {
  switch (method) {
    case "chat.pendingInputs.dismiss":
    case "chat.pendingInputs.own":
    case "session.suggestions.add":
    case "session.suggestions.resolve":
      return BROWSER_KEYED_SESSION_WRITE;
    default:
      return SESSION_TARGET_POLICY_BY_METHOD.get(method);
  }
}

export function sessionMutationTargetFields(method: string): readonly SessionMutationTargetField[] {
  const policy = SESSION_TARGET_POLICY_BY_METHOD.get(method);
  return policy?.readOnly ? [] : (policy?.fields ?? []);
}

export function isRequiredSessionTargetMethod(method: string): boolean {
  return SESSION_TARGET_POLICY_BY_METHOD.get(method)?.required === true;
}

export function mayCreateSessionTarget(method: string): boolean {
  return SESSION_TARGET_POLICY_BY_METHOD.get(method)?.mayCreate === true;
}

export function isApprovalSessionTargetMethod(method: string): boolean {
  return SESSION_TARGET_POLICY_BY_METHOD.get(method)?.approval === true;
}

export function isSessionProfileDependentMethod(method: string): boolean {
  if (SESSION_TARGET_POLICY_BY_METHOD.get(method)?.profileIndependent) {
    return false;
  }
  return SESSION_TARGET_POLICY_BY_METHOD.has(method) || method === "sessions.patchMany";
}

export function resolveSessionRunAccess(
  method: string,
  requestParams: unknown,
): "start" | "receipt" | undefined {
  if (
    method === "sessions.subagentRecovery" &&
    isRecord(requestParams) &&
    requestParams.action === "inspect" &&
    hasNonEmptyString(requestParams.operation) &&
    isRecord(requestParams.target)
  ) {
    return "receipt";
  }
  if (
    SESSION_TARGET_POLICY_BY_METHOD.get(method)?.runStart === true ||
    (method === "sessions.goal.update" &&
      typeof requestParams === "object" &&
      requestParams !== null &&
      "action" in requestParams &&
      requestParams.action === "resume")
  ) {
    return "start";
  }
  return undefined;
}

export function sessionMutationPatch(method: string, requestParams: unknown) {
  const patch =
    method === "sessions.patchMany" && isRecord(requestParams)
      ? requestParams.patch
      : method === "sessions.patch"
        ? requestParams
        : undefined;
  return isRecord(patch) ? patch : undefined;
}

export function isSessionArchiveMutation(method: string, requestParams: unknown): boolean {
  return typeof sessionMutationPatch(method, requestParams)?.archived === "boolean";
}

export function isParticipantPublicationMethod(method: string, params: unknown): boolean {
  const request = isRecord(params) ? params : undefined;
  if (!request || request.publishingSessionKey !== undefined) {
    return false;
  }
  return (
    method === "sessions.github.publish" ||
    (method === "sessions.github.action" &&
      [
        "edit",
        "ready",
        "request_review",
        "rebase",
        "inspect_pr",
        "prepare_pr",
        "refresh_base",
        "upload_evidence",
      ].includes(String(request.action)))
  );
}
