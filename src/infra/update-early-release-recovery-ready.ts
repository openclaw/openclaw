import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { GatewayServiceControl } from "./update-early-release-recovery-service.js";

const READY_TIMEOUT_MS = 20 * 60_000;

export async function waitForGatewayReady(
  service: Pick<GatewayServiceControl, "state" | "failure" | "restarts" | "startLimit">,
  probe: () => Promise<boolean>,
  { now, log }: { now: () => number; log: (line: string) => void },
): Promise<boolean> {
  const burst = await service.startLimit();
  let first = await service.restarts();
  const until =
    now() + resolveTimeoutMs("infra.update-early-release-recovery-ready", READY_TIMEOUT_MS);
  while (now() < until) {
    if (await probe()) {
      return true;
    }
    const [state, restarts] = [await service.state(), await service.restarts()];
    first = Math.min(first, restarts);
    if (state === "failed" || restarts - first >= burst) {
      const result = state === "failed" ? await service.failure() : "";
      log(
        `the Gateway service ${result ? `failed (${result})` : `restarted ${restarts - first} times`}`,
      );
      return false;
    }
  }
  return false;
}
