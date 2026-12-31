import { For, Show, createMemo, createSignal, createUniqueId, onSettled } from "solid-js";
import { createResizeObserver } from "../../lib/reactive/observers.ts";
import type { SeriesPoint } from "./systems-telemetry.ts";

export type ChartLine = {
  points: readonly SeriesPoint[];
  tone: "load" | "memory" | "disk" | "network" | "muted";
  dashed?: boolean;
  fill?: boolean;
};

type ChartProps = {
  lines: readonly ChartLine[];
  from: number;
  to: number;
  height: number;
  /** The scale never shrinks below this value, so a quiet machine reads as quiet. */
  floorMax?: number;
  min?: number;
  /** A dashed reference line, such as "every core busy". */
  limit?: number;
  grid?: boolean;
  cursorAt?: number | null;
  onCursor?: (at: number | null) => void;
  label: string;
};

function nearestIndex(points: readonly SeriesPoint[], at: number): number {
  let best = -1;
  for (let index = 0; index < points.length; index += 1) {
    if (points[index]!.value === null) {
      continue;
    }
    if (best === -1 || Math.abs(points[index]!.at - at) < Math.abs(points[best]!.at - at)) {
      best = index;
    }
  }
  return best;
}

export function nearestPoint(points: readonly SeriesPoint[], at: number): SeriesPoint | undefined {
  const index = nearestIndex(points, at);
  return index === -1 ? undefined : points[index];
}

type Scale = { min: number; max: number; from: number; span: number; w: number; h: number };

const scaleX = (scale: Scale, at: number) => ((at - scale.from) / scale.span) * scale.w;
const scaleY = (scale: Scale, value: number) =>
  scale.h -
  2 -
  ((Math.max(scale.min, value) - scale.min) / (scale.max - scale.min)) * (scale.h - 6);

function linePath(scale: Scale, points: readonly SeriesPoint[]): string {
  let d = "";
  let open = false;
  for (const point of points) {
    if (point.value === null) {
      open = false;
      continue;
    }
    d += `${open ? "L" : "M"}${scaleX(scale, point.at).toFixed(1)},${scaleY(scale, point.value).toFixed(1)}`;
    open = true;
  }
  return d;
}

function areaPath(scale: Scale, points: readonly SeriesPoint[]): string {
  let d = "";
  let run: SeriesPoint[] = [];
  const flush = () => {
    if (run.length > 1) {
      d += `M${scaleX(scale, run[0]!.at).toFixed(1)},${scale.h}`;
      for (const point of run) {
        d += `L${scaleX(scale, point.at).toFixed(1)},${scaleY(scale, point.value!).toFixed(1)}`;
      }
      d += `L${scaleX(scale, run.at(-1)!.at).toFixed(1)},${scale.h}Z`;
    }
    run = [];
  };
  for (const point of points) {
    if (point.value === null) {
      flush();
    } else {
      run.push(point);
    }
  }
  flush();
  return d;
}

export function SystemsChart(props: ChartProps) {
  const gradientId = createUniqueId();
  const [width, setWidth] = createSignal(0);
  let host!: HTMLDivElement;
  onSettled(() => {
    setWidth(host.clientWidth);
  });
  createResizeObserver(
    () => [host],
    () => setWidth(host.clientWidth),
  );
  const scale = createMemo((): Scale => {
    const values = props.lines.flatMap((line) =>
      line.points.flatMap((point) => (point.value === null ? [] : [point.value])),
    );
    const min = props.min ?? 0;
    const peak = Math.max(props.floorMax ?? 0, props.limit ?? 0, ...values);
    return {
      min,
      max: peak > min ? min + (peak - min) * 1.08 : min + 1,
      from: props.from,
      span: Math.max(1, props.to - props.from),
      w: width(),
      h: props.height,
    };
  });
  const x = (at: number) => scaleX(scale(), at);
  const y = (value: number) => scaleY(scale(), value);
  const latest = (points: readonly SeriesPoint[]) => {
    for (let index = points.length - 1; index >= 0; index -= 1) {
      if (points[index]!.value !== null) {
        return points[index];
      }
    }
    return undefined;
  };
  const cursorPoint = (points: readonly SeriesPoint[]) =>
    props.cursorAt == null ? undefined : nearestPoint(points, props.cursorAt);
  const pointerAt = (event: PointerEvent) => {
    const bounds = host.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width));
    return props.from + ratio * (props.to - props.from);
  };
  return (
    <div
      ref={(element) => (host = element)}
      class="systems-chart"
      style={{ height: `${props.height}px` }}
      role="img"
      aria-label={props.label}
      onPointerMove={(event) => props.onCursor?.(pointerAt(event))}
      onPointerLeave={() => props.onCursor?.(null)}
    >
      <Show when={scale().w > 0}>
        <svg width={scale().w} height={props.height} aria-hidden="true">
          <Show when={props.grid}>
            <For each={[0.25, 0.5, 0.75]}>
              {(fraction) => (
                <line
                  class="systems-chart__grid"
                  x1="0"
                  x2={scale().w}
                  y1={(props.height * fraction).toFixed(1)}
                  y2={(props.height * fraction).toFixed(1)}
                />
              )}
            </For>
          </Show>
          <Show when={props.limit}>
            {(limit) => (
              <line
                class="systems-chart__limit"
                x1="0"
                x2={scale().w}
                y1={y(limit()).toFixed(1)}
                y2={y(limit()).toFixed(1)}
              />
            )}
          </Show>
          <defs>
            <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stop-color="currentColor" stop-opacity="0.2" />
              <stop offset="1" stop-color="currentColor" stop-opacity="0" />
            </linearGradient>
          </defs>
          <For each={props.lines}>
            {(line) => (
              <g class="systems-chart__series" style={{ color: `var(--systems-${line.tone})` }}>
                <Show when={line.fill}>
                  <path d={areaPath(scale(), line.points)} fill={`url(#${gradientId})`} />
                </Show>
                <path
                  class="systems-chart__line"
                  d={linePath(scale(), line.points)}
                  stroke-dasharray={line.dashed ? "3 3" : undefined}
                />
                <Show when={!line.dashed && props.cursorAt == null && latest(line.points)}>
                  {(point) => (
                    <circle
                      class="systems-chart__now"
                      cx={x(point().at)}
                      cy={y(point().value!)}
                      r="2.75"
                    />
                  )}
                </Show>
                <Show when={!line.dashed && cursorPoint(line.points)}>
                  {(point) => (
                    <circle
                      class="systems-chart__cursor-dot"
                      cx={x(point().at)}
                      cy={y(point().value!)}
                      r="3.5"
                    />
                  )}
                </Show>
              </g>
            )}
          </For>
          <Show when={props.cursorAt != null}>
            <line
              class="systems-chart__cursor"
              x1={x(props.cursorAt!)}
              x2={x(props.cursorAt!)}
              y1="0"
              y2={props.height}
            />
          </Show>
        </svg>
      </Show>
    </div>
  );
}
