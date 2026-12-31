import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import { UNKNOWN_USAGE_CREATOR_KEY } from "../../../../src/shared/usage-aggregates.js";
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
import { formatPartialCost, formatUsageTokens } from "./metrics.ts";
import type { UsageProps } from "./types.ts";
import { UsageValuePicker, type UsageValueOption } from "./view-value-picker.tsx";

type UsageCreatorGroup = NonNullable<SessionsUsageAggregates["byCreator"]>[number];

type UsageCreatorRow = SessionUsageCreator & { totals?: UsageCreatorGroup["totals"] };

type UsageCreatorsProps = {
  groups: readonly UsageCreatorGroup[];
  hideRanking?: boolean;
  models: SessionsUsageAggregates["byModel"];
  modelScope: UsageProps["data"]["creatorModelScope"];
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
  props: Pick<UsageCreatorsProps, "models" | "modelScope" | "onModelChange"> & {
    triggerRef: (button: HTMLElement) => void;
  },
) {
  const key = (scope?: CreatorModel) =>
    scope ? JSON.stringify({ model: scope.model, provider: scope.provider }) : "";
  const choices = (id: string | undefined) =>
    !id || id === "unknown" ? [id || null, id ? null : "unknown"] : [id];
  const scopes = createMemo(() => {
    const optionsByKey = new Map<string, CreatorModel>();
    for (const row of props.models) {
      for (const model of choices(row.model)) {
        for (const provider of choices(row.provider)) {
          if (model === null && provider === null) {
            continue;
          }
          for (const scope of [{ model }, { provider }, { model, provider }]) {
            optionsByKey.set(key(scope), scope);
          }
        }
      }
    }
    return optionsByKey;
  });
  const modelName = (scope: CreatorModel) =>
    scope.model === undefined
      ? t(scope.provider === null ? "usage.creators.recordedModels" : "usage.creators.allModels")
      : (scope.model ?? t("usage.creators.modelNotRecorded"));
  const providerName = (scope: CreatorModel) =>
    scope.provider === undefined
      ? t(scope.model === null ? "usage.creators.recordedProviders" : "usage.creators.allProviders")
      : (scope.provider ?? t("usage.creators.providerNotRecorded"));
  const selected = () => props.modelScope?.model;
  const missingAxis = () => selected()?.model === null || selected()?.provider === null;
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
      triggerRef={props.triggerRef}
      label={t("usage.creators.selectModel")}
      triggerClass="usage-select usage-creator-trigger"
      multiple={false}
      options={options}
      isSelected={(value) => value === key(selected())}
      searchLabel={() => t("usage.creators.searchModel")}
      onToggle={(value) => props.onModelChange(scopes().get(value))}
      trigger={
        <>
          <span
            class="usage-creator-trigger__label"
            style={missingAxis() ? { "white-space": "normal", "line-height": "1.15" } : undefined}
          >
            {selectedLabel()}
          </span>
          <Icon name="chevronDown" />
        </>
      }
    />
  );
}

