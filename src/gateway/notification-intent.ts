// Transport-neutral notification content. Producers turn Gateway events into
// intents once; every destination renders and gates the same intent.
import { createHash } from "node:crypto";
import { normalizeSessionProjectionRunId } from "@openclaw/gateway-client/browser";
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type {
  WebPushDetailLevel,
  WebPushNotificationCategory,
} from "../../packages/gateway-protocol/src/schema/push.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createCronExecutionId } from "../cron/run-id.js";
import { sanitizeExecApprovalDisplayText } from "../infra/exec-approval-text-sanitize.js";
import { normalizeWebPushDisplayLabel } from "../infra/push-web-preferences.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { formatFencedCodeBlock } from "../shared/markdown-code.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { completionMessageId, type WebPushCompletion } from "../shared/web-push-completion.js";
import { APPROVALS_SCOPE, QUESTIONS_SCOPE } from "./method-scopes.js";
import type { OwnerAttention } from "./openclaw-id/owner-attention.js";
import { isNamedOperatorRoleEnforcementEnabled } from "./operator-role-enforcement.js";
import { ADMIN_SCOPE, READ_SCOPE } from "./operator-scopes.js";
import type { GatewayBroadcastOpts } from "./server-broadcast-types.js";
import type { NotificationRunFacts } from "./server-methods/shared-types.js";
import type { GatewayClient } from "./server-methods/types.js";
import type { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import type { SessionSharingTarget } from "./session-sharing-target.types.js";
import { canReceiveSessionEvent } from "./session-sharing.js";

type NotificationCategory = WebPushNotificationCategory;
type NotificationDetailLevel = WebPushDetailLevel;

/** Current facts a destination supplies when asking whether one recipient may see an intent. */
type NotificationRecipientAccess = {
  cfg: OpenClawConfig;
  /** The recipient as a Gateway client, carrying its current scopes, profile and principal. */
  client: GatewayClient;
  /** Session sharing facts from the same authority snapshot, built on first use. */
  sessionAccess: () => {
    sharing: ReturnType<typeof prepareProjectedSessionSharing>;
    target: (sessionKey: string) => SessionSharingTarget | null;
  };
};

/** The one person a targeted intent reaches; untargeted intents reach every authorized recipient. */
type NotificationRecipient = {
  profileId: string;
  /** Joins the producer's publication before the final synchronous authority check. */
  prepare: () => Promise<void>;
  /** Fences dismissal, expiry and teardown; checked synchronously right before sending. */
  isCurrent: () => boolean;
};

/**
 * A notification independent of its transport.
 *
 * Copy is fixed when the intent is produced, except for `labelsSession`, which a
 * destination resolves from authorized session metadata in its authority snapshot.
 */
export type NotificationIntent = {
  category: NotificationCategory;
  completion?: WebPushCompletion;
  /** Generic title for the `private` level. Names no agent, session, person or job. */
  title: string;
  /**
   * Title above `private` when no session label titles the notification, such as OpenClaw ID
   * alerts or an automation without an agent. Otherwise the agent's display name is used.
   */
  identifiedTitle?: string;
  /** Copy for the `private` detail level. Names no agent, session, person or job. */
  body: string;
  /** Copy for the `identified` and `detailed` detail levels; the session is the title. */
  identifiedBody: string;
  /** Above `private`, the session's explicit label is the title when one is authorized. */
  labelsSession?: boolean;
  /** Stable dedupe key; a later intent with the same tag replaces the earlier one. */
  tag: string;
  /** Control UI path without a leading slash. Defaults to the session, then the sessions list. */
  path?: string;
  agentId?: string;
  /** About the claw rather than any agent, so the recipient's agent filter does not apply. */
  accountWide?: true;
  sessionKeys: readonly string[];
  /** Scopes every recipient needs. */
  requiredScopes: readonly string[];
  /** Extra scopes that widen visibility when the recipient currently holds them. */
  visibilityScopes?: readonly string[];
  recipient?: NotificationRecipient;
  /**
   * News about a session rather than a person: each recipient's session scope applies, so
   * "Sessions involving me" reaches only sessions they own, prompted or were mentioned in.
   */
  sessionScoped?: true;
  urgency: "normal" | "high";
  /** The producer's visibility rule. Destinations reach it only through the shared recheck. */
  canReceive: (access: NotificationRecipientAccess) => boolean;
  /** The chat conversation the run's reply went to; chat apps send nothing into it. */
  replyOrigin?: NotificationRunFacts["replyOrigin"];
  /** Sanitized conversation content shown only at the `detailed` level, under the body. */
  detail?: string;
  /** What a `detailed` utility-model summary describes; it replaces `detail` when generated. */
  summarySource?: NotificationSummarySource;
  /**
   * The intent's one summary, set by delivery when `summarySource` is present. Destinations
   * call it only after a `detailed` recipient passes the recheck; it never rejects.
   */
  readSummary?: () => Promise<string | undefined>;
};

/** Conversation content a utility model condenses into a `detailed` notification body. */
export type NotificationSummarySource =
  | { kind: "agent-finished"; sessionKey: string; agentId?: string; reply: string }
  | { kind: "agent-question"; sessionKey: string; agentId?: string; question: string };

const NOTIFICATION_DETAIL_MAX_LENGTH = 240;
const NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH = 4_000;
const QUESTION_DETAIL_MAX_LENGTH = 160;

/**
 * Flattens conversation content, masks secrets as chat egress does, escapes it with the push
 * label sanitizer, then bounds it.
 */
export function sanitizeNotificationDetail(
  value: string | undefined,
  maxLength = NOTIFICATION_DETAIL_MAX_LENGTH,
  /** Literal text such as a command keeps its syntax instead of being read as Markdown. */
  literal = false,
): string | undefined {
  const text = sanitizeExecApprovalDisplayText(
    redactToolPayloadText(literal ? (value ?? "") : flattenMarkdownToPlainText(value ?? ""))
      .replace(/\s+/gu, " ")
      .trim(),
  );
  if (text.length <= maxLength) {
    return text || undefined;
  }
  return `${truncateUtf16Safe(text, maxLength - 1).trimEnd()}…`;
}

/** Visible text of a projected chat message, keeping the end, where replies conclude. */
function readChatMessageText(message: unknown): string | undefined {
  const content = isRecord(message) ? message.content : undefined;
  const text = (
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .flatMap((part) =>
              isRecord(part) && part.type === "text" && typeof part.text === "string"
                ? [part.text]
                : [],
            )
            .join("\n")
        : ""
  ).trim();
  return text.length > NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH
    ? text.slice(-NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH)
    : text || undefined;
}

function sessionEventVisibility(params: {
  event: string;
  payload?: unknown;
  agentId?: string;
  sessionKeys: readonly string[];
}): NotificationIntent["canReceive"] {
  const { event, payload, agentId, sessionKeys } = params;
  return ({ cfg, client, sessionAccess }) => {
    if (
      sessionKeys.length > 0 &&
      !canReceiveSessionEvent({
        cfg,
        client,
        prepared: sessionAccess(),
        sessionKeys,
        ...(agentId ? { agentId } : {}),
        event,
        payload,
      })
    ) {
      return false;
    }
    // Multi-user events without an authoritative session owner are not broadcast offline.
    return !(isNamedOperatorRoleEnforcementEnabled(cfg) && sessionKeys.length === 0);
  };
}

/** Maps a broadcast Gateway event to its attention notification, if it has one. */
export function resolveEventNotificationIntent(
  event: string,
  payload: unknown,
  opts?: GatewayBroadcastOpts,
): NotificationIntent | null {
  const value = isRecord(payload) ? payload : null;
  if (!value) {
    return null;
  }
  const agentId = normalizeOptionalString(opts?.agentId ?? value.agentId);
  const sessionKeys = opts?.sessionKeys ?? [];
  const routing = {
    ...(agentId ? { agentId } : {}),
    sessionKeys,
    canReceive: sessionEventVisibility({ event, payload, agentId, sessionKeys }),
  };
  if (event === "question.requested") {
    const id = normalizeWebPushDisplayLabel(value.id) ?? "pending";
    const questionId = normalizeOptionalString(value.id);
    const body = "An agent has a question for you.";
    const questions = (Array.isArray(value.questions) ? value.questions : []).flatMap((question) =>
      isRecord(question) && typeof question.question === "string" ? [question.question] : [],
    );
    const questionText = questions.join("\n").trim();
    const sessionKey = normalizeOptionalString(value.sessionKey);
    const detail = sanitizeNotificationDetail(questions[0], QUESTION_DETAIL_MAX_LENGTH);
    return {
      category: "agent-question",
      title: "Agent question",
      body,
      identifiedBody: "Has a question for you.",
      labelsSession: true,
      tag: `openclaw-question-${id}`,
      ...(questionId ? { path: `ask/${encodeURIComponent(questionId)}` } : {}),
      requiredScopes: [READ_SCOPE, QUESTIONS_SCOPE],
      urgency: "normal",
      sessionScoped: true,
      ...routing,
      ...(detail ? { detail } : {}),
      // A short single question is its own gist; longer or several questions get one.
      ...(sessionKey &&
      questionText &&
      (questions.length > 1 || questionText.length > QUESTION_DETAIL_MAX_LENGTH)
        ? {
            summarySource: {
              kind: "agent-question",
              sessionKey,
              ...(agentId ? { agentId } : {}),
              question: questionText.slice(0, NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH),
            },
          }
        : {}),
    };
  }
  if (
    event === "chat" &&
    value.state === "final" &&
    value.yielded !== true &&
    // Only an agent reply counts: a post addressed to people finalizes with no message, while a
    // queued reply whose text the session-message stream owns carries the run's replied fact.
    ((isRecord(value.message) && value.message.role === "assistant") ||
      opts?.notificationRun?.replied === true) &&
    !isTranscriptOnlyOpenClawAssistantMessage(value.message)
  ) {
    const sessionKey = normalizeOptionalString(value.sessionKey);
    // Only a registered agent run finishes; an injected message carries no run facts.
    const run = opts?.notificationRun;
    // Automation runs report through their own result and scheduled-task-failed alerts.
    if (!run || run.automation) {
      return null;
    }
    const runId = normalizeWebPushDisplayLabel(value.runId) ?? "finished";
    const messageId = run.completionMessageId ?? completionMessageId(value.message);
    const completionRunId = normalizeSessionProjectionRunId(value.runId);
    const completionAgentId = agentId ?? parseAgentSessionKey(sessionKey ?? "")?.agentId;
    const completion =
      completionAgentId && sessionKey && messageId && completionRunId
        ? { agentId: completionAgentId, sessionKey, runId: completionRunId, messageId }
        : undefined;
    const body = "An agent completed its response.";
    const reply = readChatMessageText(value.message);
    return {
      category: "agent-finished",
      ...(completion ? { completion } : {}),
      title: "Agent finished",
      body,
      identifiedBody: "Finished its response.",
      labelsSession: true,
      tag: `openclaw-agent-finished-${runId}`,
      requiredScopes: [READ_SCOPE],
      urgency: "normal",
      ...routing,
      sessionScoped: true,
      // The reply already reached that chat conversation; it gets no copy there.
      ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
      ...(sessionKey && reply
        ? {
            summarySource: {
              kind: "agent-finished",
              sessionKey,
              ...(agentId ? { agentId } : {}),
              reply,
            },
          }
        : {}),
    };
  }
  if (event === "cron" && value.action === "finished" && value.status === "error") {
    const job = isRecord(value.job) ? value.job : null;
    const jobId = normalizeOptionalString(value.jobId);
    const jobTag = normalizeWebPushDisplayLabel(jobId) ?? "failed";
    const jobName = normalizeWebPushDisplayLabel(job?.name);
    const query = new URLSearchParams();
    if (jobId) {
      query.set("job", jobId);
      const runId =
        normalizeOptionalString(value.runId) ??
        (typeof value.runAtMs === "number" &&
        Number.isSafeInteger(value.runAtMs) &&
        value.runAtMs >= 0
          ? createCronExecutionId(jobId, value.runAtMs)
          : undefined);
      if (runId) {
        query.set("run", runId);
      }
    }
    const body = "A scheduled task needs attention.";
    return {
      category: "scheduled-task-failed",
      title: "Scheduled task failed",
      // Without an agent, the automation names itself.
      ...(!agentId && jobName ? { identifiedTitle: jobName } : {}),
      body,
      identifiedBody:
        agentId && jobName
          ? `${jobName} failed and needs attention.`
          : jobName
            ? "Failed and needs attention."
            : body,
      tag: `openclaw-cron-failed-${jobTag}`,
      path: `automations${query.size ? `?${query}` : ""}`,
      requiredScopes: [READ_SCOPE],
      urgency: "high",
      ...routing,
    };
  }
  return null;
}

export type HumanMentionNotification = {
  id: string;
  recipientProfileId: string;
  sessionKey: string;
  agentId: string;
  senderLabel?: string;
  sessionTitle?: string;
  /** The mentioning message's stored excerpt. */
  excerpt?: string;
  prepare: () => Promise<void>;
  isCurrent: () => boolean;
};

/** Targets only the mentioned person; admin scope widens that person's session visibility. */
export function humanMentionNotificationIntent(
  mention: HumanMentionNotification,
): NotificationIntent {
  const senderLabel = normalizeWebPushDisplayLabel(mention.senderLabel) ?? "Someone";
  const sessionTitle = normalizeWebPushDisplayLabel(mention.sessionTitle);
  const id = createHash("sha256").update(mention.id).digest("base64url");
  const agentId = normalizeOptionalString(mention.agentId);
  const sessionKeys = [mention.sessionKey];
  const snippet = sanitizeNotificationDetail(mention.excerpt, 200);
  return {
    category: "human-mentioned",
    title: "Mention",
    body: "Someone mentioned you in a conversation.",
    ...(sessionTitle ? { identifiedTitle: sessionTitle } : {}),
    identifiedBody: `${senderLabel} mentioned you.`,
    tag: `openclaw-mention-${id}`,
    ...(agentId ? { agentId } : {}),
    sessionKeys,
    requiredScopes: [READ_SCOPE],
    visibilityScopes: [ADMIN_SCOPE],
    recipient: {
      profileId: mention.recipientProfileId,
      prepare: mention.prepare,
      isCurrent: mention.isCurrent,
    },
    urgency: "normal",
    canReceive: sessionEventVisibility({ event: "human-mentioned", agentId, sessionKeys }),
    ...(snippet ? { detail: `“${snippet}”` } : {}),
  };
}

/** Request or terminal copy for one approval; the caller supplies its visibility rule. */
export function approvalNotificationIntent(params: {
  approvalId: string;
  terminal: boolean;
  agentId?: string;
  sessionKey?: string;
  canReceive: NotificationIntent["canReceive"];
  /** The request's own text from `approvalRequestDetail`; terminal copy carries none. */
  detail?: string;
}): NotificationIntent & { path: string } {
  const title = `Approval ${params.terminal ? "updated" : "requested"}`;
  return {
    category: "approval-requested",
    title,
    // Terminal copy replaces the request in place and names no agent or session.
    ...(params.terminal ? { identifiedTitle: title } : { labelsSession: true }),
    body: params.terminal
      ? "This approval is no longer pending."
      : "Open OpenClaw to review this request.",
    identifiedBody: params.terminal
      ? "This approval is no longer pending."
      : "Needs your approval.",
    tag: `openclaw-approval-${params.approvalId}`,
    path: `approve/${encodeURIComponent(params.approvalId)}`,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    sessionKeys: params.sessionKey ? [params.sessionKey] : [],
    requiredScopes: [APPROVALS_SCOPE, READ_SCOPE],
    urgency: "high",
    canReceive: params.canReceive,
    ...(params.detail && !params.terminal ? { detail: params.detail } : {}),
  };
}

/**
 * What an approval asks for, from its request: an exec command or a plugin approval's title.
 * Chat apps read Markdown, so `fenceCommand` puts the command in a code block there.
 */
export function approvalRequestDetail(
  request: unknown,
  options: { fenceCommand?: boolean } = {},
): string | undefined {
  const source = isRecord(request) ? request : undefined;
  const command = sanitizeNotificationDetail(
    normalizeOptionalString(source?.command),
    NOTIFICATION_DETAIL_MAX_LENGTH - "Command: ".length,
    true,
  );
  if (command) {
    return options.fenceCommand
      ? `Command:\n${formatFencedCodeBlock(command)}`
      : `Command: ${command}`;
  }
  return sanitizeNotificationDetail(normalizeOptionalString(source?.title));
}

/** The Access page, where join requests and member devices are decided. */
const ACCESS_PAGE_PATH = "access";

function openclawIdAttentionCopy(item: OwnerAttention): {
  category: NotificationCategory;
  title: string;
  identifiedBody: string;
  path: string;
} {
  const label = normalizeWebPushDisplayLabel;
  if (item.kind === "browser-request") {
    const name = label(item.name) ?? label(item.email);
    const email = name && name !== label(item.email) ? label(item.email) : undefined;
    const who = name ? `${name}${email ? ` (${email})` : ""}` : "A member";
    return {
      category: "approval-requested",
      title: "Browser sign-in waiting for approval",
      identifiedBody: `${who} is asking to sign in from ${label(item.browser) ?? "a new browser"}.`,
      path: "?openclawId=approve-browser",
    };
  }
  if (item.kind === "member-join") {
    const name = label(item.name) ?? "Someone";
    const email = label(item.email);
    return {
      category: "approval-requested",
      title: "Join request waiting for approval",
      identifiedBody: `${name}${email && email !== name ? ` (${email})` : ""} is asking to join.`,
      path: ACCESS_PAGE_PATH,
    };
  }
  if (item.kind === "node-join") {
    return {
      category: "approval-requested",
      title: "Node join request waiting for approval",
      identifiedBody: `${label(item.name) ?? "A node"} is asking to join as a node.`,
      path: ACCESS_PAGE_PATH,
    };
  }
  if (item.kind === "recovery-use") {
    return {
      category: "account-security",
      title: "Recovery kit used",
      identifiedBody: `${label(item.memberName) ?? "A member"} used a recovery kit to add ${label(item.deviceLabel) ?? "a browser"}.`,
      path: `${ACCESS_PAGE_PATH}?${new URLSearchParams({ member: item.accountId, device: item.peerKey })}`,
    };
  }
  return {
    category: "account-security",
    title: "OpenClaw ID remote access needs attention",
    identifiedBody:
      item.reason === "binding_superseded"
        ? "Newer keys are in use for this claw. Move to new keys on this claw's computer."
        : `Remote access is off: a key file ${item.reason === "key_mismatch" ? "doesn't match" : "is missing"}. Move to new keys on this claw's computer.`,
    path: "?openclawId=move-keys",
  };
}

/**
 * Alerts the claw's owners to a new owner Inbox row. A browser receives it as one of the
 * claw's OpenClaw ID owner devices; a person, in their chat apps, as the profile linked to
 * the claw's owner account. Deciding stays on an owner device, so the alert requires no scope.
 */
export function openclawIdAttentionIntent(params: {
  item: OwnerAttention;
  /** The profile linked to the claw's owner account when the alert was raised. */
  ownerProfileId: string | undefined;
  /** False once the claw's owner account is no longer the one the profile was read for. */
  isOwnerCurrent: () => boolean;
  /** False once OpenClaw ID is off or the row is no longer listed. */
  isCurrent: () => boolean;
}): NotificationIntent {
  const { item, ownerProfileId } = params;
  const copy = openclawIdAttentionCopy(item);
  const id = createHash("sha256").update(item.id).digest("base64url");
  return {
    category: copy.category,
    title: copy.title,
    identifiedTitle: "OpenClaw ID",
    body:
      copy.category === "approval-requested"
        ? "OpenClaw ID needs your approval."
        : "OpenClaw ID needs your attention.",
    identifiedBody: copy.identifiedBody,
    tag: `openclaw-id-${item.kind}-${id}`,
    path: copy.path,
    accountWide: true,
    sessionKeys: [],
    requiredScopes: [],
    urgency: "high",
    canReceive: ({ client }) => {
      if (!params.isCurrent()) {
        return false;
      }
      if (client.connect.device) {
        return client.internal?.openclawIdPrincipal?.kind === "owner";
      }
      return (
        ownerProfileId !== undefined &&
        client.preparedSessionProfile?.profileId === ownerProfileId &&
        params.isOwnerCurrent()
      );
    },
  };
}

/** Recipient-visible labels a destination reads from its authority snapshot. */
export type NotificationLabels = {
  /** The authorized session's explicit label, for `labelsSession` intents. */
  sessionLabel?: string;
  /** The intent agent's sanitized display name, or its id when it has none. */
  agentName?: string;
};

/**
 * Renders intent copy at one detail level. `private` keeps the generic title and body. Above
 * it, the title is the session label, else the intent's `identifiedTitle`, else the agent's
 * display name. At `detailed`, a generated `summary` replaces the identified body; otherwise
 * the intent's `detail` follows it on its own line.
 */
export function renderNotificationCopy(
  intent: NotificationIntent,
  detailLevel: NotificationDetailLevel,
  labels: NotificationLabels = {},
  summary?: string,
): { title: string; body: string } {
  if (detailLevel === "private") {
    return { title: intent.title, body: intent.body };
  }
  const sessionLabel = intent.labelsSession ? labels.sessionLabel : undefined;
  const body = detailLevel === "detailed" && summary ? summary : intent.identifiedBody;
  return {
    title: sessionLabel ?? intent.identifiedTitle ?? labels.agentName ?? intent.title,
    body:
      detailLevel === "detailed" && !summary && intent.detail ? `${body}\n${intent.detail}` : body,
  };
}
