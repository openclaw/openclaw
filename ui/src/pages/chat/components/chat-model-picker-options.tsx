import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Errored, For, Loading, Show, useContext } from "solid-js";
import type { GatewayContextWindowOption } from "../../../api/types.ts";
import { providerDisplayLabel as defaultProviderLabel } from "../../../components/provider-icon-data.ts";
import type { ProviderPresentation } from "../../../components/provider-icon-data.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { ProviderBrandIcon } from "../../../components/solid/provider-icon.tsx";
import { registerModelFavoritesEnglish } from "../../../i18n/locales/en-model-favorites.ts";
import { registerModelPickerEnglish } from "../../../i18n/locales/en-model-picker.ts";
import { formatDurationHuman } from "../../../lib/format-duration.ts";
import "../../../components/tooltip.ts";
import { formatContextTokenCapacity } from "../../../lib/format.ts";
import { formatModelRuntimeLabel } from "../../../lib/model-runtime-label.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import { ChatContextWindowControl } from "./chat-context-window-control.tsx";
import { ChatModelCatalogState } from "./chat-model-catalog-state.tsx";
import {
  hasModelPickerOptions,
  isModelPickerOptionSelected,
  type ChatModelPickerOption as ModelPickerOption,
  type ChatModelPickerOptionProps,
  type ChatModelPickerTargetOptionProps,
  type ChatModelPickerTargetGroup,
  modelProviderId,
} from "./chat-model-picker-options.ts";
import { ChatModelSearchContext } from "./chat-model-picker-search-view.ts";
import type { ChatModelSearchRow } from "./chat-model-picker-search.ts";
import type { createModelPickerWindow } from "./chat-model-picker-window.tsx";
import type { ChatModelPickerParams } from "./chat-model-picker.tsx";

registerEnglishCatalog(registerModelPickerEnglish);

export const FAVORITES_GROUP = "$favorites";

export function modelPickerOptionKey(option: ModelPickerOption): string {
  return JSON.stringify([option.value, option.agentRuntime ?? null]);
}

export const modelRowKey = (option: ModelPickerOption, provider: string) =>
  `${provider === FAVORITES_GROUP ? "favorite:" : ""}${modelPickerOptionKey(option)}`;

function formatModelContextMeta(
  option: ModelPickerOption,
  selectedWindow?: GatewayContextWindowOption,
): string {
  const active = option.contextTokens;
  const maximum = selectedWindow?.contextWindow ?? option.contextWindow;
  if (active && maximum && active < maximum) {
    return t("chat.modelControls.contextActiveAndMax", {
      active: formatContextTokenCapacity(active, 0),
      maximum: formatContextTokenCapacity(maximum, 0),
    });
  }
  if (selectedWindow) {
    return selectedWindow.label;
  }
  const capacity = active || maximum;
  return capacity ? formatContextTokenCapacity(capacity, 0) : "";
}

function formatModelLabel(label: string, groupLabel: string | undefined): string {
  if (!groupLabel) {
    return label;
  }
  const lowerLabel = label.toLowerCase();
  const heading = groupLabel.toLowerCase();
  if (lowerLabel.startsWith(`${heading} `)) {
    return label.slice(heading.length + 1);
  }
  const suffix = [` (${heading})`, ` · ${heading}`].find((ending) => lowerLabel.endsWith(ending));
  return suffix ? label.slice(0, label.length - suffix.length) : label;
}

export function ModelList(props: {
  label: string;
  id: string;
  more?: boolean;
  children: JSX.Element;
}) {
  const search = useContext(ChatModelSearchContext);
  return (
    <div
      id={search?.listId(props.id)}
      class="chat-controls__provider-model-list"
      data-chat-model-list="true"
      data-chat-model-more={props.more ? "" : undefined}
      role="listbox"
      aria-label={props.label}
    >
      {props.children}
    </div>
  );
}

