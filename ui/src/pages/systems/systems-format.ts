import { formatResourceBytes as bytes } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { SystemsInventoryRow } from "./systems-data.ts";
import { systemName } from "./systems-sidebar.tsx";
import type { Systems } from "./systems-state.ts";
import { SYSTEMS_RANGES } from "./systems-telemetry.ts";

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

export function sortMachines(rows: readonly SystemsInventoryRow[]): SystemsInventoryRow[] {
  return rows.toSorted(
    (a, b) =>
      Number(b.environment.id === "gateway") - Number(a.environment.id === "gateway") ||
      systemName(a).localeCompare(systemName(b), undefined, { numeric: true }),
  );
}
