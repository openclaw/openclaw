import { DEFAULT_CRON_ENABLED } from "../config/cron-limits.js";
import type { CronConfig } from "../config/types.cron.js";

export type CronDisabledBy = "cron.enabled" | "OPENCLAW_SKIP_CRON";

export function resolveCronDisabledBy(
  cronConfig: CronConfig | undefined,
  env: NodeJS.ProcessEnv,
): CronDisabledBy[] {
  const disabledBy: CronDisabledBy[] = [];
  if (!(cronConfig?.enabled ?? DEFAULT_CRON_ENABLED)) {
    disabledBy.push("cron.enabled");
  }
  if (env.OPENCLAW_SKIP_CRON === "1") {
    disabledBy.push("OPENCLAW_SKIP_CRON");
  }
  return disabledBy;
}