export function ChatModelCooldown(props: { until: number }) {
  const search = useContext(ChatModelSearchContext);
  const label = createMemo(() => {
    const remaining =
      props.until - (search && !search.open() ? Date.now() : readVisibleTime(30_000));
    return remaining > 0
      ? t("chat.modelControls.cooldown", {
          time: formatDurationHuman(Math.ceil(remaining / 60_000) * 60_000),
        })
      : undefined;
  });
  return (
    <Show when={label()}>
      {(text) => <span class="chat-controls__model-cooldown">{text()}</span>}
    </Show>
  );
}

registerEnglishCatalog(registerModelFavoritesEnglish);

export function ChatModelProviderIcon(props: {
  provider: string;
  presentation?: ProviderPresentation;
  family?: string;
}) {
  return (
    <ProviderBrandIcon
      provider={props.provider}
      presentation={props.presentation}
      family={props.family}
      class="chat-controls__provider-icon"
    />
  );
}

export function ChatModelTargetIcon() {
  return (
    <span
      class="chat-controls__provider-icon provider-brand-icon provider-brand-icon--fallback"
      aria-hidden="true"
    >
      ›
    </span>
  );
}

type ModelPresentationProps = Omit<ChatModelPickerOptionProps, "onSelect" | "index">;

function optionBlocksSelection(entry: ModelPresentationProps["entry"]) {
  return (
    entry.disabled &&
    (entry.unavailableReason === "missing-auth" ||
      entry.unavailableReason === "auth-failed" ||
      entry.unavailableReason === "cooldown")
  );
}

function optionPresentation(options: ModelPresentationProps) {
  const selected = isModelPickerOptionSelected(
    options.entry,
    options.selectedModelValue,
    options.selectedAgentRuntime,
  );
  const modelLabel = formatModelLabel(options.entry.label, options.groupLabel);
  const runtime = formatModelRuntimeLabel(options.entry.provider, options.entry.agentRuntimeId, t);
  const runtimeLabel = runtime?.label ?? "";
  const routeDetail = runtime?.detail ?? "";
  const chatOnlyHelp =
    options.entry.supportsTools === false ? t("chat.modelControls.chatOnlyHelp") : "";
  const detail = [routeDetail, chatOnlyHelp].filter(Boolean).join(" ");
  const resetsPin = options.entry.isDefault && options.sessionModelPinned;
  const blocked = optionBlocksSelection(options.entry);
  const coolingDown = blocked && options.entry.unavailableReason === "cooldown";
  const needsAuth = blocked && !coolingDown;
  const cooldownUntil =
    coolingDown && !options.hideCooldown ? options.entry.unavailableUntil : undefined;
  const context =
    selected && !coolingDown && (options.contextWindow?.options.length ?? 0) > 1
      ? options.contextWindow
      : undefined;
  const contextOption = context?.options.find((option) => option.id === context.selected);
  const modelMeta =
    blocked && !contextOption ? "" : formatModelContextMeta(options.entry, contextOption);
  const accessibleStatus = coolingDown
    ? t("chat.modelControls.cooldownStatus")
    : needsAuth
      ? t("modelSetup.candidates.signInNeeded")
      : options.entry.unavailableReason === "unsupported-runtime"
        ? t("chat.modelControls.runtimeUnavailable")
        : "";
  return {
    selected,
    audioLabel:
      options.entry.supportsAudio && !options.entry.disabled
        ? t("chat.modelControls.audioInput")
        : "",
    context: contextOption ? context : undefined,
    modelLabel,
    runtimeLabel,
    chatOnlyHelp,
    detail,
    resetsPin,
    needsAuth,
    blocked,
    coolingDown,
    cooldownUntil,
    modelMeta,
    accessibleStatus,
  };
}

function createOptionPresentation(props: ChatModelPickerOptionProps) {
  return createMemo(() => optionPresentation(props));
}

