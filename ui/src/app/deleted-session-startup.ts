import type { ApplicationContext } from "./context.ts";

export function readDeletedSessionStartup(
  context: Pick<ApplicationContext, "placementStartup" | "sessions">,
  sessionKey: string,
) {
  const startup = context.placementStartup.get(sessionKey);
  return startup?.initialTurn &&
    (startup.phase === "cancelled" || context.sessions.deletionState(sessionKey) === "confirmed")
    ? startup
    : null;
}
