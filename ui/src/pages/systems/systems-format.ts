import { registerSystemsEnglish } from "../../i18n/locales/en-systems.ts";
import { formatResourceBytes as bytes } from "../../lib/format.ts";
import { prettifyPlatform } from "../../lib/platform-label.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import type { SystemsInventoryRow } from "./systems-data.ts";
import type { Systems } from "./systems-state.ts";
import { SYSTEMS_RANGES } from "./systems-telemetry.ts";

registerEnglishCatalog(registerSystemsEnglish);

export const formatLoad = (value: number | undefined) =>
  value === undefined ? "—" : value.toFixed(2);
export const formatBytes = (value: number | undefined) =>
  value === undefined ? "—" : bytes(value);
export const formatRate = (value: number | undefined) =>
  value === undefined ? "—" : `${bytes(value)}/s`;
export const countLabel = (key: string, count: number, params: Record<string, string> = {}) =>
  t(count === 1 ? `${key}One` : key, { ...params, count: String(count) });
export const clockFormat = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

export function rangeMs(controller: Systems): number {
  return SYSTEMS_RANGES.find((range) => range.id === controller.state.range)!.ms;
}

export function shortIdentifier(id: string): string {
  const raw = id.slice(id.indexOf(":") + 1);
  return raw.length > 14 ? `${raw.slice(0, 6)}…${raw.slice(-4)}` : raw;
}

export function systemName(row: SystemsInventoryRow): string {
  const named =
    row.gatewaySystemInfo?.machineName ?? row.environment.label ?? row.node?.displayName;
  if (named) {
    return named;
  }
  if (row.environment.id === "gateway") {
    return t("systems.host");
  }
  const worker = row.environment.worker;
  if (worker?.profileId) {
    return `${worker.providerId} · ${worker.profileId}`;
  }
  return row.environment.id;
}

function systemKind(row: SystemsInventoryRow): "host" | "worker" | "node" | "device" {
  if (row.environment.id === "gateway") {
    return "host";
  }
  if (row.environment.type === "node") {
    return "node";
  }
  return row.environment.worker && row.environment.worker.providerId !== "device"
    ? "worker"
    : "device";
}

export function systemKindLabel(row: SystemsInventoryRow): string {
  const kind = systemKind(row);
  const profile = row.environment.worker?.profileId;
  return kind === "worker" && profile
    ? t("systems.cloudProfile", { profile })
    : t("systems." + kind);
}

export function isSshMachine(row: SystemsInventoryRow): boolean {
  return row.environment.id.startsWith("node:ssh:");
}

export function systemStatus(row: SystemsInventoryRow): string {
  if (isSshMachine(row)) {
    return t("systems.onDemand");
  }
  return t(
    row.environment.status === "available"
      ? "systems.online"
      : row.environment.status === "unavailable"
        ? "systems.offline"
        : "systems.statuses." + row.environment.status,
  );
}

export function systemPlatform(row: SystemsInventoryRow): string | undefined {
  if (isSshMachine(row)) {
    return t("systems.onDemand");
  }
  const platform = row.gatewaySystemInfo?.osLabel ?? row.environment.platform ?? row.node?.platform;
  return platform ? prettifyPlatform(platform, row.node?.deviceFamily) : undefined;
}

export function sortMachines(rows: readonly SystemsInventoryRow[]): SystemsInventoryRow[] {
  return rows.toSorted(
    (a, b) =>
      Number(b.environment.id === "gateway") - Number(a.environment.id === "gateway") ||
      systemName(a).localeCompare(systemName(b), undefined, { numeric: true }),
  );
}
