import { AsyncLocalStorage } from "node:async_hooks";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import type { RequesterOrigin } from "./requester-origin.js";

type ImageSteering = { origin: RequesterOrigin; sourceSessionKey: string; sessionId: string };
const storage = resolveGlobalSingleton(
  Symbol.for("openclaw.imageCompletionSteering"),
  () => new AsyncLocalStorage<ImageSteering>(),
);

export function withImageCompletionSteering<T>(scope: ImageSteering, run: () => T): T {
  return storage.run(scope, run);
}

export function bindImageCompletionSteering() {
  const scope = storage.getStore();
  return scope ? <T>(run: () => T) => storage.run(scope, run) : undefined;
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
  const scope = storage.getStore();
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
  senderId: string | null | undefined,
): boolean {
  return (
    origin?.operatorProfileId !== GATEWAY_OWNER_PROFILE_ID ||
    origin.messageProvider === INTERNAL_MESSAGE_CHANNEL ||
    Boolean(origin.senderId?.trim() && origin.senderId === senderId)
  );
}
