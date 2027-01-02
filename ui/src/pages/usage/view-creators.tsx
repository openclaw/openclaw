import { For, Show, createMemo, createSignal, createUniqueId, onSettled } from "solid-js";
import type {
  SessionUsageCreator,
  SessionsUsageAggregates,
} from "../../../../src/shared/usage-types.js";
import type { OverlayPlacement } from "../../components/overlay-anchor.ts";
import { Icon } from "../../components/solid/icon.tsx";
import { SessionOwnerChip } from "../../components/solid/session-owner-chip.tsx";
import { SettingsSection } from "../../components/solid/settings-ui.tsx";
import { presenceViewerLabel } from "../../lib/presence-users.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createResizeObserver } from "../../lib/reactive/observers.ts";
import type { CreatorModel } from "./creator-model.ts";
import { formatPartialCost, formatRate, formatUsageTokens } from "./metrics.ts";
import type { UsageProps } from "./types.ts";
import { UsageValuePicker, type UsageValueOption } from "./view-value-picker.tsx";

type UsageCreatorGroup = NonNullable<SessionsUsageAggregates["byCreator"]>[number];

type UsageCreatorsProps = {
  groups: readonly UsageCreatorGroup[];
  analyticsVisible?: boolean;
  retainingRanking?: boolean;
  models: SessionsUsageAggregates["byModel"];
  modelScope: UsageProps["data"]["creatorModelScope"];
  breakdown?: UsageProps["data"]["creatorBreakdown"];
  onToggleBreakdown?: (key: string, total: number) => void;
  onModelChange: (model: CreatorModel | undefined) => void;
  selectedKey: string | null;
  mode: "tokens" | "cost";
  onSelect: (key: string | null) => void;
};

function channelCreatorLabel(key: string, id: string): string | undefined {
  let parts: unknown;
  try {
    parts = JSON.parse(key);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parts) || parts[1] !== "channel" || typeof parts[3] !== "string") {
    return undefined;
  }
  const channel = parts[3];
  const name = channel.charAt(0).toUpperCase() + channel.slice(1);
  const local = id.startsWith(`${channel}:`) ? id.slice(channel.length + 1) : id;
  const topic = /^group:[^:]+:topic:(.+)$/.exec(local);
  if (topic) {
    return t("usage.creators.channelTopic", { channel: name, topic: topic[1]! });
  }
  return local.startsWith("group:")
    ? t("usage.creators.channelGroup", { channel: name })
    : t("usage.creators.channelUser", { channel: name, id: local });
}

function creatorLabel({ key, actor }: SessionUsageCreator): string {
  if (!actor) {
    return t("usage.creators.unattributed");
  }
  const name =
    actor.label?.trim() ||
    (actor.identity?.type === "legacy" && actor.id
      ? channelCreatorLabel(key, actor.id)
      : undefined) ||
    actor.identity?.id ||
    actor.id ||
    t(actor.type === "system" ? "usage.creators.system" : "usage.common.unknown");
  return actor.identity?.type === "profile"
    ? presenceViewerLabel({ id: actor.identity.id, name: actor.label?.trim() || undefined })
    : name;
}

function isViewerCreator(creator: SessionUsageCreator, viewerId: string | null | undefined) {
  if (!viewerId || !creator.actor) {
    return false;
  }
  const identity = creator.actor.identity;
  return identity?.type === "profile"
    ? identity.id === viewerId
    : creator.actor.type === "human" && creator.actor.id === viewerId;
}

export function usageCreatorOptions(
  creators: readonly SessionUsageCreator[],
  selectedKey: string | null,
  viewerId: string | null | undefined,
): UsageValueOption[] {
  const entries = creators.map((creator): UsageValueOption => {
    const viewer = isViewerCreator(creator, viewerId);
    return {
      value: creator.key,
      label: viewer ? t("usage.creators.you") : creatorLabel(creator),
      secondary: viewer ? creatorLabel(creator) : undefined,
      count: creator.sessionCount,
      pinned: viewer,
      leading: creator.actor?.id ? (
        <SessionOwnerChip owner={creator.actor} size="row" />
      ) : undefined,
    };
  });
  if (selectedKey !== null && !entries.some((option) => option.value === selectedKey)) {
    entries.push({ value: selectedKey, label: t("usage.creators.selected") });
  }
  return entries;
}

