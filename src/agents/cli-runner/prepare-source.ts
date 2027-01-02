import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { runWithPreparedRunSourceScope } from "../admitted-run-context.js";
import { ConversationScribeWork } from "../knowledge-conversation-scribe.js";
import { readConversationScribeScope } from "../knowledge-scribe-scope.js";
import type { RunCliAgentParams } from "./types.js";

export type CreateConversationScribe = (
  sessionKey: string,
  timezone?: string,
) => ConversationScribeWork;

export async function runWithCliPreparationSource<T>(
  params: RunCliAgentParams,
  prepare: (createScribe: CreateConversationScribe | undefined) => Promise<T>,
): Promise<T> {
  const scope =
    params.toolBindings?.knowledge_scribe === "conversations"
      ? readConversationScribeScope(params.prompt)
      : undefined;
  const started = params.toolBindings?.knowledge_scribe_started_at;
  const createScribe: CreateConversationScribe | undefined = scope
    ? (key, timezone) =>
        ConversationScribeWork.fromPrompt(
          key,
          params.prompt,
          timezone,
          undefined,
          typeof started === "number" ? started : undefined,
          scope,
        )
    : undefined;
  if (!params.sessionManager && params.sessionTarget) {
    const { restoreSessionColdTranscript } =
      await import("../../config/sessions/session-cold-storage.js");
    await restoreSessionColdTranscript(params.sessionTarget);
  }
  return runWithSessionTranscriptReadFence(
    params.sessionManager ? undefined : params.userTurnTranscriptRecorder?.getAdmissionReceipt(),
    () => runWithPreparedRunSourceScope(params, () => prepare(createScribe)),
  );
}
