import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isIncognitoSessionKey } from "./incognito-session-key.js";

export type SessionMutationOperatorScope = "operator.write" | "operator.admin";
export type SessionOperatorScope = "operator.sessions.read" | "operator.sessions.write";

const SESSION_READ_METHODS: ReadonlySet<string> = new Set([
  "agent.identity.get",
  "agents.list",
  "artifacts.list",
  "artifacts.get",
  "artifacts.download",
  "board.get",
  "canvas.document.preview",
  "canvas.document.view",
  "controlUi.sessionPullRequests.subscribe",
  "controlUi.sessionPullRequests.checks",
  "mentions.dismiss",
  "mentions.list",
  "models.list",
  "openclawId.status",
  "plugins.controlUi.list",
  "plugins.controlUi.report",
  "progressCard.get",
  "projects.list",
  "projects.checkoutOptions",
  "session.suggestions.list",
  "session.reactions.list",
  "sessions.groups.list",
  "sessions.processes.list",
  "sessions.list",
  "sessions.subscribe",
  "sessions.messages.subscribe",
  "sessions.messages.unsubscribe",
  "sessions.viewers.set",
  "sessions.viewers.focused",
  "sessions.preview",
  "sessions.describe",
  "sessions.diff",
  "sessions.branches.list",
  "sessions.get",
  "sessions.github.options",
  "sessions.github.readiness",
  "sessions.github.status",
  "sessions.resolve",
  "sessions.search",
  "sessions.files.list",
  "sessions.files.get",
  "sessions.files.stat",
  "sessions.files.download",
  "sessions.files.assets",
  "sessions.files.preview",
  "sessions.files.preview.release",
  "sessions.setInvolvement",
  "chat.history",
  "chat.startup",
  "chat.metadata",
  "chat.message.get",
  "session.members.list",
  "session.members.listEvidence",
  "themes.get",
  "themes.list",
  "tools.effective",
  "users.mentionable",
  "users.personalFile.get",
  "users.personalFile.set",
  "users.prefs.get",
  "users.prefs.set",
  "users.self",
  "users.setAvatar",
  "users.setDisplayName",
]);

const SESSION_WRITE_METHODS: ReadonlySet<string> = new Set([
  "board.update",
  "board.widget.put",
  "question.request",
  "question.waitAnswer",
  "question.resolve",
  "question.get",
  "question.list",
  "chat.send",
  "chat.abort",
  "chat.videoUpload",
  "chat.steerNow",
  "session.typing",
  "sessions.create",
  "sessions.patch",
  "sessions.patchMany",
  "sessions.fork",
  "sessions.send",
  "sessions.steer",
  "sessions.steerTarget",
  "sessions.steerActive",
  "sessions.processes.stop",
  "sessions.abort",
  "sessions.goal.update",
  "sessions.goal.clear",
  "worktrees.restore",
]);

/** Admission only: reads retain sharing policy; mutation owners must bind the caller's own row. */
export function resolveSessionMethodScope(
  method: string,
  params?: unknown,
): SessionOperatorScope | undefined {
  // Discovery has no params; runtime admission and handlers still require a
  // session-bound request without operator-only provider/model overrides.
  if (method === "talk.catalog") {
    return params === undefined ||
      (isRecord(params) &&
        typeof params.sessionKey === "string" &&
        params.sessionKey.trim().length > 0 &&
        Object.keys(params).every((key) => key === "sessionKey"))
      ? "operator.sessions.read"
      : undefined;
  }
  if (method === "talk.session.create") {
    return params === undefined ||
      (isRecord(params) &&
        params.mode === "transcription" &&
        typeof params.sessionKey === "string" &&
        params.sessionKey.trim().length > 0 &&
        Object.keys(params).every((key) =>
          ["sessionKey", "mode", "transport", "brain", "recoverDraft"].includes(key),
        ))
      ? "operator.sessions.write"
      : undefined;
  }
  if (method === "talk.dictation.recovery") {
    return params === undefined ||
      (isRecord(params) &&
        typeof params.sessionKey === "string" &&
        params.sessionKey.trim().length > 0 &&
        typeof params.recordingId === "string" &&
        params.recordingId.trim().length > 0 &&
        Object.keys(params).every((key) => key === "sessionKey" || key === "recordingId"))
      ? "operator.sessions.write"
      : undefined;
  }
  if (method === "talk.session.appendAudio" || method === "talk.session.close") {
    return "operator.sessions.write";
  }
  // Selecting a device filesystem requires the broader operator capability. A
  // projectGitUrl reaches the handler, which opens only registered projects for
  // callers that may not clone with the Gateway's GitHub identity.
  if (method === "sessions.create" && isRecord(params) && params.deviceFolder !== undefined) {
    return undefined;
  }
  // Session readers can invoke only stored named queries. The closed RPC schema
  // rejects overrides; the Gateway checks the definition and live grant at delivery.
  if (
    SESSION_READ_METHODS.has(method) ||
    (method === "board.data.read" &&
      isRecord(params) &&
      typeof params.queryName === "string" &&
      typeof params.ticket === "string" &&
      Object.keys(params).every((key) => key === "ticket" || key === "queryName"))
  ) {
    return "operator.sessions.read";
  }
  if (
    SESSION_WRITE_METHODS.has(method) &&
    resolveBaseSessionMutationRequiredScope(method, params) !== "operator.admin"
  ) {
    return "operator.sessions.write";
  }
  return undefined;
}

