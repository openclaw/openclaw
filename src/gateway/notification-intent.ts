import { createHash } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core";
import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { buildControlUiSessionPath } from "@openclaw/session-url-contract";
import type {
  WebPushDetailLevel,
  WebPushNotificationCategory,
} from "../../packages/gateway-protocol/src/schema/push.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import {
  holdsRetainedCronRun,
  retainedCronRunBaseKey,
} from "../config/sessions/cron-run-retention.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeCronCompletionText } from "../cron/completion-status.js";
import { createCronExecutionId } from "../cron/run-id.js";
import { sanitizeExecApprovalDisplayText } from "../infra/exec-approval-text-sanitize.js";
import { normalizeWebPushDisplayLabel } from "../infra/push-web-preferences.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { isCronSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { formatFencedCodeBlock } from "../shared/markdown-code.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import { APPROVALS_SCOPE, QUESTIONS_SCOPE } from "./method-scopes.js";
import type { OwnerAttention } from "./openclaw-id/owner-attention.js";
import {
  isNamedOperatorRoleEnforcementEnabled,
  isOperatorRoleEnforcedFor,
  operatorRoleSubject,
} from "./operator-role-enforcement.js";
import {
  authorizeCurrentOperatorRoleScopes,
  resolveGatewayOperatorRoleActor,
  resolveOperatorRoleAgents,
  resolveOperatorRolePolicy,
} from "./operator-role-policy.js";
import { ADMIN_SCOPE, READ_SCOPE } from "./operator-scopes.js";
import type { GatewayBroadcastOpts } from "./server-broadcast-types.js";
import type {
  NotificationReplyOrigin,
  NotificationRunFacts,
} from "./server-methods/shared-types.js";
import type { GatewayClient } from "./server-methods/types.js";
import {
  isGatewayAdmin,
  isSessionSharingOwnerEquivalent,
  sharingIdentity,
} from "./session-sharing-policy.js";
import type { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import type { SessionSharingTarget } from "./session-sharing-target.types.js";
import { canReceiveSessionEvent } from "./session-sharing.js";

type NotificationCategory = WebPushNotificationCategory;
type NotificationDetailLevel = WebPushDetailLevel;

type NotificationRecipientAccess = {
  cfg: OpenClawConfig;
  client: GatewayClient;
  sessionAccess: () => {
    sharing: ReturnType<typeof prepareProjectedSessionSharing>;
    target: (sessionKey: string) => SessionSharingTarget | null;
  };
};

type NotificationRecipient = {
  profileId: string;
  prepare: () => Promise<void>;
  isCurrent: () => boolean;
};

export type NotificationIntent = {
  category: NotificationCategory;
  title: string;
  identifiedTitle?: string;
  body: string;
  identifiedBody: string;
  labelsSession?: boolean;
  tag: string;
  path?: string;
  resolvePath?: (
    cfg: OpenClawConfig,
    snapshot?: { sessions: ReadonlyMap<string, { target: SessionSharingTarget | null }> },
  ) => string | undefined;
  agentId?: string;
  accountWide?: true;
  sessionKeys: readonly string[];
  requiredScopes: readonly string[];
  visibilityScopes?: readonly string[];
  recipient?: NotificationRecipient;
  questionPending?: () => boolean;
  sessionScoped?: true;
  urgency: "normal" | "high";
  canReceive: (access: NotificationRecipientAccess) => boolean;
  replyOrigin?: NotificationRunFacts["replyOrigin"];
  replyOrigins?: readonly NotificationReplyOrigin[];
  iosCompletion?: NotificationRunFacts["iosCompletion"];
  detail?: string;
  summarySource?: NotificationSummarySource;
  readSummary?: () => Promise<string | undefined>;
};

export type NotificationSummarySource =
  | { kind: "agent-finished"; sessionKey: string; agentId?: string; reply: string }
  | { kind: "agent-question"; sessionKey: string; agentId?: string; question: string };

const NOTIFICATION_DETAIL_MAX_LENGTH = 240;
const NOTIFICATION_SUMMARY_INPUT_MAX_LENGTH = 4_000;
const QUESTION_DETAIL_MAX_LENGTH = 160;

export function sanitizeNotificationDetail(
  value: string | undefined,
  maxLength = NOTIFICATION_DETAIL_MAX_LENGTH,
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

export { normalizeCronCompletionText };

type DeletedCronCompletionDestination =
  | { kind: "session"; sessionKey: string }
  | { kind: "activity" };

function resolveDeletedCronCompletionDestination(params: {
  runSessionKey?: string;
  lookupTarget: (sessionKey: string) => SessionSharingTarget | null;
}): DeletedCronCompletionDestination {
  const { runSessionKey, lookupTarget } = params;
  if (runSessionKey && !isCronSessionKey(runSessionKey) && lookupTarget(runSessionKey)) {
    return { kind: "session", sessionKey: runSessionKey };
  }
  return { kind: "activity" };
}

function buildCronAutomationIntentBase(params: {
  event: string;
  payload: unknown;
  value: Record<string, unknown>;
  outcome: "failed" | "finished";
  agentId: string | undefined;
  sessionKeys: readonly string[];
  jobDeleted?: boolean;
}) {
  const { event, payload, value, outcome, sessionKeys, jobDeleted } = params;
  const job = isRecord(value.job) ? value.job : null;
  const jobId = normalizeOptionalString(value.jobId);
  const jobTag = normalizeWebPushDisplayLabel(jobId) ?? outcome;
  const jobName = normalizeWebPushDisplayLabel(job?.name);
  const agentId =
    outcome === "finished"
      ? (params.agentId ?? normalizeOptionalString(job?.agentId))
      : params.agentId;
  const query = new URLSearchParams();
  let runId: string | undefined;
  if (jobId) {
    runId =
      normalizeOptionalString(value.runId) ??
      (typeof value.runAtMs === "number" &&
      Number.isSafeInteger(value.runAtMs) &&
      value.runAtMs >= 0
        ? createCronExecutionId(jobId, value.runAtMs)
        : undefined);
    if (!jobDeleted) {
      query.set("job", jobId);
      if (runId) {
        query.set("run", runId);
      }
    }
  }
  const body = "Check Automations in OpenClaw.";
  const path = jobDeleted ? "automations?activity" : `automations${query.size ? `?${query}` : ""}`;
  return {
    jobId,
    agentId,
    jobTag,
    jobName,
    runId,
    base: {
      title: outcome === "failed" ? "Automation failed" : "Automation finished",
      ...(!agentId && jobName ? { identifiedTitle: jobName } : {}),
      body,
      identifiedBody:
        agentId && jobName
          ? `${jobName} ${outcome}. ${body}`
          : agentId || jobName
            ? `An automation run ${outcome}. ${body}`
            : body,
      path,
      requiredScopes: [READ_SCOPE],
      ...(agentId ? { agentId } : {}),
      sessionKeys,
      canReceive: sessionEventVisibility({ event, payload, agentId, sessionKeys }),
    },
  };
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
    return !(isNamedOperatorRoleEnforcementEnabled(cfg) && sessionKeys.length === 0);
  };
}

function canReceiveSessionlessCronCompletion(params: {
  cfg: OpenClawConfig;
  client: GatewayClient;
  sessionAccess: NotificationRecipientAccess["sessionAccess"];
  jobAgentId?: string;
}): boolean {
  const { cfg, client, sessionAccess, jobAgentId } = params;
  const operatorActor = resolveGatewayOperatorRoleActor(client);
  if (operatorActor?.kind === "operator" && authorizeCurrentOperatorRoleScopes(client, cfg)) {
    return false;
  }
  if (
    isGatewayAdmin(client) ||
    client.internal?.openclawIdPrincipal?.kind === "owner" ||
    client.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID
  ) {
    return true;
  }
  const subject = operatorRoleSubject(client.preparedSessionProfile);
  const roleEnforced =
    isOperatorRoleEnforcedFor(cfg, subject) ||
    subject.openclawIdMember ||
    client.internal?.openclawIdPrincipal?.kind === "member";
  const sharing = sessionAccess().sharing;
  if (sharing.sessionCap === "none" || sharing.sessionCap === "invited") {
    return false;
  }
  const rolePolicy = sharing.policy ?? resolveOperatorRolePolicy(client, cfg);
  if (!roleEnforced && !rolePolicy && sharing.sessionCap === undefined) {
    return true;
  }
  const identity = sharingIdentity(client, operatorActor);
  if (!identity) {
    return isSessionSharingOwnerEquivalent(client, operatorActor);
  }
  const effectiveSessionCap = sharing.sessionCap ?? rolePolicy?.sessions.others;
  if (
    effectiveSessionCap !== "view" &&
    effectiveSessionCap !== "suggest" &&
    effectiveSessionCap !== "write"
  ) {
    return false;
  }
  const allowedAgents =
    rolePolicy && rolePolicy.agents !== "*"
      ? rolePolicy.agents
      : resolveOperatorRoleAgents(client, cfg);
  if (!allowedAgents) {
    return true;
  }
  const effectiveJobAgentId =
    normalizeOptionalString(jobAgentId) ?? tryResolveAmbientOwnerAgentId(cfg);
  return Boolean(effectiveJobAgentId && allowedAgents.includes(effectiveJobAgentId));
}

function cronRunCompletionVisibility(params: {
  event: string;
  payload?: unknown;
  jobAgentId?: string;
  jobSessionKeys: readonly string[];
  runSessionKey?: string;
  runAgentId?: string;
  jobId?: string;
  runSessionId?: string;
  retainedBaseSessionKey?: string;
  jobDeleted?: boolean;
}): NotificationIntent["canReceive"] {
  const {
    event,
    payload,
    jobAgentId,
    jobSessionKeys,
    runSessionKey,
    runAgentId,
    jobId,
    runSessionId,
    retainedBaseSessionKey,
    jobDeleted,
  } = params;
  const owningSessionKeys = runSessionKey
    ? jobSessionKeys.filter((key) => key !== runSessionKey)
    : jobSessionKeys;
  return ({ cfg, client, sessionAccess }) => {
    const prepared = sessionAccess();
    if (jobDeleted) {
      const destination = resolveDeletedCronCompletionDestination({
        runSessionKey,
        lookupTarget: (key) => prepared.target(key),
      });
      if (destination.kind === "activity") {
        if (
          !canReceiveSessionlessCronCompletion({
            cfg,
            client,
            sessionAccess: () => prepared,
            jobAgentId,
          })
        ) {
          return false;
        }
        const liveOwningSessionKeys = owningSessionKeys.filter(
          (key) => prepared.target(key) !== null,
        );
        return (
          liveOwningSessionKeys.length === 0 ||
          canReceiveSessionEvent({
            cfg,
            client,
            prepared,
            sessionKeys: liveOwningSessionKeys,
            ...(jobAgentId ? { agentId: jobAgentId } : {}),
            event,
            payload,
          })
        );
      }
      if (
        owningSessionKeys.length > 0 &&
        !canReceiveSessionEvent({
          cfg,
          client,
          prepared,
          sessionKeys: owningSessionKeys,
          ...(jobAgentId ? { agentId: jobAgentId } : {}),
          event,
          payload,
        })
      ) {
        return false;
      }
      return canReceiveSessionEvent({
        cfg,
        client,
        prepared,
        sessionKeys: [destination.sessionKey],
        ...(runAgentId ? { agentId: runAgentId } : {}),
        event,
        payload,
      });
    }
    if (owningSessionKeys.length === 0 && !runSessionKey) {
      return canReceiveSessionlessCronCompletion({
        cfg,
        client,
        sessionAccess: () => prepared,
        jobAgentId,
      });
    }
    if (
      owningSessionKeys.length > 0 &&
      !canReceiveSessionEvent({
        cfg,
        client,
        prepared,
        sessionKeys: owningSessionKeys,
        ...(jobAgentId ? { agentId: jobAgentId } : {}),
        event,
        payload,
      })
    ) {
      return false;
    }
    if (runSessionKey) {
      let effectiveRunKey = runSessionKey;
      if (!prepared.target(runSessionKey) && retainedBaseSessionKey && jobId && runSessionId) {
        const base = prepared.target(retainedBaseSessionKey);
        if (holdsRetainedCronRun(base?.entry, { jobId, sessionId: runSessionId })) {
          effectiveRunKey = retainedBaseSessionKey;
        }
      }
      if (
        !canReceiveSessionEvent({
          cfg,
          client,
          prepared,
          sessionKeys: [effectiveRunKey],
          ...(runAgentId ? { agentId: runAgentId } : {}),
          event,
          payload,
        })
      ) {
        return false;
      }
    }
    return true;
  };
}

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
    const ordinaryBody = opts?.ordinaryQuestionNotice ? "Waiting for your answer." : undefined;
    const questions = (Array.isArray(value.questions) ? value.questions : []).flatMap((question) =>
      isRecord(question) && typeof question.question === "string" ? [question.question] : [],
    );
    const questionText = questions.join("\n").trim();
    const sessionKey = normalizeOptionalString(value.sessionKey);
    return {
      category: "agent-question",
      title: "Agent question",
      body: ordinaryBody ?? "An agent has a question for you.",
      identifiedBody: ordinaryBody ?? "Has a question for you.",
      labelsSession: true,
      tag: `openclaw-question-${id}`,
      ...(questionId ? { path: `ask/${encodeURIComponent(questionId)}` } : {}),
      requiredScopes: [READ_SCOPE, QUESTIONS_SCOPE],
      urgency: "normal",
      sessionScoped: true,
      ...routing,
      ...(opts?.questionPending ? { questionPending: opts.questionPending } : {}),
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
        : { detail: sanitizeNotificationDetail(questions[0], QUESTION_DETAIL_MAX_LENGTH) }),
    };
  }
  if (
    event === "chat" &&
    value.state === "final" &&
    value.yielded !== true &&
    ((isRecord(value.message) && value.message.role === "assistant") ||
      opts?.notificationRun?.replied === true) &&
    !isTranscriptOnlyOpenClawAssistantMessage(value.message)
  ) {
    const sessionKey = normalizeOptionalString(value.sessionKey);
    const run = opts?.notificationRun;
    if (!run || run.automation || run.hiddenHelper) {
      return null;
    }
    const runId = normalizeWebPushDisplayLabel(value.runId) ?? "finished";
    const body = "An agent completed its response.";
    const reply = readChatMessageText(value.message);
    return {
      category: "agent-finished",
      title: "Agent finished",
      body,
      identifiedBody: "Finished its response.",
      labelsSession: true,
      tag: `openclaw-agent-finished-${runId}`,
      requiredScopes: [READ_SCOPE],
      urgency: "normal",
      ...routing,
      sessionScoped: true,
      ...(run.iosCompletion ? { iosCompletion: run.iosCompletion } : {}),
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
    const meta = buildCronAutomationIntentBase({
      event,
      payload,
      value,
      outcome: "failed",
      agentId,
      sessionKeys,
      jobDeleted: opts?.cronNotification?.jobDeleted === true,
    });
    return {
      category: "scheduled-task-failed",
      tag: `openclaw-cron-failed-${meta.jobTag}`,
      urgency: "high",
      ...meta.base,
    };
  }
  if (event === "cron" && value.action === "finished" && value.status === "ok") {
    const suppressedAnnouncementWithFinalOutput =
      opts?.cronNotification?.hasOutput === true &&
      value.deliveryStatus === "not-delivered" &&
      value.deliverySuppressionReason !== undefined;
    if (
      opts?.cronNotification?.runNotStarted === true ||
      opts?.cronNotification?.suppressed === true ||
      value.triggerFired === false ||
      value.completionStatus === "failed" ||
      value.completionStatus === "unknown" ||
      value.deliveryStatus === "unknown" ||
      (!suppressedAnnouncementWithFinalOutput &&
        (value.deliveryStatus === "not-delivered" || value.deliverySuppressionReason !== undefined))
    ) {
      return null;
    }
    const result = isRecord(value.result) ? value.result : null;
    if (result?.outcome === "no_change") {
      return null;
    }
    const hasDeliveredOutput =
      opts?.cronNotification?.hasOutput !== undefined
        ? opts.cronNotification.hasOutput
        : value.delivered === true ||
          value.deliveryStatus === "delivered" ||
          normalizeCronCompletionText(result?.summary) !== undefined ||
          normalizeCronCompletionText(value.summary) !== undefined;
    if (!hasDeliveredOutput) {
      return null;
    }
    const jobDeleted = opts?.cronNotification?.jobDeleted === true;
    const completionAgentId =
      agentId ?? normalizeOptionalString(opts?.cronNotification?.effectiveAgentId);
    const meta = buildCronAutomationIntentBase({
      event,
      payload,
      value,
      outcome: "finished",
      agentId: completionAgentId,
      sessionKeys,
      jobDeleted,
    });
    const runTag = normalizeWebPushDisplayLabel(meta.runId);
    const runSessionKey = normalizeOptionalString(value.sessionKey);
    const runSessionId = normalizeOptionalString(value.sessionId);
    const runAgentId =
      (runSessionKey ? parseAgentSessionKey(runSessionKey)?.agentId : undefined) ?? meta.agentId;
    const retainedBaseSessionKey =
      runSessionKey && meta.jobId && runSessionId && runAgentId
        ? retainedCronRunBaseKey(runSessionKey, runAgentId, {
            jobId: meta.jobId,
            sessionId: runSessionId,
          })
        : undefined;
    const preparedSessionKeys = [
      ...new Set(
        [...sessionKeys, runSessionKey, retainedBaseSessionKey].filter((key): key is string =>
          Boolean(key),
        ),
      ),
    ];
    const replyOrigins = opts?.cronNotification?.replyOrigins;
    const resolveDeletedRunPath =
      jobDeleted && runSessionKey && !isCronSessionKey(runSessionKey)
        ? (
            cfg: OpenClawConfig,
            snapshot?: { sessions: ReadonlyMap<string, { target: SessionSharingTarget | null }> },
          ): string => {
            const destination = resolveDeletedCronCompletionDestination({
              runSessionKey,
              lookupTarget: (key) => snapshot?.sessions.get(key)?.target ?? null,
            });
            if (destination.kind === "activity") {
              return "automations?activity";
            }
            const sessionPath = buildControlUiSessionPath({
              namespace: "chat",
              sessionKey: destination.sessionKey,
              fallbackAgentId: runAgentId,
              mainKey: cfg.session?.mainKey,
              exactKey: true,
            });
            return sessionPath ? sessionPath.slice(1) : "automations?activity";
          }
        : undefined;
    const { path: basePath, ...baseWithoutPath } = meta.base;
    return {
      category: "scheduled-task-finished",
      tag: runTag
        ? `openclaw-cron-finished-${meta.jobTag}-${runTag}`
        : `openclaw-cron-finished-${meta.jobTag}`,
      urgency: "normal",
      ...baseWithoutPath,
      ...(resolveDeletedRunPath ? { resolvePath: resolveDeletedRunPath } : { path: basePath }),
      sessionKeys: preparedSessionKeys,
      canReceive: cronRunCompletionVisibility({
        event,
        payload,
        jobAgentId: meta.agentId,
        jobSessionKeys: sessionKeys,
        runSessionKey,
        runAgentId,
        jobId: meta.jobId,
        runSessionId,
        retainedBaseSessionKey,
        jobDeleted,
      }),
      ...(replyOrigins?.length ? { replyOrigins } : {}),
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
  excerpt?: string;
  prepare: () => Promise<void>;
  isCurrent: () => boolean;
};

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

export function approvalNotificationIntent(params: {
  approvalId: string;
  terminal: boolean;
  agentId?: string;
  sessionKey?: string;
  canReceive: NotificationIntent["canReceive"];
  detail?: string;
}): NotificationIntent & { path: string } {
  const title = `Approval ${params.terminal ? "updated" : "requested"}`;
  const body = params.terminal
    ? "This approval is no longer pending."
    : "Review this request in OpenClaw.";
  return {
    category: "approval-requested",
    title,
    ...(params.terminal ? { identifiedTitle: title } : { labelsSession: true }),
    body,
    identifiedBody: body,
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

const ACCESS_PAGE_PATH = "access";
const JOIN_REQUEST_REVIEW_TITLE = "OpenClaw ID: Review join requests in Remote access";

function openclawIdAttentionCopy(item: OwnerAttention): {
  category: NotificationCategory;
  title: string;
  identifiedTitle?: string;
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
      identifiedTitle: "OpenClaw ID: Review browser sign-in requests",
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
      identifiedTitle: JOIN_REQUEST_REVIEW_TITLE,
      identifiedBody: `${name}${email && email !== name ? ` (${email})` : ""} is asking to join.`,
      path: ACCESS_PAGE_PATH,
    };
  }
  if (item.kind === "node-join") {
    return {
      category: "approval-requested",
      title: "Node join request waiting for approval",
      identifiedTitle: JOIN_REQUEST_REVIEW_TITLE,
      identifiedBody: `${label(item.name) ?? "A node"} is asking to join as a node.`,
      path: ACCESS_PAGE_PATH,
    };
  }
  if (item.kind === "kit-used") {
    return {
      category: "account-security",
      title: "Recovery kit used",
      identifiedBody:
        "A recovery kit was used to add a device to this claw or to replace a device’s keys. If someone else used a member’s kit, turn off that kit and remove the device in Remote access. If they used yours, reset remote access on the computer that runs this claw.",
      path: ACCESS_PAGE_PATH,
    };
  }
  if (item.kind === "recovery-use") {
    return {
      category: "account-security",
      title: "Recovery kit used",
      identifiedBody: `${label(item.memberName) ?? "A member"} used a recovery kit to set up ${label(item.deviceLabel) ?? "a browser"}.`,
      path: `${ACCESS_PAGE_PATH}?${new URLSearchParams({ member: item.accountId, device: item.peerKey })}`,
    };
  }
  const cause =
    item.reason === "binding_superseded"
      ? "Newer keys are in use for this claw."
      : `Remote access is off: a key file ${item.reason === "key_mismatch" ? "doesn't match" : "is missing"}.`;
  return {
    category: "account-security",
    title: "OpenClaw ID remote access needs attention",
    identifiedBody: `${cause} On the computer running OpenClaw, open the Control UI and choose “Move to new keys” from the account menu.`,
    path: "?openclawId=move-keys",
  };
}

export function openclawIdAttentionIntent(params: {
  item: OwnerAttention;
  ownerProfileId: string | undefined;
  isOwnerCurrent: () => boolean;
  isCurrent: () => boolean;
}): NotificationIntent {
  const { item, ownerProfileId } = params;
  const copy = openclawIdAttentionCopy(item);
  const id = createHash("sha256").update(item.id).digest("base64url");
  return {
    category: copy.category,
    title: copy.title,
    identifiedTitle: copy.identifiedTitle ?? "OpenClaw ID",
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

export type NotificationLabels = {
  sessionLabel?: string;
  agentName?: string;
};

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
