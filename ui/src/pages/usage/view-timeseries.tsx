import { expectDefined } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { For, Show, onSettled } from "solid-js";
import { SettingsSegmented } from "../../components/solid/settings-ui.tsx";
import { createMsFormatter, formatTimeMs } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { prepareUsageDateRange } from "./helpers.ts";
import { formatAnalysisCost, formatUsageCost, formatUsageTokens } from "./metrics.ts";
import { renderUsageRefreshStatus } from "./page-shell.tsx";
import { createUsageRead, UsagePending, UsageReadStatus, type UsageRead } from "./read-status.tsx";
import type { UsageProps, UsageSessionEntry } from "./types.ts";
import { USAGE_TOKEN_CATEGORIES } from "./view-chart.tsx";

const CHART_BAR_WIDTH_RATIO = 0.75; // Fraction of slot used for bar (rest is gap)
const CHART_MAX_BAR_WIDTH = 8; // Max bar width in SVG viewBox units
const CHART_SELECTION_OPACITY = 0.06;
const HANDLE_WIDTH = 5; // Width of drag handle in SVG units
const HANDLE_HEIGHT = 12;
const HANDLE_GRIP_OFFSET = 0.7; // Offset of grip lines inside handle

type TimeSeriesProps = {
  detail: UsageProps["detail"];
  callbacks: UsageProps["callbacks"]["details"];
  view: ReturnType<typeof deriveTimeSeries>;
};

export function formatTimeSeriesCost(cost: number, partial: boolean): string {
  if (!partial) {
    return formatUsageCost(cost);
  }
  return cost > 0
    ? `${formatAnalysisCost(cost)} (${t("usage.partialShort")})`
    : t("usage.overview.unpriced");
}

