import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type ControllerContextExit = <T>(run: () => T) => T;
const cleanupContext = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionControllerCleanupContext"),
  (): { exit?: ControllerContextExit } => ({}),
);

export function bindSessionControllerCleanupContext(context: { exit<T>(run: () => T): T }): void {
  cleanupContext.exit = (run) => context.exit(run);
}

export function runWithSessionControllerCleanup<T>(run: () => T): T {
  return cleanupContext.exit ? cleanupContext.exit(run) : run();
}
