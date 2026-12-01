import type { ConfigUiHint } from "../api/types.ts";
import { i18n } from "../i18n/index.ts";

export type ConfigValueUnit = NonNullable<ConfigUiHint["unit"]>;

type Scale = ReadonlyArray<readonly [factor: number, intlUnit: string]>;

const TIME_SCALE: Scale = [
  [86_400_000, "day"],
  [3_600_000, "hour"],
  [60_000, "minute"],
  [1000, "second"],
  [1, "millisecond"],
];
const BYTE_SCALE: Scale = [
  [1024 ** 3, "gigabyte"],
  [1024 ** 2, "megabyte"],
  [1024, "kilobyte"],
  [1, "byte"],
];
const UNIT_BASE: Record<ConfigValueUnit, readonly [factor: number, scale: Scale]> = {
  ms: [1, TIME_SCALE],
  seconds: [1000, TIME_SCALE],
  minutes: [60_000, TIME_SCALE],
  hours: [3_600_000, TIME_SCALE],
  days: [86_400_000, TIME_SCALE],
  bytes: [1, BYTE_SCALE],
};

function format(value: number, unit: string, parts = false): string {
  const formatter = new Intl.NumberFormat(i18n.getLocale(), {
    style: "unit",
    unit,
    unitDisplay: "short",
    maximumFractionDigits: 1,
  });
  return parts
    ? formatter
        .formatToParts(value)
        .filter((part) => part.type === "unit")
        .map((part) => part.value)
        .join("")
    : formatter.format(value);
}

/** Unit label plus a readable conversion, e.g. `ms → 10 min` for 600000. */
export function formatConfigUnitPreview(value: number | undefined, unit: ConfigValueUnit): string {
  const [factor, scale] = UNIT_BASE[unit];
  const ownUnit = scale.find(([unitFactor]) => unitFactor === factor)![1];
  const label = format(2, ownUnit, true);
  if (value === undefined || !Number.isFinite(value) || value === 0) {
    return label;
  }
  const base = Math.abs(value) * factor;
  const [targetFactor, targetUnit] =
    scale.find(([unitFactor]) => base >= unitFactor) ?? scale.at(-1)!;
  return targetUnit === ownUnit
    ? label
    : `${label} → ${format((value * factor) / targetFactor, targetUnit)}`;
}
