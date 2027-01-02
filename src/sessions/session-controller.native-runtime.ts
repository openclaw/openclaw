import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import type { ActiveEmbeddedRunAttachment } from "../agents/embedded-agent-runner/run-state.js";
import { diagnosticLogger as diag } from "../logging/diagnostic.js";

export async function waitForCapturedSessionNativeAttemptEnd(
  sessionId: string,
  timeoutMs: number | null,
  registration: ActiveEmbeddedRunAttachment | undefined,
): Promise<boolean> {
  if (!registration) {
    return true;
  }
  const settled = Promise.all([
    registration.settlement.promise,
    registration.runCleanupSettlement,
  ]).then(() => true);
  if (timeoutMs === null) {
    return await settled;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      settled,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(
          () => {
            diag.warn(`wait timeout: sessionId=${sessionId} timeoutMs=${timeoutMs}`);
            resolve(false);
          },
          resolveTimerTimeoutMs(timeoutMs, 100, 100),
        );
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
