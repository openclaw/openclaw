// Update history: recent updates, one run's timing breakdown, and a redacted debug report.
// The Gateway's run ledger owns every fact here; durations are derived, never stored.
import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Errored, For, Loading, Show } from "solid-js";
import { UPDATE_RUN_PHASES } from "../../../../packages/gateway-protocol/src/update-run-vocabulary.js";
import {
  projectUpdateRunHistory,
  type UpdateRunServingIdentity,
} from "../../../../src/infra/update-run-history-projection.ts";
import { renderUpdateRunSummary } from "../../../../src/infra/update-run-notice.ts";
import {
  isUpdateRepairRun,
  type UpdateRunRecord,
} from "../../../../src/infra/update-run-record.ts";
import {
  projectUpdateRunTiming,
  type UpdateRunSpan,
  type UpdateRunTiming,
} from "../../../../src/infra/update-run-timing.ts";
import { isReportableUpdateRun } from "../../../../src/shared/update-outcome-classification.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUpdateRunDuration } from "../../app/update-run-projection.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RetryAction, SettingsSection } from "../../components/solid/settings-ui.tsx";
import { registerUpdateActionsEnglish } from "../../i18n/locales/en-update-actions.ts";
import { registerUpdateHistoryEnglish } from "../../i18n/locales/en-update-history.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatDateMs, formatDateTimeMs } from "../../lib/format.ts";
import { getLocale, registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import "../../styles/updates-history.css";

registerEnglishCatalog(registerUpdateActionsEnglish);
registerEnglishCatalog(registerUpdateHistoryEnglish);

/** One read covers the history list; daily same-version rebuilds can fill most of it. */
const LIST_RUNS = 25;
const SHOWN_UPDATES = 10;
const OLDER_PAGE = 10;
const ADMISSION_CHECKS = [
  "config",
  "database-schema",
  "node-runtime",
  "plugin-availability",
] as const;
// Ledger notes, not timed stages: Doctor warnings, diagnostics, delivery receipts and
// finalize records. Warnings get their own section; the debug report keeps all of them.
const NOTE_STEP =
  /^(?:warning|diagnostic|notice|finalize|history|driver):|^post-activation doctor inspections$/u;
// "Automation Nightly digest (<uuid>): inference account was not migrated: …"
const WARNING_SUBJECT = /^[^:\n]{1,200}? \([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\): /iu;
const SHORT_DATE: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };

type TimedRun = {
  run: UpdateRunRecord;
  timing: UpdateRunTiming;
  /** Stage spans beyond `requested`; in-place CLI updates record only the total. */
  staged: boolean;
  /** Changed or tried to change the install; skipped checks and same-version rebuilds did not. */
  attempt: boolean;
};

type UpdatesHistoryProps = {
  client: GatewayBrowserClient | null;
  /** The overlay's live copy of the latest run; fresher than the list while it runs. */
  latestRun: UpdateRunRecord | null;
  nowMs?: number;
  /** The connected Gateway's identity; absent while disconnected. */
  serving?: UpdateRunServingIdentity;
  canRetry: boolean;
  onRetry: () => void;
};

function timeRun(run: UpdateRunRecord): TimedRun {
  const timing = projectUpdateRunTiming({
    ...run,
    steps: run.steps.filter((step) => !NOTE_STEP.test(step.step)),
  });
  const { before, after, status } = run;
  return {
    run,
    timing,
    staged: timing.phases.some(
      (phase) => phase.step !== "requested" && phase.span.state !== "unrecorded",
    ),
    attempt:
      status === "running" ||
      // Failed, rolled back, or an interrupted preview that settled as skipped.
      isReportableUpdateRun(run) ||
      run.repair.length > 0 ||
      run.steps.some((step) => step.status === "failed") ||
      isUpdateRepairRun(run) ||
      (status === "succeeded" &&
        (!before.version || !after.version || before.version !== after.version)),
  };
}

/** The most specific recorded name for what the run installed; never a placeholder. */
function versionLabel(run: UpdateRunRecord): string {
  const channel = run.target.tag ?? run.target.channel;
  const sha = run.target.sha ?? run.after.sha;
  return (
    (run.status === "succeeded" ? run.after.version : undefined) ??
    run.target.version ??
    run.after.version ??
    (channel ? t("updates.history.channel", { channel }) : undefined) ??
    sha?.slice(0, 7) ??
    run.before.version ??
    t("updates.history.update")
  );
}

function versionChange(run: UpdateRunRecord): string {
  const to = versionLabel(run);
  return run.before.version && run.before.version !== to ? `${run.before.version} → ${to}` : to;
}

function Duration(props: { span: UpdateRunSpan; nowMs?: number; live?: boolean }) {
  const text = () => {
    const span = props.span;
    if (span.state === "measured") {
      return formatUpdateRunDuration(span.ms);
    }
    if (span.state === "open") {
      return props.live && props.nowMs !== undefined && props.nowMs >= span.startedAtMs
        ? formatUpdateRunDuration(props.nowMs - span.startedAtMs)
        : t("updates.history.open");
    }
    return "—";
  };
  return (
    <span
      class="updates-history__duration"
      data-span={props.span.state}
      title={props.span.state === "skew" ? t("updates.history.clockSkew") : undefined}
    >
      {text()}
    </span>
  );
}

function StatusPill(props: { status: string; label: string }) {
  return (
    <span
      class={[
        "chip",
        props.status === "running" || props.status === "in_progress"
          ? "chip-warn"
          : {
              "updates-history__danger":
                props.status === "failed" || props.status === "rolled-back",
            },
      ]}
      data-status={props.status}
    >
      {props.label}
    </span>
  );
}

function summarizeUpdateRun({ run, timing }: TimedRun): string {
  const total = timing.total.state === "measured" ? formatUpdateRunDuration(timing.total.ms) : "—";
  // Repairs and partial failures keep the outcome owner's wording; this view adds timing.
  if (
    run.status !== "succeeded" ||
    isUpdateRepairRun(run) ||
    run.steps.some((step) => step.status === "failed")
  ) {
    const headline = renderUpdateRunSummary(run).split("\n")[0] ?? "";
    return `${headline} ${t("updates.history.summary.took", { total })}`;
  }
  const version = versionLabel(run);
  return timing.downtime?.state === "measured"
    ? t("updates.history.summary.succeededDowntime", {
        version,
        total,
        downtime: formatUpdateRunDuration(timing.downtime.ms),
      })
    : t("updates.history.summary.succeeded", { version, total });
}

function measuredMs(span: UpdateRunSpan | null | undefined): number | undefined {
  return span?.state === "measured" ? span.ms : undefined;
}

/** Timed phases in stack order, with "other" when the phases leave a visible gap. */
function stackSegments(timing: UpdateRunTiming) {
  const parts = timing.phases.flatMap((phase): Array<{ key: string; ms: number }> =>
    phase.span.state === "measured" ? [{ key: phase.step, ms: phase.span.ms }] : [],
  );
  const other = measuredMs(timing.other);
  if (other !== undefined && other >= 1000) {
    parts.push({ key: "other", ms: other });
  }
  // Skewed phases can exceed the total; scale to their sum rather than overflow.
  const scale = Math.max(
    1,
    measuredMs(timing.total) ?? 0,
    parts.reduce((sum, part) => sum + part.ms, 0),
  );
  return parts.map(({ key, ms }) => ({ key, ms, percent: (ms / scale) * 100 }));
}

function stageLabel(key: string) {
  return key === "other" ? t("updates.history.other") : t(`updates.run.phase.${key}`);
}

const STAGE_COLORS: Record<string, string> = {
  total: "var(--chart-series-1)",
  requested: "color-mix(in srgb, var(--muted) 55%, transparent)",
  staging: "var(--chart-series-1)",
  validating: "var(--chart-series-3)",
  activating: "var(--chart-series-4)",
  restarting: "var(--chart-series-2)",
  repairing: "var(--chart-series-5)",
  verifying: "var(--chart-series-5)",
};

function stageColor(key: string) {
  return STAGE_COLORS[key] ?? "var(--border-strong)";
}

function Stat(props: { label: string; children: JSX.Element; hint: JSX.Element }) {
  return (
    <div class="settings-group settings-summary__tile">
      <dt>{props.label}</dt>
      <dd>
        {props.children}
        <div class="label">{props.hint}</div>
      </dd>
    </div>
  );
}

function UpdateStats(props: { attempts: TimedRun[]; quiet: number }) {
  const last = () => props.attempts.find((entry) => entry.run.status !== "running");
  const downtimes = () =>
    props.attempts
      .flatMap((entry) => measuredMs(entry.timing.downtime) ?? [])
      .toSorted((a, b) => a - b);
  const median = () => {
    const values = downtimes();
    const middle = Math.floor(values.length / 2);
    return values.length % 2 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
  };
  const releases = () =>
    props.attempts.filter((entry) => entry.timing.updater === "release").length;
  return (
    <dl class="settings-summary">
      <Show when={last()}>
        {(entry) => (
          <>
            <Stat
              label={t("updates.history.stats.last")}
              hint={
                <>
                  {(getLocale(), formatDateMs(entry().run.createdAtMs, SHORT_DATE))} ·{" "}
                  {versionChange(entry().run)}
                </>
              }
            >
              <Duration span={entry().timing.total} />
            </Stat>
            <Stat
              label={t("updates.history.stats.downtime")}
              hint={t("updates.history.stats.lastUpdate")}
            >
              <Show
                when={entry().timing.downtime}
                fallback={<span class="muted">{t("updates.history.notRecorded")}</span>}
              >
                {(downtime) => (
                  <span class="updates-history__down">
                    <Duration span={downtime()} />
                  </span>
                )}
              </Show>
            </Stat>
          </>
        )}
      </Show>
      <Show when={downtimes().length >= 2}>
        <Stat
          label={t("updates.history.stats.typical")}
          hint={t("updates.history.stats.median", { count: String(downtimes().length) })}
        >
          {formatUpdateRunDuration(median())}
        </Stat>
      </Show>
      <Stat
        label={t("updates.history.stats.count")}
        hint={[
          releases() && releases() < props.attempts.length
            ? t("updates.history.stats.kinds", {
                release: String(releases()),
                legacy: String(props.attempts.length - releases()),
              })
            : "",
          props.quiet ? t("updates.history.stats.quiet", { count: String(props.quiet) }) : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      >
        {props.attempts.length}
      </Stat>
    </dl>
  );
}

function HistoryRow(props: {
  entry: TimedRun;
  /** Longest total in the list; bars use a square-root scale so short runs stay visible. */
  scaleMs: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const run = () => props.entry.run;
  const timing = () => props.entry.timing;
  const width = (ms: number) => `${Math.max(1.5, Math.sqrt(ms / props.scaleMs) * 100)}%`;
  const total = () => measuredMs(timing().total);
  const downtime = () => measuredMs(timing().downtime);
  return (
    <button
      type="button"
      class="updates-history__row"
      data-run-id={run().runId}
      aria-pressed={props.selected ? "true" : "false"}
      onClick={() => props.onSelect()}
    >
      <span>
        <strong>{versionLabel(run())}</strong>
        <span class="muted">
          {(getLocale(), formatDateMs(run().createdAtMs, SHORT_DATE))}
          <Show when={run().status !== "succeeded"}>
            {" "}
            <StatusPill
              status={run().status}
              label={t(`updates.history.runStatus.${run().status}`)}
            />
          </Show>
        </span>
      </span>
      <span class="updates-history__bars" aria-hidden="true">
        <span class="updates-history__track">
          <Show when={total()}>
            {(ms) => (
              <span class="updates-history__fill" style={{ width: width(ms()) }}>
                <Show
                  when={props.entry.staged}
                  fallback={
                    <span
                      class="updates-history__seg"
                      style={{ background: stageColor("total") }}
                    />
                  }
                >
                  <For each={stackSegments(timing())}>
                    {(segment) => (
                      <span
                        class="updates-history__seg"
                        style={{ "flex-grow": segment.ms, background: stageColor(segment.key) }}
                      />
                    )}
                  </For>
                </Show>
              </span>
            )}
          </Show>
        </span>
        <span
          class={["updates-history__track", { "updates-history__hatch": downtime() === undefined }]}
        >
          <Show when={downtime()}>
            {(ms) => (
              <span
                class="updates-history__fill updates-history__fill--down"
                style={{ width: width(ms()) }}
              />
            )}
          </Show>
        </span>
      </span>
      <span>
        <span>
          <Show when={total() !== undefined}>
            <Duration span={timing().total} />
          </Show>
        </span>
        <span class="muted">
          <Show when={timing().downtime} fallback={t("updates.history.downtimeNotRecorded")}>
            {(span) => (
              <>
                {t("updates.history.down")} <Duration span={span()} />
              </>
            )}
          </Show>
        </span>
      </span>
    </button>
  );
}

function HistoryList(props: {
  attempts: TimedRun[];
  quiet: TimedRun[];
  selectedId: string;
  onSelect: (runId: string) => void;
}) {
  const [showQuiet, setShowQuiet] = createSignal(false);
  const scaleMs = () =>
    Math.max(1, ...props.attempts.map((entry) => measuredMs(entry.timing.total) ?? 0));
  const mixed = () => new Set(props.attempts.map((entry) => entry.timing.updater)).size > 1;
  const quietRange = () => {
    const first = props.quiet.at(-1)?.run.createdAtMs;
    const last = props.quiet[0]?.run.createdAtMs;
    if (first === undefined || last === undefined) {
      return "";
    }
    getLocale();
    const from = formatDateMs(first, { month: "short", day: "numeric" });
    const to = formatDateMs(last, { month: "short", day: "numeric" });
    return from === to ? from : `${from} – ${to}`;
  };
  return (
    <div class="updates-history__list">
      <ul class="chip-row label" aria-hidden="true">
        <li>
          <span class="updates-history__swatch" style={{ background: stageColor("total") }} />
          {t("updates.history.total")}
        </li>
        <li>
          <span class="updates-history__swatch updates-history__fill--down" />
          {t("updates.history.downtime")}
        </li>
        <li>
          <span class="updates-history__swatch updates-history__hatch" />
          {t("updates.history.notRecorded")}
        </li>
      </ul>
      <ol class="updates-history__rows" aria-label={t("updates.history.recent")}>
        <For each={props.attempts}>
          {(entry, index) => (
            <>
              <Show
                when={
                  mixed() && props.attempts[index() - 1]?.timing.updater !== entry.timing.updater
                }
              >
                <li class="label updates-history__divider" role="separator">
                  {t(`updates.history.updaterGroup.${entry.timing.updater}`)}
                </li>
              </Show>
              <li>
                <HistoryRow
                  entry={entry}
                  scaleMs={scaleMs()}
                  selected={props.selectedId === entry.run.runId}
                  onSelect={() => props.onSelect(entry.run.runId)}
                />
              </li>
            </>
          )}
        </For>
      </ol>
      <Show when={props.quiet.length}>
        <button
          type="button"
          class="btn btn--sm btn--ghost updates-history__quiet"
          aria-expanded={showQuiet() ? "true" : "false"}
          onClick={() => setShowQuiet(!showQuiet())}
        >
          {showQuiet() ? "− " : "+ "}
          {t("updates.history.quiet", { count: String(props.quiet.length) })}
          <span class="muted"> · {quietRange()}</span>
        </button>
        <Show when={showQuiet()}>
          <ol class="updates-history__rows">
            <For each={props.quiet}>
              {(entry) => (
                <li>
                  <HistoryRow
                    entry={entry}
                    scaleMs={scaleMs()}
                    selected={props.selectedId === entry.run.runId}
                    onSelect={() => props.onSelect(entry.run.runId)}
                  />
                </li>
              )}
            </For>
          </ol>
        </Show>
      </Show>
    </div>
  );
}

function groupWarnings(run: UpdateRunRecord) {
  const groups = new Map<string, { summary: string; texts: string[] }>();
  for (const step of run.steps) {
    if (!step.step.startsWith("warning:")) {
      continue;
    }
    const text = step.detail?.trim() || step.step.slice("warning:".length);
    // Warnings whose first sentence differs only in subject, ids, names or counts share a line.
    const message = text.replace(WARNING_SUBJECT, "");
    const first = /^.+?[.!?](?=\s|$)/su.exec(message)?.[0] ?? message;
    const sentence = first.charAt(0).toUpperCase() + first.slice(1);
    const key = sentence
      .replace(/"[^"]*"/gu, '"…"')
      .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/giu, "…")
      .replace(/\d+/gu, "#");
    const group = groups.get(key);
    if (group) {
      group.texts.push(text);
      // The line names no single subject once it stands for several.
      group.summary = sentence.replace(/"[^"]*"/gu, '"…"');
    } else {
      groups.set(key, { summary: sentence, texts: [text] });
    }
  }
  return [...groups.values()];
}

function Warnings(props: { run: UpdateRunRecord }) {
  const groups = createMemo(() => groupWarnings(props.run));
  const count = () => groups().reduce((sum, group) => sum + group.texts.length, 0);
  return (
    <Show when={count()}>
      <details class="updates-history__warnings">
        <summary class="muted">{t("updates.history.warnings", { count: String(count()) })}</summary>
        <ul class="card-sub">
          <For each={groups()}>
            {(group) => (
              <li>
                <details class="updates-history__warning">
                  <summary>
                    <strong class="updates-history__warning-count">{group.texts.length}×</strong>{" "}
                    <span class="updates-history__warning-text">{group.summary}</span>
                  </summary>
                  <ul class="card-sub">
                    <For each={group.texts}>{(text) => <li>{text}</li>}</For>
                  </ul>
                </details>
              </li>
            )}
          </For>
        </ul>
      </details>
    </Show>
  );
}

function RunBreakdown(props: { entry: TimedRun; nowMs?: number }) {
  const run = () => props.entry.run;
  const timing = () => props.entry.timing;
  const live = () => run().status === "running";
  const segments = createMemo(() => stackSegments(timing()));
  const admission = () => {
    const checks =
      run().admission?.checks ??
      run().origin.admission?.checks ??
      run().origin.candidateAdmission?.facts.checks ??
      [];
    return ADMISSION_CHECKS.flatMap((name) => {
      const status = checks.find((check) => check.name === name)?.status;
      return status ? [{ name, status }] : [];
    });
  };
  const detail = (name: string) => run().steps.find((step) => step.step === name)?.detail;
  // Steps outside every phase window (a managed-service handoff) still took time.
  const unplaced = () =>
    timing().unplaced.filter((step) => step.span.state === "measured" || step.status === "failed");
  return (
    <div class="card updates-history__breakdown" data-run-id={run().runId}>
      <h3 class="card-title">
        {(getLocale(), formatDateMs(run().createdAtMs, SHORT_DATE))} · {versionChange(run())}
        <Show when={run().status !== "succeeded"}>
          {" "}
          <StatusPill
            status={run().status}
            label={t(`updates.history.runStatus.${run().status}`)}
          />
        </Show>
      </h3>
      <p class="chip-row muted">
        <span>{t(`updates.history.trigger.${run().trigger}`)}</span>
        <span>{t(`updates.history.updater.${timing().updater}`)}</span>
        <Show when={(props.entry.staged || live()) && timing().total.state !== "skew"}>
          <span>
            {t("updates.history.total")}{" "}
            <Duration span={timing().total} nowMs={props.nowMs} live={live()} />
          </span>
        </Show>
        <span>
          <Show when={timing().downtime} fallback={t("updates.history.downtimeNotRecorded")}>
            {(downtime) => (
              <strong class="updates-history__down">
                {t("updates.history.gatewayDown")} <Duration span={downtime()} />
              </strong>
            )}
          </Show>
        </span>
      </p>
      <Show when={admission().length}>
        <ul class="chip-row" aria-label={t("updates.history.admission.title")}>
          <For each={admission()}>
            {(check) => (
              <li
                class={[
                  "chip updates-history__chip",
                  check.status === "ok"
                    ? "chip-ok"
                    : check.status === "warn"
                      ? "chip-warn"
                      : "updates-history__danger",
                ]}
                data-status={check.status}
              >
                {t(`updates.history.admission.${check.name}`)}:{" "}
                {t(`updates.history.admission.${check.status}`)}
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show
        when={props.entry.staged || live()}
        fallback={
          <p class="muted updates-history__unstaged">
            <Show when={measuredMs(timing().total)}>
              {(ms) => (
                <>{t("updates.history.totalOf", { total: formatUpdateRunDuration(ms()) })} </>
              )}
            </Show>
            {t("updates.history.unstaged")}
          </p>
        }
      >
        <Show when={segments().length}>
          <div
            class="updates-history__stack"
            role="img"
            aria-label={t("updates.history.breakdown")}
          >
            <For each={segments()}>
              {(segment) => (
                <span
                  data-segment={segment.key}
                  style={{ "flex-grow": segment.ms, background: stageColor(segment.key) }}
                  title={`${stageLabel(segment.key)}: ${formatUpdateRunDuration(segment.ms)}`}
                >
                  {segment.percent >= 10 ? formatUpdateRunDuration(segment.ms) : ""}
                </span>
              )}
            </For>
          </div>
        </Show>
        <ol class="updates-history__steps" aria-label={t("updates.history.stages")}>
          <For each={timing().phases}>
            {(phase) => (
              <li class="updates-history__step" data-step={phase.step}>
                <div>
                  <div>
                    <span
                      class="updates-history__swatch"
                      style={{ background: stageColor(phase.step) }}
                    />
                    {stageLabel(phase.step)}
                    <Show when={phase.step === "restarting"}>
                      <span class="muted">
                        {" "}
                        ({t("updates.history.restartPhase").toLowerCase()})
                      </span>
                    </Show>
                  </div>
                  <Show when={detail(phase.step)}>
                    {(text) => <div class="card-sub">{text()}</div>}
                  </Show>
                  <Show when={phase.children.length}>
                    <div class="chip-row label">
                      <For each={phase.children}>
                        {(child) => (
                          <span data-step={child.step}>
                            <code>{child.step}</code>{" "}
                            <Duration span={child.span} nowMs={props.nowMs} live={live()} />
                            <Show when={child.status !== "completed"}>
                              {" "}
                              <StatusPill
                                status={child.status}
                                label={t(`updates.run.step.${child.status}`)}
                              />
                            </Show>
                          </span>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
                <div>
                  <Show when={phase.status !== "completed"}>
                    <StatusPill
                      status={phase.status}
                      label={t(`updates.run.step.${phase.status}`)}
                    />{" "}
                  </Show>
                  <Duration span={phase.span} nowMs={props.nowMs} live={live()} />
                </div>
              </li>
            )}
          </For>
          <Show when={segments().find((segment) => segment.key === "other")}>
            {(other) => (
              <li class="updates-history__step" data-step="other">
                <div>
                  <span
                    class="updates-history__swatch"
                    style={{ background: stageColor("other") }}
                  />
                  {t("updates.history.other")}
                </div>
                <div>
                  <span class="updates-history__duration">
                    {formatUpdateRunDuration(other().ms)}
                  </span>
                </div>
              </li>
            )}
          </Show>
          <For each={unplaced()}>
            {(step) => (
              <li class="updates-history__step" data-step={step.step}>
                <div>
                  <code>{step.step}</code>
                  <Show when={detail(step.step)}>
                    {(text) => <div class="card-sub">{text()}</div>}
                  </Show>
                </div>
                <div>
                  <Show when={step.status !== "completed"}>
                    <StatusPill
                      status={step.status}
                      label={t(`updates.run.step.${step.status}`)}
                    />{" "}
                  </Show>
                  <Duration span={step.span} nowMs={props.nowMs} live={live()} />
                </div>
              </li>
            )}
          </For>
        </ol>
      </Show>
      <Show when={measuredMs(timing().pluginsTail)}>
        {(ms) => (
          <p class="muted">
            {t("updates.history.pluginsTail", { duration: formatUpdateRunDuration(ms()) })}
          </p>
        )}
      </Show>
      <Warnings run={run()} />
    </div>
  );
}

function FailurePanel(props: {
  run: UpdateRunRecord;
  latest: boolean;
  serving?: UpdateRunServingIdentity;
  canRetry: boolean;
  onRetry: () => void;
}) {
  // A failure the serving Gateway has moved past is history: no retry advice for it.
  const historical = () => projectUpdateRunHistory(props.run, props.serving);
  const actionable = () => props.latest && !historical();
  // A failed later step (plugins) after a finished core update gets its own retry from the
  // outcome owner, never a core retry.
  const coreFailed = () => isReportableUpdateRun(props.run);
  // A failing command also fails its enclosing phase; the command carries the output.
  const failedStep = () => {
    const failed = props.run.steps.filter((step) => step.status === "failed");
    return (
      failed.find((step) => !UPDATE_RUN_PHASES.some((phase) => phase === step.step)) ?? failed[0]
    );
  };
  // Release-update failures persist their command output as the step's detail.
  const stderr = () => {
    const output = (step?: UpdateRunRecord["steps"][number]) => step?.stderrTail || step?.detail;
    return (
      output(failedStep()) ??
      output(props.run.steps.find((step) => step.status === "failed" && output(step)))
    );
  };
  const facts = () => props.run.steps.flatMap((step) => step.failureFacts ?? []);
  const rolledBack = () =>
    props.run.status === "rolled-back" ||
    props.run.verification.rollbackOutcome?.status === "succeeded";
  return (
    <div
      class="callout danger updates-history__failure"
      role="group"
      aria-label={t("updates.history.failure.title")}
    >
      <h3>{t("updates.history.failure.title")}</h3>
      <Show when={failedStep()}>
        {(step) => <p>{t("updates.history.failure.failedStep", { step: step().step })}</p>}
      </Show>
      <Show when={rolledBack() && props.run.before.version}>
        {(version) => (
          <p>
            {/* Only the live Gateway version may describe what runs now. */}
            {!props.latest || !props.serving?.version
              ? t("updates.history.failure.rollbackPast", { version: version() })
              : props.serving.version === version()
                ? t("updates.history.failure.rollback", { version: version() })
                : t("updates.history.failure.rollbackServing", {
                    version: version(),
                    serving: props.serving.version,
                  })}
          </p>
        )}
      </Show>
      <Show when={facts().length}>
        <ul>
          <For each={facts()}>
            {(fact) => (
              <li>
                <code>{fact.code}</code>
                {fact.message ? ` ${fact.message}` : ""}
                {fact.npmErrorCode ? ` (npm ${fact.npmErrorCode})` : ""}
                {fact.packageSpec ? ` · ${fact.packageSpec}` : ""}
                {fact.pluginId ? ` · ${fact.pluginId}` : ""}
              </li>
            )}
          </For>
        </ul>
      </Show>
      <p>
        {historical() ??
          (!actionable()
            ? ""
            : coreFailed()
              ? (props.run.origin.nextAction ?? t("updates.history.failure.nextStep"))
              : renderUpdateRunSummary(props.run).split("\n").at(-1))}
      </p>
      <Show when={stderr()}>
        {(output) => (
          <details class="updates-history__stderr">
            <summary>{t("updates.history.failure.stderr")}</summary>
            <pre tabindex={0}>{output()}</pre>
          </details>
        )}
      </Show>
      <Show when={props.canRetry && actionable() && coreFailed()}>
        <button type="button" class="btn btn--sm primary" onClick={() => props.onRetry()}>
          {t("updates.history.failure.retry")}
        </button>
      </Show>
    </div>
  );
}

function ReportPreview(props: { request: Promise<string>; onClose: () => void }) {
  // Owned by the keyed request below, so a failed read reaches that request's boundary.
  const report = createMemo(async () => await props.request);
  const [copied, setCopied] = createSignal<boolean | null>(null);
  return (
    <div class="field updates-history__report-preview">
      <label for="updates-history-report">{t("updates.history.report.preview")}</label>
      <p class="muted">{t("updates.history.report.hint")}</p>
      <textarea
        id="updates-history-report"
        readonly
        rows={12}
        value={report()}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div class="chip-row">
        <button type="button" class="btn btn--sm" onClick={() => props.onClose()}>
          {t("updates.history.report.close")}
        </button>
        <button
          type="button"
          class="btn btn--sm primary"
          onClick={() => void copyToClipboard(report()).then(setCopied)}
        >
          {t("updates.history.report.copyAgain")}
        </button>
        <span role="status">
          <Show when={copied() !== null}>
            {copied() ? t("updates.history.report.copied") : t("updates.history.report.copyFailed")}
          </Show>
        </span>
      </div>
    </div>
  );
}

function DebugReport(props: { client: GatewayBrowserClient; runId: string }) {
  // Keyed by run: selecting another run mounts a fresh report.
  // Boxed: a signal holding a bare promise would resolve it and rethrow outside the report.
  const [requested, setRequested] = createSignal<{ read: Promise<string> } | null>(null);
  const open = () => {
    const client = props.client;
    const runId = props.runId;
    setRequested({
      read: client
        .request<{ debugReport?: string }>("update.runs.get", { runId, debugReport: true })
        .then((result) => result.debugReport ?? ""),
    });
  };
  return (
    <div class="updates-history__report">
      <Show
        when={requested()}
        keyed
        fallback={
          <button type="button" class="btn btn--sm" onClick={open}>
            {t("updates.history.report.copy")}
          </button>
        }
      >
        {(request) => (
          <Errored
            fallback={(error) => (
              <InlineAlert tone="danger" role="alert">
                {formatUiError(error())}
                <RetryAction type="button" onRetry={open} />
              </InlineAlert>
            )}
          >
            <Loading fallback={<p class="muted">{t("updates.history.report.preparing")}</p>}>
              <ReportPreview request={request.read} onClose={() => setRequested(null)} />
            </Loading>
          </Errored>
        )}
      </Show>
    </div>
  );
}

function OlderRuns(props: {
  client: GatewayBrowserClient;
  /** Updates the list above already shows. */
  shownIds: ReadonlySet<string>;
  selectedId: string;
  onSelect: (entry: TimedRun) => void;
}) {
  const [page, setPage] = createSignal(0);
  // The list above holds the newest updates; this table reads the rest only when opened.
  // Checks and same-version rebuilds stay out of it, as they do above.
  const listed = createMemo(async () => {
    const result = await props.client.request<{ runs: UpdateRunRecord[] }>("update.runs.list", {
      limit: 100,
    });
    return result.runs.map(timeRun).filter((entry) => entry.attempt);
  });
  const older = createMemo(() => listed().filter((entry) => !props.shownIds.has(entry.run.runId)));
  const pages = () => Math.max(1, Math.ceil(older().length / OLDER_PAGE));
  const rows = () => older().slice(page() * OLDER_PAGE, (page() + 1) * OLDER_PAGE);
  return (
    <div class="data-table-container updates-history__older">
      <table class="data-table">
        <thead>
          <tr>
            <th scope="col">{t("updates.history.older.date")}</th>
            <th scope="col">{t("updates.history.older.versions")}</th>
            <th scope="col">{t("updates.history.older.trigger")}</th>
            <th scope="col">{t("updates.history.older.method")}</th>
            <th scope="col">{t("updates.history.status")}</th>
            <th scope="col">{t("updates.history.total")}</th>
            <th scope="col">{t("updates.history.downtime")}</th>
          </tr>
        </thead>
        <tbody>
          <For each={rows()}>
            {(entry) => (
              <tr
                class={{ "updates-history__older-selected": props.selectedId === entry.run.runId }}
                data-run-id={entry.run.runId}
              >
                <th scope="row">
                  <button
                    type="button"
                    class="btn btn--xs btn--ghost"
                    onClick={() => props.onSelect(entry)}
                  >
                    {(getLocale(), formatDateTimeMs(entry.run.createdAtMs))}
                  </button>
                </th>
                <td>{versionChange(entry.run)}</td>
                <td>{t(`updates.history.trigger.${entry.run.trigger}`)}</td>
                <td>
                  {[
                    t(`updates.history.updater.${entry.timing.updater}`),
                    entry.run.target.installationMethod,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </td>
                <td>{t(`updates.history.runStatus.${entry.run.status}`)}</td>
                <td>
                  <Duration span={entry.timing.total} />
                </td>
                <td>
                  <Show when={entry.timing.downtime} fallback="—">
                    {(downtime) => <Duration span={downtime()} />}
                  </Show>
                </td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <Show when={pages() > 1}>
        <div class="chip-row">
          <button
            type="button"
            class="btn btn--sm"
            disabled={page() === 0}
            onClick={() => setPage(page() - 1)}
          >
            {t("updates.history.older.previous")}
          </button>
          <span>
            {t("updates.history.older.page", {
              page: String(page() + 1),
              pages: String(pages()),
            })}
          </span>
          <button
            type="button"
            class="btn btn--sm"
            disabled={page() + 1 >= pages()}
            onClick={() => setPage(page() + 1)}
          >
            {t("updates.history.older.next")}
          </button>
        </div>
      </Show>
    </div>
  );
}

function HistoryContent(props: UpdatesHistoryProps & { client: GatewayBrowserClient }) {
  const listed = createMemo(async () => {
    const client = props.client;
    // Refetch when the latest run starts or settles, not on every progress write.
    void props.latestRun?.runId;
    void props.latestRun?.status;
    const result = await client.request<{ runs: UpdateRunRecord[] }>("update.runs.list", {
      limit: LIST_RUNS,
    });
    return result.runs;
  });
  const runs = createMemo<TimedRun[]>(() => {
    const live = props.latestRun;
    const list = listed();
    const merged =
      live && !list.some((run) => run.runId === live.runId)
        ? [live, ...list].slice(0, LIST_RUNS)
        : list.map((run) => (live && run.runId === live.runId ? live : run));
    return merged.map(timeRun);
  });
  const attempts = createMemo(() =>
    runs()
      .filter((entry) => entry.attempt)
      .slice(0, SHOWN_UPDATES),
  );
  const quiet = createMemo(() => runs().filter((entry) => !entry.attempt));
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const [showOlder, setShowOlder] = createSignal(false);
  // An older run is selected from its own list; keep its record without another read.
  const [olderSelection, setOlderSelection] = createSignal<TimedRun | null>(null);
  // The newest update when it is running, failed or partly failed: its outcome matters most.
  // Otherwise the newest side-by-side update with stage timings, which has the most to show.
  const preferred = () => {
    const newest = attempts()[0];
    return newest &&
      (newest.run.status !== "succeeded" ||
        newest.run.steps.some((step) => step.status === "failed"))
      ? newest
      : (attempts().find((entry) => entry.timing.updater === "release" && entry.staged) ??
          newest ??
          runs()[0]);
  };
  const selected = () =>
    runs().find((entry) => entry.run.runId === selectedId()) ??
    (olderSelection()?.run.runId === selectedId() ? olderSelection() : undefined) ??
    preferred();
  const latestFinished = () => attempts().find((entry) => entry.run.status !== "running");
  return (
    <>
      <p data-testid="updates-history-summary">
        {
          (getLocale(),
          latestFinished()
            ? summarizeUpdateRun(latestFinished()!)
            : t("updates.history.summary.none"))
        }
      </p>
      <Show when={attempts().length}>
        <UpdateStats attempts={attempts()} quiet={quiet().length} />
      </Show>
      <Show when={attempts().length >= 2 || quiet().length}>
        <HistoryList
          attempts={attempts()}
          quiet={quiet()}
          selectedId={selected()?.run.runId ?? ""}
          onSelect={(runId) => setSelectedId(runId)}
        />
      </Show>
      <Show when={selected()}>
        {(entry) => (
          <>
            <RunBreakdown entry={entry()} nowMs={props.nowMs} />
            <Show
              when={
                entry().run.status === "failed" ||
                entry().run.status === "rolled-back" ||
                entry().run.steps.some((step) => step.status === "failed")
              }
            >
              <FailurePanel
                run={entry().run}
                latest={entry().run.runId === runs()[0]?.run.runId}
                serving={props.serving}
                canRetry={props.canRetry}
                onRetry={props.onRetry}
              />
            </Show>
            <Show when={entry().run.runId} keyed>
              {(runId) => <DebugReport client={props.client} runId={runId} />}
            </Show>
          </>
        )}
      </Show>
      <button
        type="button"
        class="btn btn--sm"
        aria-expanded={showOlder() ? "true" : "false"}
        onClick={() => setShowOlder(!showOlder())}
      >
        {showOlder() ? t("updates.history.older.hide") : t("updates.history.older.show")}
      </button>
      <Show when={showOlder()}>
        <Loading fallback={null}>
          <OlderRuns
            client={props.client}
            shownIds={new Set(attempts().map((entry) => entry.run.runId))}
            selectedId={selected()?.run.runId ?? ""}
            onSelect={(entry) => {
              setOlderSelection(entry);
              setSelectedId(entry.run.runId);
            }}
          />
        </Loading>
      </Show>
    </>
  );
}

export function UpdatesHistory(props: UpdatesHistoryProps) {
  return (
    <SettingsSection title={t("updates.history.title")}>
      <div class="settings-row settings-row--stacked updates-history" data-settings-info>
        <Show
          when={props.client}
          fallback={
            <p class="muted">
              {t(props.latestRun ? "updates.run.restarting" : "updates.dialog.reconnecting")}
            </p>
          }
        >
          {(client) => (
            <Errored
              fallback={(error, reset) => (
                <InlineAlert tone="danger" role="alert">
                  {formatUiError(error())}{" "}
                  <button type="button" class="btn btn--sm" onClick={() => reset()}>
                    {t("updates.dialog.checkStatus")}
                  </button>
                </InlineAlert>
              )}
            >
              <Loading fallback={<p class="muted">{t("updates.page.checking")}</p>}>
                <HistoryContent {...props} client={client()} />
              </Loading>
            </Errored>
          )}
        </Show>
      </div>
    </SettingsSection>
  );
}
