import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { CronJob } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";

export function patchCronJobDefinition(
  client: GatewayBrowserClient,
  job: Pick<CronJob, "id" | "configRevision">,
  patch: Record<string, unknown>,
  option?: Parameters<GatewayBrowserClient["request"]>[2] | "standalone",
): Promise<CronJob & { warning?: string }> {
  if (!job.configRevision) {
    throw new Error(t("cron.missingConfigRevision"));
  }
  return client.request<CronJob>(
    "cron.update",
    {
      id: job.id,
      expectedConfigRevision: job.configRevision,
      patch,
      ...(option === "standalone" ? { standalone: true } : {}),
    },
    ...(option && option !== "standalone" ? [option] : []),
  );
}
