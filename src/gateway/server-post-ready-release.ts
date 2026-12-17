import type { ResourceProfile } from "../infra/gateway-resource-profile.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { getActiveGatewayRootWorkCount } from "../process/gateway-work-admission-state.js";

const POST_READY_WORK_START_DELAY_MS = 500;
export const LEAN_POST_READY_FIRST_CHECK_MS = 2_000;
export const LEAN_POST_READY_RETRY_MS = 1_000;
export const LEAN_POST_READY_MAX_DEFER_MS = 60_000;

const POST_READY_JOB_ID = "startup:post-ready-work";

export function schedulePostReadyWorkRelease(params: {
  scheduler: Pick<GatewayScheduler, "now" | "schedule">;
  id?: string;
  profile: ResourceProfile;
  release: () => void;
  isClosing: () => boolean;
  isBusy?: () => boolean;
}): void {
  const id = params.id ?? POST_READY_JOB_ID;
  if (params.profile !== "lean") {
    params.scheduler.schedule({
      id,
      delayMs: POST_READY_WORK_START_DELAY_MS,
      run: params.release,
    });
    return;
  }
  const isBusy =
    params.isBusy ?? (() => getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0);
  const deadlineMs = params.scheduler.now() + LEAN_POST_READY_MAX_DEFER_MS;
  const check = (delayMs: number) => {
    params.scheduler.schedule({
      id,
      delayMs,
      run: () => {
        if (params.isClosing()) {
          return;
        }
        const remainingMs = deadlineMs - params.scheduler.now();
        if (remainingMs > 0 && isBusy()) {
          check(Math.min(LEAN_POST_READY_RETRY_MS, remainingMs));
          return;
        }
        params.release();
      },
    });
  };
  check(LEAN_POST_READY_FIRST_CHECK_MS);
}
