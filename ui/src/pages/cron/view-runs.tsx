import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { createMemo, createSignal, createUniqueId, For, onSettled, Show } from "solid-js";
import type { CronReviewOffer } from "../../../../src/cron/review/review.js";
import { cronRunEntryMatchesLink } from "../../../../src/cron/run-link.js";
import type {
  CronCompactJob,
  CronJob,
  CronRunLogEntry,
  CronDeliveryStatus,
  CronRunsStatusValue,
} from "../../api/types.ts";
import { ErrorDetails } from "../../components/config-error.tsx";
import { toSanitizedMarkdownHtml } from "../../components/markdown.ts";
import { iconButtonClass } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import { SanitizedHtml } from "../../components/solid/sanitized-html.tsx";
import { SettingsSectionHeader } from "../../components/solid/settings-ui.tsx";
import { i18n } from "../../i18n/index.ts";
import { registerCronEnglish } from "../../i18n/locales/en-cron.ts";
import { formatDurationCompact, formatDurationHuman } from "../../lib/format-duration.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import {
  formatRelativeTimestamp,
  createCompactMsFormatter,
  formatCompactTokenCount,
} from "../../lib/format.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import type { CronProps } from "./view-types.ts";
registerEnglishCatalog(registerCronEnglish);
type CronRunsSectionProps = Pick<
  CronProps,
  | "runs"
  | "runsState"
  | "runsError"
  | "highlightedRunId"
  | "runsHasMore"
  | "runsLoadingMore"
  | "runsStatuses"
  | "runsDeliveryStatuses"
  | "runsQuery"
  | "runsSortDir"
  | "onLoadMoreRuns"
  | "onRetryRuns"
  | "onRunsFiltersChange"
  | "onRunMount"
