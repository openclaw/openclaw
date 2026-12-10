import { createMemo } from "@solidjs/signals";
import { For, Show } from "solid-js";
import type { SessionActivityPulse } from "../../../../src/shared/session-types.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { registerActivityEnglish } from "../../i18n/locales/en-activity.ts";
import { formatNumber } from "../../lib/reactive/format.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { activityPulseBucketStart } from "./activity-pulse-window.ts";
import { TIME_LABELS, type ActivityTimeFilter } from "./session-activity.ts";

registerEnglishCatalog(registerActivityEnglish);

export function renderSessionActivityPulse(props: {
  pulse: SessionActivityPulse;
  time: ActivityTimeFilter;
  options: { peopleIncomplete?: boolean };
}) {
  const chart = createMemo(() => {
    const formats: Record<ActivityTimeFilter, Intl.DateTimeFormatOptions> = {
      "24h": { hour: "numeric" },
      "7d": { month: "short", day: "numeric" },
      "15d": { month: "short", day: "numeric" },
      "30d": { month: "short", day: "numeric" },
      "90d": { month: "short", day: "numeric" },
      all: { month: "short" },
    };
    const time = props.time;
    const pulse = props.pulse;
    const period = new Intl.DateTimeFormat(undefined, formats[time]);
    // Few wide buckets (7 days, months) leave room for only three labels.
    const labels = pulse.buckets.length > 12 ? 4 : 2;
    const peak = Math.max(...pulse.buckets);
    return {
      // The Gateway returns the first requested boundary, which can fall on a local half hour.
      label: (index: number) =>
        period.format(
          time === "24h"
            ? pulse.since + index * 3_600_000
            : activityPulseBucketStart(time, pulse.since, index),
        ),
      windowLabel: time === "all" ? t("activity.pulse.lastYear") : t(TIME_LABELS[time]),
      sessions: pulse.buckets.reduce((sum, count) => sum + count, 0),
      peak,
      peakIndex: pulse.buckets.indexOf(peak),
      axis: new Set(
        Array.from({ length: labels + 1 }, (_, index) =>
          Math.round((index * (pulse.buckets.length - 1)) / labels),
        ),
      ),
    };
  });
  return (
    <section class="activity-pulse">
      <div class="activity-pulse__header">
        <div class="activity-pulse__heading">
          <Icon name="activity" />
          <strong>{t("activity.pulse.title")}</strong>
          <span>{chart().windowLabel}</span>
        </div>
        <div class="activity-pulse__stats">
          <For each={["sessions", "started", "people", "running"] as const}>
            {(key, index) => (
              <Show when={props.pulse[key] !== undefined}>
                {index() ? " · " : undefined}
                <span
                  title={
                    key === "people" && props.options.peopleIncomplete
                      ? t("activityFeed.partialHistoryTooltip")
                      : undefined
                  }
                >
                  {key === "running" && props.pulse.running > 0 ? (
                    <i class="activity-pulse__running" aria-hidden="true" />
                  ) : undefined}
                  <b>
                    {key === "people" && props.options.peopleIncomplete
                      ? `${props.pulse[key]}+`
                      : props.pulse[key]}
                  </b>{" "}
                  {t(
                    props.pulse[key] === 1 &&
                      (key === "sessions" || (key === "people" && !props.options.peopleIncomplete))
                      ? `activity.pulse.${key}One`
                      : `activity.pulse.${key}`,
                  )}
                </span>
              </Show>
            )}
          </For>
        </div>
      </div>
      <div
        class="activity-pulse__bars"
        role="img"
        aria-label={t(
          chart().sessions === 0
            ? "activity.pulse.descriptionEmpty"
            : chart().sessions === 1
              ? "activity.pulse.descriptionOne"
              : "activity.pulse.description",
          {
            window: chart().windowLabel,
            count: String(chart().sessions),
            period: chart().label(chart().peakIndex),
          },
        )}
      >
        <For each={props.pulse.buckets} keyed={false}>
          {(count, index) => (
            <span
              class="activity-pulse__bar"
              data-bucket={index === props.pulse.buckets.length - 1 ? "current" : "past"}
              style={{
                height: count() > 0 ? "max(3px, " + (count() / chart().peak) * 100 + "%)" : "0",
              }}
              title={t(count() === 1 ? "activity.pulse.bucketOne" : "activity.pulse.bucket", {
                period: chart().label(index),
                count: String(count()),
              })}
            >
              <Show when={count() > 0 && index === chart().peakIndex}>
                <span class="activity-pulse__count">
                  {formatNumber(count(), { notation: "compact", maximumFractionDigits: 1 })}
                </span>
              </Show>
            </span>
          )}
        </For>
        <Show when={chart().sessions === 0}>
          <span class="activity-pulse__empty">{t("activity.pulse.empty")}</span>
        </Show>
      </div>
      <div class="activity-pulse__axis" aria-hidden="true">
        <For each={props.pulse.buckets} keyed={false}>
          {(_, index) => (
            <span>{chart().axis.has(index) ? <span>{chart().label(index)}</span> : undefined}</span>
          )}
        </For>
      </div>
    </section>
  );
}
