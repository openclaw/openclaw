import { Errored, For, Loading, Repeat, Show, createMemo, lazy } from "solid-js";
import {
  formatPromptCacheHitRate,
  latestRunUsage,
} from "../../../../../src/shared/prompt-cache-hit-rate.js";
import type { ModelAuthStatusProvider } from "../../../api/types.ts";
import { normalizeBasePath } from "../../../app-route-paths.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { MenuHeading } from "../../../components/solid/menu-heading.tsx";
import { ProviderBrandIcon } from "../../../components/solid/provider-icon.tsx";
import {
  formatCompactMs,
  formatCompactTokenCount,
  formatCost,
  formatCountdown,
} from "../../../lib/format.ts";
import { providerUsageForAccount } from "../../../lib/model-auth.ts";
import type {
  ProviderQuotaGroup,
  ProviderQuotaSelection,
} from "../../../lib/provider-quota-summary.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import type { SessionCostTotal } from "../../../lib/session-context-report.ts";
import type {
  ContextNoticeProps,
  getContextNoticeViewModel,
} from "./chat-composer-context-model.ts";
import { ContextCompactButton, createContextCompactRequest } from "./chat-context-compact.tsx";
import { ChatLazyBoundary } from "./chat-lazy-boundary.tsx";

const ChatContextBreakdown = lazy(() => import("./chat-context-breakdown.tsx"), {
  export: "ChatContextBreakdown",
});
const ModelProviderIcon = lazy(() => import("../../../lib/reactive/provider-presentation.tsx"), {
  export: "ModelProviderIcon",
});
const QuotaMetrics = lazy(() => import("./chat-composer-quota-metrics.tsx"));

function ContextPopoverSkeleton() {
  return (
    <div
      class="context-usage__report-skeleton"
      role="status"
      aria-label={t("chat.sessionDetails.contextLoading")}
    >
      <div class="context-usage__skeleton-bar" />
      <Repeat count={5}>
        {() => (
          <div class="context-usage__skeleton-row">
            <i />
            <span />
            <b />
          </div>
        )}
      </Repeat>
    </div>
  );
}

function formatContextCost(value: number) {
  return formatCost(value).replace(/(\.\d{2})0$/, "$1");
}

function QuotaGroup(props: { group: ProviderQuotaGroup; usageHref: string }) {
  const provider = () => props.group.providers[0] ?? props.group.displayName;
  const icon = () => <ProviderBrandIcon provider={provider()} />;
  return (
    <div class="context-usage__tray">
      <div class="context-usage__identity">
        <Errored fallback={icon}>
          <Loading fallback={icon()}>
            <ModelProviderIcon provider={provider()} />
          </Loading>
        </Errored>
        <span
          class="context-usage__account"
          data-chat-usage-account="true"
          title={props.group.accountEmail ?? props.group.displayName}
        >
          {props.group.accountEmail ?? props.group.displayName}
        </span>
        <a
          class="context-usage__plan-badge"
          href={props.usageHref}
          data-chat-provider-usage="true"
          aria-label={t("chat.composer.contextUsage.openUsage")}
        >
          {props.group.plan || t("tabs.usage")}
        </a>
      </div>
      <div class="context-usage__limits">
        <ChatLazyBoundary
          fallback={
            <Repeat count={props.group.windows.length + props.group.budgets.length}>
              {() => <div class="context-usage__limit" aria-hidden="true" />}
            </Repeat>
          }
        >
          <QuotaMetrics group={props.group} />
        </ChatLazyBoundary>
      </div>
    </div>
  );
}