export function modelOptionSearchRows(
  options: Omit<ModelPresentationProps, "entry" | "groupLabel"> & {
    groups: ReturnType<typeof prepareChatModelPickerPanel>["orderedProviderGroups"];
    heading: (provider: string) => string | undefined;
    filtering: boolean;
    favoriteRefs: readonly string[];
    modelOptions: readonly ModelPickerOption[];
  },
  defaultLabel: string,
): ChatModelSearchRow[] {
  const { groups, heading, filtering, favoriteRefs, modelOptions, ...presentation } = options;
  const starred = new Set(favoriteRefs);
  const modelRefs = new Set(
    modelOptions.filter((entry) => entry.catalogBacked).map((entry) => entry.value),
  );
  return groups
    .filter(([provider]) => provider !== FAVORITES_GROUP || !filtering)
    .flatMap(([provider, { lead, more }]) => {
      const groupLabel = heading(provider);
      const row = (entry: ModelPickerOption, collapsed: boolean) =>
        modelOptionSearchRow(
          { ...presentation, entry, groupLabel, starred, modelRefs },
          defaultLabel,
          provider,
          collapsed,
        );
      return lead.map((entry) => row(entry, false)).concat(more.map((entry) => row(entry, true)));
    });
}

function modelOptionSearchRow(
  options: ModelPresentationProps & {
    starred: ReadonlySet<string>;
    modelRefs: ReadonlySet<string>;
  },
  defaultLabel: string,
  provider: string,
  more: boolean,
): ChatModelSearchRow {
  const selected = isModelPickerOptionSelected(
    options.entry,
    options.selectedModelValue,
    options.selectedAgentRuntime,
  );
  const runtimeLabel =
    formatModelRuntimeLabel(options.entry.provider, options.entry.agentRuntimeId)?.label ?? "";
  const resetsPin = options.entry.isDefault && options.sessionModelPinned;
  const ref = options.entry.value;
  const alias = ref.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/u, "");
  return {
    key: modelRowKey(options.entry, provider),
    provider,
    list: more ? `${provider}:more` : provider,
    more,
    name: formatModelLabel(options.entry.label, options.groupLabel).toLocaleLowerCase(),
    catalogName: options.entry.catalogName,
    keywords: [
      options.entry.isDefault ? defaultLabel : "",
      runtimeLabel,
      options.entry.agentRuntimeId,
    ]
      .join(" ")
      .toLocaleLowerCase(),
    providerLabel: defaultProviderLabel(
      options.entry.provider,
      options.entry.presentation,
    ).toLocaleLowerCase(),
    reference: ref,
    modelId: ref.slice(ref.indexOf("/") + 1),
    preference: options.starred.has(ref)
      ? "favorite"
      : options.entry.recommended
        ? "recommended"
        : alias !== ref && options.modelRefs.has(alias)
          ? "snapshot"
          : undefined,
    selected,
    hasShortcut: !selected,
    disabled:
      options.disabled ||
      optionBlocksSelection(options.entry) ||
      Boolean(options.entry.disabled && !resetsPin),
  };
}

type OptionPresentation = ReturnType<ReturnType<typeof createOptionPresentation>>;

