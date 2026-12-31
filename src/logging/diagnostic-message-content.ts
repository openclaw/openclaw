import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { truncateDiagnosticContent } from "../infra/diagnostic-content.js";
import {
  emitInternalDiagnosticEvent,
  type DiagnosticEventInput,
} from "../infra/diagnostic-events.js";
import { resolveDiagnosticModelContentCapturePolicy } from "../infra/diagnostic-llm-content.js";
import { markParticipantProcessingReported } from "../infra/diagnostic-trace-context.js";

export function emitMessageProcessedDiagnosticEvent(
  params: Omit<Extract<DiagnosticEventInput, { type: "message.processed" }>, "type"> & {
    userPrompt?: string;
    finalResponse?: string;
  },
): void {
  const contentPolicy = resolveDiagnosticModelContentCapturePolicy(getRuntimeConfigSnapshot());
  const messageContent: { userPrompt?: string; finalResponse?: string } | undefined =
    contentPolicy.inputMessages || contentPolicy.outputMessages
      ? {
          ...(contentPolicy.inputMessages && params.userPrompt !== undefined
            ? { userPrompt: truncateDiagnosticContent(params.userPrompt) }
            : {}),
          ...(contentPolicy.outputMessages && params.finalResponse !== undefined
            ? { finalResponse: truncateDiagnosticContent(params.finalResponse) }
            : {}),
        }
      : undefined;
  const hasContent = messageContent !== undefined && Object.keys(messageContent).length > 0;
  const { userPrompt: _userPrompt, finalResponse: _finalResponse, ...event } = params;
  emitInternalDiagnosticEvent(
    {
      type: "message.processed" as const,
      ...event,
      trace: markParticipantProcessingReported() ?? event.trace,
    },
    hasContent ? { messageContent } : undefined,
  );
}
