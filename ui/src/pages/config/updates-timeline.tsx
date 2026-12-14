// Update timeline: past updates, one run's four steps, and a redacted debug report.
// The Gateway's run ledger owns every fact here; durations are derived, never stored.
import { createMemo, createSignal, Errored, For, Loading, Show } from "solid-js";
import { UPDATE_RUN_PHASES } from "../../../../packages/gateway-protocol/src/update-run-vocabulary.js";
import { formatSharedInstallGatewayFailure } from "../../../../src/infra/update-failure-facts-format.ts";
import {
  isUpdateRepairRun,
  type UpdateRunPhase,
  type UpdateRunRecord,
} from "../../../../src/infra/update-run-record.ts";
import { projectUpdateRunTiming } from "../../../../src/infra/update-run-timing.ts";
import { isReportableUpdateRun } from "../../../../src/shared/update-outcome-classification.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUpdateRunDuration } from "../../app/update-run-projection.ts";
import { Icon, type IconName } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { RetryAction } from "../../components/solid/settings-ui.tsx";
import { registerUpdateActionsEnglish } from "../../i18n/locales/en-update-actions.ts";
import { registerUpdateHistoryEnglish } from "../../i18n/locales/en-update-history.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatDateMs, formatDateTimeMs } from "../../lib/format.ts";
import { getLocale, registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import "../../styles/updates.css";

registerEnglishCatalog(registerUpdateActionsEnglish);
registerEnglishCatalog(registerUpdateHistoryEnglish);

const RECENT = 3;
const STEPS = ["prepare", "check", "restart", "verify"] as const;
type Step = (typeof STEPS)[number];
const STEP_OF: Partial<Record<string, Step>> = {
  requested: "prepare",
  staging: "prepare",
  validating: "check",
  repairing: "check",
  activating: "restart",
  restarting: "restart",
  verifying: "verify",
} satisfies Partial<Record<UpdateRunPhase, Step>>;
const stepOf = (phase: string) => STEP_OF[phase];

export type TimedUpdateRun = {
  run: UpdateRunRecord;
  totalMs?: number;
  downtimeMs?: number;
  /** Phase timings beyond `requested`; in-place CLI updates record only the total. */
  staged: boolean;
  /** Changed or tried to change the install; checks and same-version rebuilds did not. */
  attempt: boolean;
};

function timeUpdateRun(run: UpdateRunRecord): TimedUpdateRun {
  const timing = projectUpdateRunTiming(run);
  const { before, after, status } = run;
  return {
    run,
    totalMs: timing.total.state === "measured" ? timing.total.ms : undefined,
    downtimeMs: timing.downtime?.state === "measured" ? timing.downtime.ms : undefined,
    staged: timing.phases.some(
      (phase) => phase.step !== "requested" && phase.span.state !== "unrecorded",
    ),
    attempt:
      status === "running" ||
      isReportableUpdateRun(run) ||
      run.repair.length > 0 ||
      run.steps.some((step) => step.status === "failed") ||
      isUpdateRepairRun(run) ||
      (status === "succeeded" &&
        (!before.version || !after.version || before.version !== after.version)),
  };
}

/** The update run ledger, newest first; the overlay's live run is fresher than the list. */
export function createUpdateHistory(props: {
  client: GatewayBrowserClient | null | undefined;
  latestRun: UpdateRunRecord | null;
  full: boolean;
}) {
  const historyClient = createMemo(() => props.client);
  const runId = createMemo(() => props.latestRun?.runId);
  const status = createMemo(() => props.latestRun?.status);
  const listed = createMemo(() => {
    const client = historyClient();
    // Refetch when the latest run starts or settles, not on every progress write.
    runId();
    status();
    // Without a client there is nothing to read; stay synchronous so no transition waits on it.
    return client
      ? client
          .request<{ runs: UpdateRunRecord[] }>("update.runs.list", {
            limit: props.full ? 100 : 25,
          })
          .then((result) => result.runs)
      : [];
  });
  return createMemo(() => {
    const live = props.latestRun;
    const list = listed();
    const merged =
      live && !list.some((run) => run.runId === live.runId)
        ? [live, ...list]
        : list.map((run) => (live && run.runId === live.runId ? live : run));
    return merged.map(timeUpdateRun);
  });
}

/** A version, with its commit when a Git install rebuilt the version it already ran. */
function revision(version?: string | null, sha?: string | null, other?: string | null) {
  return version && sha && version === other
    ? `${version} (${sha.slice(0, 7)})`
    : (version ?? sha?.slice(0, 7));
}

export function updateTarget(run: UpdateRunRecord): string | undefined {
  return revision(run.target.version, run.target.sha, run.before.version) ?? run.target.tag;
}

function versionLabel(run: UpdateRunRecord) {
  return run.status === "succeeded" && run.after.version
    ? revision(run.after.version, run.target.sha, run.before.version)
    : updateTarget(run);
}

/** What went wrong and where that left the install, in the reader's words. */
export function describeUpdateFailure(run: UpdateRunRecord) {
  const sharedGatewayBlocker = formatSharedInstallGatewayFailure(run);
  const cause = run.origin.cause && run.origin.cause !== "none" ? run.origin.cause : "unknown";
  const plugin = run.steps.flatMap((step) => step.failureFacts ?? []).find((fact) => fact.pluginId);
  const activated = run.steps.some(
    (step) => (step.step === "activating" || step.step === "restarting") && step.startedAtMs,
  );
  const rolledBack =
    run.status === "rolled-back" || run.verification.rollbackOutcome?.status === "succeeded";
  const version = revision(run.before.version, run.before.sha, run.target.version);
  return {
    cause,
    plugin: plugin?.pluginId,
    summary: [
      sharedGatewayBlocker ||
        (cause === "plugin-failed" && plugin?.pluginId
          ? t("updates.history.cause.pluginNamed", { plugin: plugin.pluginId })
          : t(`updates.history.cause.${cause}`)),
      rolledBack && version
        ? t(activated ? "updates.history.wentBack" : "updates.history.wentBackEarly", { version })
        : !activated && run.status !== "running"
          ? t("updates.history.nothingChanged")
          : "",
    ]
      .filter(Boolean)
      .join(" "),
    next: sharedGatewayBlocker
      ? undefined
      : (run.origin.nextAction ??
        t(
          cause === "plugin-failed"
            ? "updates.history.next.plugin"
            : cause === "network" || cause === "interrupted"
              ? "updates.history.next.retry"
              : "updates.history.next.other",
        )),
  };
}

function projectSteps(run: UpdateRunRecord) {
  const timing = projectUpdateRunTiming(run);
  const current = run.status === "running" ? (stepOf(run.phase) ?? "verify") : undefined;
  const steps = STEPS.map((step) => {
    const phases = timing.phases.filter((phase) => stepOf(phase.step) === step);
    let ms: number | undefined;
    let openAt: number | undefined;
    for (const { span } of phases) {
      if (span.state === "measured") {
        ms = (ms ?? 0) + span.ms;
      } else if (span.state === "open") {
        openAt ??= span.startedAtMs;
      }
    }
    const status: "done" | "current" | "failed" | "todo" = phases.some(
      (phase) => phase.status === "failed",
    )
      ? "failed"
      : step === current
        ? "current"
        : phases.some((phase) => phase.status === "completed" || phase.status === "skipped")
          ? "done"
          : "todo";
    return { step, status, ms, openAt };
  });
  // A step the updater never recorded still ran when a later step did; a release update's
  // launcher ready check ends the restart, so a succeeded run records no separate verify.
  const last =
    run.status === "succeeded" && !isUpdateRepairRun(run)
      ? steps.length
      : steps.findLastIndex((step) => step.status !== "todo");
  for (const [index, step] of steps.entries()) {
    if (step.status === "todo" && index < last) {
      step.status = "done";
    }
  }
  return steps;
}

/** Prepare, Check, Restart, Verify: the one progress view for live and past runs. */
export function UpdateSteps(props: {
  run: UpdateRunRecord;
  nowMs?: number;
  /** Live progress only: offline wording needs an observed disconnect. */
  connected?: boolean;
  /** Live progress only: elapsed time needs a run read on the current connection. */
  live?: boolean;
  /** The run owner saw this connection outlive the scheduling of the restart. */
  restartScheduled?: boolean;
}) {
  const steps = createMemo(() => projectSteps(props.run));
  // A ticking duration is a timer: the enclosing status region must not announce every second.
  const detail = (step: ReturnType<typeof projectSteps>[number]): string | { timer: string } => {
    const restart = step.step === "restart";
    const duration = (ms: number) => formatUpdateRunDuration(ms);
    if (step.status === "failed") {
      return step.ms === undefined
        ? t("updates.history.step.failed")
        : t("updates.history.step.failedAfter", { duration: duration(step.ms) });
    }
    if (step.status === "current") {
      if (restart && props.restartScheduled) {
        return t("updates.run.waitingToRestart");
      }
      // The restart step opens when the restart is scheduled, so its age is not downtime.
      if (restart && props.connected !== true) {
        return t("updates.history.step.gatewayOffline");
      }
      if (props.live === false) {
        return t("updates.run.step.in_progress");
      }
      const now = props.nowMs ?? Date.now();
      return step.openAt !== undefined && now >= step.openAt
        ? { timer: t("updates.history.step.soFar", { duration: duration(now - step.openAt) }) }
        : t("updates.history.step.gatewayUp");
    }
    if (step.status === "done") {
      const downtime = props.run.downtimeMs;
      return restart && typeof downtime === "number"
        ? t("updates.history.step.offlineFor", { duration: duration(downtime) })
        : step.ms === undefined
          ? t("updates.history.step.done")
          : duration(step.ms);
    }
    return props.run.status === "running"
      ? t(restart ? "updates.history.step.gatewayOffline" : "updates.history.step.gatewayUp")
      : t("updates.history.step.didntRun");
  };
  return (
    <ol class="updates-steps" aria-label={t("updates.history.steps")}>
      <For each={steps()} keyed={(step) => step.step}>
        {(step) => (
          <li
            class="updates-steps__step"
            data-step={step().step}
            data-status={step().status}
            aria-current={step().status === "current" ? "step" : undefined}
          >
            <span class="updates-steps__bar" aria-hidden="true" />
            <span class="updates-steps__title">
              <Show when={step().status === "current"}>
                <span class="btn__spinner" aria-hidden="true" />
              </Show>
              {t(`updates.history.step.${step().step}`)}
            </span>
            {(() => {
              const shown = createMemo(() => {
                getLocale();
                return detail(step());
              });
              const timer = () => typeof shown() !== "string";
              return (
                <span
                  class="updates-steps__detail"
                  role={timer() ? "timer" : undefined}
                  aria-live={timer() ? "off" : undefined}
                >
                  {(() => {
                    const value = shown();
                    return typeof value === "string" ? value : value.timer;
                  })()}
                </span>
              );
            })()}
          </li>
        )}
      </For>
    </ol>
  );
}

/** The failed command's output; the summary and steps above already say what happened. */
export function UpdateFailureDetails(props: { run: UpdateRunRecord; shownNextAction?: string }) {
  const failed = () => props.run.steps.filter((step) => step.status === "failed");
  const output = () => {
    const steps = failed();
    const text = (step?: UpdateRunRecord["steps"][number]) => step?.stderrTail || step?.detail;
    return (
      text(steps.find((step) => !UPDATE_RUN_PHASES.some((phase) => phase === step.step))) ??
      text(steps.find(text))
    );
  };
  const facts = () =>
    failed().flatMap((step) =>
      (step.failureFacts ?? []).filter(
        (fact) =>
          fact.message &&
          !output()?.includes(fact.message) &&
          !props.shownNextAction?.includes(fact.message),
      ),
    );
  return (
    <>
      <Show when={facts().length}>
        <ul class="updates-failure-facts">
          <For each={facts()}>
            {(fact) => (
              <li>
                {fact.message}
                {fact.npmErrorCode ? ` (npm ${fact.npmErrorCode})` : ""}
                {fact.packageSpec ? ` · ${fact.packageSpec}` : ""}
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={output()}>
        {(text) => (
          <details class="updates-output">
            <summary>
              {t(
                props.run.status === "succeeded"
                  ? "updates.history.pluginOutput"
                  : "updates.history.errorOutput",
              )}
            </summary>
            <pre class="code-block" tabindex={0}>
              {text()}
            </pre>
          </details>
        )}
      </Show>
    </>
  );
}

function ReportPreview(props: { request: Promise<string>; onClose: () => void }) {
  // Owned by the keyed request below, so a failed read reaches that request's boundary.
  const report = createMemo(async () => await props.request);
  const [copied, setCopied] = createSignal<boolean | null>(null);
  return (
    <div class="field updates-report-preview">
      <label for="updates-report">{t("updates.history.report.preview")}</label>
      <p class="muted">{t("updates.history.report.hint")}</p>
      <textarea
        id="updates-report"
        readonly
        rows={12}
        value={report()}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div class="updates-actions">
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

export function DebugReport(props: { client: GatewayBrowserClient; runId: string }) {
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
    <div class="updates-report">
      <Show
        when={requested()}
        keyed
        fallback={
          <button type="button" class="btn btn--sm btn--ghost" onClick={open}>
            <Icon name="copy" />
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

/** One dot on the timeline. The current state and past updates share it. */
export function UpdateEvent(props: {
  tone: "ok" | "accent" | "warn" | "danger" | "quiet";
  icon?: IconName;
  busy?: boolean;
  title: string;
  when?: string;
  actions?: import("@solidjs/web").JSX.Element;
  children?: import("@solidjs/web").JSX.Element;
  runId?: string;
}) {
  return (
    <li class="updates-event" data-tone={props.tone} data-run-id={props.runId}>
      <span
        class="updates-event__mark"
        aria-hidden="true"
        style={props.tone === "quiet" ? undefined : { "--tone": `var(--${props.tone})` }}
      >
        <Show
          when={props.busy}
          fallback={<Show when={props.icon}>{(name) => <Icon name={name()} />}</Show>}
        >
          <span class="btn__spinner" />
        </Show>
      </span>
      <div class="updates-event__main">
        <div class="updates-event__head">
          <h3 class="updates-event__title">{props.title}</h3>
          <Show when={props.when}>
            <span class="updates-event__when">{props.when}</span>
          </Show>
          <Show when={props.actions}>
            <div class="updates-event__actions">{props.actions}</div>
          </Show>
        </div>
        {props.children}
      </div>
    </li>
  );
}

const shortDate = (ms: number) => formatDateMs(ms, { month: "short", day: "numeric" });

export function formatUpdateTime(ms: number) {
  getLocale();
  return formatDateTimeMs(ms, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function PastUpdate(props: { entry: TimedUpdateRun; client: GatewayBrowserClient | null }) {
  const run = () => props.entry.run;
  const failed = () => run().status === "failed" || run().status === "rolled-back";
  // Core can succeed while a follow-up step such as plugin maintenance fails.
  const partial = () =>
    run().status === "succeeded" && run().steps.some((step) => step.status === "failed");
  const pluginRetry = () =>
    run()
      .steps.flatMap((step) => step.failureFacts ?? [])
      .find((fact) => fact.code === "plugin-maintenance-retry")?.message;
  const from = () => {
    const { before, after, target, status } = run();
    return before.version === (status === "succeeded" ? after.version : target.version)
      ? before.sha?.slice(0, 7)
      : before.version;
  };
  const title = () => {
    const version = versionLabel(run());
    const status = run().status;
    if (!version) {
      // An update that failed before resolving its target still left from a known version.
      return status === "succeeded" || status === "running" || !from()
        ? t(`updates.history.untargeted.${status}`)
        : t(`updates.history.untargetedFrom.${status}`, { version: from()! });
    }
    return {
      succeeded: isUpdateRepairRun(run())
        ? t("updates.history.repaired", { version })
        : partial()
          ? t("updates.history.partialTitle", { version })
          : t("updates.history.updated", { version }),
      "rolled-back": t("updates.history.rolledBack", { version }),
      failed: t("updates.history.failed", { version }),
      skipped: t("updates.history.skipped", { version }),
      running: t("updates.history.now.updatingTo", { target: version }),
    }[status];
  };
  const meta = () =>
    [
      from() && versionLabel(run()) ? t("updates.history.from", { version: from()! }) : "",
      props.entry.totalMs === undefined ? "" : formatUpdateRunDuration(props.entry.totalMs),
      props.entry.downtimeMs === undefined
        ? ""
        : t("updates.history.offline", {
            duration: formatUpdateRunDuration(props.entry.downtimeMs),
          }),
      t(`updates.history.trigger.${run().trigger}`),
    ].filter(Boolean);
  return (
    <UpdateEvent
      tone={failed() ? "danger" : partial() ? "warn" : run().status === "skipped" ? "quiet" : "ok"}
      icon={
        partial()
          ? "alertTriangle"
          : run().status === "succeeded"
            ? "check"
            : run().status === "rolled-back"
              ? "rotateCcw"
              : failed()
                ? "x"
                : undefined
      }
      title={(getLocale(), title())}
      when={formatUpdateTime(run().createdAtMs)}
      runId={run().runId}
    >
      <Show when={failed()}>
        <p class="updates-event__body">{describeUpdateFailure(run()).summary}</p>
      </Show>
      <Show when={partial()}>
        <p class="updates-event__body">
          {run().origin.nextAction
            ? t("updates.history.partialNext", { next: run().origin.nextAction! })
            : (pluginRetry() ?? t("updates.history.partial"))}
        </p>
      </Show>
      <p class="updates-event__meta">
        <For each={meta()}>{(part) => <span>{part}</span>}</For>
      </p>
      <details class="updates-disclosure">
        <summary>{t("updates.history.showDetails")}</summary>
        <div class="updates-disclosure__body">
          <Show
            when={props.entry.staged}
            fallback={<p class="muted">{t("updates.history.unstaged")}</p>}
          >
            <UpdateSteps run={run()} />
          </Show>
          <Show when={failed() || partial()}>
            <UpdateFailureDetails
              run={run()}
              shownNextAction={partial() ? run().origin.nextAction || pluginRetry() : undefined}
            />
          </Show>
          <Show when={props.client}>
            {(client) => <DebugReport client={client()} runId={run().runId} />}
          </Show>
        </div>
      </details>
    </UpdateEvent>
  );
}

function QuietRuns(props: { runs: TimedUpdateRun[] }) {
  const range = () => {
    const first = props.runs.at(-1)!.run.createdAtMs;
    const last = props.runs[0]!.run.createdAtMs;
    getLocale();
    const from = shortDate(first);
    const to = shortDate(last);
    return from === to ? from : `${from} – ${to}`;
  };
  return (
    <UpdateEvent
      tone="quiet"
      title={
        props.runs.length === 1
          ? t("updates.history.quietOne")
          : t("updates.history.quiet", { count: String(props.runs.length) })
      }
      when={range()}
    />
  );
}

/** Past updates below the current state: the newest few, or every update grouped by month. */
export function PastUpdates(props: {
  history: () => TimedUpdateRun[];
  client: GatewayBrowserClient | null;
  full: boolean;
  /** The run the current state already shows. */
  excludeRunId?: string;
  historyHref: string;
}) {
  const attempts = createMemo(() =>
    props
      .history()
      .filter(
        (entry) =>
          entry.attempt && entry.run.status !== "running" && entry.run.runId !== props.excludeRunId,
      ),
  );
  const quiet = createMemo(() => props.history().filter((entry) => !entry.attempt));
  const shown = () => (props.full ? attempts() : attempts().slice(0, RECENT));
  const months = createMemo(() => {
    getLocale();
    const groups: Array<{ label: string; entries: TimedUpdateRun[] }> = [];
    for (const entry of shown()) {
      const label = formatDateMs(entry.run.createdAtMs, { month: "long", year: "numeric" });
      const group = groups.at(-1);
      if (group?.label === label) {
        group.entries.push(entry);
      } else {
        groups.push({ label, entries: [entry] });
      }
    }
    return groups;
  });
  return (
    <>
      <Show
        when={props.full}
        fallback={
          <For each={shown()} keyed={(entry) => entry.run.runId}>
            {(entry) => <PastUpdate entry={entry()} client={props.client} />}
          </For>
        }
      >
        <For each={months()}>
          {(month) => (
            <>
              <li class="settings-section__heading updates-month" role="presentation">
                {month.label}
              </li>
              <For each={month.entries} keyed={(entry) => entry.run.runId}>
                {(entry) => <PastUpdate entry={entry()} client={props.client} />}
              </For>
            </>
          )}
        </For>
      </Show>
      <Show when={quiet().length}>
        <QuietRuns runs={quiet()} />
      </Show>
      <Show when={!props.full && props.history().length}>
        <li class="updates-more" role="presentation">
          <a href={props.historyHref} data-app-route>
            {t("updates.history.showAll")}
          </a>
        </li>
      </Show>
      <Show when={props.full && !attempts().length && !quiet().length}>
        <li class="updates-more muted" role="presentation">
          {t("updates.history.none")}
        </li>
      </Show>
    </>
  );
}

/** Median total and downtime of the last five finished updates that measured them. */
export function typicalUpdate(history: TimedUpdateRun[]) {
  const recent = history
    .filter((entry) => entry.attempt && entry.run.status === "succeeded")
    .slice(0, 5);
  const median = (values: number[]) => {
    const sorted = values.toSorted((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  };
  // An estimate, so whole minutes; a sub-minute value keeps its seconds.
  const round = (ms: number) => (ms < 60_000 ? ms : Math.round(ms / 60_000) * 60_000);
  const totals = recent.flatMap((entry) => entry.totalMs ?? []);
  const downtimes = recent.flatMap((entry) => entry.downtimeMs ?? []);
  return totals.length < 2
    ? null
    : {
        totalMs: round(median(totals)),
        downtimeMs: downtimes.length >= 2 ? round(median(downtimes)) : undefined,
      };
}
