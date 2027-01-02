import { For, Show } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatComposerContextEnglish } from "../../../i18n/locales/en-chat-composer-context.ts";
import type { ProviderQuotaGroup } from "../../../lib/provider-quota-summary.ts";
import { resetText, runsOutText } from "../../../lib/provider-usage-format.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";

registerEnglishCatalog(registerChatComposerContextEnglish);

function formatUsageWindowLabel(label: string): string {
  if (label === "5h") {
    return t("chat.composer.contextUsage.limitFiveHour");
  }
  if (label === "Week") {
    return t("chat.composer.contextUsage.limitWeekly");
  }
  if (label === "Day") {
    return t("chat.composer.contextUsage.limitDaily");
  }
  const hours = /^(\d+)h$/.exec(label);
  if (hours) {
    return t("chat.composer.contextUsage.limitHours", { hours: hours[1] ?? "" });
  }
  return label;
}

function formatBudgetAmount(amount: number, unit: string): string {
  if (/^[A-Za-z]{3}$/.test(unit)) {
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: unit.toUpperCase(),
        maximumFractionDigits: 2,
      }).format(amount);
    } catch {}
  }
  return `${amount.toFixed(2)} ${unit}`;
}

function QuotaRow(props: {
  label: string;
  usedPercent: number;
  value: string;
  index: number;
  reset?: string;
  runsOut?: string;
}) {
  const runsOutHint = () =>
    props.runsOut
      ? t("chat.composer.contextUsage.runsOutHint", { time: props.runsOut, reset: props.reset! })
      : undefined;
  return (
    <openclaw-tooltip
      prop:content={
        props.runsOut ? t("chat.composer.contextUsage.runsOut", { time: props.runsOut }) : ""
      }
    >
      <div
        class="context-usage__limit"
        role="progressbar"
        tabindex={props.runsOut ? 0 : undefined}
        aria-label={props.label}
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow={props.usedPercent}
        aria-valuetext={runsOutHint() ? `${props.value}. ${runsOutHint()}` : props.value}
        style={{ "--quota-strength": Math.min(props.index, 2) * 0.75 + 2 }}
      >
        <span class="context-usage__limit-fill" style={{ width: `${props.usedPercent}%` }} />
        <span class="context-usage__limit-tick" aria-hidden="true" />
        <div class="context-usage__limit-content">
          <span class="context-usage__limit-label">{props.label}</span>
          <Show when={props.reset}>
            <span
              class="context-usage__limit-reset"
              title={t("chat.composer.contextUsage.resets", { time: props.reset! })}
            >
              <Icon name="refresh" />
              {props.reset}
            </span>
          </Show>
          <strong
            class={[
              "context-usage__limit-value",
              {
                "context-usage__limit-value--warn":
                  props.usedPercent >= 75 && props.usedPercent < 90,
                "context-usage__limit-value--danger": props.usedPercent >= 90,
              },
            ]}
          >
            {props.value}
          </strong>
        </div>
      </div>
    </openclaw-tooltip>
  );
}

export default function QuotaMetrics(props: { group: ProviderQuotaGroup }) {
  return (
    <>
      <For each={props.group.windows} keyed={false}>
        {(limit, index) => {
          const usedPercent = () => Math.max(0, Math.min(100, Math.round(limit().usedPercent)));
          return (
            <QuotaRow
              label={formatUsageWindowLabel((limit().label || "").trim())}
              usedPercent={usedPercent()}
              value={`${usedPercent()}%`}
              reset={resetText(limit()).date ?? t("usage.common.emptyValue")}
              runsOut={runsOutText(limit(), props.group.updatedAt, readVisibleTime(60_000))}
              index={index}
            />
          );
        }}
      </For>
      <For each={props.group.budgets} keyed={false}>
        {(budget, index) => (
          <QuotaRow
            label={budget().label || t("chat.composer.contextUsage.usageCredits")}
            usedPercent={Math.max(
              0,
              Math.min(100, Math.round((budget().used / budget().limit) * 100)),
            )}
            value={t("chat.composer.contextUsage.budgetValue", {
              used: formatBudgetAmount(budget().used, budget().unit),
              limit: formatBudgetAmount(budget().limit, budget().unit),
            })}
            index={props.group.windows.length + index}
          />
        )}
      </For>
    </>
  );
}
