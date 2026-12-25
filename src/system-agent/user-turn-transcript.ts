import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";

export function createSystemAgentUserTurnRecorder(prompt: string) {
  const recorder = createUserTurnTranscriptRecorder({
    input: { text: prompt },
    target: () => undefined,
  });
  delete recorder.captureModelPromptProjection;
  delete recorder.prepareModelPromptProjection;
  return recorder;
}
