import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import "../../components/desktop/desktop-panel-solid.tsx";
import { formatResourceBytes as bytes } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { SystemsChart, nearestPoint, type ChartLine } from "./systems-chart.tsx";
import type { SystemsInventoryRow } from "./systems-data.ts";
import { formatUptime } from "./systems-fleet.ts";
import { clockFormat, formatBytes, formatLoad, formatRate, rangeMs } from "./systems-format.ts";
import { CanDo, ConnectionCard, RelatedSessions, ScreenCard } from "./systems-machine-rail.tsx";
import { systemPlatform } from "./systems-sidebar.tsx";
import type { Systems } from "./systems-state.ts";
import {
  latestValue,
  metricSeries,
  systemFacts,
  systemIsStale,
  systemMeasurements,
  volumeSeries,
  type SeriesPoint,
} from "./systems-telemetry.ts";

type ChartRow = {
  id: string;
  label: string;
  hint: string;
  lines: ChartLine[];
  limit?: number;
  floorMax?: number;
  format: (value: number | undefined) => string;
  detail?: string;
};

function diskDelta(points: readonly SeriesPoint[], range: string): string | undefined {
  const values = points.flatMap((point) => (point.value === null ? [] : [point.value]));
  const delta = values.length > 1 ? values.at(-1)! - values[0]! : 0;
  return Math.abs(delta) >= 1024 ** 3
    ? t("systems.diskDelta", {
        value: `${delta > 0 ? "+" : "−"}${bytes(Math.abs(delta))}`,
        range,
      })
    : undefined;
}

/** Shown wherever charts draw from Gateway history, so a failed read is never silent. */
export function HistoryError(props: { controller: Systems }) {
  return (
    <Show when={props.controller.state.historyError}>
      {(error) => (
        <p class="systems-callout--error systems-history-error" role="alert">
          <span>{t("systems.historyError", { error: error() })}</span>
          <button
            type="button"
            class="btn btn--sm systems-focus"
            aria-label={t("systems.retryHistory")}
            onClick={() => props.controller.retryHistory()}
          >
            {t("systems.retry")}
          </button>
        </p>
      )}
    </Show>
  );
}

