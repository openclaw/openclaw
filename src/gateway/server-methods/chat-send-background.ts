import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import {
  getReplyPayloadMetadata,
  isHostNoticePayload,
  isReplyPayloadTerminalContent,
  stripReplyMediaFailureFallback,
  stripReplyPayloadResponsePrefix,
} from "../../auto-reply/reply-payload.js";
import { getStandaloneSlashCommandName } from "../../auto-reply/reply/reply-inline.js";
import { stripInboundMetadata } from "../../auto-reply/reply/strip-inbound-meta.js";
import { selectBySessionId } from "../../config/sessions/session-entry-view.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { matchesSessionTranscriptAddress } from "../../config/sessions/transcript-store-identity.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { runWithGatewayIndependentRootWorkContinuation } from "../../process/gateway-work-admission.js";
import { AsyncWorkScopeClosedError, getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { isThinTitleOpening } from "../../shared/session-title-opening.js";
import {
  buildDashboardSessionTitleSource,
  isDashboardSessionTitleCandidate,
  maybeGenerateDashboardSessionTitle,
  maybeRefineSessionTitle,
} from "../dashboard-session-title.js";
import type { CreatedGatewaySession } from "../session-create-service.types.js";
import { projectSessionDisplayMessage } from "../session-display-projection.js";
import { sessionTitleRequests, hasExplicitSessionName } from "../session-title-state.js";
import { formatForLog } from "../ws-log.js";
import {
  readChatSendReplyPayload,
  type DeliveredChatSendReply,
} from "./chat-send-command-replies.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import { emitSessionTitleChanged } from "./session-change-event.js";
import type { GatewayRequestContext } from "./types.js";

type DashboardSessionTitleRequest = {
  confirmedRecording?: boolean;
  trackTitle?: (work: Promise<unknown>) => void;
  admittedSessionId: string;
  admittedOccurrence?: Pick<SessionEntry, "sessionId" | "lifecycleRevision">;
  recordedInputStorePath?: string;
  agentId: string;
  cfg: OpenClawConfig;
  context: GatewayRequestContext;
  request: Pick<NormalizedChatSendRequest, "normalizedAttachments" | "rawMessage">;
  sessionKey: string;
  storePath: string;
  operatorAuthority?: AdmittedRunOperatorAuthority;
};

export function holdCreatedDashboardSessionTitle(
  holds: DisposableStack,
  created: CreatedGatewaySession,
  source: string,
) {
  if (
    !hasExplicitSessionName(created.entry) &&
    isDashboardSessionTitleCandidate({ sessionKey: created.key, userMessage: source })
  ) {
    holds.defer(
      sessionTitleRequests.holdCreation({
        storePath: created.storePath,
        sessionKey: created.key,
        sessionId: created.entry.sessionId,
      }),
    );
  }
}

export function scheduleCreatedDashboardSessionTitle(
  created: {
    key: string;
    agentId: string;
    entry: SessionEntry;
    storePath: string;
    isNew: boolean;
  },
  cfg: OpenClawConfig,
  context: GatewayRequestContext,
  titleSource?: string,
): void {
  if (!created.isNew || created.entry.incognito || !titleSource) {
    return;
  }
  scheduleChatDashboardSessionTitle({
    admittedSessionId: created.entry.sessionId,
    admittedOccurrence: {
      sessionId: created.entry.sessionId,
      lifecycleRevision: created.entry.lifecycleRevision,
    },
    agentId: created.agentId,
    cfg,
    context,
    request: { rawMessage: titleSource, normalizedAttachments: [] },
    sessionKey: created.key,
    storePath: created.storePath,
  });
}

function openingReplyText(replies: readonly DeliveredChatSendReply[] | void) {
  let text = "";
  let blockIndex: number | undefined;
  for (const { input, kind } of replies ?? []) {
    const payload = readChatSendReplyPayload(input);
    const metadata = getReplyPayloadMetadata(payload);
    if (
      !isReplyPayloadTerminalContent(payload) ||
      isHostNoticePayload(payload) ||
      metadata?.commandReply ||
      metadata?.sourceReplyFinal === false ||
      metadata?.continuationStatus ||
      metadata?.runFailureReply ||
      metadata?.terminalProviderError ||
      metadata?.rewrittenFailure
    ) {
      continue;
    }
    const delivered = stripReplyPayloadResponsePrefix(payload, payload.text ?? "").trimStart();
    const usage = metadata?.responseUsageLine && `\n${metadata.responseUsageLine}`;
    const textContent = stripReplyMediaFailureFallback(
      usage && delivered.endsWith(usage) ? delivered.slice(0, -usage.length) : delivered,
      metadata?.assistantMediaFailures ?? [],
    );
    if (!textContent) {
      continue;
    }
    const message = projectSessionDisplayMessage(
      { ...payload, role: "assistant", text: textContent, content: textContent },
      { maxChars: 800 },
    );
    if (message?.role === "assistant" && message.text) {
      const index = metadata?.assistantMessageIndex;
      text =
        kind === "block" && index === blockIndex && text
          ? truncateUtf16Safe(`${text}\n${message.text}`, 800)
          : message.text;
      blockIndex = index;
    }
  }
  return text || undefined;
}

export function scheduleChatDashboardSessionTitle(
  params: DashboardSessionTitleRequest,
  retryAfter?: Promise<readonly DeliveredChatSendReply[] | void>,
  inputAnchor?: TranscriptEntryAnchor,
): void {
  const titleSource = buildDashboardSessionTitleSource({
    message: params.request.rawMessage,
    attachments: params.request.normalizedAttachments,
  });
  const openingReply =
    inputAnchor?.activeMessagePosition === 0 &&
    ((params.confirmedRecording && !titleSource) ||
      isThinTitleOpening(stripInboundMetadata(params.request.rawMessage)))
      ? retryAfter?.then(openingReplyText)
      : undefined;
  const needsTitle = isDashboardSessionTitleCandidate({
    sessionKey: params.sessionKey,
    userMessage: titleSource,
    openingReply,
  });
  const followUp =
    params.cfg.session?.refineTitles === true &&
    Boolean(inputAnchor?.activeMessagePosition) &&
    !getStandaloneSlashCommandName(params.request.rawMessage);
  if (!needsTitle && !followUp) {
    return;
  }
  const recorded = params.recordedInputStorePath === undefined ? undefined : inputAnchor;
  const sessionId = recorded?.sessionId ?? params.admittedSessionId;
  const storePath = recorded?.storePath ?? params.storePath;
  const expectedOccurrence =
    !recorded ||
    [params.storePath, params.recordedInputStorePath].some(
      (candidate) =>
        candidate !== undefined &&
        matchesSessionTranscriptAddress(recorded, {
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          sessionId: params.admittedSessionId,
          storePath: candidate,
        }),
    )
      ? selectBySessionId(params.admittedOccurrence, params.admittedSessionId)
      : undefined;
  const releaseOperator = followUp ? params.operatorAuthority?.retain?.() : undefined;
  const work = runWithGatewayIndependentRootWorkContinuation(async () => {
    const target = {
      cfg: params.cfg,
      agentId: params.agentId,
      sessionId,
      expectedOccurrence,
      sessionKey: params.sessionKey,
      storePath,
      onTitleStateChanged: () =>
        emitSessionTitleChanged(params.context, {
          sessionKey: params.sessionKey,
          sessionId,
          agentId: params.agentId,
        }),
    };
    const nameSession = async () => {
      if (needsTitle) {
        await maybeGenerateDashboardSessionTitle({
          ...target,
          currentUserMessage: params.request.rawMessage,
          userMessage: titleSource,
          ...(retryAfter ? { retryAfter } : {}),
          ...(openingReply ? { openingReply } : {}),
          onFallback: () =>
            params.context.logGateway.warn(
              "session title generation exhausted; no model title generated",
            ),
        });
      }
      if (followUp) {
        await maybeRefineSessionTitle({ ...target, operatorAuthority: params.operatorAuthority });
      }
    };
    await nameSession().catch((error: unknown) => {
      const signal = getAsyncWorkSignal();
      const stopped =
        error === signal?.reason ||
        error instanceof AsyncWorkScopeClosedError ||
        isAbortError(error);
      if (!signal?.aborted || !stopped) {
        throw error;
      }
    });
  }, "chat-send:background")
    .catch((err: unknown) => {
      params.context.logGateway.warn(
        `dashboard session title generation failed: ${formatForLog(err)}`,
      );
    })
    .finally(releaseOperator);
  params.trackTitle?.(work);
}
