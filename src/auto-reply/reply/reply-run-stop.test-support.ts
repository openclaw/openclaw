import { interruptReplyRunTarget } from "../../sessions/session-controller.js";
import { captureCurrentSessionRunInterruptTarget } from "../../sessions/session-controller.stop-runtime.js";

export async function requestCurrentSessionStop(sessionKey: string): Promise<boolean> {
  const target = captureCurrentSessionRunInterruptTarget(sessionKey);
  if (!target) {
    return false;
  }
  return (await interruptReplyRunTarget(target, null)).aborted;
}
