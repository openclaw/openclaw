import type { OpenClawConfig } from "../config/types.openclaw.js";
export {
  loadCronStore,
  resolveCronStorePath,
  resolveCronStorePathAsync,
  saveCronStore,
} from "../cron/store.js";

export async function prepareCronDeliveryTargetGuard(
  cfg: OpenClawConfig,
  accountIds: readonly string[],
) {
  const { createCronDeliveryTargetGuard } =
    await import("../cron/delivery-target-writeback.runtime.js");
  return createCronDeliveryTargetGuard(cfg, accountIds);
}
