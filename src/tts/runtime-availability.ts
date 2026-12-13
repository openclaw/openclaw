import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { assertionSucceeds } from "../shared/assertion.js";

function assertHostSpeechAvailable(): void {
  assertSecretOwnerAvailable("capability", "tts");
}

let assertRuntimeAvailable = assertHostSpeechAvailable;

export function setSpeechRuntimeAvailabilityGuard(guard: (() => void) | undefined): void {
  assertRuntimeAvailable = guard ?? assertHostSpeechAvailable;
}

export function assertSpeechRuntimeAvailable(): void {
  assertRuntimeAvailable();
}

export function isSpeechRuntimeAvailable(): boolean {
  return assertionSucceeds(assertSpeechRuntimeAvailable);
}
