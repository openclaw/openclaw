// Publishes internal mutation notifications after Gateway session patch calls.
import type {
  SessionPatchHookContext,
  SessionPatchHookEvent,
} from "../hooks/internal-hook-types.js";
import {
  hasInternalHookListeners,
  omitHookSessionPrivateAuthority,
  triggerInternalHook,
} from "../hooks/internal-hooks.js";

// Session patch hooks are fire-and-forget internal hooks. The context is cloned
// so hook listeners cannot mutate the live session entry or patch object.
export function triggerSessionPatchHook(
  params: SessionPatchHookContext & Pick<SessionPatchHookEvent, "sessionKey">,
): void {
  if (!hasInternalHookListeners("session", "patch")) {
    return;
  }

  const hookContext: SessionPatchHookContext = structuredClone({
    sessionEntry: omitHookSessionPrivateAuthority(params.sessionEntry),
    patch: params.patch,
    cfg: params.cfg,
  });
  const hookEvent: SessionPatchHookEvent = {
    type: "session",
    action: "patch",
    sessionKey: params.sessionKey,
    context: hookContext,
    timestamp: new Date(),
    messages: [],
  };
  void triggerInternalHook(hookEvent);
}
