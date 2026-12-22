import type { EnvironmentsListResult } from "@openclaw/gateway-protocol";
import { readSystemInfo } from "../../lib/system-info.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";

export async function loadSessionSystems({ gateway, client, signal }: SessionsPageRequestScope) {
  const [inventory, host] = await Promise.all([
    client
      .request<EnvironmentsListResult>("environments.list", {}, { signal })
      .catch(() => undefined),
    readSystemInfo(gateway, signal).catch(() => undefined),
  ]);
  return (inventory?.environments ?? []).map(({ id, label, worker }) => ({
    value: id,
    label:
      (id === "gateway" && host?.value.machineName) ||
      label ||
      (worker?.profileId ? `${worker.providerId} · ${worker.profileId}` : id),
  }));
}