export function SystemsMachinePage(props: {
  controller: Systems;
  row: SystemsInventoryRow;
  now: number;
  presented: boolean;
  loading: boolean;
  onDesktopPanel: (panel: HTMLElementTagNameMap["openclaw-desktop-panel"] | undefined) => void;
}) {
  const controller = () => props.controller;
  const [cursor, setCursor] = createSignal<number | null>(null);
  const facts = createMemo(() => systemFacts(props.row));
  const stats = () => systemMeasurements(props.row);
  const history = () => controller().telemetryHistory(props.row.environment.id);
  // Offline machines say so in the screen card; a connected one that stopped reporting says so here.
  const stale = () =>
    props.row.environment.status === "available" &&
    systemIsStale(props.row, controller().sampledAtMs(), props.now);
  const from = () => props.now - rangeMs(controller());
  const canView = () => controller().canViewScreen(props.row) && props.presented;
  const charts = createMemo((): ChartRow[] => {
    const samples = history();
    const start = from();
    const cpuCount = stats()?.cpuCount;
    const memoryTotal = stats()?.memoryTotalBytes;
    const network = metricSeries(samples, "network", start);
    const range = t(`systems.rangeLong.${controller().state.range}`);
    const rows: ChartRow[] = [
      {
        id: "load",
        label: t("systems.load"),
        hint: cpuCount
          ? t("systems.loadHint", { count: String(cpuCount) })
          : t("systems.loadHintBare"),
        lines: [
          { points: metricSeries(samples, "load", start), tone: "load", fill: true },
          { points: metricSeries(samples, "load5", start), tone: "muted", dashed: true },
        ],
        limit: cpuCount,
        floorMax: (cpuCount ?? 1) * 0.35,
        format: formatLoad,
      },
      {
        id: "memory",
        label: t("systems.memory"),
        hint: memoryTotal ? t("systems.ofTotalBytes", { total: bytes(memoryTotal) }) : "",
        lines: [{ points: metricSeries(samples, "memory", start), tone: "memory", fill: true }],
        floorMax: memoryTotal,
        format: formatBytes,
        detail:
          memoryTotal && stats()
            ? `${Math.round(((memoryTotal - stats()!.memoryFreeBytes) / memoryTotal) * 100)}%`
            : undefined,
      },
    ];
    const volumes = stats()?.disks ?? [];
    if (volumes.length > 1) {
      // One chart per mounted volume so a nearly full secondary disk stays visible.
      for (const volume of volumes) {
        const points = volumeSeries(samples, volume.path, start);
        rows.push({
          id: `disk:${volume.path}`,
          label: t("systems.diskFree"),
          hint: t("systems.volumeHint", { path: volume.path, total: bytes(volume.totalBytes) }),
          lines: [{ points, tone: "disk", fill: true }],
          floorMax: volume.totalBytes,
          format: formatBytes,
          detail: diskDelta(points, range),
        });
      }
    } else {
      const disk = metricSeries(samples, "disk", start);
      if (disk.some((point) => point.value !== null)) {
        rows.push({
          id: "disk",
          label: t("systems.diskFree"),
          hint: stats()?.diskTotalBytes
            ? t("systems.ofTotalBytes", { total: bytes(stats()!.diskTotalBytes!) })
            : "",
          lines: [{ points: disk, tone: "disk", fill: true }],
          format: formatBytes,
          detail: diskDelta(disk, range),
        });
      }
    }
    if (network.some((point) => point.value !== null) || stats()?.networkRxBytes !== undefined) {
      rows.push({
        id: "network",
        label: t("systems.network"),
        hint: t("systems.networkHint"),
        lines: [{ points: network, tone: "network", fill: true }],
        floorMax: 64 * 1024,
        format: formatRate,
      });
    }
    return rows;
  });
  const ticks = createMemo(() => {
    const start = from();
    const span = props.now - start;
    return [0, 0.25, 0.5, 0.75].map((fraction) => clockFormat.format(start + span * fraction));
  });
  const chipList = createMemo(() =>
    [
      facts().chip,
      facts().cores ? t("systems.cpuCount", { count: String(facts().cores) }) : undefined,
      facts().memoryTotalBytes
        ? t("systems.memoryChip", { value: bytes(facts().memoryTotalBytes!) })
        : undefined,
      facts().diskTotalBytes
        ? t("systems.diskChip", { value: bytes(facts().diskTotalBytes!) })
        : undefined,
      systemPlatform(props.row),
      facts().uptimeMs !== undefined
        ? t("systems.uptime", { value: formatUptime(facts().uptimeMs!) })
        : undefined,
    ].filter((value): value is string => Boolean(value)),
  );
  const Desktop = () => {
    let panel!: HTMLElementTagNameMap["openclaw-desktop-panel"];
    onSettled(() => {
      props.onDesktopPanel(panel);
      return () => props.onDesktopPanel(undefined);
    });
    return (
      <openclaw-desktop-panel
        ref={(element) => (panel = element)}
        embedded
        data-chat-autotype-exempt
        prop:client={controller().context.gateway.snapshot.client}
        prop:available={controller().desktopAvailable()}
        prop:presented={props.presented}
        prop:workspaceControls={true}
        prop:suppliedEnvironments={controller().state.inventory?.environments ?? []}
        prop:requestedSource={props.row.environment.id}
        prop:basePath={controller().context.basePath}
      />
    );
  };
  return (
    <div class="systems-machine-page">
      <Show when={chipList().length}>
        <ul class="systems-chips" aria-label={t("systems.specs")}>
          <For each={chipList()}>{(chip) => <li class="systems-num">{chip}</li>}</For>
        </ul>
      </Show>
      <Show when={controller().state.screenOpen && canView()}>
        <div class="systems-desktop">
          <Desktop />
        </div>
      </Show>
      <div class="systems-machine-grid">
        <section class="systems-charts" aria-label={t("systems.telemetry")}>
          <HistoryError controller={controller()} />
          <Show
            when={stats()}
            fallback={
              <p class="systems-panel__empty" role="status">
                {t(
                  controller().telemetryLoading(props.row)
                    ? "systems.telemetryLoading"
                    : "systems.noTelemetry",
                )}
              </p>
            }
          >
            <Show when={stale()}>
              <p class="systems-charts__stale" role="status">
                {t("systems.staleReadings")}
              </p>
            </Show>
            <For each={charts()} keyed={(chart) => chart.id}>
              {(chart) => {
                const primary = () => chart().lines[0]!.points;
                const value = () =>
                  cursor() === null
                    ? latestValue(primary())
                    : (nearestPoint(primary(), cursor()!)?.value ?? undefined);
                return (
                  <div class="systems-chart-row" data-metric={chart().id}>
                    <div class="systems-chart-row__label">
                      <strong>{chart().label}</strong>
                      <span>{chart().hint}</span>
                    </div>
                    <SystemsChart
                      label={chart().label}
                      lines={chart().lines}
                      from={from()}
                      to={props.now}
                      height={96}
                      limit={chart().limit}
                      floorMax={chart().floorMax}
                      grid
                      cursorAt={cursor()}
                      onCursor={setCursor}
                    />
                    <div class="systems-chart-row__value">
                      <strong class="systems-num">{chart().format(value())}</strong>
                      <span class="systems-num">
                        {cursor() === null
                          ? (chart().detail ?? "")
                          : clockFormat.format(nearestPoint(primary(), cursor()!)?.at ?? cursor()!)}
                      </span>
                    </div>
                  </div>
                );
              }}
            </For>
            <div class="systems-chart-axis systems-num" aria-hidden="true">
              <For each={ticks()}>{(tick) => <span>{tick}</span>}</For>
              <span>{t("systems.now")}</span>
            </div>
            <Show when={history().length < 3}>
              <p class="systems-charts__note">{t("systems.collectingHistory")}</p>
            </Show>
          </Show>
        </section>
        <aside class="systems-rail">
          <ScreenCard
            controller={controller()}
            row={props.row}
            canView={canView()}
            loading={props.loading}
          />
          <RelatedSessions controller={controller()} row={props.row} />
          <CanDo row={props.row} />
          <ConnectionCard controller={controller()} row={props.row} now={props.now} />
        </aside>
      </div>
    </div>
  );
}
