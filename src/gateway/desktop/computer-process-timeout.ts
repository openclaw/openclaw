import { resolveTimeoutMs } from "../../config/timeout-defaults.js";

export function computerInvokeTimeoutMs(explicitMs?: number) {
  return explicitMs ?? resolveTimeoutMs("desktop.invoke", 60_000);
}
