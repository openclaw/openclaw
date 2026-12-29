import { AsyncLocalStorage } from "node:async_hooks";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import { normalizeAccountId } from "../routing/account-id.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { acceptedSteerOrigins } from "../sessions/reply-operation-steered-input.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { type RequesterOrigin, resolveRequesterPrincipalKey } from "./requester-origin.js";

type ImageSteering = { origin: RequesterOrigin; sourceSessionKey: string; sessionId: string };
type ImageToolCheck = { matches: () => boolean; eligible?: boolean };
const storage = resolveGlobalSingleton(
  Symbol.for("openclaw.imageCompletionSteering"),
  () => new AsyncLocalStorage<{ completion?: ImageSteering; tool?: () => ImageToolCheck }>(),
);

export function withImageCompletionSteering<T>(scope: ImageSteering, run: () => T): T {
  return storage.run({ completion: scope }, run);
}

export function bindImageCompletionSteering() {
  const completion = storage.getStore()?.completion;
  return <T>(run: () => T, tool: () => ImageToolCheck) => storage.run({ completion, tool }, run);
}

export function currentImageToolCheck() {
  return storage.getStore()?.tool?.();
}

export function imageCompletionSteeringOrigin(run: {
  sessionKey?: string;
  sessionId: string;
  inputProvenance?: InputProvenance;
}) {
  const input = run.inputProvenance;
  if (input?.kind !== "inter_session" || input.sourceTool !== "image_generate") {
    return undefined;
  }
  const scope = storage.getStore()?.completion;
  return scope &&
    scope.sourceSessionKey === input.sourceSessionKey &&
    matchesSessionGeneration(
      { exact: "transcript", sessionId: scope.sessionId },
      { sessionId: run.sessionId },
    ) &&
    scope.origin.sessionKey === run.sessionKey
    ? scope.origin
    : undefined;
}

export function matchesImageSender(
  origin: RequesterOrigin | undefined,
  incoming: Pick<RequesterOrigin, "messageProvider" | "accountId" | "senderId"> | undefined,
): boolean {
  return (
    origin?.operatorProfileId !== GATEWAY_OWNER_PROFILE_ID ||
    (Boolean(origin.messageProvider) &&
      origin.messageProvider === incoming?.messageProvider &&
      (origin.messageProvider === INTERNAL_MESSAGE_CHANNEL ||
        (normalizeAccountId(origin.accountId) === normalizeAccountId(incoming?.accountId) &&
          Boolean(origin.senderId?.trim() && origin.senderId === incoming?.senderId))))
  );
}

const submittedImageInputs = new WeakMap<object, Set<object>>();

export function recordMixedImageInput(run: object, operation?: object) {
  const input = {};
  const owners = [run, operation].map((owner) => {
    if (!owner) {
      return undefined;
    }
    const inputs = submittedImageInputs.get(owner) ?? new Set<object>();
    inputs.add(input);
    submittedImageInputs.set(owner, inputs);
    return inputs;
  });
  return () => owners.forEach((inputs) => inputs?.delete(input));
}

export function captureSubmittedImageCheck(owner: object | undefined) {
  const inputs = owner && submittedImageInputs.get(owner);
  const pending = Array.from(inputs ?? []);
  return () => !pending.some((input) => inputs?.has(input));
}

export function captureImageRequesterCheck(
  origin: RequesterOrigin | undefined,
  operation: object | undefined,
) {
  const requester = resolveRequesterPrincipalKey({ requesterOrigin: origin });
  const blockers: { withdrawn: boolean }[] = [];
  for (const { origin: incoming, attempt } of acceptedSteerOrigins(operation)) {
    if (
      !requester ||
      resolveRequesterPrincipalKey({ requesterOrigin: incoming }) !== requester ||
      !matchesImageSender(origin, incoming)
    ) {
      blockers.push(attempt);
    }
  }
  const submitted = captureSubmittedImageCheck(operation);
  return () => submitted() && blockers.every((attempt) => attempt.withdrawn);
}
