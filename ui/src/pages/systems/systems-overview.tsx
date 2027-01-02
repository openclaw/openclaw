import { For, Show, createMemo } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { formatResourceBytes as bytes, formatTimeAgo } from "../../lib/format.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { SystemsChart } from "./systems-chart.tsx";
import type { SystemsInventoryRow } from "./systems-data.ts";
import {
  busyPercent,
  formatFleetCores,
  isMachine,
  lastSeenAt,
  systemAbilities,
} from "./systems-fleet.ts";
import { countLabel, formatBytes, formatLoad, rangeMs, sortMachines } from "./systems-format.ts";
import { HistoryError } from "./systems-machine.tsx";
import { isSshMachine, systemName, systemPlatform, systemStatus } from "./systems-sidebar.tsx";
import type { Systems } from "./systems-state.ts";
import {
  fleetSeries,
  metricSeries,
  systemFacts,
  systemIsStale,
  systemMeasurements,
  type SeriesPoint,
} from "./systems-telemetry.ts";

const FLEET_SKELETON_STAT_WIDTHS = ["52px", "52px", "96px", "136px", "136px"] as const;
const fleetSkeletonBar = (width: string) => ({
  display: "block",
  width,
  "max-width": "100%",
  height: "1lh",
});

function FleetCaption(props: { controller: Systems }) {
  return (
    <span>
      {t("systems.fleetLoadCaption", {
        range: t(`systems.rangeLong.${props.controller.state.range}`),
      })}
    </span>
  );
}

const peakWidth = "min(132px, 100%)";

function PeakSlot(props: { loading: boolean }) {
  return (
    <span
      aria-hidden="true"
      class={["systems-num", { "skeleton skeleton-line": props.loading }]}
      style={fleetSkeletonBar(peakWidth)}
    />
  );
}

export function FleetSkeleton(props: { controller: Systems; compact?: boolean }) {
  return (
    <div class="systems-fleet" aria-busy="true">
      <Show
        when={!props.compact}
        fallback={<div class="systems-band skeleton" aria-hidden="true" />}
      >
        <div class="systems-band systems-band--skeleton">
          <dl class="systems-band__stats" aria-hidden="true">
            <For each={FLEET_SKELETON_STAT_WIDTHS}>
              {(width) => (
                <div>
                  <dt>
                    <span class="skeleton skeleton-line" style={fleetSkeletonBar("56px")} />
                  </dt>
                  <dd class="systems-num">
                    <span class="skeleton skeleton-line" style={fleetSkeletonBar(width)} />
                  </dd>
                </div>
              )}
            </For>
          </dl>
          <div class="systems-band__chart">
            <div class="systems-band__caption" aria-hidden="true">
              <FleetCaption controller={props.controller} />
              <PeakSlot loading />
            </div>
            <div class="systems-chart skeleton" style={{ height: "56px" }} aria-hidden="true" />
            <HistoryError controller={props.controller} />
          </div>
        </div>
      </Show>
      <div class="systems-cards" aria-hidden="true" />
    </div>
  );
}

function Meter(props: {
  label: string;
  used?: number;
  total?: number;
  value: string;
  tone: string;
}) {
  const fraction = () =>
    props.used !== undefined && props.total
      ? Math.min(1, Math.max(0, props.used / props.total))
      : 0;
  return (
    <div class="systems-meter">
      <span class="systems-meter__label">{props.label}</span>
      <span class="systems-meter__track" aria-hidden="true">
        <span
          style={{
            width: `${(fraction() * 100).toFixed(1)}%`,
            background: `var(--systems-${props.tone})`,
          }}
        />
      </span>
      <span class="systems-meter__value systems-num">{props.value}</span>
    </div>
  );
}