function ModelOptionButton(
  props: ChatModelPickerOptionProps & { presentation: OptionPresentation },
) {
  const providerDisplayLabel = (provider: string) =>
    defaultProviderLabel(provider, props.entry.presentation);
  const search = useContext(ChatModelSearchContext);
  const defaultLabel = createMemo(() =>
    props.entry.isDefault ? t("chat.modelControls.default") : "",
  );
  const key = createMemo(() => props.rowKey ?? modelPickerOptionKey(props.entry));
  const modelName = createMemo(() =>
    formatModelLabel(props.entry.label, props.groupLabel).toLocaleLowerCase(),
  );
  const rank = createMemo(() => search?.row(key())?.rank);
  const hidden = createMemo(() => search?.row(key())?.hidden ?? false);
  const highlighted = createMemo(() => search?.isHighlighted(key()));
  const blocked = () =>
    props.disabled ||
    props.presentation.blocked ||
    Boolean(props.entry.disabled && !props.presentation.resetsPin);
  const reorderingEnabled = () => props.reorder && !props.reorder.disabled;
  let pressedButton = false;
  function FavoriteButton() {
    const [popped, setPopped] = createSignal(false);
    return (
      <button
        type="button"
        class="chat-controls__model-favorite"
        data-chat-model-favorite={props.entry.value}
        data-popped={popped() ? "" : undefined}
        aria-pressed={props.favorite?.selected ? "true" : "false"}
        aria-disabled={props.favorite?.disabled ? "true" : "false"}
        aria-label={t(
          props.favorite?.selected ? "chat.modelFavorites.remove" : "chat.modelFavorites.add",
          {
            model: [props.presentation.modelLabel, props.presentation.runtimeLabel]
              .filter(Boolean)
              .join(" · "),
          },
        )}
        disabled={props.favorite?.disabled}
        onKeyDown={(event) => {
          if (event.key !== "Escape" && event.key !== "Tab" && event.key !== "/") {
            event.stopPropagation();
          }
        }}
        onClick={(event) => {
          event.stopPropagation();
          setPopped(!props.favorite?.selected);
          props.favorite?.onToggle(event);
        }}
        onAnimationEnd={() => setPopped(false)}
      >
        <Icon name="star" />
      </button>
    );
  }
  return (
    <div
      ref={search?.rowRef(key)}
      id={search?.optionId(key())}
      class={[
        "chat-controls__inline-select-option chat-controls__model-option",
        props.reorder?.indicator ? `reorder-drop-${props.reorder.indicator}` : undefined,
        {
          "reorder-dragging": props.reorder?.dragging,
          "chat-controls__inline-select-option--selected":
            props.presentation.selected && !props.presentation.blocked,
        },
      ]}
      draggable={reorderingEnabled() ? "true" : undefined}
      onPointerDown={(event) => {
        pressedButton = event.target instanceof Element && Boolean(event.target.closest("button"));
      }}
      onDragStart={(event) => {
        if (pressedButton) {
          event.preventDefault();
        } else {
          props.reorder?.onDragStart(event);
        }
      }}
      onDragEnd={() => props.reorder?.onDragEnd()}
      onDragOver={(event) => props.reorder?.onDragOver(event)}
      onDragLeave={(event) => props.reorder?.onDragLeave(event)}
      onDrop={(event) => props.reorder?.onDrop(event)}
      data-chat-model-option={props.entry.value}
      data-chat-model-key={key()}
      data-chat-model-rank={rank()}
      data-chat-model-highlighted={highlighted() && !props.presentation.blocked ? "" : undefined}
      style={{ "--chat-model-rank": rank() }}
      data-chat-model-runtime={props.entry.agentRuntime ?? undefined}
      data-chat-model-default={props.entry.isDefault ? "true" : undefined}
      data-chat-model-index={props.index}
      data-chat-model-keywords={[
        defaultLabel(),
        props.presentation.runtimeLabel,
        props.entry.agentRuntimeId,
      ]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase()}
      data-chat-model-name={modelName()}
      data-chat-model-provider-label={providerDisplayLabel(
        props.entry.provider,
      ).toLocaleLowerCase()}
      role="option"
      aria-keyshortcuts={
        [
          search?.row(key())?.shortcut,
          reorderingEnabled() ? "Alt+ArrowUp Alt+ArrowDown" : undefined,
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      aria-posinset={search?.row(key())?.position}
      aria-setsize={search?.row(key())?.size}
      hidden={hidden()}
      aria-selected={props.presentation.selected ? "true" : "false"}
      aria-label={[
        props.presentation.modelLabel,
        props.presentation.runtimeLabel,
        props.presentation.accessibleStatus,
        props.presentation.chatOnlyHelp,
        props.presentation.audioLabel,
      ]
        .filter(Boolean)
        .join(". ")}
      tabindex={blocked() ? -1 : 0}
      aria-disabled={blocked() ? "true" : undefined}
      data-chat-model-auth-blocked={props.presentation.needsAuth ? "" : undefined}
      data-chat-model-cooldown={props.presentation.coolingDown ? "" : undefined}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (
          reorderingEnabled() &&
          event.altKey &&
          (event.key === "ArrowUp" || event.key === "ArrowDown")
        ) {
          event.preventDefault();
          event.stopPropagation();
          props.reorder?.onMove(event.key === "ArrowUp" ? -1 : 1);
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (!blocked()) {
            event.currentTarget.click();
          }
        }
      }}
      onClick={(event) => {
        if (!blocked()) {
          props.onSelect(props.entry, event);
        }
      }}
    >
      <span class="chat-controls__model-option-provider">
        <ChatModelProviderIcon
          provider={props.entry.provider}
          presentation={props.entry.presentation}
          family={props.entry.family}
        />
      </span>
      <span class="chat-controls__model-option-copy">
        <span class="chat-controls__model-option-title">
          <span class="chat-controls__model-option-name">{props.presentation.modelLabel}</span>
          <Show when={props.entry.isDefault}>
            <span class="chat-controls__model-state-label chat-controls__model-state-label--default">
              {defaultLabel()}
            </span>
          </Show>
          <Show when={props.presentation.audioLabel}>
            <span class="chat-controls__model-state-label chat-controls__model-state-label--audio">
              {props.presentation.audioLabel}
            </span>
          </Show>
          <Show when={props.entry.supportsTools === false}>
            <span class="chat-controls__model-chat-only-info" aria-hidden="true">
              <Icon name="info" />
            </span>
          </Show>
          <Show when={props.presentation.modelMeta || props.presentation.cooldownUntil}>
            <span
              class={[
                "chat-controls__model-option-meta",
                { "chat-controls__context-placeholder": Boolean(props.presentation.context) },
              ]}
            >
              <Show when={props.presentation.cooldownUntil} fallback={props.presentation.modelMeta}>
                {(until) => <ChatModelCooldown until={until()} />}
              </Show>
              <Show when={props.presentation.context}>
                <Icon name="chevronDown" />
              </Show>
            </span>
          </Show>
        </span>
      </span>
      <span class="chat-controls__model-favorite-slot">
        <Show when={!props.presentation.blocked && props.presentation.selected}>
          <span class="chat-controls__inline-select-check" aria-hidden="true">
            <Icon name="check" />
          </span>
        </Show>
        <Show when={props.favorite}>
          <FavoriteButton />
        </Show>
      </span>
    </div>
  );
}

