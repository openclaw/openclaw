import type {
  QuestionRecord,
  QuestionResolvedEvent,
} from "../../packages/gateway-protocol/src/index.js";
import { formatRestartedQuestionResult } from "../agents/tools/ask-user-tool-normalization.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkAdmission } from "../process/gateway-work-admission.js";
import type { QuestionObservation, ResumableQuestion } from "./question-manager.js";
import {
  questionBroadcastOptions,
  withPreparedQuestionSessionFacts,
} from "./question-session-access.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { acceptRestartResumeReceipt } from "./session-restart-resume-failure.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";

const log = createSubsystemLogger("gateway/questions");

type AskingSession = Omit<ResumableQuestion, "record">;

export async function restoreRestartQuestions(
  context: GatewayRequestContext,
  session: AskingSession,
  records: readonly QuestionRecord[],
): Promise<boolean> {
  const manager = context.questionManager;
  let restored = false;
  for (const record of records) {
    const observation = manager?.restore({ record, ...session }, async (event, resolved) => {
      await publishRestoredQuestion(context, session, "question.resolved", event, resolved);
      void continueAfterRestoredQuestion(context, session, resolved.record);
    });
    if (observation) {
      restored = true;
      await publishRestoredQuestion(context, session, "question.requested", record, observation);
    }
  }
  return restored;
}

async function publishRestoredQuestion(
  context: GatewayRequestContext,
  session: AskingSession,
  event: "question.requested" | "question.resolved",
  payload: QuestionRecord | QuestionResolvedEvent,
  observation: QuestionObservation,
): Promise<void> {
  try {
    await withPreparedQuestionSessionFacts(
      context,
      [session],
      ([prepared]) => {
        const cfg = context.getRuntimeConfig();
        let publishing = true;
        const recipients = questionBroadcastOptions({
          observation,
          prepared,
          ...(event === "question.requested" ? { expectedRecord: observation.record } : {}),
          cfg,
          isPublishing: () => publishing,
        });
        try {
          context.broadcast(event, payload, {
            ...(cfg.gateway?.roles
              ? { sessionKeys: [session.sessionKey], agentId: session.agentId }
              : {}),
            ...recipients,
          });
        } finally {
          publishing = false;
        }
      },
      {
        assertCurrent: () => {
          if (!observation.isCurrent()) {
            throw new Error("Question publication owner retired");
          }
        },
      },
    );
  } catch (error) {
    log.warn(`Restored question event ${event} could not publish: ${formatErrorMessage(error)}`);
  }
}

async function continueAfterRestoredQuestion(
  context: GatewayRequestContext,
  { agentId, sessionKey, operatorSource }: AskingSession,
  record: QuestionRecord,
): Promise<void> {
  const contextKey = `question:${record.id}`;
  const text = formatRestartedQuestionResult(record);
  let authority: Awaited<ReturnType<typeof prepareSessionSystemTurnAuthority>>;
  try {
    await runWithGatewayDetachedWorkAdmission(async () => {
      const entry = await readSessionEntryReadOnlyInWorker({
        agentId,
        sessionKey,
        projection: "list",
      });
      if (!entry) {
        throw new Error("The asking conversation is unavailable.");
      }
      authority = await prepareSessionSystemTurnAuthority({
        context,
        agentId,
        sessionKey,
        sessionId: entry.sessionId,
        preserveRecordedSource: true,
        operatorSource,
      });
      const captured = await captureSessionEventTargetForHost(agentId, sessionKey, {
        operatorAuthority: authority?.authority,
      });
      const receipt = withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
        enqueueSessionEventForHost(text, {
          agentId,
          sessionKey,
          source: "tool_handoff",
          contextKey,
          expectedTarget: captured,
        }),
      );
      const accepted = acceptRestartResumeReceipt(receipt, sessionKey, authority, log);
      authority = undefined;
      await accepted;
    }, "question:restored-continuation");
  } catch (error) {
    authority?.release();
    const reason = formatErrorMessage(error);
    log.warn(`Question ${record.id} could not continue its conversation: ${reason}`);
    const { appendAssistantMessageToSessionTranscript } =
      await import("../config/sessions/transcript.js");
    const notice = await appendAssistantMessageToSessionTranscript({
      agentId,
      sessionKey,
      idempotencyKey: `${contextKey}:undelivered`,
      text:
        `${text}\n\nThis answer could not continue the conversation automatically: ${reason}. ` +
        "Send a message to continue from it; do not ask again.",
    }).catch((noticeError: unknown) => ({ ok: false, reason: formatErrorMessage(noticeError) }));
    if (!notice.ok) {
      log.warn(`Question ${record.id} notice failed: ${notice.reason}`);
    }
  }
}
