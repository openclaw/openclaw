import type { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { resolveRequesterPrincipalKey } from "../requester-origin.js";

// A warm child and its bearer outlive this exact run. Mixed authorship does not.
const mixedInputs = new WeakSet<OperationalRunInstanceRef>();

/** Record only native submission, never queue preparation or a later transcript ACK. */
export function recordCliSubmittedInput(
  run: OperationalRunInstanceRef | undefined,
  opener: string | undefined,
  input: ReturnType<typeof getUserTurnTranscriptAdmissionOwner>,
): void {
  if (!run || mixedInputs.has(run)) {
    return;
  }
  if (
    !opener ||
    input?.inputProvenance?.kind !== "external_user" ||
    !input.inputSenderIsOwner ||
    resolveRequesterPrincipalKey({ requesterOrigin: input.requesterOrigin() }) !== opener
  ) {
    mixedInputs.add(run);
  }
}

/** Attribution only. The admitted execution's requester and tool policy do not change. */
export function hasMixedCliInput(run: OperationalRunInstanceRef | undefined): boolean {
  return run !== undefined && mixedInputs.has(run);
}