export function deriveTimeSeries(
  detail: Pick<
    UsageProps["detail"],
    | "timeSeries"
    | "timeSeriesStatus"
    | "timeSeriesMode"
    | "timeSeriesBreakdownMode"
    | "timeSeriesCursorStart"
    | "timeSeriesCursorEnd"
  >,
  range: ReturnType<typeof prepareUsageDateRange>,
  usage: UsageSessionEntry["usage"],
) {
  const {
    timeSeries,
    timeSeriesStatus: status,
    timeSeriesMode: mode,
    timeSeriesBreakdownMode: breakdownMode,
    timeSeriesCursorStart: cursorStart,
    timeSeriesCursorEnd: cursorEnd,
  } = detail;
  const { matches, timeZone } = range;
  const allPoints = timeSeries?.points ?? [];
  const rangePoints = matches ? allPoints.filter((point) => matches(point.timestamp)) : allPoints;
  const hasSelection = cursorStart !== null && cursorEnd !== null;
  const rangeStartTs = hasSelection ? Math.min(cursorStart, cursorEnd) : 0;
  const rangeEndTs = hasSelection ? Math.max(cursorStart, cursorEnd) : Infinity;
  let rangeStartIdx = 0;
  let rangeEndIdx = rangePoints.length;
  if (hasSelection) {
    rangeStartIdx = rangePoints.findIndex((point) => point.timestamp >= rangeStartTs);
    if (rangeStartIdx === -1) {
      rangeStartIdx = rangePoints.length;
    }
    const endIdx = rangePoints.findIndex((point) => point.timestamp > rangeEndTs);
    rangeEndIdx = endIdx === -1 ? rangePoints.length : endIdx;
  }
  const selectedPoints = hasSelection ? rangePoints.slice(rangeStartIdx, rangeEndIdx) : rangePoints;
  const filteredTokens = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    totalCost: 0,
    costPartial: false,
  };
  for (const point of selectedPoints) {
    for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
      filteredTokens[key] += point[key];
    }
    filteredTokens.totalCost += point.cost;
    filteredTokens.costPartial ||= point.costPartial === true;
  }
  const first = selectedPoints[0];
  const last = selectedPoints.at(-1);
  const filteredUsage =
    hasSelection && usage && first && last
      ? {
          ...usage,
          ...filteredTokens,
          durationMs: last.timestamp - first.timestamp,
          firstActivity: first.timestamp,
          lastActivity: last.timestamp,
          messageCounts: undefined,
        }
      : undefined;
  if (status.error && !status.hasLoaded) {
    return { chart: null, emptyKey: null, showTitle: true, showStatus: true, filteredUsage };
  }
  if (!timeSeries || timeSeries.points.length < 2) {
    return {
      chart: null,
      emptyKey: "usage.details.noTimeline",
      showTitle: false,
      showStatus: true,
      filteredUsage,
    };
  }
  if (rangePoints.length < 2) {
    return {
      chart: null,
      emptyKey: "usage.details.noDataInRange",
      showTitle: false,
      showStatus: true,
      filteredUsage,
    };
  }
  const isCumulative = mode === "cumulative";
  const breakdownByType = mode === "per-turn" && breakdownMode === "by-type";
  let cumulativeTokens = 0;
  const barValues = rangePoints.map((point) => {
    if (isCumulative) {
      cumulativeTokens += point.totalTokens;
      return cumulativeTokens;
    }
    return breakdownByType
      ? point.input + point.output + point.cacheRead + point.cacheWrite
      : point.totalTokens;
  });

  const width = 400,
    height = 100;
  const padding = { top: 8, right: 4, bottom: 14, left: 30 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;
  const timeZoneOptions: Intl.DateTimeFormatOptions = timeZone === "utc" ? { timeZone: "UTC" } : {};
  const formatTooltipTimestamp = createMsFormatter(
    { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", ...timeZoneOptions },
    "",
  );

  const formatAxisTimestamp = (timestamp: number) =>
    formatTimeMs(timestamp, { hour: "2-digit", minute: "2-digit", ...timeZoneOptions }, "");
  const totalTypeTokens = USAGE_TOKEN_CATEGORIES.reduce(
    (total, { key }) => total + filteredTokens[key],
    0,
  );
  const maxValue = Math.max(...barValues, 1);
  const slotWidth = chartWidth / rangePoints.length; // space per bar including gap
  const barWidth = Math.min(CHART_MAX_BAR_WIDTH, Math.max(1, slotWidth * CHART_BAR_WIDTH_RATIO));
  const barGap = slotWidth - barWidth;

  const leftHandleX = padding.left + rangeStartIdx * (barWidth + barGap);
  const rightHandleX =
    padding.left + (Math.min(rangeEndIdx, rangePoints.length) - 1) * (barWidth + barGap) + barWidth;
  const firstTimestamp = expectDefined(rangePoints[0], "time series first point").timestamp;
  const lastTimestamp = expectDefined(rangePoints.at(-1), "time series last point").timestamp;
  const cursorLeft = Math.max(firstTimestamp, Math.min(lastTimestamp, rangeStartTs));
  const cursorRight = Math.max(firstTimestamp, Math.min(lastTimestamp, rangeEndTs));

  // Cumulative tooltips, like the token bars, only include days in the visible range.
  let runningCost = 0;
  let runningCostPartial = false;
  const bars = rangePoints.map((point, index) => {
    const value = barValues[index]!;
    const x = padding.left + index * (barWidth + barGap);
    const barHeight = (value / maxValue) * chartHeight;
    const y = padding.top + chartHeight - barHeight;
    const tooltipLines = [
      formatTooltipTimestamp(point.timestamp),
      `${formatUsageTokens(value)} ${normalizeLowercaseStringOrEmpty(t("usage.metrics.tokens"))}`,
    ];
    runningCost += point.cost;
    runningCostPartial ||= point.costPartial === true;
    if (isCumulative ? runningCostPartial : point.costPartial) {
      tooltipLines.push(formatTimeSeriesCost(isCumulative ? runningCost : point.cost, true));
    }
    if (breakdownByType) {
      tooltipLines.push(
        ...USAGE_TOKEN_CATEGORIES.map(
          ({ key, short }) => `${short} ${formatUsageTokens(point[key])}`,
        ),
      );
    }
    let segmentY = padding.top + chartHeight;
    const segments = breakdownByType
      ? USAGE_TOKEN_CATEGORIES.flatMap(({ key, className }) => {
          if (point[key] <= 0 || value <= 0) {
            return [];
          }
          const segmentHeight = barHeight * (point[key] / value);
          segmentY -= segmentHeight;
          return [{ className, y: segmentY, height: segmentHeight }];
        })
      : [{ className: "", y, height: barHeight }];
    return {
      x,
      width: barWidth,
      tooltip: tooltipLines.join(" · "),
      dimmed: hasSelection && (index < rangeStartIdx || index >= rangeEndIdx),
      segments,
    };
  });
  return {
    chart: {
      bars,
      firstTimestamp,
      cursorRight,
      cursorLeft,
      lastTimestamp,
      points: rangePoints,
      padding,
      width,
      leftHandleX,
      rightHandleX,
      hasSelection,
      mode,
      isCumulative,
      breakdownMode,
      height,
      chartHeight,
      maxValue,
      formatAxisTimestamp,
      formatTooltipTimestamp,
      breakdownByType,
      rangeStartIdx,
      rangeEndIdx,
      rangeStartTs,
      rangeEndTs,
      totalTypeTokens,
      filteredTokens,
    },
    emptyKey: null,
    showTitle: false,
    showStatus: true,
    filteredUsage,
  };
}

export function TimeSeriesCompact(props: TimeSeriesProps) {
  const read = createUsageRead(
    () => props.detail.timeSeriesRead,
    () => props.detail.timeSeriesStatus.error,
  );
  return (
    <UsagePending read={read}>
      {(loading) => <TimeSeriesContent {...props} loading={loading()} read={read} />}
    </UsagePending>
  );
}

function TimeSeriesContent(props: TimeSeriesProps & { loading: boolean; read: UsageRead }) {
  // Loaded charts must not join the pending lane during a background refresh.
  const loading = () =>
    !props.detail.timeSeriesStatus.hasLoaded &&
    (props.loading || props.detail.timeSeriesStatus.awaitingGateway);
  const view = () => props.view;
  return (
    <Show
      when={!loading() && view().chart}
      fallback={
        <div class="session-timeseries-compact">
          {!loading() && view().showTitle ? (
            <div class="card-title usage-section-title">{t("usage.details.usageOverTime")}</div>
          ) : undefined}
          <UsageReadStatus read={props.read}>
            {() =>
              !loading() && view().showStatus
                ? renderUsageRefreshStatus(
                    props.detail.timeSeriesStatus,
                    "usage.details.usageOverTime",
                    "timeline",
                  )
                : undefined
            }
          </UsageReadStatus>
          {loading() || view().emptyKey ? (
            <div class="usage-empty-block">
              {t(loading() ? "usage.loading.badge" : (view().emptyKey ?? ""))}
            </div>
          ) : undefined}
        </div>
      }
    >
      {(chart) => (
        <TimeSeriesChart
          model={chart()}
          callbacks={props.callbacks}
          status={props.detail.timeSeriesStatus}
          read={props.read}
        />
      )}
    </Show>
  );
}

function TimeSeriesChart(props: {
  model: NonNullable<ReturnType<typeof deriveTimeSeries>["chart"]>;
  callbacks: TimeSeriesProps["callbacks"];
  status: TimeSeriesProps["detail"]["timeSeriesStatus"];
  read: UsageRead;
}) {
  const model = () => props.model;
  let svg!: SVGSVGElement;
  let stopDrag: (() => void) | undefined;
  onSettled(() => () => stopDrag?.());
  const moveCursor = (
    side: "left" | "right",
    timestamp: number,
    onRangeChange: TimeSeriesProps["callbacks"]["onTimeSeriesCursorRangeChange"],
  ) => {
    onRangeChange(
      side === "left"
        ? Math.max(model().firstTimestamp, Math.min(timestamp, model().cursorRight))
        : model().cursorLeft,
      side === "right"
        ? Math.min(model().lastTimestamp, Math.max(timestamp, model().cursorLeft))
        : model().cursorRight,
    );
  };
  const handleCursorKeydown = (event: KeyboardEvent, side: "left" | "right") => {
    const current = side === "left" ? model().cursorLeft : model().cursorRight;
    const minimum = side === "left" ? model().firstTimestamp : model().cursorLeft;
    const maximum = side === "left" ? model().cursorRight : model().lastTimestamp;
    let timestamp: number;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        timestamp =
          model().points.findLast((point) => point.timestamp < current)?.timestamp ?? minimum;
        break;
      case "ArrowRight":
      case "ArrowUp":
        timestamp = model().points.find((point) => point.timestamp > current)?.timestamp ?? maximum;
        break;
      case "Home":
        timestamp = minimum;
        break;
      case "End":
        timestamp = maximum;
        break;
      default:
        return;
    }
    event.preventDefault();
    moveCursor(side, timestamp, props.callbacks.onTimeSeriesCursorRangeChange);
  };
  const makeDragHandler = (side: "left" | "right") => (e: MouseEvent) => {
    stopDrag?.();
    e.preventDefault();
    e.stopPropagation();
    // Retain the callback that guards the series identity at the start of this drag.
    const initialOnRangeChange = props.callbacks.onTimeSeriesCursorRangeChange;
    // Capture rect once at mousedown to avoid re-render offset shifts
    const rect = svg.getBoundingClientRect();
    const svgWidth = rect.width;
    const initialChartLeftPx = (model().padding.left / model().width) * svgWidth;
    const initialChartRightPx =
      ((model().width - model().padding.right) / model().width) * svgWidth;
    const initialChartW = initialChartRightPx - initialChartLeftPx;

    const posToIdx = (clientX: number) => {
      const x = Math.max(
        0,
        Math.min(1, (clientX - rect.left - initialChartLeftPx) / initialChartW),
      );
      return Math.min(Math.floor(x * model().points.length), model().points.length - 1);
    };

    const handleSvgX = side === "left" ? model().leftHandleX : model().rightHandleX;
    const handleClientX = rect.left + (handleSvgX / model().width) * svgWidth;
    const grabOffset = e.clientX - handleClientX;

    const previousCursor = document.body.style.cursor;
    document.body.style.cursor = "col-resize";

    const handleMove = (me: MouseEvent) => {
      const adjustedX = me.clientX - grabOffset;
      const idx = posToIdx(adjustedX);
      const pt = model().points[idx];
      if (!pt) {
        return;
      }
      moveCursor(side, pt.timestamp, initialOnRangeChange);
    };

    const handleUp = () => {
      stopDrag = undefined;
      document.body.style.cursor = previousCursor;
      stopMove();
      stopUp();
    };

    stopDrag = handleUp;
    const stopMove = listen(document, "mousemove", { handleEvent: handleMove });
    const stopUp = listen(document, "mouseup", handleUp);
  };
  return (
    <div class="session-timeseries-compact">
      <div class="timeseries-header-row">
        <div class="card-title usage-section-title">{t("usage.details.usageOverTime")}</div>
        <div class="timeseries-controls">
          {model().hasSelection ? (
            <button
              class="btn btn--sm"
              onClick={() => props.callbacks.onTimeSeriesCursorRangeChange(null, null)}
            >
              {t("usage.details.reset")}
            </button>
          ) : undefined}
          <SettingsSegmented
            mode="buttons"
            value={model().mode}
            onChange={props.callbacks.onTimeSeriesModeChange}
            onReselect={props.callbacks.onTimeSeriesModeChange}
            options={[
              { value: "per-turn", label: t("usage.details.perTurn") },
              { value: "cumulative", label: t("usage.details.cumulative") },
            ]}
          />
          {!model().isCumulative ? (
            <SettingsSegmented
              mode="buttons"
              value={model().breakdownMode}
              onChange={props.callbacks.onTimeSeriesBreakdownChange}
              onReselect={props.callbacks.onTimeSeriesBreakdownChange}
              options={[
                { value: "total", label: t("usage.daily.total") },
                { value: "by-type", label: t("usage.daily.byType") },
              ]}
            />
          ) : undefined}
        </div>
      </div>
      <UsageReadStatus read={props.read}>
        {() => renderUsageRefreshStatus(props.status, "usage.details.usageOverTime", "timeline")}
      </UsageReadStatus>
      <div class="timeseries-chart-wrapper">
        <svg
          ref={(element) => (svg = element)}
          viewBox={`0 0 ${model().width} ${model().height + 18}`}
          class="timeseries-svg"
        >
          <line
            x1={model().padding.left}
            y1={model().padding.top}
            x2={model().padding.left}
            y2={model().padding.top + model().chartHeight}
            stroke="var(--border)"
          />
          <line
            x1={model().padding.left}
            y1={model().padding.top + model().chartHeight}
            x2={model().width - model().padding.right}
            y2={model().padding.top + model().chartHeight}
            stroke="var(--border)"
          />
          <text
            x={model().padding.left - 4}
            y={model().padding.top + 5}
            text-anchor="end"
            class="ts-axis-label"
          >
            {formatUsageTokens(model().maxValue)}
          </text>
          <text
            x={model().padding.left - 4}
            y={model().padding.top + model().chartHeight}
            text-anchor="end"
            class="ts-axis-label"
          >
            0
          </text>
          <text
            x={model().padding.left}
            y={model().padding.top + model().chartHeight + 10}
            text-anchor="start"
            class="ts-axis-label"
          >
            {model().formatAxisTimestamp(model().firstTimestamp)}
          </text>
          <text
            x={model().width - model().padding.right}
            y={model().padding.top + model().chartHeight + 10}
            text-anchor="end"
            class="ts-axis-label"
          >
            {model().formatAxisTimestamp(model().lastTimestamp)}
          </text>
          <For each={model().bars}>
            {(bar) => (
              <For each={bar.segments}>
                {(segment) => (
                  <rect
                    x={bar.x}
                    y={segment.y}
                    width={bar.width}
                    height={segment.height}
                    class={["ts-bar", segment.className, { dimmed: bar.dimmed }]}
                    rx="1"
                    role="img"
                    data-tooltip={bar.tooltip}
                    aria-label={bar.tooltip}
                  />
                )}
              </For>
            )}
          </For>
          {/*  Selection highlight overlay (always visible between handles)  */}
          <rect
            x={model().leftHandleX}
            y={model().padding.top}
            width={Math.max(1, model().rightHandleX - model().leftHandleX)}
            height={model().chartHeight}
            fill="var(--accent)"
            opacity={CHART_SELECTION_OPACITY}
            pointer-events="none"
          />
          <For each={[model().leftHandleX, model().rightHandleX]}>
            {(handleX) => (
              <>
                <line
                  x1={handleX}
                  y1={model().padding.top}
                  x2={handleX}
                  y2={model().padding.top + model().chartHeight}
                  stroke="var(--accent)"
                  stroke-width="0.8"
                  opacity="0.7"
                />
                <rect
                  x={handleX - HANDLE_WIDTH / 2}
                  y={model().padding.top + model().chartHeight / 2 - HANDLE_HEIGHT / 2}
                  width={HANDLE_WIDTH}
                  height={HANDLE_HEIGHT}
                  rx="1.5"
                  fill="var(--accent)"
                  class="cursor-handle"
                />
                <For each={[-HANDLE_GRIP_OFFSET, HANDLE_GRIP_OFFSET]}>
                  {(offset) => (
                    <line
                      x1={handleX + offset}
                      y1={model().padding.top + model().chartHeight / 2 - HANDLE_HEIGHT / 5}
                      x2={handleX + offset}
                      y2={model().padding.top + model().chartHeight / 2 + HANDLE_HEIGHT / 5}
                      stroke="var(--bg)"
                      stroke-width="0.4"
                      pointer-events="none"
                    />
                  )}
                </For>
              </>
            )}
          </For>
        </svg>
        {/*  Handle drag zones (only on handles, not full chart)  */}
        <For each={["left", "right"] as const}>
          {(side) => {
            const x = () => (side === "left" ? model().leftHandleX : model().rightHandleX);
            return (
              <div
                class={["chart-handle-zone", `chart-handle-${side}`]}
                role="slider"
                tabindex="0"
                aria-label={t(
                  side === "left" ? "usage.details.rangeStart" : "usage.details.rangeEnd",
                )}
                aria-valuemin={side === "left" ? model().firstTimestamp : model().cursorLeft}
                aria-valuemax={side === "left" ? model().cursorRight : model().lastTimestamp}
                aria-valuenow={side === "left" ? model().cursorLeft : model().cursorRight}
                aria-valuetext={model().formatTooltipTimestamp(
                  side === "left" ? model().cursorLeft : model().cursorRight,
                )}
                style={{ left: `${((x() / model().width) * 100).toFixed(1)}%` }}
                onMouseDown={makeDragHandler(side)}
                onKeyDown={(event: KeyboardEvent) => handleCursorKeydown(event, side)}
              />
            );
          }}
        </For>
      </div>
      <div class="timeseries-summary">
        {model().hasSelection ? (
          <>
            <span class="timeseries-summary__range">
              {t("usage.details.turnRange", {
                start: String(model().rangeStartIdx + 1),
                end: String(model().rangeEndIdx),
                total: String(model().points.length),
              })}
            </span>
            {" · "}
            {model().formatAxisTimestamp(model().rangeStartTs)}–
            {model().formatAxisTimestamp(model().rangeEndTs)}
          </>
        ) : (
          <>
            {" "}
            {model().points.length} {t("usage.overview.messagesAbbrev")}
          </>
        )}
        {" · "}
        {formatUsageTokens(model().filteredTokens.totalTokens)}
        {" · "}
        {formatTimeSeriesCost(model().filteredTokens.totalCost, model().filteredTokens.costPartial)}
      </div>
      {model().breakdownByType ? (
        <div class="timeseries-breakdown">
          <div class="card-title usage-section-title">{t("usage.breakdown.tokensByType")}</div>
          <div class="cost-breakdown-bar">
            <For each={USAGE_TOKEN_CATEGORIES}>
              {({ key, className }) => (
                <div
                  class={["cost-segment", className]}
                  style={{
                    width: `${(model().totalTypeTokens > 0 ? (model().filteredTokens[key] / model().totalTypeTokens) * 100 : 0).toFixed(1)}%`,
                  }}
                />
              )}
            </For>
          </div>
          <div class="cost-breakdown-legend">
            <For each={USAGE_TOKEN_CATEGORIES}>
              {({ key, className, labelKey, hintKey }) => (
                <div class="legend-item" title={t(hintKey)}>
                  <span class={["legend-dot", className]} />
                  {t(labelKey)} {formatUsageTokens(model().filteredTokens[key])}
                </div>
              )}
            </For>
          </div>
          <div class="cost-breakdown-total">
            {t("usage.breakdown.total")}: {formatUsageTokens(model().totalTypeTokens)}
          </div>
        </div>
      ) : undefined}
    </div>
  );
}
