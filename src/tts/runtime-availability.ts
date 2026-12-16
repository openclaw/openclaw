import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { assertionSucceeds } from "../shared/assertion.js";

export function assertSpeechRuntimeAvailable(): void {
  assertSecretOwnerAvailable("capability", "tts");
}

export function isSpeechRuntimeAvailable(): boolean {
  return assertionSucceeds(assertSpeechRuntimeAvailable);
}
