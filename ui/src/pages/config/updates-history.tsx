// Update history: recent runs, one run's timing breakdown, and a redacted debug report.
// The Gateway's run ledger owns every fact here; durations are derived, never stored.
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

const STRIP_RUNS = 10;
const OLDER_PAGE = 10;
const ADMISSION_CHECKS = [
  "config",
  "database-schema",
  "node-runtime",
  "plugin-availability",
] as const;

type TimedRun = { run: UpdateRunRecord; timing: UpdateRunTiming };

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

function versionLabel(run: UpdateRunRecord): string {
  return (
    (run.status === "succeeded" ? run.after.version : undefined) ??
    run.target.version ??
    run.after.version ??
    run.target.tag ??
    t("updates.history.unknownVersion")
  );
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

function HistoryStrip(props: {
  runs: TimedRun[];
  selectedId: string;
  onSelect: (runId: string) => void;
}) {
  const scale = () =>
    Math.max(
      1,
      ...props.runs.map(({ timing }) => (timing.total.state === "measured" ? timing.total.ms : 0)),
    );
  const width = (span: UpdateRunSpan | null) =>
    span?.state === "measured" ? `${Math.max(1, (span.ms / scale()) * 100)}%` : "0";
  return (
    <ol class="updates-history__strip" aria-label={t("updates.history.recent")}>
      <For each={props.runs}>
        {(entry, index) => (
          <>
            <Show
              when={index() > 0 && props.runs[index() - 1]?.timing.updater !== entry.timing.updater}
            >
              <li class="updates-history__divider" role="separator">
                {t(`updates.history.updater.${entry.timing.updater}`)}
              </li>
            </Show>
            <li>
              <button
                type="button"
                class={[
                  "updates-history__strip-run",
                  `updates-history__strip-run--${entry.run.status}`,
                ]}
                data-run-id={entry.run.runId}
                aria-pressed={props.selectedId === entry.run.runId ? "true" : "false"}
                onClick={() => props.onSelect(entry.run.runId)}
              >
                <span class="updates-history__strip-label">
                  <span>
                    <Show
                      when={entry.run.status === "failed" || entry.run.status === "rolled-back"}
                    >
                      <span class="updates-history__strip-mark" aria-hidden="true">
                        {entry.run.status === "failed" ? "×" : "↺"}
                      </span>
                    </Show>
                    {versionLabel(entry.run)}
                  </span>
                  <span class="updates-history__muted">
                    {(getLocale(), formatDateMs(entry.run.createdAtMs))} ·{" "}
                    {t(`updates.history.runStatus.${entry.run.status}`)}
                  </span>
                </span>
                <span class="updates-history__bars">
                  <span class="updates-history__bar-row">
                    <span
                      class="updates-history__bar updates-history__bar--total"
                      style={{ width: width(entry.timing.total) }}
                    />
                    <Duration span={entry.timing.total} />
                    <Show
                      when={
                        entry.timing.pluginsTail?.state === "measured"
                          ? entry.timing.pluginsTail
                          : null
                      }
                    >
                      {(tail) => (
                        <span
                          class="updates-history__tail"
                          title={t("updates.history.pluginsTail", {
                            duration: formatUpdateRunDuration(tail().ms),
                          })}
                        />
                      )}
                    </Show>
                  </span>
                  <span class="updates-history__bar-row">
                    <Show
                      when={entry.timing.downtime}
                      fallback={
                        <span class="updates-history__muted">
                          {t("updates.history.downtimeNotRecorded")}
                        </span>
                      }
                    >
                      {(downtime) => (
                        <>
                          <span
                            class="updates-history__bar updates-history__bar--downtime"
                            style={{ width: width(downtime()) }}
                          />
                          <span>
                            {t("updates.history.downtime")} <Duration span={downtime()} />
                          </span>
                        </>
                      )}
                    </Show>
                  </span>
                </span>
              </button>
            </li>
          </>
        )}
      </For>
    </ol>
  );
}

function RunBreakdown(props: { entry: TimedRun; nowMs?: number }) {
  const run = () => props.entry.run;
  const timing = () => props.entry.timing;
  const live = () => run().status === "running";
  const segments = createMemo(() => {
    const measured = timing().phases.flatMap((phase) =>
      phase.span.state === "measured" ? [{ key: phase.step, ms: phase.span.ms }] : [],
    );
    const other = timing().other;
    const parts = [
      ...measured,
      ...(other.state === "measured" && other.ms > 0 ? [{ key: "other", ms: other.ms }] : []),
    ];
    // Skewed phases can exceed the total; scale to their sum rather than overflow.
    const total = timing().total;
    const scale = Math.max(
      1,
      total.state === "measured" ? total.ms : 0,
      parts.reduce((sum, part) => sum + part.ms, 0),
    );
    return parts.map(({ key, ms }) => ({ key, ms, percent: (ms / scale) * 100 }));
  });
  const admission = () => {
    const checks =
      run().admission?.checks ??
      run().origin.admission?.checks ??
      run().origin.candidateAdmission?.facts.checks ??
      [];
    return ADMISSION_CHECKS.map((name) => ({
      name,
      status: checks.find((check) => check.name === name)?.status ?? "missing",
    }));
  };
  const label = (key: string) =>
    key === "other" ? t("updates.history.other") : t(`updates.run.phase.${key}`);
  return (
    <div class="updates-history__breakdown" data-run-id={run().runId}>
      <p class="updates-history__facts">
        <span>{t(`updates.history.trigger.${run().trigger}`)}</span>
        <span>
          {run().before.version ?? "—"} → {versionLabel(run())}
        </span>
        <span>{t(`updates.history.updater.${timing().updater}`)}</span>
        <span>
          {t("updates.history.total")}{" "}
          <Duration span={timing().total} nowMs={props.nowMs} live={live()} />
        </span>
        <span>
          <Show when={timing().downtime} fallback={t("updates.history.downtimeNotRecorded")}>
            {(downtime) => (
              <>
                {t("updates.history.downtime")} <Duration span={downtime()} />
              </>
            )}
          </Show>
        </span>
      </p>
      <ul class="updates-history__chips" aria-label={t("updates.history.admission.title")}>
        <For each={admission()}>
          {(check) => (
            <li class="updates-history__chip" data-status={check.status}>
              {t(`updates.history.admission.${check.name}`)}:{" "}
              {t(`updates.history.admission.${check.status}`)}
            </li>
          )}
        </For>
      </ul>
      <Show when={segments().length}>
        <div class="updates-history__stack" role="img" aria-label={t("updates.history.breakdown")}>
          <For each={segments()}>
            {(segment, index) => (
              <span
                class={[
                  "updates-history__segment",
                  `updates-history__segment--${segment.key === "other" ? "other" : index() % 5}`,
                ]}
                data-segment={segment.key}
                style={{ width: `${segment.percent}%` }}
                title={`${label(segment.key)}: ${formatUpdateRunDuration(segment.ms)}`}
              />
            )}
          </For>
        </div>
      </Show>
      <table class="updates-history__table">
        <thead>
          <tr>
            <th scope="col">{t("updates.history.step")}</th>
            <th scope="col">{t("updates.history.duration")}</th>
            <th scope="col">{t("updates.history.status")}</th>
            <th scope="col">{t("updates.history.detail")}</th>
          </tr>
        </thead>
        <tbody>
          <For each={timing().phases}>
            {(phase) => (
              <>
                <tr data-step={phase.step}>
                  <th scope="row">
                    {phase.step === "restarting"
                      ? `${label(phase.step)} (${t("updates.history.restartPhase").toLowerCase()})`
                      : label(phase.step)}
                  </th>
                  <td>
                    <Duration span={phase.span} nowMs={props.nowMs} live={live()} />
                  </td>
                  <td>{t(`updates.run.step.${phase.status}`)}</td>
                  <td>{run().steps.find((step) => step.step === phase.step)?.detail ?? ""}</td>
                </tr>
                <For each={phase.children}>
                  {(child) => (
                    <tr class="updates-history__child" data-step={child.step}>
                      <th scope="row">
                        <code>{child.step}</code>
                      </th>
                      <td>
                        <Duration span={child.span} nowMs={props.nowMs} live={live()} />
                      </td>
                      <td>{t(`updates.run.step.${child.status}`)}</td>
                      <td>{run().steps.find((step) => step.step === child.step)?.detail ?? ""}</td>
                    </tr>
                  )}
                </For>
              </>
            )}
          </For>
          <tr data-step="other">
            <th scope="row">{t("updates.history.other")}</th>
            <td>
              <Duration span={timing().other} />
            </td>
            <td />
            <td />
          </tr>
          <For each={timing().unplaced}>
            {(step) => (
              <tr data-step={step.step}>
                <th scope="row">
                  <code>{step.step}</code>
                </th>
                <td>
                  <Duration span={step.span} nowMs={props.nowMs} live={live()} />
                </td>
                <td>{t(`updates.run.step.${step.status}`)}</td>
                <td>{run().steps.find((entry) => entry.step === step.step)?.detail ?? ""}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <Show
        when={(() => {
          const tail = timing().pluginsTail;
          return tail?.state === "measured" ? tail : null;
        })()}
      >
        {(tail) => (
          <p class="updates-history__muted">
            {t("updates.history.pluginsTail", { duration: formatUpdateRunDuration(tail().ms) })}
          </p>
        )}
      </Show>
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
      class="updates-history__failure"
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
        <ul class="updates-history__failure-facts">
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
    <div class="updates-history__report-preview">
      <label for="updates-history-report">{t("updates.history.report.preview")}</label>
      <p class="updates-history__muted">{t("updates.history.report.hint")}</p>
      <textarea
        id="updates-history-report"
        readonly
        rows={12}
        value={report()}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div class="updates-history__report-actions">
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
            <Loading
              fallback={
                <p class="updates-history__muted">{t("updates.history.report.preparing")}</p>
              }
            >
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
  selectedId: string;
  onSelect: (entry: TimedRun) => void;
}) {
  const [page, setPage] = createSignal(0);
  // The strip holds the newest runs; this list reads the rest only when opened.
  const older = createMemo(async () => {
    const result = await props.client.request<{ runs: UpdateRunRecord[] }>("update.runs.list", {
      limit: 100,
    });
    return result.runs
      .slice(STRIP_RUNS)
      .map((run) => ({ run, timing: projectUpdateRunTiming(run) }));
  });
  const pages = () => Math.max(1, Math.ceil(older().length / OLDER_PAGE));
  const rows = () => older().slice(page() * OLDER_PAGE, (page() + 1) * OLDER_PAGE);
  return (
    <div class="updates-history__older">
      <table class="updates-history__table">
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
                    class="updates-history__link"
                    onClick={() => props.onSelect(entry)}
                  >
                    {(getLocale(), formatDateTimeMs(entry.run.createdAtMs))}
                  </button>
                </th>
                <td>
                  {entry.run.before.version ?? "—"} → {versionLabel(entry.run)}
                </td>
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
        <div class="updates-history__pager">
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
      limit: STRIP_RUNS,
    });
    return result.runs;
  });
  const runs = createMemo<TimedRun[]>(() => {
    const live = props.latestRun;
    const list = listed();
    const merged =
      live && !list.some((run) => run.runId === live.runId)
        ? [live, ...list].slice(0, STRIP_RUNS)
        : list.map((run) => (live && run.runId === live.runId ? live : run));
    return merged.map((run) => ({ run, timing: projectUpdateRunTiming(run) }));
  });
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const [showOlder, setShowOlder] = createSignal(false);
  // An older run is selected from its own list; keep its record without another read.
  const [olderSelection, setOlderSelection] = createSignal<TimedRun | null>(null);
  const selected = () =>
    runs().find((entry) => entry.run.runId === selectedId()) ??
    (olderSelection()?.run.runId === selectedId() ? olderSelection() : undefined) ??
    runs()[0];
  const latestFinished = () => runs().find((entry) => entry.run.status !== "running");
  return (
    <>
      <p class="updates-history__summary" data-testid="updates-history-summary">
        {
          (getLocale(),
          latestFinished()
            ? summarizeUpdateRun(latestFinished()!)
            : t("updates.history.summary.none"))
        }
      </p>
      <Show when={runs()[0]?.run.target}>
        {(target) => (
          <p class="updates-history__facts">
            <For
              each={[target().channel, target().installationMethod, target().kind].filter(
                (value): value is string => Boolean(value),
              )}
            >
              {(value) => <span>{value}</span>}
            </For>
          </p>
        )}
      </Show>
      <Show when={runs().length >= 2}>
        <HistoryStrip
          runs={runs()}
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
        class="btn btn--sm updates-history__older-toggle"
        aria-expanded={showOlder() ? "true" : "false"}
        onClick={() => setShowOlder(!showOlder())}
      >
        {showOlder() ? t("updates.history.older.hide") : t("updates.history.older.show")}
      </button>
      <Show when={showOlder()}>
        <Loading fallback={null}>
          <OlderRuns
            client={props.client}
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
            <p class="updates-history__muted">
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
              <Loading
                fallback={<p class="updates-history__muted">{t("updates.page.checking")}</p>}
              >
                <HistoryContent {...props} client={client()} />
              </Loading>
            </Errored>
          )}
        </Show>
      </div>
    </SettingsSection>
  );
}