export function ComposerContextDetails(
  props: ContextNoticeProps & {
    model: ReturnType<typeof getContextNoticeViewModel>;
    providers: readonly ModelAuthStatusProvider[];
    available: readonly ModelAuthStatusProvider[];
    open: boolean;
  },
) {
  const hasSubscription = createMemo(() =>
    props.providers.some((provider) =>
      provider.profiles.some((profile) => profile.type === "oauth" || profile.type === "token"),
    ),
  );
  const quota = createMemo<ProviderQuotaSelection>(() => {
    const available = props.available;
    if (available.length === 0) {
      return { status: "unavailable" };
    }
    const profileId =
      props.accountSelection?.kind === "automatic"
        ? undefined
        : props.accountSelection?.authProfileId;
    const selected = available.filter((provider) => providerUsageForAccount(provider, profileId));
    const provider = selected[0];
    const usage = provider?.usage;
    if (
      !provider ||
      !usage ||
      selected.some((candidate) => candidate.usage?.providerId !== usage.providerId)
    ) {
      return { status: "unknown" };
    }
    const windows = usage.windows ?? [];
    const budgets: ProviderQuotaGroup["budgets"] = (usage.billing ?? []).flatMap((entry) => {
      if (
        entry.type !== "budget" ||
        !Number.isFinite(entry.used) ||
        !Number.isFinite(entry.limit) ||
        entry.used < 0 ||
        entry.limit <= 0
      ) {
        return [];
      }
      return [entry];
    });
    if (windows.length === 0 && budgets.length === 0) {
      return { status: "unavailable" };
    }
    return {
      status: "known",
      group: {
        providers: [provider.provider],
        displayName: provider.displayName,
        plan: usage.plan,
        accountEmail: usage.accountEmail,
        updatedAt: usage.updatedAt,
        windows,
        budgets,
      },
    };
  });
  return (
    <ChatComposerContextPanel
      {...props}
      currentGroup={quota().group}
      quotaUnknown={quota().status === "unknown"}
      hasSubscription={hasSubscription()}
    />
  );
}

