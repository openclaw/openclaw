import { resolveTimeoutMs } from "../config/timeout-defaults.js";

export const prepareTimeoutMs = (env?: NodeJS.ProcessEnv) =>
  resolveTimeoutMs("update.prepare-deadline", 45 * 60_000, undefined, env);

export function requireTimeLeft(deadline: number, expired: string | Error) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw typeof expired === "string" ? new Error(expired) : expired;
  }
  return remaining;
}