export function UsageCreatorFilter(props: {
  options: readonly SessionUsageCreator[];
  selectedKey: string | null;
  viewerId?: string | null;
  placement?: OverlayPlacement;
  onSelect: (key: string | null) => void;
}) {
  const options = createMemo(() =>
    usageCreatorOptions(props.options, props.selectedKey, props.viewerId),
  );
  const selectedLabel = () =>
    props.selectedKey === null
      ? t("usage.creators.all")
      : (options().find((option) => option.value === props.selectedKey)?.label ??
        t("usage.creators.selected"));
  return (
    <UsageValuePicker
      id="creator"
      label={t("usage.creators.select")}
      class="usage-creator-filter"
      triggerClass="usage-select usage-creator-trigger"
      placement={props.placement}
      multiple={false}
      options={options}
      isSelected={(value) => value === props.selectedKey}
      searchLabel={() => t("usage.filters.search.creator")}
      onToggle={(value) => props.onSelect(value === props.selectedKey ? null : value)}
      onClear={() => props.onSelect(null)}
      trigger={
        <>
          <span class="usage-creator-trigger__label">{selectedLabel()}</span>
          <Icon name="chevronDown" />
        </>
      }
    />
  );
}

function CreatorModelPicker(
  props: Pick<UsageCreatorsProps, "models" | "modelScope" | "onModelChange">,
) {
  const key = (scope?: CreatorModel) =>
    scope ? JSON.stringify({ model: scope.model, provider: scope.provider }) : "";
  const scopes = createMemo(() => {
    const optionsByKey = new Map<string, CreatorModel>();
    for (const row of props.models) {
      const model = row.model ?? null;
      const provider = row.provider ?? null;
      for (const scope of [{ model }, { provider }, { model, provider }]) {
        optionsByKey.set(key(scope), scope);
      }
    }
    return optionsByKey;
  });
  const modelName = (scope: CreatorModel) =>
    scope.model === undefined
      ? t("usage.creators.allModels")
      : (scope.model ?? t("usage.creators.modelNotRecorded"));
  const providerName = (scope: CreatorModel) =>
    scope.provider === undefined
      ? t("usage.creators.allProviders")
      : (scope.provider ?? t("usage.creators.providerNotRecorded"));
  const selected = () => props.modelScope?.model;
  const selectedLabel = () => {
    const scope = selected();
    return scope ? `${modelName(scope)} · ${providerName(scope)}` : t("usage.creators.allUsage");
  };
  const options = createMemo((): UsageValueOption[] => [
    { value: "", label: t("usage.creators.allUsage"), pinned: true },
    ...Array.from(scopes(), ([value, scope]) => ({
      value,
      label: modelName(scope),
      secondary: providerName(scope),
    })),
  ]);
  return (
    <UsageValuePicker
      id="creator-model"
      label={t("usage.creators.selectModel")}
      triggerClass="usage-select usage-creator-trigger"
      multiple={false}
      options={options}
      isSelected={(value) => value === key(selected())}
      searchLabel={() => t("usage.creators.searchModel")}
      onToggle={(value) => props.onModelChange(scopes().get(value))}
      trigger={
        <>
          <span class="usage-creator-trigger__label">{selectedLabel()}</span>
          <Icon name="chevronDown" />
        </>
      }
    />
  );
}

function formatProviderShare(share: number) {
  if (share < 0.001) {
    return `<${formatRate(0.001, 1)}`;
  }
  if (share > 0.999) {
    return `>${formatRate(0.999, 1)}`;
  }
  return formatRate(share, share < 0.1 || share >= 0.995 ? 1 : 0);
}

