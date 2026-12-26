import type { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { matchesImageSender } from "../image-completion-steering.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { type RequesterOrigin, resolveRequesterPrincipalKey } from "../requester-origin.js";

const mixedInputs = new WeakSet<OperationalRunInstanceRef>();
const mixedImageRequesters = new WeakSet<OperationalRunInstanceRef>();

export function recordCliSubmittedInput(
  run: OperationalRunInstanceRef,
  opener: string | undefined,
  input: ReturnType<typeof getUserTurnTranscriptAdmissionOwner>,
  owner: boolean,
  origin: RequesterOrigin | undefined,
): void {
  const incoming = input?.requesterOrigin();
  const sameRequester =
    opener && input && resolveRequesterPrincipalKey({ requesterOrigin: incoming }) === opener;
  if (
    !sameRequester ||
    !matchesImageSender(origin, incoming?.senderId) ||
    (input.inputProvenance && input.inputProvenance.kind !== "external_user")
  ) {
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
  return mixedImageRequesters.has(run);
}

export function hasMixedCliInput(run: OperationalRunInstanceRef | undefined): boolean {
  return run !== undefined && mixedInputs.has(run);
}
