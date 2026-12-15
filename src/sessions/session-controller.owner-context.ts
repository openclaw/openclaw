import type { SessionAdmissionTransition } from "../config/sessions/session-admission-transition.types.js";
import { AsyncContext } from "../shared/async-context.js";
import { bindSessionControllerCleanupContext } from "./session-controller.cleanup-context.js";
import type { OwnerContext } from "./session-controller.contracts.js";
import { sessionTargetOwnersMatch, type SessionTarget } from "./session-controller.target.js";

export const ownerContext = new AsyncContext<OwnerContext>(
  Symbol.for("openclaw.sessionControllerOwnerContext"),
);
bindSessionControllerCleanupContext(ownerContext);

export function bindSessionEffectTransition(
  target: SessionTarget,
  owner: object,
  adopt: (transition: SessionAdmissionTransition, isActive: () => boolean) => void,
): void {
  for (const effect of [...(ownerContext.getStore()?.effects ?? [])].toReversed()) {
    if (
      !effect.ref.isActive() ||
      !sessionTargetOwnersMatch(effect.ref.target, target) ||
      effect.ref.target.sessionKey !== target.sessionKey
    ) {
      continue;
    }
    (effect.admissionTransitions ??= new Map()).set(owner, adopt);
    return;
  }
}

export function acknowledgeSessionEffectTransition(
  target: SessionTarget,
  transition: SessionAdmissionTransition,
): void {
  for (const effect of ownerContext.getStore()?.effects ?? []) {
    if (
      effect.ref.isActive() &&
      sessionTargetOwnersMatch(effect.ref.target, target) &&
      effect.ref.target.sessionKey === target.sessionKey
    ) {
      for (const adopt of effect.admissionTransitions?.values() ?? []) {
        adopt(transition, () => effect.ref.isActive());
      }
    }
  }
}

export { runWithSessionControllerCleanup } from "./session-controller.cleanup-context.js";
