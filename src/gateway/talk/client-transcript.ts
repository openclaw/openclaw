import { publishTranscriptUpdate } from "../../config/sessions/session-accessor.sqlite-events.js";
import { appendTranscriptMessage } from "../../config/sessions/session-accessor.sqlite-transcript-write.js";
import { isSessionDeliveryGenerationRevokedError } from "../../config/sessions/session-delivery-generation.js";
import {
  composeSessionSourceAssertion,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../../config/sessions/transcript-lease.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { chatRef } from "../../sessions/chat-ref.js";
import type { ClientVoiceSessionWriter } from "../../talk/client-voice-session-source.js";
import { appendClientVoiceTranscript } from "../../talk/client-voice-session.js";
import { sleep } from "../../utils/sleep.js";
import { isDashboardSessionTitleCandidate } from "../dashboard-session-title.js";
import { scheduleChatDashboardSessionTitle } from "../server-methods/chat-send-background.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import type { TalkClientConsultAnswer } from "./client-agent-consult.types.js";
import type { PreparedTalkSessionTarget } from "./session-target.types.js";

export async function appendTalkClientTranscript(
  params: Parameters<typeof appendClientVoiceTranscript>[0] & {
    config: OpenClawConfig;
    sessionTarget: { sessionKey: string; storePath: string };
  },
  context: GatewayRequestContext,
  writer?: Parameters<typeof appendClientVoiceTranscript>[1],
  append: typeof appendClientVoiceTranscript = appendClientVoiceTranscript,
): Promise<void> {
  const scope = { ...params.sessionTarget, agentId: params.agentId };
  if (
    params.role !== "user" ||
    !isDashboardSessionTitleCandidate({ sessionKey: scope.sessionKey, userMessage: params.text })
  ) {
    return append(params, writer);
  }
  let admittedSessionId: string | undefined;
  await append(
    {
      ...params,
      onCommitted(sessionId) {
        admittedSessionId = sessionId;
      },
    },
    writer,
  );
  if (admittedSessionId) {
    scheduleChatDashboardSessionTitle({
      ...scope,
      admittedSessionId,
      cfg: params.config,
      context,
      request: { rawMessage: params.text, normalizedAttachments: [] },
    });
  }
}

const TALK_TRANSCRIPT_RETRY_DELAYS_MS = [0, 500, 2_000] as const;

export async function withTalkTranscriptRetries(
  run: () => Promise<unknown>,
  reconcileUnknown = false,
): Promise<void> {
  let lastError: unknown;
  for (const delayMs of TALK_TRANSCRIPT_RETRY_DELAYS_MS) {
    if (delayMs > 0) {
      await sleep(delayMs);
    }
    try {
      await run();
      return;
    } catch (error) {
      if (hasSqliteWorkerOutcomeUnknown(error) && !reconcileUnknown) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError;
}

export async function appendUnspokenTalkAnswer(
  params: {
    answer: TalkClientConsultAnswer;
    sessionTarget: PreparedTalkSessionTarget;
    voiceSessionId: string;
    assertCurrent: SessionSourceAssertion;
  },
  writer: ClientVoiceSessionWriter,
): Promise<void> {
  const { answer, sessionTarget } = params;
  const target = {
    agentId: sessionTarget.agentId,
    sessionKey: sessionTarget.canonicalKey,
    storePath: sessionTarget.storePath,
    sessionId: answer.sessionId,
    env: writer.options.env,
  };
  const eventId = `talk-detached:${params.voiceSessionId}:${answer.runId}`;
  let lease: TranscriptLease | undefined;
  try {
    lease = await acquireTranscriptLease(chatRef(target), answer, { env: writer.options.env });
    const appended = await appendTranscriptMessage(target, {
      eventId,
      message: {
        ...answer.message,
        usage: undefined,
        idempotencyKey: eventId,
        excludeFromContext: true,
      },
      preparation: {
        source: composeSessionSourceAssertion([params.assertCurrent, lease.assertCurrent]),
      },
    });
    await publishTranscriptUpdate(target, {
      message: appended.message,
      messageId: appended.messageId,
      ...(appended.anchor ? { anchor: appended.anchor } : {}),
    });
  } catch (error) {
    if (!isSessionDeliveryGenerationRevokedError(error)) {
      throw error;
    }
  } finally {
    lease?.release();
  }
}
