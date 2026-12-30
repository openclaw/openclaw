import type { EnvironmentsListResult } from "@openclaw/gateway-protocol";
import { readSystemInfo } from "../../lib/system-info.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";

export async function loadSessionDevices({ gateway, client, signal }: SessionsPageRequestScope) {
  const [inventory, host] = await Promise.all([
    client
      .request<EnvironmentsListResult>("environments.list", {}, { signal })
      .catch(() => undefined),
    readSystemInfo(gateway, signal).catch(() => undefined),
  ]);
  const devices = (inventory?.environments ?? [])
    .filter(({ id }) => id !== "gateway")
    .map(({ id, label, worker }) => ({
      value: id,
      label: label || (worker?.profileId ? `${worker.providerId} · ${worker.profileId}` : id),
    }));
  const name = host?.value.machineName?.trim();
  if (name) {
    devices.unshift({ value: "gateway", label: name });
  }
  return devices;
}
