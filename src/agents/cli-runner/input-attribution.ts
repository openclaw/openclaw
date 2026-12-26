import type { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { resolveRequesterPrincipalKey } from "../requester-origin.js";

const mixedInputs = new WeakSet<OperationalRunInstanceRef>();
const mixedImageRequesters = new WeakSet<OperationalRunInstanceRef>();

export function recordCliSubmittedInput(
  run: OperationalRunInstanceRef,
  opener: string | undefined,
  input: ReturnType<typeof getUserTurnTranscriptAdmissionOwner>,
  owner: boolean,
): void {
  const sameRequester =
    opener &&
    input &&
    resolveRequesterPrincipalKey({ requesterOrigin: input.requesterOrigin() }) === opener;
  if (!sameRequester || (input.inputProvenance && input.inputProvenance.kind !== "external_user")) {
    mixedImageRequesters.add(run);
  }
  if (
    owner &&
    (!sameRequester || input.inputProvenance?.kind !== "external_user" || !input.inputSenderIsOwner)
  ) {
    mixedInputs.add(run);
  }
}

export function hasMixedImageRequesters(run: OperationalRunInstanceRef): boolean {
  return mixedImageRequesters.has(run) || mixedInputs.has(run);
}

export function hasMixedCliInput(run: OperationalRunInstanceRef | undefined): boolean {
  return run !== undefined && mixedInputs.has(run);
}
