import type { Model } from "../../llm/types.js";
import type { QueuedAgentRunParams } from "../command/queued-run-params.types.js";
import { AgentHarnessPreflightError } from "../harness/errors.js";

export function assertDictationRoute(
  recording: QueuedAgentRunParams["dictationRecording"],
  embeddedModel?: Pick<Model, "params">,
) {
  if (recording?.take && embeddedModel?.params?.dictationAudio !== true) {
    const message = "This model cannot receive dictation audio. Send again as text.";
    throw new AgentHarnessPreflightError(message, { userMessage: message });
  }
}
