import type { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { resolveRequesterPrincipalKey } from "../requester-origin.js";

const mixedInputs = new WeakSet<OperationalRunInstanceRef>();

export function recordCliSubmittedInput(
  run: OperationalRunInstanceRef,
  opener: string | undefined,
  input: ReturnType<typeof getUserTurnTranscriptAdmissionOwner>,
  owner: boolean,
): void {
  if (mixedInputs.has(run)) {
    return;
  }
  if (
    !opener ||
    input?.inputProvenance?.kind !== "external_user" ||
    (owner && !input.inputSenderIsOwner) ||
    resolveRequesterPrincipalKey({ requesterOrigin: input.requesterOrigin() }) !== opener
  ) {
    mixedInputs.add(run);
  }
}

export function hasMixedCliInput(run: OperationalRunInstanceRef | undefined): boolean {
  return run !== undefined && mixedInputs.has(run);
}
