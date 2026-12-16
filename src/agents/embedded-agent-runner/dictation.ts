import { supportsDictationAudio } from "@openclaw/ai/internal/model-request-body";
import type { QueuedAgentRunParams } from "../command/queued-run-params.types.js";
import { AgentHarnessPreflightError } from "../harness/errors.js";

export function assertDictationRoute(
  recording: QueuedAgentRunParams["dictationRecording"],
  embeddedModel?: Parameters<typeof supportsDictationAudio>[0],
) {
  if (recording?.take && (!embeddedModel || !supportsDictationAudio(embeddedModel))) {
    const message = "This model cannot receive dictation audio. Send again as text.";
    throw new AgentHarnessPreflightError(message, { userMessage: message });
  }
}