> & {
  runsInProgress?: Array<Pick<CronCompactJob, "id" | "name" | "displayName" | "runningAtMs">>;
  emptyHint?: string;
  conditionActivity?: {
    checkCount: number;
    lastCheckedAtMs?: number;
    lastFiredAtMs?: number;
  };
};
function ConditionMetric(props: { label: string; value: string }) {
  return (
    <div class="cron-condition-activity__metric">
      <dt>{props.label}</dt>
      <dd>{props.value}</dd>
    </div>
  );
}
function ConditionActivity(props: {
  activity: NonNullable<CronRunsSectionProps["conditionActivity"]>;
}) {
  const lastChecked = () =>
    formatRelativeTimestamp(props.activity.lastCheckedAtMs, {
      fallback: t("cron.runs.notChecked"),
    });
  const lastFired = () =>
    formatRelativeTimestamp(props.activity.lastFiredAtMs, {
      fallback: t("cron.runs.neverFired"),
    });
  return (
    <div class="cron-condition-activity" data-test-id="cron-condition-activity">
      <div class="cron-condition-activity__intro">
        <div class="settings-row__title">
          <span class="cron-condition-activity__icon" aria-hidden="true">
            <Icon name="gitBranch" />
          </span>
          {t("cron.runs.conditionActivity")}
        </div>
        <div class="settings-row__desc">{t("cron.runs.conditionActivityHint")}</div>
      </div>
      <dl class="cron-condition-activity__metrics">
        <ConditionMetric label={t("cron.runs.checks")} value={String(props.activity.checkCount)} />
        <ConditionMetric label={t("cron.runs.lastChecked")} value={lastChecked()} />
        <ConditionMetric label={t("cron.runs.lastFired")} value={lastFired()} />
      </dl>
    </div>
  );
}
function conditionEmptyHint(activity: NonNullable<CronRunsSectionProps["conditionActivity"]>) {
  if (activity.checkCount === 0) {
    return t("cron.runs.emptyConditionUnchecked");
  }
  const key =
    activity.checkCount === 1 ? "cron.runs.emptyConditionHintOne" : "cron.runs.emptyConditionHint";
  return t(key, { count: String(activity.checkCount) });
}
const RUN_STATUS_LABELS = new Map<CronRunsStatusValue, string>([
  ["ok", "cron.runs.runStatusOk"],
  ["error", "cron.runs.runStatusError"],
  ["skipped", "cron.runs.runStatusSkipped"],
]);
const RUN_DELIVERY_LABELS = new Map<CronDeliveryStatus, string>([
  ["delivered", "cron.runs.deliveryDelivered"],
  ["not-delivered", "cron.runs.deliveryNotDelivered"],
  ["unknown", "cron.runs.deliveryUnknown"],
  ["not-requested", "cron.runs.deliveryNotRequested"],
]);
function toggleSelection<T extends string>(selected: T[], value: T, checked: boolean): T[] {
  const set = new Set(selected);
  if (checked) {
    set.add(value);
  } else {
    set.delete(value);
  }
  return Array.from(set);
}
const FILTER_OPTION_PREFIX = "option:";
const FILTER_COMMAND_PREFIX = "command:";
function FilterDropdown<T extends string>(props: {
  id: string;
  title: string;
  allLabel: string;
  options: Array<{
    value: T;
    label: string;
  }>;
  selected: T[];
  onToggle: (value: T, checked: boolean) => void;
  onClear: () => void;
}) {
  const selectedLabels = () =>
    props.options
      .filter((option) => props.selected.includes(option.value))
      .map((option) => option.label);
  const summary = () =>
    selectedLabels().length === 0
      ? props.allLabel
      : selectedLabels().length <= 2
        ? selectedLabels().join(", ")
        : `${selectedLabels()[0]} +${selectedLabels().length - 1}`;
  const accessibleSummary = createMemo(() =>
    selectedLabels().length > 2
      ? `${summary()} (${new Intl.ListFormat(i18n.getLocale(), {
          style: "long",
          type: "conjunction",
        }).format(selectedLabels())})`
      : summary(),
  );
  return (
    <div class="cron-filter-dropdown" data-filter={props.id}>
      <Menu
        id={`cron-runs-filter-${props.id}`}
        label={`${props.title} ${accessibleSummary()}`}
        class="cron-filter-dropdown__details"
        triggerClass={[
          "btn btn--sm cron-filter-dropdown__trigger",
          { active: props.selected.length > 0 },
        ]}
        triggerAttributes={{ title: props.title }}
        trigger={
          <>
            <span>{summary()}</span>
            <Icon name="chevronDown" />
          </>
        }
        placement="bottom-start"
        items={[
          ...props.options.map((option) => ({
            id: `${FILTER_OPTION_PREFIX}${option.value}`,
            label: option.label,
            class: "cron-filter-dropdown__option",
            type: "checkbox" as const,
            checked: props.selected.includes(option.value),
            closeOnSelect: false,
          })),
          {
            kind: "content",
            id: "separator",
            content: <div class="session-menu__separator" role="separator" />,
          },
          {
            id: `${FILTER_COMMAND_PREFIX}clear`,
            label: t("cron.runs.clear"),
            class: "cron-filter-dropdown__clear",
          },
        ]}
        onSelect={(item) => {
          if (item.id === `${FILTER_COMMAND_PREFIX}clear`) {
            props.onClear();
          } else if (item.id.startsWith(FILTER_OPTION_PREFIX)) {
            const option = props.options.find(
              (candidate) => candidate.value === item.id.slice(FILTER_OPTION_PREFIX.length),
            );
            if (option) {
              props.onToggle(option.value, !props.selected.includes(option.value));
            }
          }
        }}
      />
    </div>
  );
}
function hasActiveRunFilters(filters: CronRunsSectionProps) {
  return (
    filters.runsQuery.trim().length > 0 ||
    filters.runsStatuses.length > 0 ||
    filters.runsDeliveryStatuses.length > 0 ||
    filters.runsSortDir === "asc"
  );
}
function ReviewOffer(props: { offer: CronReviewOffer; busy: boolean; onApply: () => void }) {
  const [dismissed, setDismissed] = createSignal(false);
  const script = () => props.offer.kind === "script";
  return (
    <Show when={!dismissed()}>
      <InlineAlert
        tone="success"
        role="none"
        data-test-id="cron-review-offer"
        title={script() ? t("cron.review.scriptTitle") : t("cron.review.promptTitle")}
        action={
          <>
            <button type="button" class="btn btn--sm" onClick={() => setDismissed(true)}>
              {t("cron.review.notNow")}
            </button>
            <button
              type="button"
              class="btn btn--sm primary"
              disabled={props.busy}
              onClick={() => props.onApply()}
            >
              {script() ? t("cron.review.switch") : t("cron.review.usePrompt")}
            </button>
          </>
        }
      >
        {props.offer.reason}
        <Show when={props.offer.kind === "script" && props.offer.tokensPerRun}>
          {(tokens) => (
            <> {t("cron.review.savings", { count: formatCompactTokenCount(tokens()) })}</>
          )}
        </Show>
        <details class="cron-review-offer__details">
          <summary>{script() ? t("cron.review.showScript") : t("cron.review.showPrompt")}</summary>
          <pre class="mono">
            {props.offer.kind === "script" ? props.offer.script : props.offer.message}
          </pre>
        </details>
      </InlineAlert>
    </Show>
  );
}
export function RunHistory(
  props: CronRunsSectionProps & {
    title: string;
    showJobName?: boolean;
    job?: CronJob;
    busy?: boolean;
    canManageJob?: (job: CronJob) => boolean;
    onApplyReviewOffer?: (job: CronJob, offer: CronReviewOffer) => void;
  },
) {
  const filtersId = createUniqueId();
  const offer = () => {
    const job = props.job;
    const review = job?.state.review;
    const matched = review?.offer;
    return job &&
      matched &&
      review.configRevision === job.configRevision &&
      props.onApplyReviewOffer &&
      props.canManageJob?.(job) !== false
      ? { job, offer: matched }
      : undefined;
  };
  const [filtersOpen, setFiltersOpen] = createSignal(hasActiveRunFilters(props));
  return (
    <section class="settings-section cron-history">
      <SettingsSectionHeader
        title={props.title}
        actions={
          <button
            type="button"
            class={iconButtonClass({ size: 28, glyph: "row" })}
            data-test-id="cron-runs-filters-toggle"
            aria-label={t("cron.list.filters")}
            title={t("cron.list.filters")}
            aria-expanded={filtersOpen() ? "true" : "false"}
            aria-controls={filtersId}
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <Icon name="listFilter" />
          </button>
        }
      />
      <Show when={offer()}>
        {(current) => (
          <ReviewOffer
            offer={current().offer}
            busy={props.busy === true}
            onApply={() => props.onApplyReviewOffer?.(current().job, current().offer)}
          />
        )}
      </Show>
      <RunsSection {...props} filtersId={filtersId} filtersOpen={filtersOpen()} />
    </section>
  );
}
export function RunsSection(
  props: CronRunsSectionProps & {
    showJobName?: boolean;
    filtersId?: string;
    filtersOpen?: boolean;
  },
) {
  const formatTimestamp = createMemo(() => createCompactMsFormatter(undefined, t("common.na")));
  const hasRunFilters = () =>
    Boolean(props.highlightedRunId) ||
    props.runsQuery.trim().length > 0 ||
    props.runsStatuses.length > 0 ||
    props.runsDeliveryStatuses.length > 0;
  const sortLabel = () =>
    props.runsSortDir === "asc" ? t("cron.runs.oldestFirst") : t("cron.runs.newestFirst");
  const failure = () => (props.runsState === "failed" ? props.runsError : null);
  const inProgress = () => {
    const direction = props.runsSortDir === "asc" ? 1 : -1;
    return hasRunFilters()
      ? []
      : (props.runsInProgress ?? []).toSorted(
          (left, right) => direction * ((left.runningAtMs ?? 0) - (right.runningAtMs ?? 0)),
        );
  };
  const runningRows = () => (
    <For each={inProgress()} keyed={(job) => job.id}>
      {(job) => (
        <div class="cron-run-entry cron-run-entry--running">
          <div class="cron-run-entry__header">
            <span class="session-run-spinner" aria-hidden="true" />
            <span class="cron-run-entry__title">
              {props.showJobName ? (
                <>
                  <span class="cron-run-entry__job">{job().displayName ?? job().name}</span>
                  {" · "}
                </>
              ) : undefined}
              <span class="cron-run-entry__status">{t("cron.runs.runStatusRunning")}</span>
            </span>
            <span class="cron-run-entry__facts" />
            <span class="cron-run-entry__time">{formatTimestamp()(job().runningAtMs)}</span>
          </div>
        </div>
      )}
    </For>
  );
  return (
    <div
      class="cron-runs"
      aria-busy={
        props.runsState === "pending" || props.runsState === "refreshing" ? "true" : "false"
      }
    >
      {props.conditionActivity ? (
        <ConditionActivity activity={props.conditionActivity} />
      ) : undefined}
      {props.highlightedRunId ? (
        <div class="row">
          <span>{t("cron.linkedRun.label")}</span>
          <button
            class="btn btn--sm"
            onClick={() => props.onRunsFiltersChange({ cronRunsRunId: null })}
          >
            {t("cron.linkedRun.showAll")}
          </button>
        </div>
      ) : undefined}
      <div id={props.filtersId} class="cron-run-filters" hidden={props.filtersOpen === false}>
        <div class="cron-search-box cron-run-filter-search">
          <span class="cron-search-box__icon" aria-hidden="true">
            <Icon name="search" />
          </span>
          <input
            type="search"
            class="settings-input"
            value={props.runsQuery}
            aria-label={t("cron.runs.searchRuns")}
            placeholder={t("cron.runs.searchPlaceholder")}
            onInput={(e) =>
              props.onRunsFiltersChange({
                cronRunsQuery: e.currentTarget.value,
              })
            }
          />
        </div>
        <FilterDropdown
          id="status"
          title={t("cron.runs.status")}
          allLabel={t("cron.runs.allStatuses")}
          options={Array.from(RUN_STATUS_LABELS, ([value, key]) => ({
            value,
            label: t(key),
          }))}
          selected={props.runsStatuses}
          onToggle={(value, checked) => {
            const next = toggleSelection(props.runsStatuses, value, checked);
            props.onRunsFiltersChange({ cronRunsStatuses: next });
          }}
          onClear={() => {
            props.onRunsFiltersChange({ cronRunsStatuses: [] });
          }}
        />
        <FilterDropdown
          id="delivery"
          title={t("cron.runs.delivery")}
          allLabel={t("cron.runs.allDelivery")}
          options={Array.from(RUN_DELIVERY_LABELS, ([value, key]) => ({
            value,
            label: t(key),
          }))}
          selected={props.runsDeliveryStatuses}
          onToggle={(value, checked) => {
            const next = toggleSelection(props.runsDeliveryStatuses, value, checked);
            props.onRunsFiltersChange({ cronRunsDeliveryStatuses: next });
          }}
          onClear={() => {
            props.onRunsFiltersChange({ cronRunsDeliveryStatuses: [] });
          }}
        />
        <div class="cron-filter-dropdown">
          <Menu
            id="cron-runs-sort"
            label={`${t("cron.jobs.sort")} ${sortLabel()}`}
            class="cron-filter-dropdown__details"
            triggerClass="btn btn--sm cron-filter-dropdown__trigger cron-run-sort"
            trigger={
              <>
                <span>{sortLabel()}</span>
                <Icon name="chevronDown" />
              </>
            }
            placement="bottom-start"
            items={[
              {
                id: "desc",
                label: t("cron.runs.newestFirst"),
                attributes: { "aria-current": props.runsSortDir === "desc" ? "true" : "false" },
                details: (
                  <span aria-hidden="true">
                    {props.runsSortDir === "desc" ? <Icon name="check" /> : undefined}
                  </span>
                ),
              },
              {
                id: "asc",
                label: t("cron.runs.oldestFirst"),
                attributes: { "aria-current": props.runsSortDir === "asc" ? "true" : "false" },
                details: (
                  <span aria-hidden="true">
                    {props.runsSortDir === "asc" ? <Icon name="check" /> : undefined}
                  </span>
                ),
              },
            ]}
            onSelect={(item) => {
              if (item.id === "asc" || item.id === "desc") {
                props.onRunsFiltersChange({ cronRunsSortDir: item.id });
              }
            }}
          />
        </div>
      </div>
      {props.runs.length === 0 && inProgress().length === 0 ? (
        props.runsState === "pending" ? (
          <div
            class="cron-empty-state"
            role="status"
            aria-live="polite"
            data-test-id="cron-runs-loading"
          >
            {t("cron.runs.loading")}
          </div>
        ) : props.runsState === "idle" ||
          props.runsState === "failed" ? undefined : hasRunFilters() ? (
          <div class="muted cron-runs__empty">{t("cron.runs.noMatching")}</div>
        ) : (
          <div class="cron-empty-state">
            <div class="cron-empty-state__title">
              {props.conditionActivity
                ? t("cron.runs.emptyConditionTitle")
                : t("cron.runs.emptyTitle")}
            </div>
            <Show when={props.conditionActivity || props.showJobName || props.emptyHint}>
              <div class="cron-empty-state__copy">
                {props.conditionActivity
                  ? conditionEmptyHint(props.conditionActivity)
                  : (props.emptyHint ?? t("cron.runs.emptyHint"))}
              </div>
            </Show>
          </div>
        )
      ) : (
        <div class="cron-runs__list">
          <Show when={props.runsSortDir === "desc"}>{runningRows()}</Show>
          <For
            each={props.runs}
            keyed={(entry) => `${entry.jobId}:${entry.ts}:${entry.runId ?? ""}`}
          >
            {(entry) => (
              <Run
                entry={entry()}
                formatTimestamp={formatTimestamp()}
                highlightedRunId={props.highlightedRunId}
                showJobName={props.showJobName}
                onRunMount={(element, getEntry) => props.onRunMount?.(element, getEntry)}
              />
            )}
          </For>
          <Show when={props.runsSortDir === "asc" && !props.runsHasMore}>{runningRows()}</Show>
        </div>
      )}
      <Show when={failure()}>
        {(error) => (
          <InlineAlert
            tone="danger"
            title={t(
              "cron.runs.failure." + (error().reason === "blocked" ? "load" : error().reason),
            )}
            action={
              error().reason === "load" || error().reason === "more" ? (
                <button type="button" class="btn btn--sm" onClick={() => props.onRetryRuns()}>
                  {t("common.retry")}
                </button>
              ) : undefined
            }
          >
            <ErrorDetails error={error().detail || null} />
          </InlineAlert>
        )}
      </Show>
      {props.runsHasMore && props.runsState !== "failed" ? (
        <button
          class="btn btn--sm cron-load-more"
          disabled={props.runsLoadingMore}
          onClick={() => props.onLoadMoreRuns()}
        >
          {props.runsLoadingMore ? t("cron.runs.loading") : t("cron.runs.loadMore")}
        </button>
      ) : undefined}
    </div>
  );
}
function requiredDeliveryFailed(entry: CronRunLogEntry): boolean {
  return (
    entry.status === "ok" &&
    entry.completionStatus === "failed" &&
    entry.deliveryStatus === "not-delivered"
  );
}
function executionLabel(entry: CronRunLogEntry): string {
  return entry.status === "ok" && entry.result
    ? t(`cron.result.${entry.result.outcome}`)
    : t(
        (entry.status ? RUN_STATUS_LABELS.get(entry.status) : undefined) ??
          "cron.runs.runStatusUnknown",
      );
}
function runStatusLabel(entry: CronRunLogEntry): string {
  if (requiredDeliveryFailed(entry)) {
    return t("cron.runs.deliveryNotDelivered");
  }
  const value = entry.status;
  const completion = entry.completionStatus;
  const label = executionLabel(entry);
  if (value === "ok" && (completion === "failed" || completion === "unknown")) {
    const completionLabel = t(
      completion === "failed" ? "cron.runs.runStatusError" : "cron.runs.runStatusUnknown",
    );
    return `${label} · ${completionLabel}`;
  }
  return label;
}
const RUN_ERROR_PREVIEW_CHARS = 160;
function RunError(props: { error: string }) {
  const [expanded, setExpanded] = createSignal(false);
  const long = () => props.error.length > RUN_ERROR_PREVIEW_CHARS || props.error.includes("\n");
  return (
    <div class="cron-run-entry__error">
      <div class={["muted", { "cron-error--clamped": long() && !expanded() }]} title={props.error}>
        {props.error}
      </div>
      <Show when={long()}>
        <button
          type="button"
          class="settings-row__desc-action"
          aria-expanded={expanded() ? "true" : "false"}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded() ? t("cron.runEntry.hideDetails") : t("cron.runEntry.showDetails")}
        </button>
      </Show>
    </div>
  );
}
function runTone(entry: CronRunLogEntry, conditionFailed: boolean): "ok" | "danger" | "muted" {
  if (conditionFailed || entry.status === "error" || requiredDeliveryFailed(entry)) {
    return "danger";
  }
  if (entry.result && !["progress", "done"].includes(entry.result.outcome)) {
    return "muted";
  }
  return entry.status === "ok" && entry.completionStatus !== "failed" ? "ok" : "muted";
}
function isInteractiveTarget(target: EventTarget | null) {
  return (
    target instanceof Element && target.closest("a, button, summary, input, textarea") !== null
  );
}
function Run(props: {
  entry: CronRunLogEntry;
  formatTimestamp: ReturnType<typeof createCompactMsFormatter>;
  highlightedRunId?: string | null;
  showJobName?: boolean;
  onRunMount?: (
    ...args: Parameters<NonNullable<CronProps["onRunMount"]>>
  ) => (() => void) | undefined;
}) {
  const detailsId = createUniqueId();
  const conditionFailed = () =>
    props.entry.status === "error" && props.entry.triggerFired === false;
  const status = () =>
    conditionFailed() ? t("cron.runEntry.conditionCheckFailed") : runStatusLabel(props.entry);
  const summary = () => {
    const recorded = props.entry.status === "ok" ? props.entry.result?.summary : undefined;
    return recorded && !props.entry.summary?.includes(recorded) ? recorded : props.entry.summary;
  };
  const delivery = () => {
    const deliveryStatus = props.entry.deliveryStatus ?? "not-requested";
    const label = RUN_DELIVERY_LABELS.get(deliveryStatus);
    return !label || (deliveryStatus === "unknown" && !deliveryError()) ? null : t(label);
  };
  const usageSummary = createMemo(() => {
    const usage = props.entry.usage;
    return usage?.total_tokens !== undefined
      ? t("cron.runEntry.tokens", { count: formatCompactTokenCount(usage.total_tokens) })
      : usage?.input_tokens !== undefined && usage.output_tokens !== undefined
        ? t("cron.runEntry.inputOutputTokens", {
            input: formatCompactTokenCount(usage.input_tokens),
            output: formatCompactTokenCount(usage.output_tokens),
          })
        : null;
  });
  const duration = () =>
    props.entry.durationMs !== undefined
      ? (formatDurationCompact(props.entry.durationMs) ??
        formatDurationHuman(props.entry.durationMs, t("common.na")))
      : null;
  const error = () => formatUiExternalText(props.entry.error);
  const deliveryError = () => {
    const text = formatUiExternalText(props.entry.deliveryError);
    return text === error() ? "" : text;
  };
  const toolWarnings = createMemo(() => {
    const warnings = new Set<string>();
    const visible = [summary(), error(), deliveryError()];
    for (const entry of props.entry.diagnostics?.entries ?? []) {
      if (entry.source !== "tool" || entry.severity === "info") {
        continue;
      }
      const message = formatUiExternalText(entry.message);
      if (message && !visible.some((text) => text?.includes(message))) {
        warnings.add(message);
      }
    }
    return [...warnings];
  });
  const suppressionReason = () => formatUiExternalText(props.entry.deliverySuppressionReason);
  const facts = createMemo(() =>
    [
      duration(),
      requiredDeliveryFailed(props.entry) ? executionLabel(props.entry) : delivery(),
      suppressionReason()
        ? t("cron.runEntry.deliverySuppression", { reason: suppressionReason() })
        : null,
      props.entry.model,
      props.entry.provider,
      usageSummary(),
    ].filter(Boolean),
  );
  const highlighted = createMemo(() =>
    props.highlightedRunId && cronRunEntryMatchesLink(props.highlightedRunId, props.entry)
      ? props.highlightedRunId
      : null,
  );
  const [userExpanded, setUserExpanded] = createSignal<boolean>();
  const expanded = () => userExpanded() ?? Boolean(highlighted());
  const toggle = () => setUserExpanded(!expanded());
  let row!: HTMLDivElement;
  const readEntry = () => props.entry;
  onSettled(() => props.onRunMount?.(row, readEntry));
  return (
    <div
      ref={(element) => {
        row = element;
      }}
      class={[
        "cron-run-entry",
        {
          "cron-run-entry--highlighted": Boolean(highlighted()),
          "cron-run-entry--expanded": expanded(),
        },
      ]}
      data-tone={runTone(props.entry, conditionFailed())}
      onClick={(event) => {
        if (
          event.currentTarget !== event.target &&
          (isInteractiveTarget(event.target) || Boolean(window.getSelection()?.toString()))
        ) {
          return;
        }
        toggle();
      }}
    >
      <button
        type="button"
        class="cron-run-entry__header"
        aria-expanded={expanded() ? "true" : "false"}
        aria-controls={detailsId}
        onClick={(event) => {
          event.stopPropagation();
          toggle();
        }}
      >
        <span class="cron-run-entry__dot" aria-hidden="true" />
        <span class="cron-run-entry__title">
          {props.showJobName ? (
            <>
              <span class="cron-run-entry__job">{props.entry.jobName ?? props.entry.jobId}</span>
              {" · "}
            </>
          ) : undefined}
          <span class="cron-run-entry__status">{status()}</span>
        </span>
        <span class="cron-run-entry__facts">{facts().join(" · ")}</span>
        <span class="cron-run-entry__time">{props.formatTimestamp(props.entry.ts)}</span>
      </button>
      <Show when={summary()}>
        {(message) => (
          <Show
            when={expanded()}
            fallback={
              <div class="cron-run-entry__body cron-run-entry__summary">
                {flattenMarkdownToPlainText(message())}
              </div>
            }
          >
            <SanitizedHtml
              tag="div"
              class="cron-run-entry__body cron-run-entry__summary chat-text"
              html={toSanitizedMarkdownHtml(message())}
            />
          </Show>
        )}
      </Show>
      <Show when={error()}>
        {(message) => (
          <div class="cron-run-entry__body">
            <RunError error={message()} />
          </div>
        )}
      </Show>
      <For each={toolWarnings()}>
        {(warning) => (
          <div class="cron-run-entry__body">
            <RunError error={warning} />
          </div>
        )}
      </For>
      <div id={detailsId} class="cron-run-entry__details" hidden={!expanded()}>
        {props.entry.runAtMs !== undefined || props.entry.nextRunAtMs !== undefined ? (
          <div class="cron-run-entry__meta">
            {props.entry.runAtMs !== undefined ? (
              <span>
                {t("cron.runEntry.runAt")} {props.formatTimestamp(props.entry.runAtMs)}
              </span>
            ) : undefined}
            {props.entry.nextRunAtMs !== undefined ? (
              <span>
                {t("cron.runEntry.next", { rel: props.formatTimestamp(props.entry.nextRunAtMs) })}
              </span>
            ) : undefined}
          </div>
        ) : undefined}
        <Show when={deliveryError()}>
          <div class="cron-run-entry__delivery-error">
            {t(
              props.entry.deliveryStatus === "not-delivered"
                ? "cron.runEntry.deliveryFailed"
                : "cron.runEntry.deliveryNote",
              { error: deliveryError() },
            )}
          </div>
        </Show>
      </div>
    </div>
  );
}