const SESSIONS_PATCH_WRITE_SCOPE_MUTATIONS: ReadonlySet<string> = new Set([
  "label",
  "autoLabel",
  "icon",
  "color",
  "category",
  "boardFace",
  "boardPresentation",
  "pinned",
  "sidebarRoot",
  "archived",
  "requestArchiveUndo",
  "snoozedUntil",
  "unread",
  "model",
  "agentRuntime",
  "thinkingLevel",
  "cyberAccessProgram",
  "fastMode",
  "permissionMode",
  "communication",
]);

const SESSIONS_PATCH_WRITE_SCOPE_ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  "key",
  "agentId",
  "expectedSessionId",
  "expectedLifecycleRevision",
  "expectedPermissionMode",
  "expectedMarkedUnreadAt",
  "archiveUndoToken",
  "expectedSidebarRoot",
  "expectedCategory",
  "expectedArchived",
  "expectedArchivedAt",
  "expectedSidebarAncestors",
]);

const SESSIONS_DELETE_WRITE_SCOPE_FIELDS: ReadonlySet<string> = new Set([
  "key",
  "agentId",
  "deleteTranscript",
  "expectedSessionId",
  "archivedOnly",
]);

/** Browser-safe session mutation policy for methods without protocol validation. */
export function resolveBaseSessionMutationRequiredScope(
  method: string,
  params?: unknown,
): SessionMutationOperatorScope | undefined {
  if (method === "sessions.create") {
    if (!isRecord(params)) {
      return "operator.write";
    }
    if (
      params.incognito === true ||
      (typeof params.key === "string" && isIncognitoSessionKey(params.key)) ||
      (typeof params.parentSessionKey === "string" &&
        isIncognitoSessionKey(params.parentSessionKey)) ||
      Object.hasOwn(params, "execNode") ||
      Object.hasOwn(params, "toolOverrides") ||
      params.permissionMode === "full"
    ) {
      return "operator.admin";
    }
    return "operator.write";
  }
  if (method === "sessions.patch") {
    if (!isRecord(params)) {
      return "operator.write";
    }
    if (params.permissionMode === "full" || Object.hasOwn(params, "sandboxMode")) {
      return "operator.admin";
    }
    return Object.keys(params).every(
      (key) =>
        SESSIONS_PATCH_WRITE_SCOPE_ENVELOPE_FIELDS.has(key) ||
        SESSIONS_PATCH_WRITE_SCOPE_MUTATIONS.has(key),
    )
      ? "operator.write"
      : "operator.admin";
  }
  if (method === "sessions.patchMany") {
    if (!isRecord(params) || !isRecord(params.patch)) {
      return "operator.write";
    }
    if (params.patch.permissionMode === "full" || Object.hasOwn(params.patch, "sandboxMode")) {
      return "operator.admin";
    }
    return Object.keys(params.patch).every((key) => SESSIONS_PATCH_WRITE_SCOPE_MUTATIONS.has(key))
      ? "operator.write"
      : "operator.admin";
  }
  if (method === "sessions.delete") {
    if (!isRecord(params) || params.archivedOnly !== true) {
      return "operator.admin";
    }
    return Object.keys(params).every((key) => SESSIONS_DELETE_WRITE_SCOPE_FIELDS.has(key))
      ? "operator.write"
      : "operator.admin";
  }
  return undefined;
}