export function UsageCreators(props: UsageCreatorsProps) {
  let picker: HTMLElement | undefined;
  let focusTarget: { key?: string; element: HTMLElement } | undefined;
  function rankingFocus(key?: string) {
    return {
      ref(element: HTMLElement) {
        if (focusTarget && focusTarget.key === key) {
          focusTarget.element = element;
        }
      },
      onFocus(event: FocusEvent & { currentTarget: HTMLElement }) {
        focusTarget = { key, element: event.currentTarget };
      },
      onBlur() {
        if (!refreshing()) {
          focusTarget = undefined;
        }
      },
    };
  }
  const scopedTokens = createMemo(() =>
    props.modelScope ? new Map(props.modelScope.rows?.map((row) => [row.key, row.tokens])) : null,
  );
  const tokens = (group: UsageCreatorRow) => {
    const scoped = scopedTokens();
    return scoped ? (scoped.get(group.key) ?? 0) : (group.totals?.totalTokens ?? 0);
  };
  const byTokens = () => Boolean(props.modelScope) || props.mode === "tokens";
  const metric = () =>
    byTokens() ? tokens : (group: UsageCreatorRow) => group.totals?.totalCost ?? 0;
  const groups = createMemo(() => {
    const value = metric();
    const scope = props.modelScope;
    const selected = scopedTokens();
    const entries: UsageCreatorRow[] = scope
      ? (scope.groups ?? []).filter((group) => selected?.has(group.key))
      : [...props.groups];
    if (
      selected?.has(UNKNOWN_USAGE_CREATOR_KEY) &&
      !entries.some((group) => group.key === UNKNOWN_USAGE_CREATOR_KEY)
    ) {
      entries.push({ key: UNKNOWN_USAGE_CREATOR_KEY });
    }
    return entries.toSorted(
      (a, b) =>
        Number(!a.actor) - Number(!b.actor) ||
        value(b) - value(a) ||
        creatorLabel(a).localeCompare(creatorLabel(b)),
    );
  });
  const total = createMemo(() => {
    const value = metric();
    return groups().reduce((sum, group) => sum + value(group), 0);
  });
  const CreatorTable = (tableProps: { rows: readonly UsageCreatorRow[] }) => (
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
          {(group) => (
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
                  class="usage-creator-select"
                  disabled={!group().totals}
                  {...rankingFocus(group().key)}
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
                {formatUsageTokens(tokens(group()))}
              </td>
              <Show when={!props.modelScope && group().totals}>
                {(totals) => (
                  <>
                    <td class={{ "usage-creator-primary": props.mode === "cost" }}>
                      {formatPartialCost(totals().totalCost, totals().missingCostEntries > 0)}
                    </td>
                    <td>{group().sessionCount}</td>
                  </>
                )}
              </Show>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  );

  const showTable = () =>
    Boolean(props.modelScope) || props.groups.length > 1 || props.selectedKey !== null;
  const hasMore = () => groups().length > 8;
  const [panel, setPanel] = createSignal<HTMLDivElement>();
  const [rankingHeight, setRankingHeight] = createSignal<number>();
  createResizeObserver(
    () => {
      const element = panel();
      return element && props.modelScope?.rows?.length && typeof ResizeObserver === "function"
        ? [element]
        : [];
    },
    ([entry]) => {
      const height = entry?.borderBoxSize[0]?.blockSize;
      if (height) {
        setRankingHeight(height);
      }
    },
    { box: "border-box" },
  );
  const refreshing = () =>
    props.modelScope?.retained ||
    props.modelScope?.refreshing ||
    Boolean(props.modelScope?.loading && !props.modelScope.rows && rankingHeight());
  function RefreshingRanking() {
    onSettled(() => {
      const trigger = picker;
      if (!trigger || !focusTarget) {
        return undefined;
      }
      trigger.focus({ preventScroll: true });
      return () =>
        queueMicrotask(() => {
          const target = focusTarget;
          focusTarget = undefined;
          if (
            target?.element.isConnected &&
            trigger.ownerDocument.activeElement === trigger &&
            trigger.getAttribute("aria-expanded") !== "true"
          ) {
            target.element.focus({ preventScroll: true });
          }
        });
    });
    return (
      <div
        class="usage-empty-block"
        role="status"
        style={{ "grid-area": "1 / 1", display: "grid", "place-items": "center" }}
      >
        {t("usage.loading.badge")}
      </div>
    );
  }
  const showPicker = () => Boolean(props.modelScope) || props.models.length > 0;
  return (
    <Show when={showTable() || showPicker()}>
      <SettingsSection
        title={t("usage.creators.title")}
        description={t("usage.creators.description")}
        actions={
          showPicker() ? (
            <CreatorModelPicker
              {...props}
              triggerRef={(button) => {
                picker = button;
              }}
            />
          ) : undefined
        }
      >
        <Show when={showTable()}>
          <div
            hidden={props.hideRanking}
            inert={props.hideRanking}
            style={{ display: props.hideRanking ? "none" : refreshing() ? "grid" : "contents" }}
          >
            <Show when={refreshing()}>
              <RefreshingRanking />
            </Show>
            <div
              ref={setPanel}
              class="usage-panel usage-creators"
              hidden={refreshing()}
              inert={refreshing()}
              style={
                refreshing()
                  ? {
                      display: "block",
                      visibility: "hidden",
                      "grid-area": "1 / 1",
                      "min-height":
                        !groups().length && rankingHeight() ? `${rankingHeight()}px` : undefined,
                    }
                  : undefined
              }
            >
              <Show when={props.modelScope?.partial}>
                <p class="muted" role="status">
                  {props.modelScope?.partialMessage || t("usage.partialShort")}
                </p>
              </Show>
              <Show
                when={!props.modelScope || groups().length}
                fallback={
                  !props.modelScope?.partial && (
                    <p class="muted" role="status">
                      {props.modelScope?.rows
                        ? t("usage.creators.modelEmpty")
                        : props.modelScope?.loading
                          ? t("usage.loading.badge")
                          : props.modelScope?.unavailable
                            ? t("usage.creators.modelUnsplit")
                            : t("usage.creators.modelUnavailable")}
                    </p>
                  )
                }
              >
                <CreatorTable rows={groups().slice(0, 8)} />
              </Show>
              <Show when={hasMore() || props.modelScope?.loading}>
                <details class="usage-creators-more" hidden={!hasMore()} inert={!hasMore()}>
                  <Show when={hasMore()}>
                    <summary {...rankingFocus()}>
                      {t("usage.creators.more", { count: String(groups().length - 8) })}
                    </summary>
                    <CreatorTable rows={groups().slice(8)} />
                  </Show>
                </details>
              </Show>
            </div>
          </div>
        </Show>
      </SettingsSection>
    </Show>
  );
}