export function ChatModelPickerOption(props: ChatModelPickerOptionProps) {
  const presentation = createOptionPresentation(props);
  return (
    <div
      class={[
        "chat-controls__model-option-wrap",
        { "chat-controls__model-option-wrap--context": Boolean(presentation().context) },
      ]}
    >
      <openclaw-tooltip
        class="chat-controls__model-tooltip"
        prop:content={[presentation().modelLabel, presentation().detail].filter(Boolean).join(". ")}
        prop:delay={800}
        prop:describe={Boolean(presentation().detail)}
      >
        <ModelOptionButton {...props} presentation={presentation()} />
      </openclaw-tooltip>
      <Show when={presentation().context}>
        {(context) => (
          <ChatContextWindowControl
            contextWindow={context()}
            label={presentation().modelMeta}
            sessionKey={props.sessionKey!}
          />
        )}
      </Show>
    </div>
  );
}

function ChatModelPickerTargetOption(props: ChatModelPickerTargetOptionProps) {
  const search = useContext(ChatModelSearchContext);
  const key = createMemo(() => `target:${props.groupId}:${props.entry.value}`);
  const rank = createMemo(() => search?.row(key())?.rank);
  const hidden = createMemo(() => search?.row(key())?.hidden ?? false);
  const highlighted = createMemo(() => search?.isHighlighted(key()));
  return (
    <button
      ref={search?.rowRef(key)}
      id={search?.optionId(key())}
      hidden={hidden()}
      data-chat-model-key={key()}
      data-chat-model-rank={rank()}
      data-chat-model-highlighted={highlighted() ? "" : undefined}
      style={{ "--chat-model-rank": rank() }}
      class="chat-controls__inline-select-option chat-controls__model-option"
      data-chat-model-option={`target:${props.groupId}:${props.entry.value}`}
      data-chat-model-target={props.entry.value}
      data-chat-model-index={props.index}
      data-chat-model-name={props.entry.label.toLocaleLowerCase()}
      data-chat-model-provider-label={props.groupLabel.toLocaleLowerCase()}
      role="option"
      aria-keyshortcuts={search?.row(key())?.shortcut?.toString()}
      aria-posinset={search?.row(key())?.position}
      aria-setsize={search?.row(key())?.size}
      aria-selected="false"
      type="button"
      disabled={props.disabled}
      onClick={(event) => props.onSelect(props.groupId, props.entry.value, event)}
    >
      <span
        class="chat-controls__model-option-provider chat-controls__target-icon"
        aria-hidden="true"
      >
        <ChatModelTargetIcon />
      </span>
      <span class="chat-controls__model-option-copy">
        <span class="chat-controls__model-option-title">
          <span class="chat-controls__model-option-name">{props.entry.label}</span>
        </span>
      </span>
    </button>
  );
}