export function UsageCreators(props: UsageCreatorsProps) {
  const scopedTokens = createMemo(() =>
    props.modelScope ? new Map(props.modelScope.rows?.map((row) => [row.key, row.tokens])) : null,
  );
  const tokens = (group: UsageCreatorGroup) => {
    const scoped = scopedTokens();
    return scoped ? (scoped.get(group.key) ?? 0) : group.totals.totalTokens;
  };
  const byTokens = () => Boolean(props.modelScope) || props.mode === "tokens";
  const metric = () => (byTokens() ? tokens : (group: UsageCreatorGroup) => group.totals.totalCost);
  const expandedKey = createMemo(() => props.breakdown?.key);
  const suspended = () => props.breakdown?.status === "suspended";
  const waitingId = createUniqueId();
  const hasRanking = () => suspended() || props.groups.length > 1 || props.selectedKey !== null;
  const rankingVisible = () =>
    props.modelScope
      ? props.modelScope.status === "ready"
      : suspended() || (props.analyticsVisible !== false && hasRanking());
  const retainedGroups = createMemo<readonly UsageCreatorGroup[]>((previous) => {
    if (
      !rankingVisible() ||
      (suspended() &&
        (!props.retainingRanking ||
          !props.groups.some(
            (group) => group.key === expandedKey() && group.totals.totalTokens > 0,
          )))
    ) {
      return previous ?? [];
    }
    const scope = props.modelScope;
    return scope
      ? (scope.groups ?? []).filter((group) => scopedTokens()?.has(group.key))
      : props.groups;
  });
  const ranking = createMemo(() => {
    const value = metric();
    return retainedGroups().toSorted(
      (a, b) =>
        Number(!a.actor) - Number(!b.actor) ||
        value(b) - value(a) ||
        creatorLabel(a).localeCompare(creatorLabel(b)),
    );
  });
  const [loadedHeight, setLoadedHeight] = createSignal(() => {
    expandedKey();
    return 0;
  });
  const leading = createMemo<{
    rows: readonly UsageCreatorGroup[];
    completeKeys: readonly string[];
  }>((previous) => {
    const rows = ranking();
    const active = expandedKey();
    const retained = active && previous?.completeKeys.includes(active);
    const holding = props.retainingRanking && !props.modelScope && previous;
    const count = retained ? rows.findIndex((row) => row.key === active) + 1 : 0;
    const visible = rows.slice(0, Math.max(8, holding ? previous.rows.length : 0, count));
    return {
      rows: visible,
      completeKeys: holding ? previous.completeKeys : visible.map((row) => row.key),
    };
  });
  const leadingRows = () => leading().rows;
  const moreCount = () => ranking().length - leadingRows().length;
  const total = createMemo(() => {
    const value = metric();
    return ranking().reduce((sum, group) => sum + value(group), 0);
  });
  const statusMessage = createMemo(() => {
    switch (props.modelScope?.status) {
      case "loading":
        return t("usage.loading.badge");
      case "empty":
        return t("usage.creators.modelEmpty");
      case "unavailable":
        return t("usage.creators.modelUnattributed");
      case "partial":
        return t("usage.partialShort");
      case "error":
        return t("lazyView.errorTitle");
      default:
        return null;
    }
  });
  const names = new Map<string, HTMLButtonElement>();
  const disclosures = new Map<string, HTMLButtonElement>();
  let moreSummary: HTMLElement | undefined;
  function controlRef(key: () => string, buttons: Map<string, HTMLButtonElement>) {
    let button!: HTMLButtonElement;
    onSettled(() => {
      const initialKey = key();
      buttons.set(initialKey, button);
      return () => {
        if (buttons.get(initialKey) === button) {
          buttons.delete(initialKey);
        }
        const doc = button.ownerDocument;
        if (doc.activeElement !== button) {
          return;
        }
        const previousSummary = moreSummary;
        queueMicrotask(() => {
          if (doc.activeElement !== doc.body) {
            return;
          }
          const target = buttons.get(initialKey) ?? names.get(initialKey);
          if (!target) {
            return;
          }
          const more = moreSummary?.parentElement;
          if (
            more?.contains(target) &&
            (previousSummary !== moreSummary || !more.hasAttribute("open"))
          ) {
            moreSummary?.focus();
          } else {
            target.focus();
          }
        });
      };
    });
    return (element: HTMLButtonElement) => (button = element);
  }
  const CreatorTable = (tableProps: { rows: readonly UsageCreatorGroup[] }) => (
    <table class="usage-creators-table">
      <thead>
        <tr>
          <th scope="col">{t("usage.creators.identity")}</th>
          <th scope="col">{t("usage.metrics.tokens")}</th>
          <Show when={!props.modelScope}>
            <th scope="col">{t("usage.metrics.cost")}</th>
            <th scope="col">{t("usage.overview.sessions")}</th>
          </Show>
        </tr>
      </thead>
      <tbody>
        <For each={tableProps.rows} keyed={(group) => group.key}>
          {(group) => {
            const nameRef = controlRef(() => group().key, names);
            const expanded = () => expandedKey() === group().key && !props.modelScope;
            return (
              <>
                <tr
                  class={{
                    selected: group().key === props.selectedKey,
                    "usage-creator-row--unrecorded": !group().actor,
                  }}
                  title={group().actor ? undefined : t("usage.creators.unattributedHint")}
                >
                  <th scope="row">
                    <button
                      type="button"
                      ref={nameRef}
                      class="usage-creator-select"
                      aria-pressed={group().key === props.selectedKey ? "true" : "false"}
                      onClick={() => props.onSelect(group().key)}
                    >
                      <span class="usage-creator-name">
                        <span aria-hidden="true">
                          {group().actor?.id ? (
                            <SessionOwnerChip owner={group().actor} size="row" />
                          ) : undefined}
                        </span>
                        <span>{creatorLabel(group())}</span>
                      </span>
                      <span class="usage-creator-track" aria-hidden="true">
                        <span
                          style={{
                            width: `${total() > 0 ? (metric()(group()) / total()) * 100 : 0}%`,
                          }}
                        />
                      </span>
                    </button>
                  </th>
                  <td
                    class={{
                      "usage-creator-primary": byTokens(),
                    }}
                  >
                    <Show
                      when={
                        !props.modelScope &&
                        props.onToggleBreakdown &&
                        tokens(group()) > 0 &&
                        (!suspended() || expanded())
                      }
                      fallback={
                        <Show
                          when={
                            !props.modelScope &&
                            (suspended() || props.retainingRanking) &&
                            tokens(group()) > 0
                          }
                          fallback={formatUsageTokens(tokens(group()))}
                        >
                          <span class="usage-creator-tokens-paused">
                            {formatUsageTokens(tokens(group()))}
                            <Icon name="chevronDown" />
                          </span>
                        </Show>
                      }
                    >
                      {(_available) => {
                        const tokenRef = controlRef(() => group().key, disclosures);
                        return (
                          <button
                            type="button"
                            ref={tokenRef}
                            class="usage-creator-tokens"
                            aria-label={t("usage.creators.tokensByModel", {
                              name: creatorLabel(group()),
                              tokens: formatUsageTokens(tokens(group())),
                            })}
                            aria-expanded={expanded() ? "true" : "false"}
                            aria-describedby={expanded() && suspended() ? waitingId : undefined}
                            onClick={() => props.onToggleBreakdown?.(group().key, tokens(group()))}
                          >
                            {formatUsageTokens(tokens(group()))}
                            <Icon name={expanded() ? "chevronUp" : "chevronDown"} />
                          </button>
                        );
                      }}
                    </Show>
                  </td>
                  <Show when={!props.modelScope}>
                    <td class={{ "usage-creator-primary": props.mode === "cost" }}>
                      {formatPartialCost(
                        group().totals.totalCost,
                        group().totals.missingCostEntries > 0,
                      )}
                    </td>
                    <td>{group().sessionCount}</td>
                  </Show>
                </tr>
                <Show when={expanded() && suspended()}>
                  <tr>
                    <td
                      colspan={4}
                      style={{
                        "grid-column": "1 / -1",
                        "text-align": "left",
                        "white-space": "normal",
                      }}
                    >
                      <div
                        id={waitingId}
                        role="status"
                        style={{ "min-height": `${loadedHeight()}px`, contain: "inline-size" }}
                      >
                        {t("usage.creators.breakdownWaiting")}
                      </div>
                    </td>
                  </tr>
                </Show>
                <Show when={expanded() && !suspended()}>
                  {(_expanded) => {
                    let cell!: HTMLTableCellElement;
                    createResizeObserver(
                      () => [cell],
                      ([entry]) => {
                        if (entry?.contentRect.height) {
                          setLoadedHeight(entry.contentRect.height);
                        }
                      },
                    );
                    return (
                      <tr class="usage-creator-models">
                        <td colspan={4} ref={(element) => (cell = element)}>
                          <Show
                            when={props.breakdown?.rows}
                            fallback={
                              <span
                                role="status"
                                style={{
                                  display: "block",
                                  "min-height": `${loadedHeight()}px`,
                                }}
                              >
                                {props.breakdown?.status === "loading"
                                  ? t("usage.loading.badge")
                                  : props.breakdown?.status === "partial"
                                    ? t("usage.partialShort")
                                    : props.breakdown?.status === "error"
                                      ? t("lazyView.errorTitle")
                                      : t("usage.creators.breakdownUnavailable")}
                                <Show
                                  when={
                                    props.breakdown?.status === "error" ||
                                    props.breakdown?.status === "partial"
                                  }
                                >
                                  {(_shown) => {
                                    let retry!: HTMLButtonElement;
                                    onSettled(() => () => {
                                      if (retry.ownerDocument.activeElement === retry) {
                                        (
                                          disclosures.get(group().key) ?? names.get(group().key)
                                        )?.focus();
                                      }
                                    });
                                    return (
                                      <>
                                        {" "}
                                        <button
                                          ref={(button) => (retry = button)}
                                          type="button"
                                          class="btn btn--sm"
                                          aria-label={t("usage.creators.retryBreakdown", {
                                            name: creatorLabel(group()),
                                          })}
                                          onClick={() => props.breakdown?.retry()}
                                        >
                                          {t("common.retry")}
                                        </button>
                                      </>
                                    );
                                  }}
                                </Show>
                              </span>
                            }
                          >
                            {(rows) => (
                              <ul
                                class="daily-chart-legend"
                                aria-busy={props.breakdown?.status === "loading" ? "true" : "false"}
                                aria-label={t("usage.creators.tokensByModel", {
                                  name: creatorLabel(group()),
                                  tokens: formatUsageTokens(tokens(group())),
                                })}
                              >
                                <For each={rows()}>
                                  {(entry) => (
                                    <li>
                                      <span>{entry.model}</span>{" "}
                                      <b>
                                        {formatUsageTokens(entry.tokens)} ·{" "}
                                        {entry.tokens === tokens(group())
                                          ? formatRate(1, 0)
                                          : formatProviderShare(entry.tokens / tokens(group()))}
                                      </b>
                                    </li>
                                  )}
                                </For>
                              </ul>
                            )}
                          </Show>
                        </td>
                      </tr>
                    );
                  }}
                </Show>
              </>
            );
          }}
        </For>
      </tbody>
    </table>
  );

  return (
    <Show when={props.models.length || props.modelScope || hasRanking()}>
      <SettingsSection
        title={t("usage.creators.title")}
        description={t("usage.creators.description")}
        actions={<CreatorModelPicker {...props} />}
      >
        <Show when={statusMessage()}>
          <p class="muted" role="status">
            {statusMessage()}
            <Show
              when={props.modelScope?.status === "partial" || props.modelScope?.status === "error"}
            >
              {" "}
              <button
                class="btn btn--sm"
                type="button"
                aria-label={`${t("common.retry")}: ${t("usage.creators.title")}`}
                onClick={() => props.modelScope?.retry()}
              >
                {t("common.retry")}
              </button>
            </Show>
          </p>
        </Show>
        <div
          hidden={!rankingVisible()}
          inert={!rankingVisible()}
          class={[
            "usage-panel usage-creators",
            { "usage-creators--scoped": Boolean(props.modelScope) },
          ]}
        >
          <Show when={props.modelScope?.providers?.length}>
            <ul
              class="daily-chart-legend usage-creator-providers"
              aria-label={t("usage.daily.byProvider")}
            >
              <For each={props.modelScope?.providers}>
                {(entry) => (
                  <li>
                    {entry.provider}{" "}
                    <b>
                      {formatUsageTokens(entry.tokens)} · {formatProviderShare(entry.share)}
                    </b>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={ranking().length}>
            <CreatorTable rows={leadingRows()} />
          </Show>
          {ranking().length > 8 || (props.retainingRanking && !props.modelScope) ? (
            <details class="usage-creators-more" hidden={moreCount() === 0}>
              <Show when={moreCount() > 0}>
                {(_visible) => {
                  let summary!: HTMLElement;
                  onSettled(() => {
                    moreSummary = summary;
                    return () => {
                      if (summary.parentElement?.contains(summary.ownerDocument.activeElement)) {
                        const key = expandedKey();
                        if (key) {
                          disclosures.get(key)?.focus();
                        }
                      }
                      moreSummary = undefined;
                    };
                  });
                  return (
                    <summary ref={(element) => (summary = element)}>
                      {t("usage.creators.more", { count: String(moreCount()) })}
                    </summary>
                  );
                }}
              </Show>
              <CreatorTable rows={ranking().slice(leadingRows().length)} />
            </details>
          ) : undefined}
        </div>
      </SettingsSection>
    </Show>
  );
}
