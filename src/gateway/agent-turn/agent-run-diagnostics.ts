import type { SubsystemLogger } from "../../logging/subsystem.js";
import { defaultRuntime } from "../../runtime.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import type { DedupeEntry } from "../server-shared.js";
import { formatForLog } from "../ws-log.js";

export function createAgentRunDiagnostics(
  sessionKey: string | undefined,
  isIncognitoEntry: boolean | undefined,
  log: Pick<SubsystemLogger, "warn">,
) {
  const incognito = isIncognitoEntry === true || isIncognitoSessionKey(sessionKey);
  const privateError = "Incognito agent error.";
  return {
    incognito,
    runtime: incognito ? { log() {}, error() {}, exit: defaultRuntime.exit } : defaultRuntime,
    warning: (message: string) => (error: unknown) =>
      log.warn(`${message}: ${incognito ? privateError : formatForLog(error)}`),
    forReplay: (entry: DedupeEntry): DedupeEntry =>
      incognito ? { ...entry, incognito: true } : entry,
    errorMeta: (message: string | undefined, includeError = true) => ({
      ...(message !== undefined && includeError
        ? { error: incognito ? privateError : message }
        : {}),
      ...(message !== undefined && incognito ? { errorMessage: privateError } : {}),
    }),
  };
}