export function ChatModelPickerTargets(panel: {
  group: ChatModelPickerTargetGroup;
  disabled: boolean;
  startIndex: number;
  window: ReturnType<typeof createModelPickerWindow>;
  onSelect: ChatModelPickerTargetOptionProps["onSelect"];
  onRetry: ChatModelPickerParams["onTargetRetry"];
}) {
  function TargetOptions(props: { group: ChatModelPickerTargetGroup }) {
    const options = createMemo(() => props.group.completion.promise);
    return (
      <ModelList label={props.group.label} id={`target:${props.group.id}`}>
        <For
          each={options().filter((entry) =>
            panel.window.has(`target:${props.group.id}:${entry.value}`),
          )}
          keyed={(entry) => entry.value}
        >
          {(entry) => {
            const key = createMemo(() => `target:${props.group.id}:${entry().value}`);
            return (
              <>
                {panel.window.renderRow(key(), () => (
                  <ChatModelPickerTargetOption
                    disabled={panel.disabled}
                    entry={entry()}
                    groupId={props.group.id}
                    groupLabel={props.group.label}
                    index={
                      panel.startIndex +
                      props.group.options.findIndex((option) => option.value === entry().value)
                    }
                    onSelect={panel.onSelect}
                  />
                ))}
              </>
            );
          }}
        </For>
      </ModelList>
    );
  }
  function TargetState(props: { group: ChatModelPickerTargetGroup; error?: boolean }) {
    return (
      <>
        {panel.window.renderRow(`state:target:${props.group.id}`, () => (
          <ChatModelCatalogState
            state={{ hasSnapshot: false, status: props.error ? "error" : "loading" }}
            hasOptions={false}
            hasSelectableOptions={false}
            errorLabel={props.group.errorLabel}
            retryTarget={
              panel.onRetry
                ? {
                    disabled: panel.disabled,
                    groupId: props.group.id,
                    onRetry: panel.onRetry!,
                  }
                : undefined
            }
          />
        ))}
        <ModelList label={props.group.label} id={`target:${props.group.id}`}>
          {null}
        </ModelList>
      </>
    );
  }

  return (
    <Show when={panel.group.completion} keyed>
      <Errored fallback={() => <TargetState group={panel.group} error />}>
        <Loading fallback={<TargetState group={panel.group} />}>
          <TargetOptions group={panel.group} />
        </Loading>
      </Errored>
    </Show>
  );
}

