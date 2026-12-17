import { assertionSucceeds } from "../shared/assertion.js";

let assertRuntimeAvailable: (() => void) | undefined;

export function setSpeechRuntimeAvailabilityGuard(guard: (() => void) | undefined): void {
  assertRuntimeAvailable = guard;
}

export function assertSpeechRuntimeAvailable(): void {
  assertRuntimeAvailable?.();
}

export function isSpeechRuntimeAvailable(): boolean {
  return assertionSucceeds(assertSpeechRuntimeAvailable);
}
