import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import type { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { matchesImageSender, recordMixedImageInput } from "../image-completion-steering.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { type RequesterOrigin, resolveRequesterPrincipalKey } from "../requester-origin.js";

const mixedInputs = new WeakSet<OperationalRunInstanceRef>();

export function recordCliSubmittedInput(
  run: OperationalRunInstanceRef,
  opener: string | undefined,
  input: ReturnType<typeof getUserTurnTranscriptAdmissionOwner>,
  owner: boolean,
  origin: RequesterOrigin | undefined,
  operation?: object,
  completionReport = false,
): (() => void) | undefined {
  let retire: (() => void) | undefined;
  const incoming = input?.requesterOrigin();
  const sameRequester =
    opener && input && resolveRequesterPrincipalKey({ requesterOrigin: incoming }) === opener;
  if (
    !completionReport &&
    (!sameRequester ||
      !matchesImageSender(origin, incoming) ||
      (input.inputProvenance &&
        input.inputProvenance.kind !== "external_user" &&
        !isProgressCardRefreshInputProvenance(input.inputProvenance)))
  ) {
    retire = recordMixedImageInput(run, operation);
  }
  if (
    owner &&
    (!sameRequester || input.inputProvenance?.kind !== "external_user" || !input.inputSenderIsOwner)
  ) {
    mixedInputs.add(run);
  }
  return retire;
}

export function hasMixedCliInput(run: OperationalRunInstanceRef | undefined): boolean {
  return run !== undefined && mixedInputs.has(run);
}