export function prepareChatModelPickerPanel(
  params: {
    modelOptions: ModelPickerOption[];
    selectedModelValue: string;
    selectedAgentRuntime?: string;
    targetGroups?: readonly ChatModelPickerTargetGroup[];
  },
  favorites?: {
    keys: readonly string[];
    savedKeys: readonly string[];
    opening: { keys: readonly string[]; selected: string; favoritesTab?: boolean };
  },
  modelOrder?: ReadonlyMap<string, readonly string[]>,
) {
  const defaultModelOption = params.modelOptions.find((option) => option.isDefault);
  const activeModelOption = params.modelOptions.find((option) =>
    isModelPickerOptionSelected(option, params.selectedModelValue, params.selectedAgentRuntime),
  );
  const leadingModelOption = activeModelOption ?? defaultModelOption;
  const groupProvider = modelProviderId;
  const recommendingProviders = new Set(
    params.modelOptions.filter((option) => option.recommended).map(groupProvider),
  );
  const providerGroups = new Map<
    string,
    { lead: ModelPickerOption[]; more: ModelPickerOption[] }
  >();
  for (const option of params.modelOptions) {
    const provider = groupProvider(option);
    const group = providerGroups.get(provider) ?? { lead: [], more: [] };
    if (option.isDefault) {
      group.lead.unshift(option);
    } else if (option === leadingModelOption) {
      group.lead.splice(group.lead[0]?.isDefault ? 1 : 0, 0, option);
    } else if (option.recommended || !recommendingProviders.has(provider)) {
      group.lead.push(option);
    } else {
      group.more.push(option);
    }
    providerGroups.set(provider, group);
  }
  for (const [provider, group] of providerGroups) {
    if (group.lead.length + group.more.length < 10) {
      group.lead.push(...group.more);
      group.more = [];
    } else if (!recommendingProviders.has(provider)) {
      group.more = group.lead.splice(9);
    }
  }
  const byModel = new Map(params.modelOptions.map((option) => [option.value, option]));
  const favoriteOptions = (favorites?.keys ?? [])
    .map((key) => byModel.get(key))
    .filter((option) => option !== undefined);
  const openingFavorites = (favorites?.opening.keys ?? [])
    .map((key) => byModel.get(key))
    .filter((option) => option !== undefined);
  for (const [provider, group] of providerGroups) {
    const first = [...group.lead, ...group.more].filter(
      (option) => option.isDefault || option.value === favorites?.opening.selected,
    );
    const promoted = new Set([
      ...first,
      ...openingFavorites.filter((option) => groupProvider(option) === provider),
    ]);
    group.lead = [...promoted, ...group.lead.filter((option) => !promoted.has(option))];
    group.more = group.more.filter((option) => !promoted.has(option));
    const order = modelOrder?.get(provider);
    if (order?.length) {
      const positions = new Map(order.map((ref, index) => [ref, index]));
      const rank = (option: ModelPickerOption) => positions.get(option.value) ?? order.length;
      const leadLength = group.lead.length;
      const sorted = [...group.lead, ...group.more].toSorted(
        (left, right) =>
          Number(right.isDefault) - Number(left.isDefault) || rank(left) - rank(right),
      );
      group.lead = sorted.slice(0, leadLength);
      group.more = sorted.slice(leadLength);
    }
  }
  const orderedProviderGroups = [...providerGroups];
  const leadingProvider = leadingModelOption && groupProvider(leadingModelOption);
  const activeProvider = activeModelOption && groupProvider(activeModelOption);
  let openingProvider = activeProvider;

  if (orderedProviderGroups.length > 1 && favorites?.savedKeys.some((key) => byModel.has(key))) {
    orderedProviderGroups.unshift([FAVORITES_GROUP, { lead: favoriteOptions, more: [] }]);
    if (favorites?.opening.favoritesTab) {
      openingProvider = FAVORITES_GROUP;
    }
  }
  const orderedOptions = orderedProviderGroups.flatMap(([, { lead, more }]) => [...lead, ...more]);
  const optionIndex = new Map(
    orderedProviderGroups
      .flatMap(([provider, group]) =>
        [...group.lead, ...group.more].map((option) => modelRowKey(option, provider)),
      )
      .map((key, index) => [key, index]),
  );
  const targetGroups = params.targetGroups ?? [];
  const targetOptionCount = targetGroups.reduce((count, group) => count + group.options.length, 0);
  const hasSelectableModelOptions = params.modelOptions.some((option) => !option.disabled);
  return {
    orderedProviderGroups,
    activeProvider: activeProvider ?? leadingProvider ?? orderedProviderGroups[0]?.[0],
    openingProvider: openingProvider ?? leadingProvider ?? orderedProviderGroups[0]?.[0],
    orderedOptions,
    optionIndex,
    targetGroups,
    targetOptionCount,
    hasOptions: hasModelPickerOptions(params),
    hasSelectableModelOptions,
  };
}
