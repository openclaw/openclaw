import { cloneEnvWithPlatformSemantics } from "../config/config-env-vars.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../state/openclaw-state-worker-store.js";

export function listWebPushSubscriptions(stateDir?: string) {
  const env = cloneEnvWithPlatformSemantics(process.env);
  if (stateDir) {
    env.OPENCLAW_STATE_DIR = stateDir;
  }
  return executeOpenClawStateWorker(captureOpenClawStateWorkerContext({ env }), {
    type: "webPush.listWebPushSubscriptions",
    input: undefined,
  });
}
