import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { runWithPreparedRunSourceScope } from "../admitted-run-context.js";
import { readConversationScribeScope } from "../knowledge-scribe-scope.js";
import type { RunCliAgentParams } from "./types.js";

export async function runWithCliPreparationSource<T>(
  params: RunCliAgentParams,
  prepare: () => Promise<T>,
): Promise<T> {
  if (params.toolBindings?.knowledge_scribe === "conversations") {
    readConversationScribeScope(params.prompt);
  }
  if (!params.sessionManager && params.sessionTarget) {
    const { restoreSessionColdTranscript } =
      await import("../../config/sessions/session-cold-storage.js");
    await restoreSessionColdTranscript(params.sessionTarget);
  }
  return runWithSessionTranscriptReadFence(
    params.sessionManager ? undefined : params.userTurnTranscriptRecorder?.getAdmissionReceipt(),
    () => runWithPreparedRunSourceScope(params, prepare),
  );
}
