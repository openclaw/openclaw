import type { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { matchesImageSender } from "../image-completion-steering.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { type RequesterOrigin, resolveRequesterPrincipalKey } from "../requester-origin.js";

const mixedInputs = new WeakSet<OperationalRunInstanceRef>();
const mixedImageRequesters = new WeakMap<OperationalRunInstanceRef, Set<object>>();

export function recordCliSubmittedInput(
  run: OperationalRunInstanceRef,
  opener: string | undefined,
  input: ReturnType<typeof getUserTurnTranscriptAdmissionOwner>,
  owner: boolean,
  origin: RequesterOrigin | undefined,
): (() => void) | undefined {
  let retire: (() => void) | undefined;
  const incoming = input?.requesterOrigin();
  const sameRequester =
    opener && input && resolveRequesterPrincipalKey({ requesterOrigin: incoming }) === opener;
  if (
    !sameRequester ||
    !matchesImageSender(origin, incoming) ||
    (input.inputProvenance && input.inputProvenance.kind !== "external_user")
  ) {
    const inputs = mixedImageRequesters.get(run) ?? new Set<object>();
    const submission = {};
    inputs.add(submission);
    mixedImageRequesters.set(run, inputs);
    retire = () => inputs.delete(submission);
  }
  if (
    owner &&
    (!sameRequester || input.inputProvenance?.kind !== "external_user" || !input.inputSenderIsOwner)
  ) {
    mixedInputs.add(run);
  }
  return retire;
}

export function captureCliImageRequesterCheck(run: OperationalRunInstanceRef) {
  const inputs = mixedImageRequesters.get(run);
  const pending = Array.from(inputs ?? []);
  return () => !pending.some((input) => inputs?.has(input));
}

export function hasMixedCliInput(run: OperationalRunInstanceRef | undefined): boolean {
  return run !== undefined && mixedInputs.has(run);
}
