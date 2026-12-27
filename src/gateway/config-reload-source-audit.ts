import { homedir } from "node:os";
import {
  appendConfigAuditRecord,
  type ConfigExternalChangeAuditRecord,
} from "../config/io.audit.js";

export async function appendExternalConfigReloadAudit(
  configPath: string,
  record: Omit<ConfigExternalChangeAuditRecord, "ts" | "source" | "event" | "configPath">,
): Promise<void> {
  if (
    record.valid &&
    record.changedPaths?.some((path) => path === "auth" || path.startsWith("auth.order"))
  ) {
    const { forgetEditedAuthOrders } =
      await import("../commands/doctor/shared/legacy-config-auth-order.js");
    await forgetEditedAuthOrders(record.changedPaths);
  }
  await appendConfigAuditRecord({
    env: process.env,
    homedir,
    record: {
      ts: new Date().toISOString(),
      source: "config-io",
      event: "config.external",
      configPath,
      ...record,
    },
  });
}
