import { isJobEnabled } from "../../cron/service/jobs-scheduling.js";
import type { ResetImpact } from "../../shared/openclaw-id-reset.js";

export function resetSchedulePreview(
  counts: { enabled: number; disabled: number } | null,
  jobs: readonly { enabled: boolean }[] | undefined,
): ResetImpact["scheduledWork"] {
  if (!counts || !jobs) {
    return null;
  }
  const active = jobs.filter(isJobEnabled).length;
  if (active < counts.enabled || jobs.length - active < counts.disabled) {
    return null;
  }
  return { suspended: counts.enabled, retained: active - counts.enabled };
}
