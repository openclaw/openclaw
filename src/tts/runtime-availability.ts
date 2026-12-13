/** Host-owned availability guard shared by every speech runtime entrypoint. */
import { assertSecretOwnerAvailable } from "../secrets/runtime-degraded-state.js";
import { assertionSucceeds } from "../shared/assertion.js";

function assertHostSpeechAvailable(): void {
  assertSecretOwnerAvailable("capability", "tts");
}

let assertRuntimeAvailable = assertHostSpeechAvailable;

/** Installs the process-lifecycle availability guard owned by the OpenClaw host. */
export function setSpeechRuntimeAvailabilityGuard(guard: (() => void) | undefined): void {
  assertRuntimeAvailable = guard ?? assertHostSpeechAvailable;
}

/** Throws the host's typed unavailable error when speech is configured cold. */
export function assertSpeechRuntimeAvailable(): void {
  assertRuntimeAvailable();
}

/** Returns false only when the installed host guard rejects speech execution. */
export function isSpeechRuntimeAvailable(): boolean {
  return assertionSucceeds(assertSpeechRuntimeAvailable);
}
