import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { UPDATE_RUN_PHASES } from "../../../packages/gateway-protocol/src/update-run-vocabulary.js";
import type { UpdateRunServingIdentity } from "../../../src/infra/update-run-history-projection.ts";
import type { UpdateRunRecord, UpdateRunStep } from "../../../src/infra/update-run-record.ts";
import { isReportableUpdateRun } from "../../../src/shared/update-outcome-classification.ts";
import {
  formatUpdateRunDuration,
  projectUpdateRun,
  updateRunStepOwner,
} from "../app/update-run-projection.ts";
import { hasFailedUpdateFollowUp } from "../app/update-run-report.ts";
import { registerUpdateActionsEnglish } from "../i18n/locales/en-update-actions.ts";
import { i18nRevision, registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import { useStreamAutoFollow } from "../lib/reactive/stream-auto-follow.ts";
import "../styles/update-run-view.css";

registerEnglishCatalog(registerUpdateActionsEnglish);

const STEP_LABELS: Record<string, string> = {
  "snapshot-space-preflight": "snapshotSpace",
  "updater-runtime-retention": "prepareUpdater",
  "candidate-snapshot": "snapshot",
  "git fetch": "fetch",
  "git fetch tags": "fetch",
  "git fetch target tag": "fetch",
  "global update": "update",
  "global update (omit optional)": "update",
  fetch: "fetch",
  worktree: "checkout",
  pack: "download",
  install: "install",
  build: "build",
  "build:iroh": "buildIroh",
  "ui:build": "buildUi",
  doctor: "doctor",
};

function formatUpdateRunStepLabel(step: string): string {
  const owner = updateRunStepOwner(step);
  if (UPDATE_RUN_PHASES.some((phase) => phase === owner)) {
    return t(`updates.run.phase.${owner}`);
  }
  const key = STEP_LABELS[owner.replace(/^prepare:/u, "")];
  const label = key
    ? t(`updates.run.stepLabel.${key}`)
    : owner.replace(/[-_:]+/gu, " ").replace(/^./u, (letter) => letter.toUpperCase());
  return step.startsWith("warning:") ? t("updates.run.stepWarning", { step: label }) : label;
}

function formatSilentStep(startedAtMs: number | undefined, nowMs: number): string {
  return startedAtMs !== undefined && nowMs >= startedAtMs
    ? t("updates.run.runningNoOutputFor", { time: formatUpdateRunDuration(nowMs - startedAtMs) })
    : t("updates.run.runningNoOutput");
}

const STEP_MARKS = {
  completed: "✓",
  in_progress: "◌",
  pending: "○",
  failed: "×",
  skipped: "−",
} as const;
const ORACLE_MARKS = { pass: "✓", warn: "!", fail: "×", pending: "○" } as const;

function ReportHeadline(props: { headline: string }) {
  const separator = () => props.headline.indexOf(" ");
  return (
    <>
      <span class="update-run-view__headline-mark">{props.headline.slice(0, separator())}</span>
      {props.headline.slice(separator())}
    </>
  );
}

function RunStep(props: { step: UpdateRunStep; label?: string; nowMs?: number }) {
  const label = () => props.label ?? formatUpdateRunStepLabel(props.step.step);
  const status = () => t(`updates.run.step.${props.step.status}`);
  const elapsed = () =>
    props.step.status === "in_progress" &&
    props.step.startedAtMs !== undefined &&
    props.nowMs !== undefined &&
    props.nowMs >= props.step.startedAtMs
      ? formatUpdateRunDuration(props.nowMs - props.step.startedAtMs)
      : null;
  return (
    <li
      class={["update-run-view__step", `update-run-view__step--${props.step.status}`]}
      data-step={props.step.step}
      data-status={props.step.status}
      title={props.step.step}
      aria-label={`${label()}: ${status()}`}
    >
      <span class="update-run-view__mark" aria-hidden="true">
        {STEP_MARKS[props.step.status]}
      </span>
      <Show when={props.step.detail} fallback={<span>{label()}</span>}>
        <details class="update-run-view__step-detail">
          <summary>{label()}</summary>
          <pre class="update-run-view__step-output" tabindex={0} aria-label={label()}>
            {props.step.detail}
          </pre>
        </details>
      </Show>
      <span class="update-run-view__step-status">
        {status()}
        <Show when={elapsed()}>{(value) => <> · {value()}</>}</Show>
      </span>
    </li>
  );
}

export function UpdateRunView(props: {
  run: UpdateRunRecord | null;
  connected: boolean;
  restartScheduled?: boolean;
  live?: boolean;
  serving?: UpdateRunServingIdentity;
  recoveryAction?: (kind: "investigate" | "node" | "plugins") => import("@solidjs/web").JSX.Element;
}) {
  const [clock, setClock] = createSignal(Date.now());
  onSettled(() => {
    const timer = setInterval(() => props.run?.status === "running" && setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const live = () => props.connected && props.live === true;
  const nowMs = () => (live() ? clock() : undefined);
  const waitingToRestart = () => props.restartScheduled === true;
  let details: HTMLPreElement | undefined;
  let steps: HTMLOListElement | undefined;
  const identity = () => props.run?.runId;
  const logFollow = useStreamAutoFollow({
    container: () => details,
    content: () => props.run,
    identity,
    enabled: () => props.run?.status === "running",
  });
  const stepsFollow = useStreamAutoFollow({
    container: () => steps,
    content: () => props.run,
    identity,
    enabled: () => Boolean(steps?.parentElement?.hasAttribute("open")),
  });
  const view = createMemo(() => {
    i18nRevision();
    return props.run ? projectUpdateRun(props.run, props.connected, props.serving) : null;
  });
  return (
    <openclaw-update-run-view>
      <Show when={view()}>
        {(current) => (
          <section
            class="update-run-view"
            data-run-id={props.run?.runId}
            data-run-status={props.run?.status}
            aria-label={t("updates.run.title")}
          >
            <header class="update-run-view__heading">
              <h3 role="status" aria-live="polite">
                <Show
                  when={current().terminal}
                  fallback={
                    waitingToRestart() ? t("updates.run.restartScheduled") : current().headline
                  }
                >
                  <ReportHeadline headline={current().headline} />
                </Show>
              </h3>
              <Show when={current().compactLabel}>
                <span class="update-run-view__progress">{current().compactLabel}</span>
              </Show>
            </header>
            <Show when={!props.connected && !current().terminal}>
              <p class="update-run-view__connection">{t("updates.run.reconnecting")}</p>
            </Show>
            <Show when={current().phases.length}>
              <ol class="update-run-view__phases" aria-label={t("updates.run.phases")}>
                <For each={current().phases} keyed={false}>
                  {(phase) => (
                    <RunStep
                      step={phase()}
                      label={
                        phase().step === "restarting" && waitingToRestart()
                          ? t("updates.run.waitingToRestart")
                          : phase().label
                      }
                      nowMs={nowMs()}
                    />
                  )}
                </For>
              </ol>
            </Show>
            <Show when={current().steps.length}>
              <details
                class="update-run-view__step-list"
                onToggle={(event) => event.currentTarget.open && stepsFollow.schedule(true)}
              >
                <summary>{t("updates.run.steps")}</summary>
                <ol
                  ref={(element) => (steps = element)}
                  class="update-run-view__step-scroll"
                  tabindex={0}
                  aria-label={t("updates.run.steps")}
                  onScroll={stepsFollow.handleScroll}
                >
                  <For each={current().steps} keyed={false}>
                    {(step) => <RunStep step={step()} nowMs={nowMs()} />}
                  </For>
                </ol>
              </details>
            </Show>
            <details
              class="update-run-view__diagnostics"
              open={!current().terminal}
              onToggle={(event) => {
                if (!event.currentTarget.open) {
                  return;
                }
                if (current().terminal && details) {
                  details.scrollTop = 0;
                } else {
                  logFollow.schedule(true);
                }
              }}
            >
              <summary>
                {t("updates.run.details")}{" "}
                <Show when={current().detailStep}>
                  {(step) => <span title={step()}>{formatUpdateRunStepLabel(step())}</span>}
                </Show>
              </summary>
              <pre
                ref={(element) => (details = element)}
                class="update-run-view__details"
                tabindex={0}
                aria-label={t("updates.run.details")}
                onScroll={logFollow.handleScroll}
              >
                {current().details ||
                  (current().detailStep === "updater-runtime-retention"
                    ? t("updates.run.prepareUpdaterDetails")
                    : current().detailRunning && live()
                      ? formatSilentStep(current().detailRunning?.startedAtMs, clock())
                      : t("updates.run.noDetails"))}
              </pre>
            </details>
            <Show when={current().oracles.length}>
              <Show when={current().historicalVerificationLabel}>
                {(label) => <strong>{label()}</strong>}
              </Show>
              <ul
                class="update-run-view__oracles"
                aria-label={current().historicalVerificationLabel ?? t("updates.run.verification")}
              >
                <For each={current().oracles}>
                  {(oracle) => (
                    <li
                      data-oracle={oracle.name}
                      data-state={oracle.state}
                      class={[
                        "update-run-view__oracle",
                        `update-run-view__oracle--${oracle.state}`,
                      ]}
                    >
                      <span aria-hidden="true">{ORACLE_MARKS[oracle.state]}</span>
                      <span>{t(`updates.run.oracle.${oracle.name}`)}</span>
                      <small>{t(`updates.run.oracleState.${oracle.state}`)}</small>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={current().terminal}>
              <section
                class={[
                  "update-run-view__report",
                  { "update-run-view__report--rollback": current().report.startupRollback },
                ]}
                aria-label={t("updates.run.report")}
              >
                <div class="update-run-view__report-heading">
                  <h4>
                    <ReportHeadline headline={current().report.headline} />
                  </h4>
                  <Show
                    when={
                      props.run &&
                      !current().reconciled &&
                      (isReportableUpdateRun(props.run) || hasFailedUpdateFollowUp(props.run))
                    }
                  >
                    {props.recoveryAction?.("investigate")}
                  </Show>
                </div>
                <div class="update-run-view__report-body" tabindex={0}>
                  <For each={current().report.lines}>{(line) => <p>{line}</p>}</For>
                  <For each={current().report.advisories}>
                    {(advisory) => (
                      <aside class="update-run-view__advisory" aria-label={advisory.title}>
                        <div class="update-run-view__report-heading">
                          <h4>
                            <span class="update-run-view__headline-mark" aria-hidden="true">
                              ⚠️
                            </span>
                            {advisory.title}
                          </h4>
                          {advisory.repair && props.recoveryAction?.(advisory.repair)}
                        </div>
                        <p>{advisory.message}</p>
                      </aside>
                    )}
                  </For>
                </div>
              </section>
            </Show>
          </section>
        )}
      </Show>
    </openclaw-update-run-view>
  );
}