export function ChatComposerContextPanel(
  props: ContextNoticeProps & {
    model: ReturnType<typeof getContextNoticeViewModel>;
    currentGroup: ProviderQuotaGroup | undefined;
    hasSubscription: boolean;
    quotaUnknown: boolean;
    open: boolean;
  },
) {
  const compactRequest = createContextCompactRequest(() => props.onCompact);
  const showCosts = () => !props.currentGroup && !props.hasSubscription;
  const usageHref = () => `${normalizeBasePath(props.providerUsage?.basePath ?? "")}/usage`;
  const formatStat = (value: number | null) =>
    value === null ? t("usage.common.emptyValue") : formatCompactTokenCount(value);
  const latest = createMemo(
    () => (props.open && props.model ? latestRunUsage(props.messages, showCosts()) : undefined),
    { lazy: true },
  );
  const promptCache = createMemo(() => {
    const expiresAt = props.session?.promptCacheExpiresAt;
    if (expiresAt === undefined) {
      return undefined;
    }
    if (props.runActive) {
      return { text: "—", muted: true };
    }
    const now = props.open ? readVisibleTime(1_000) : Date.now();
    if (expiresAt <= now) {
      return { text: t("chat.composer.contextUsage.cacheExpired"), muted: true };
    }
    return {
      text:
        expiresAt - now > 5 * 60_000
          ? t("chat.composer.contextUsage.cacheWarmUntil", { time: formatCompactMs(expiresAt) })
          : t("chat.composer.contextUsage.cacheWarmFor", { time: formatCountdown(expiresAt, now) }),
      muted: false,
    };
  });
  const costTitle = () =>
    Object.entries(latest()?.costs ?? {})
      .flatMap(([key, cost]) =>
        cost ? [`${t(`usage.breakdown.${key}`)} ${formatContextCost(cost)}`] : [],
      )
      .join(" · ") || undefined;
  const UsageTable = (table: { total: () => SessionCostTotal | null }) => {
    const context = () => props.model!;
    const columns = (): ("input" | "output" | "cache" | "cost")[] => {
      const shown: ("cache" | "cost")[] = [];
      if ((latest()?.cacheHitRate ?? table.total()?.cacheHitRate) != null) {
        shown.push("cache");
      }
      if (showCosts() && (context().cost !== null || table.total() !== null)) {
        shown.push("cost");
      }
      return shown.length > 0 ? shown : ["input", "output"];
    };
    const usageRow = (total?: () => SessionCostTotal) => {
      const values = total ?? context;
      const bound = (value: string) => (total?.().partial ? "≥ " : "") + value;
      const tokens = (key: "input" | "output") => bound(formatStat(values()[key]));
      const cost = () => {
        if (total?.().unpriced) {
          return t("chat.composer.contextUsage.unpriced");
        }
        const usd = total ? total().usd : context().cost;
        return usd === null ? "—" : bound(formatContextCost(usd));
      };
      return (
        <div
          class="context-usage__usage-row"
          role="row"
          data-chat-usage-row={total ? undefined : "run"}
          data-chat-session-cost={total ? "true" : undefined}
        >
          <span
            role="rowheader"
            title={
              columns().includes("input")
                ? undefined
                : `${t("chat.composer.contextUsage.inputShort")} ${tokens("input")} · ${t("chat.composer.contextUsage.outputShort")} ${tokens("output")}`
            }
          >
            {t(
              total
                ? "chat.composer.contextUsage.sessionTotal"
                : "chat.composer.contextUsage.latestRun",
            )}
          </span>
          <For each={columns()}>
            {(column) => (
              <b role="cell" title={!total && column === "cost" ? costTitle() : undefined}>
                {column === "cache"
                  ? formatPromptCacheHitRate(
                      total ? total().cacheHitRate : (latest()?.cacheHitRate ?? null),
                    )
                  : column === "cost"
                    ? cost()
                    : tokens(column)}
              </b>
            )}
          </For>
        </div>
      );
    };
    return (
      <div
        class="context-usage__usage"
        role="table"
        aria-label={t("chat.composer.contextUsage.title")}
        style={{ "grid-template-columns": `1fr repeat(${columns().length}, auto)` }}
      >
        <div class="context-usage__usage-row context-usage__usage-head" role="row">
          <span role="columnheader" class="oc-menu-heading__label">
            {t("tabs.usage")}
          </span>
          <For each={columns()}>
            {(column) => (
              <span
                role="columnheader"
                class="oc-menu-heading__label"
                title={
                  column === "cache" ? t("chat.composer.contextUsage.cacheHitRate") : undefined
                }
              >
                {t(`chat.composer.contextUsage.${column}Short`)}
              </span>
            )}
          </For>
        </div>
        {usageRow()}
        <Show when={table.total()}>{(total) => usageRow(total)}</Show>
        <Show when={promptCache()}>
          {(cache) => (
            <div
              class="context-usage__usage-row"
              role="row"
              data-chat-usage-row="prompt-cache"
              title={t("chat.composer.contextUsage.cacheWarmHint")}
            >
              <span role="rowheader">{t("chat.composer.contextUsage.promptCache")}</span>
              <Show
                when={cache().muted}
                fallback={
                  <b role="cell" class="context-usage__cache">
                    {cache().text}
                  </b>
                }
              >
                <span role="cell" class="context-usage__cache">
                  {cache().text}
                </span>
              </Show>
            </div>
          )}
        </Show>
      </div>
    );
  };
  const details = (total: () => SessionCostTotal | null = () => null) => (
    <>
      <Show when={props.onOpenContext || props.onCompact}>
        <div class="context-usage__actions">
          <Show when={props.onOpenContext}>
            <button
              type="button"
              class="context-usage__open"
              onClick={() => props.onOpenContext?.()}
            >
              {t("chat.sessionDetails.contextOpen")}
              <Icon name="chevronRight" />
            </button>
          </Show>
          <ContextCompactButton
            request={compactRequest}
            compactionStatus={props.compactionStatus}
            runActive={props.runActive}
            connected={props.connected !== false}
          />
        </div>
      </Show>
      <div class="context-usage__separator" />

      <UsageTable total={total} />
    </>
  );
  return (
    <>
      <Show when={props.model}>
        {(context) => (
          <>
            <MenuHeading
              class="context-usage__header"
              label={t(
                context().fromLastPrompt
                  ? "chat.composer.contextUsage.promptBudget"
                  : "chat.composer.contextUsage.contextWindow",
              )}
              trailing={
                <strong class="oc-menu-heading__value context-usage__context-value" translate="no">
                  {context().detail} · {context().approximate ? "~" : ""}
                  {context().pct}%
                </strong>
              }
            />
            <Show when={props.gateway && props.session} fallback={details()}>
              <Loading
                fallback={
                  <>
                    <ContextPopoverSkeleton />
                    {details()}
                  </>
                }
              >
                <ChatContextBreakdown
                  gateway={props.gateway!}
                  session={props.session!}
                  agentId={props.agentId}
                  used={context().used}
                  limit={context().limit}
                  approximate={context().approximate}
                  presented={props.open}
                  popover
                  loadingFallback={<ContextPopoverSkeleton />}
                >
                  {details}
                </ChatContextBreakdown>
              </Loading>
            </Show>
          </>
        )}
      </Show>
      <Show when={props.currentGroup}>
        {(group) => <QuotaGroup group={group()} usageHref={usageHref()} />}
      </Show>
      <Show when={props.quotaUnknown}>
        <p class="context-usage__stats" role="status">
          {t("chat.composer.contextUsage.quotaAccountUnknown")}
        </p>
      </Show>
    </>
  );
}