export function FleetOverview(props: { controller: Systems; now: number }) {
  const controller = () => props.controller;
  const machines = createMemo(() => sortMachines(controller().state.rows.filter(isMachine)));
  const online = createMemo(() =>
    machines().filter((row) => row.environment.status === "available"),
  );
  const offline = createMemo(() =>
    machines().filter((row) => row.environment.status !== "available"),
  );
  const reporting = createMemo(() => online().filter((row) => systemMeasurements(row)));
  const from = () => props.now - rangeMs(controller());
  // Each total only counts machines that report that metric; none reporting renders "—", not 0.
  const totals = createMemo(() => {
    const sum = (values: (number | undefined)[]) => {
      const known = values.filter((value): value is number => value !== undefined);
      return known.length ? known.reduce((total, value) => total + value, 0) : undefined;
    };
    const stats = reporting().map((row) => systemMeasurements(row)!);
    const loaded = stats.filter((entry) => entry.loadAverage !== undefined);
    const disked = stats.filter(
      (entry) => entry.diskTotalBytes !== undefined && entry.diskAvailableBytes !== undefined,
    );
    return {
      cores: stats.length ? formatFleetCores(online().filter((row) => !isSshMachine(row))) : "—",
      loadCores: sum(loaded.map((entry) => entry.cpuCount)),
      load: sum(loaded.map((entry) => entry.loadAverage![0])),
      memoryUsed: sum(stats.map((entry) => entry.memoryTotalBytes - entry.memoryFreeBytes)),
      memoryTotal: sum(stats.map((entry) => entry.memoryTotalBytes)),
      diskFree: sum(disked.map((entry) => entry.diskAvailableBytes)),
      diskTotal: sum(disked.map((entry) => entry.diskTotalBytes)),
    };
  });
  const fleetLoad = createMemo(() =>
    fleetSeries(
      reporting().map((row) => controller().telemetryHistory(row.environment.id)),
      "load",
      from(),
    ),
  );
  const peak = createMemo(() =>
    fleetLoad().reduce<SeriesPoint | undefined>(
      (best, point) =>
        point.value !== null && (best === undefined || point.value > best.value!) ? point : best,
      undefined,
    ),
  );
  return (
    <div class="systems-fleet">
      <section class="systems-band" aria-label={t("systems.fleet")}>
        <dl class="systems-band__stats">
          <div>
            <dt>{t("systems.onlineCount")}</dt>
            <dd class="systems-num">
              {online().filter((row) => !isSshMachine(row)).length}
              <small>{t("systems.ofTotal", { total: String(machines().length) })}</small>
            </dd>
          </div>
          <div>
            <dt>{t("systems.cores")}</dt>
            <dd class="systems-num">{totals().cores}</dd>
          </div>
          <div>
            <dt>{t("systems.busy")}</dt>
            <dd class="systems-num">
              {totals().load !== undefined && totals().loadCores
                ? `${Math.min(100, Math.round((totals().load! / totals().loadCores!) * 100))}%`
                : "—"}
              <Show when={totals().load !== undefined}>
                <small>{t("systems.coresBusy", { count: totals().load!.toFixed(1) })}</small>
              </Show>
            </dd>
          </div>
          <div>
            <dt>{t("systems.memory")}</dt>
            <dd class="systems-num">
              {formatBytes(totals().memoryUsed)}
              <Show when={totals().memoryTotal !== undefined}>
                <small>/ {formatBytes(totals().memoryTotal)}</small>
              </Show>
            </dd>
          </div>
          <div>
            <dt>{t("systems.diskFree")}</dt>
            <dd class="systems-num">
              {formatBytes(totals().diskFree)}
              <Show when={totals().diskTotal !== undefined}>
                <small>/ {formatBytes(totals().diskTotal)}</small>
              </Show>
            </dd>
          </div>
        </dl>
        <div class="systems-band__chart">
          <div class="systems-band__caption">
            <FleetCaption controller={controller()} />
            <Show
              when={peak()}
              fallback={
                <PeakSlot loading={online().some((row) => controller().telemetryLoading(row))} />
              }
            >
              {(point) => (
                <span class="systems-num" style={{ "min-width": peakWidth, "text-align": "end" }}>
                  {t("systems.peak", {
                    value: point().value!.toFixed(1),
                    time: formatTimeAgo(props.now - point().at),
                  })}
                </span>
              )}
            </Show>
          </div>
          <SystemsChart
            label={t("systems.fleetLoadCaption", {
              range: t(`systems.rangeLong.${controller().state.range}`),
            })}
            lines={[{ points: fleetLoad(), tone: "load", fill: true }]}
            from={from()}
            to={props.now}
            height={56}
            floorMax={Math.max(1, (totals().loadCores ?? 0) * 0.1)}
          />
          <HistoryError controller={controller()} />
        </div>
      </section>
      <div class="systems-cards">
        <For each={online()} keyed={(row) => row.environment.id}>
          {(row) => <MachineCard controller={controller()} row={row()} now={props.now} />}
        </For>
        <Show when={online().length < 2}>
          <div class="systems-card systems-card--add">
            <Icon name="plus" style={{ width: "18px", height: "18px" }} />
            <strong>{t("systems.addMachine")}</strong>
            <p>{t("systems.addMachineHint")}</p>
            <code>openclaw node run --pair …</code>
          </div>
        </Show>
      </div>
      <Show when={offline().length}>
        <section class="systems-panel" aria-label={t("systems.offline")}>
          <header>
            <h2>{t("systems.offline")}</h2>
            <span class="systems-num">{countLabel("systems.deviceCount", offline().length)}</span>
          </header>
          <ul class="systems-offline-list">
            <For each={offline()} keyed={(row) => row.environment.id}>
              {(row) => (
                <li>
                  <button
                    type="button"
                    class="systems-focus"
                    onClick={() => controller().select(row().environment.id)}
                  >
                    <i
                      class="systems-dot"
                      data-status={row().environment.status}
                      aria-hidden="true"
                    />
                    <span class="text-ellipsis">{systemName(row())}</span>
                    <span class="systems-num muted">
                      {lastSeenAt(row()) === undefined
                        ? systemStatus(row())
                        : formatTimeAgo(props.now - lastSeenAt(row())!)}
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </div>
  );
}

function MachineCard(props: { controller: Systems; row: SystemsInventoryRow; now: number }) {
  const facts = createMemo(() => systemFacts(props.row));
  const stats = () => systemMeasurements(props.row);
  const busy = () => busyPercent(props.row);
  const pending = () => !stats() && props.controller.telemetryLoading(props.row);
  const from = () => props.now - rangeMs(props.controller);
  const load = createMemo(() =>
    metricSeries(props.controller.telemetryHistory(props.row.environment.id), "load", from()),
  );
  const abilities = createMemo(() => systemAbilities(props.row));
  const memoryUsed = () =>
    stats() ? stats()!.memoryTotalBytes - stats()!.memoryFreeBytes : undefined;
  return (
    <button
      type="button"
      class="systems-card systems-focus"
      data-stale={
        systemIsStale(props.row, props.controller.sampledAtMs(), props.now) ? "" : undefined
      }
      onClick={() => props.controller.select(props.row.environment.id)}
    >
      <header class="systems-card__head">
        <Show
          when={!isSshMachine(props.row)}
          fallback={<span class="systems-tag">{t("systems.ssh")}</span>}
        >
          <i class="systems-dot" data-status={props.row.environment.status} aria-hidden="true" />
        </Show>
        <strong class="text-ellipsis">{systemName(props.row)}</strong>
        <Show when={props.row.environment.id === "gateway"}>
          <span class="systems-tag">{t("systems.gateway")}</span>
        </Show>
      </header>
      <Show
        when={!isSshMachine(props.row)}
        fallback={<p class="systems-card__facts">{t("systems.sshCommands")}</p>}
      >
        <p class="systems-card__chip text-ellipsis">
          {facts().chip ?? systemPlatform(props.row) ?? "\u00a0"}
        </p>
        <p class="systems-card__facts systems-num text-ellipsis">
          {[
            facts().cores ? t("systems.cpuCount", { count: String(facts().cores) }) : undefined,
            facts().memoryTotalBytes ? bytes(facts().memoryTotalBytes!) : undefined,
            facts().chip ? systemPlatform(props.row) : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || "\u00a0"}
        </p>
        <div class="systems-card__busy">
          <Show
            when={!pending()}
            fallback={<span class="skeleton skeleton-line" style={fleetSkeletonBar("150px")} />}
          >
            <span class="systems-card__percent systems-num">
              {busy() === undefined ? "—" : `${busy()}%`}
            </span>
            <span class="systems-num muted">
              {t("systems.busyLoad", { load: formatLoad(stats()?.loadAverage?.[0]) })}
            </span>
          </Show>
        </div>
        <SystemsChart
          label={t("systems.load")}
          lines={[{ points: load(), tone: "load", fill: true }]}
          from={from()}
          to={props.now}
          height={72}
          limit={stats()?.cpuCount}
          floorMax={(stats()?.cpuCount ?? 1) * 0.35}
        />
        <div class="systems-card__meters">
          <Meter
            label={t("systems.memoryShort")}
            tone="memory"
            used={memoryUsed()}
            total={stats()?.memoryTotalBytes}
            value={
              pending()
                ? ""
                : `${formatBytes(memoryUsed())} / ${formatBytes(stats()?.memoryTotalBytes)}`
            }
          />
          <Meter
            label={t("systems.diskShort")}
            tone="disk"
            used={
              stats()?.diskTotalBytes !== undefined && stats()?.diskAvailableBytes !== undefined
                ? stats()!.diskTotalBytes! - stats()!.diskAvailableBytes!
                : undefined
            }
            total={stats()?.diskTotalBytes}
            value={
              pending()
                ? ""
                : t("systems.free", { value: formatBytes(stats()?.diskAvailableBytes) })
            }
          />
        </div>
      </Show>
      <Show when={abilities().length}>
        <footer class="systems-card__foot" aria-label={t("systems.canDo")}>
          <For each={abilities()}>
            {(ability) => (
              <span title={t(`systems.abilities.${ability.id}`)}>
                <Icon name={ability.icon} />
              </span>
            )}
          </For>
        </footer>
      </Show>
    </button>
  );
}
