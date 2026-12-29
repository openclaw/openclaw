import type {
  SessionPatchHookContext,
  SessionPatchHookEvent,
} from "../hooks/internal-hook-types.js";
import {
  hasInternalHookListeners,
  omitHookSessionOperatorSources,
  triggerInternalHook,
} from "../hooks/internal-hooks.js";

export function triggerSessionPatchHook(
  params: SessionPatchHookContext & Pick<SessionPatchHookEvent, "sessionKey">,
): void {
  if (!hasInternalHookListeners("session", "patch")) {
    return;
  }

  const hookContext: SessionPatchHookContext = structuredClone({
    sessionEntry: omitHookSessionOperatorSources(params.sessionEntry),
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
