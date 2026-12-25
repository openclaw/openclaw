import { createMemo, createProjection, For, Show } from "solid-js";
import { SettingsSection } from "../../components/solid/settings-ui.tsx";
import { createMsFormatter, formatNumber } from "../../lib/reactive/format.ts";
import { getLocale, t } from "../../lib/reactive/i18n.ts";
import { formatFullDate } from "./metrics.ts";
import type { CostDailyEntry } from "./types.ts";

type UsageHeatmapCell = {
  date: string;
  tokens: number;
  level: 0 | 1 | 2 | 3 | 4;
  column: number;
  row: number;
};

type UsageHeatmapProps = {
  daily: readonly CostDailyEntry[];
  rangeStartDate: string;
  rangeEndDate: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_HEATMAP_DAYS = 52 * 7;

function dateToUtcNoon(date: string): number {
  return new Date(`${date}T12:00:00Z`).getTime();
}

function levelThresholds(values: number[]): [number, number, number] {
  const sorted = values.toSorted((a, b) => a - b);
  const pick = (ratio: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0;
  return [pick(0.25), pick(0.5), pick(0.75)];
}

function levelFor(tokens: number, thresholds: [number, number, number]): UsageHeatmapCell["level"] {
  if (tokens <= 0) {
    return 0;
  }
  if (tokens < thresholds[0]) {
    return 1;
  }
  if (tokens < thresholds[1]) {
    return 2;
  }
  if (tokens < thresholds[2]) {
    return 3;
  }
  return 4;
}

function buildUsageHeatmap(
  daily: readonly CostDailyEntry[],
  rangeStartDate: string,
  rangeEndDate: string,
) {
  const endMs = dateToUtcNoon(rangeEndDate);
  const startMs = Math.max(dateToUtcNoon(rangeStartDate), endMs - (MAX_HEATMAP_DAYS - 1) * DAY_MS);
  const tokensByDate = new Map(daily.map((entry) => [entry.date, entry.totalTokens]));
  const nonZero = daily
    .filter((entry) => {
      const entryMs = dateToUtcNoon(entry.date);
      return entry.totalTokens > 0 && entryMs >= startMs && entryMs <= endMs;
    })
    .map((entry) => entry.totalTokens);
  const thresholds = levelThresholds(nonZero);

  const startWeekday = new Date(startMs).getUTCDay();
  const gridStartMs = startMs - startWeekday * DAY_MS;
  const monthFormat = createMsFormatter({ month: "short", timeZone: "UTC" });
  const cells: UsageHeatmapCell[] = [];
  const monthLabels: string[] = [];
  let previousMonth = -1;
  for (let weekMs = gridStartMs; weekMs <= endMs; weekMs += 7 * DAY_MS) {
    const column = monthLabels.length;
    let firstVisibleMs: number | undefined;
    for (let weekday = 0; weekday < 7; weekday += 1) {
      const dayMs = weekMs + weekday * DAY_MS;
      if (dayMs < startMs || dayMs > endMs) {
        continue;
      }
      firstVisibleMs ??= dayMs;
      const date = new Date(dayMs).toISOString().slice(0, 10);
      const tokens = tokensByDate.get(date) ?? 0;
      cells.push({
        date,
        tokens,
        level: levelFor(tokens, thresholds),
        column,
        row: weekday,
      });
    }
    const labelMs = firstVisibleMs ?? dateToUtcNoon(rangeEndDate);
    const month = new Date(labelMs).getUTCMonth();
    monthLabels.push(month === previousMonth ? "" : monthFormat(labelMs));
    previousMonth = month;
  }
  return { cells, monthLabels };
}

const HEATMAP_CELL = 11;
const HEATMAP_GAP = 3;
const HEATMAP_PITCH = HEATMAP_CELL + HEATMAP_GAP;
const HEATMAP_LEFT = 30;
const HEATMAP_TOP = 18;

const WEEKDAY_LABEL_ROWS = [
  { row: 1, utcDay: Date.UTC(2024, 0, 1) },
  { row: 3, utcDay: Date.UTC(2024, 0, 3) },
  { row: 5, utcDay: Date.UTC(2024, 0, 5) },
];

function HeatmapSvg(props: UsageHeatmapProps) {
  const heatmap = createMemo(() =>
    buildUsageHeatmap(props.daily, props.rangeStartDate, props.rangeEndDate),
  );
  const cells = createProjection(() => heatmap().cells, [], { key: "date" });
  const leadSpan = createMemo(() => {
    const next = heatmap().monthLabels.findIndex((label, index) => index > 0 && Boolean(label));
    return next > 0 && next < 4 ? next : 0;
  });
  const left = () => (leadSpan() === 1 ? -HEATMAP_PITCH : 0);
  const width = () => {
    const labels = heatmap().monthLabels;
    const last = labels.findLastIndex(Boolean);
    return HEATMAP_LEFT + Math.max(labels.length, last + 4) * HEATMAP_PITCH - left();
  };
  const height = HEATMAP_TOP + 7 * HEATMAP_PITCH;
  const weekdayFormat = createMsFormatter({
    weekday: "short",
    timeZone: "UTC",
  });
  return (
    <svg
      class="usage-heatmap__svg"
      viewBox={`${left()} 0 ${width()} ${height}`}
      style={{ "--usage-heatmap-width": `${width()}px` }}
      role="group"
      aria-label={t("usage.heatmap.title")}
    >
      <For each={heatmap().monthLabels} keyed={false}>
        {(label, index) => (
          <Show when={label()}>
            <text
              class="usage-heatmap__month"
              x={HEATMAP_LEFT + index * HEATMAP_PITCH}
              dx={index === 0 && leadSpan() ? leadSpan() * HEATMAP_PITCH - HEATMAP_GAP : 0}
              y="10"
              direction="ltr"
              text-anchor={index === 0 && leadSpan() ? "end" : "start"}
            >
              {label()}
            </text>
          </Show>
        )}
      </For>
      <For each={WEEKDAY_LABEL_ROWS}>
        {({ row, utcDay }) => (
          <text
            class="usage-heatmap__weekday"
            x={HEATMAP_LEFT - 6}
            y={HEATMAP_TOP + row * HEATMAP_PITCH + HEATMAP_CELL - 2}
          >
            {weekdayFormat(utcDay)}
          </text>
        )}
      </For>
      <For each={cells}>
        {(day) => {
          const dateLabel = createMemo(() => {
            getLocale();
            return formatFullDate(day.date);
          });
          const tooltip = createMemo(
            () =>
              `${dateLabel()} · ${t("usage.heatmap.cellTokens", {
                tokens: formatNumber(day.tokens, { maximumFractionDigits: 0 }),
              })}`,
          );
          return (
            <rect
              class={["usage-heatmap__cell", `usage-heatmap__cell--l${day.level}`]}
              x={HEATMAP_LEFT + day.column * HEATMAP_PITCH}
              y={HEATMAP_TOP + day.row * HEATMAP_PITCH}
              width={HEATMAP_CELL}
              height={HEATMAP_CELL}
              rx="2.5"
              role="img"
              data-tooltip={tooltip()}
              aria-label={tooltip()}
            />
          );
        }}
      </For>
    </svg>
  );
}

export function UsageHeatmap(props: UsageHeatmapProps) {
  const visible = () =>
    props.daily.length > 0 &&
    (Date.parse(props.rangeEndDate) - Date.parse(props.rangeStartDate)) / DAY_MS + 1 > 62;
  return (
    <Show when={visible()}>
      <SettingsSection
        title={t("usage.heatmap.title")}
        description={t("usage.heatmap.subtitle")}
        actions={
          <div class="usage-heatmap__legend" aria-hidden="true">
            <span>{t("usage.heatmap.less")}</span>
            <For each={[0, 1, 2, 3, 4]}>
              {(level) => (
                <>
                  {" "}
                  <span class={["usage-heatmap__swatch", `usage-heatmap__cell--l${level}`]} />{" "}
                </>
              )}
            </For>
            <span>{t("usage.heatmap.more")}</span>
          </div>
        }
      >
        {" "}
        <div class="usage-panel usage-heatmap">
          <HeatmapSvg
            daily={props.daily}
            rangeStartDate={props.rangeStartDate}
            rangeEndDate={props.rangeEndDate}
          />
        </div>{" "}
      </SettingsSection>
    </Show>
  );
}
