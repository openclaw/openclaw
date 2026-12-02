import type { ModelCatalogEntry } from "../../../api/types.ts";
import type { ProviderPresentation } from "../../../components/provider-icon-data.ts";
import { t } from "../../../i18n/index.ts";
import { registerModelControlsEnglish } from "../../../i18n/locales/en-model-controls.ts";
import { formatContextTokenCapacity } from "../../../lib/format.ts";
import { compactModelName, compactModelNames } from "../../../lib/model-compact-name.ts";
import type { ChatContextWindowControlParams } from "./chat-context-window-control.tsx";

registerModelControlsEnglish();

export type ChatModelPickerOption = {
  /** Admitted from the scoped catalog, not synthesized to show or clear a saved model. */
  catalogBacked?: true;
  /** Unabridged name for exact search, regardless of the display label. */
  catalogName?: string;
  /** Configured provider branding from the admitted catalog row. */
  presentation?: ProviderPresentation;
  agentRuntimeId?: string;
  /** Null is an unknown configured base; undefined is an ordinary model-only row. Both clear a prior pin. */
  agentRuntime?: string | null;
  /** Only explicit alternatives pin a runtime; configured base rows follow current routing. */
  runtimeOverride?: string;
  commitValue: string;
  contextTokens?: number;
  contextWindow?: number;
  disabled?: boolean;
  unavailableReason?: ModelCatalogEntry["unavailableReason"];
  unavailableUntil?: number;
  isDefault: boolean;
  label: string;
  provider: string;
  /** Hosted-catalog recommendation; the rest of its provider collapses under "All models". */
  recommended?: boolean;
  supportsTools?: boolean;
  value: string;
};

export function modelCooldownDeadline(
  options: readonly ChatModelPickerOption[],
): number | undefined {
  return options.reduce<number | undefined>((soonest, option) => {
    const until = option.unavailableUntil;
    return until === undefined ? soonest : Math.min(soonest ?? until, until);
  }, undefined);
}

export function modelPickerOptionKey(option: ChatModelPickerOption): string {
  return JSON.stringify([option.value, option.agentRuntime ?? null]);
}

export const FAVORITES_GROUP = "$favorites";
export const modelRowKey = (option: ChatModelPickerOption, provider: string) =>
  `${provider === FAVORITES_GROUP ? "favorite:" : ""}${modelPickerOptionKey(option)}`;

export function isModelPickerOptionSelected(
  option: ChatModelPickerOption,
  value: string,
  agentRuntime?: string,
): boolean {
  return (
    (option.value === value || (option.isDefault && value === "")) &&
    (option.agentRuntime === undefined || (option.agentRuntime ?? undefined) === agentRuntime)
  );
}

export function formatModelContextMeta(
  option: ChatModelPickerOption,
  translate: typeof t = t,
): string {
  const active = option.contextTokens;
  const maximum = option.contextWindow;
  if (active && maximum && active < maximum) {
    return translate("chat.modelControls.contextActiveAndMax", {
      active: formatContextTokenCapacity(active, 0),
      maximum: formatContextTokenCapacity(maximum, 0),
    });
  }
  const capacity = active || maximum;
  return capacity ? formatContextTokenCapacity(capacity, 0) : "";
}

/** Owners omit completed empty groups; a published group has rows or an active receipt. */
export type ChatModelPickerTargetGroup = {
  errorLabel: string;
  id: string;
  label: string;
  /** Accepted rows stay synchronous for search, shortcuts, and account offsets. */
  options: readonly { label: string; value: string }[];
  /** The box keys the boundary without unwrapping its promise outside Loading. */
  completion: { promise: Promise<ChatModelPickerTargetGroup["options"]> };
};

/**
 * A row drops the provider name only when its group heading already shows that exact
 * name; otherwise the model keeps its full display name.
 */
export function formatModelLabel(label: string, groupLabel: string | undefined): string {
  if (!groupLabel) {
    return label;
  }
  const lowerLabel = label.toLowerCase();
  const heading = groupLabel.toLowerCase();
  if (lowerLabel.startsWith(`${heading} `)) {
    return label.slice(heading.length + 1);
  }
  // A catalog name that repeats the heading as a trailing "(Provider)" reads twice.
  const suffix = ` (${heading})`;
  return lowerLabel.endsWith(suffix) ? label.slice(0, label.length - suffix.length) : label;
}

export type ChatModelPickerOptionProps = {
  rowKey?: string;
  /** Heading of the provider group that shows this row; Favorites shows none. */
  groupLabel?: string;
  /** Visible name beside the row's maker mark; the accessible name stays full. */
  compactLabel?: string;
  favorite?: { selected: boolean; disabled: boolean; onToggle: (event: MouseEvent) => void };
  reorder?: {
    disabled: boolean;
    dragging: boolean;
    indicator?: "before" | "after";
    onDragStart: (event: DragEvent) => void;
    onDragEnd: () => void;
    onDragOver: (event: DragEvent & { currentTarget: HTMLElement }) => void;
    onDragLeave: (event: DragEvent) => void;
    onDrop: (event: DragEvent & { currentTarget: HTMLElement }) => void;
    onMove: (offset: number) => void;
  };
  contextWindow?: ChatContextWindowControlParams;
  hideCooldown?: boolean;
  sessionKey?: string;
  disabled: boolean;
  entry: ChatModelPickerOption;
  index: number;
  selectedModelValue: string;
  selectedAgentRuntime?: string;
  sessionModelPinned: boolean;
  onSelect: (entry: ChatModelPickerOption, event: MouseEvent) => void;
};

export type ChatModelPickerTargetOptionProps = {
  disabled: boolean;
  entry: ChatModelPickerTargetGroup["options"][number];
  groupId: string;
  groupLabel: string;
  index: number;
  onSelect: (groupId: string, value: string, event: MouseEvent) => void;
};

export const modelProviderId = (option: ChatModelPickerOption) =>
  option.provider === "claude-cli" ? "anthropic" : option.provider;

/** Rows and the trigger draw the provider's own mark; a configured icon may stand for anyone. */
const modelMaker = (option: ChatModelPickerOption) =>
  option.presentation?.providerIcon ? undefined : modelProviderId(option);

export function compactModelOptionName(option: ChatModelPickerOption, label: string) {
  return compactModelName(label, option.value, modelMaker(option));
}

export function prepareChatModelPickerPanel(
  params: {
    modelOptions: ChatModelPickerOption[];
    selectedModelValue: string;
    selectedAgentRuntime?: string;
    targetGroups?: readonly ChatModelPickerTargetGroup[];
  },
  favorites?: {
    keys: readonly string[];
    opening: { keys: readonly string[]; selected: string; favoritesTab?: boolean };
  },
) {
  const defaultModelOption = params.modelOptions.find((option) => option.isDefault);
  const activeModelOption = params.modelOptions.find((option) =>
    isModelPickerOptionSelected(option, params.selectedModelValue, params.selectedAgentRuntime),
  );
  const leadingModelOption = activeModelOption ?? defaultModelOption;
  const groupProvider = modelProviderId;
  // Default restores inheritance; it stays ahead of ranked model choices. When a
  // provider recommends models, they follow, and the rest collapse under "All models".
  const recommendingProviders = new Set(
    params.modelOptions.filter((option) => option.recommended).map(groupProvider),
  );
  const providerGroups = new Map<
    string,
    { lead: ChatModelPickerOption[]; more: ChatModelPickerOption[] }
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
  // Small provider lists need no disclosure, whether ranked or not.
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
  // Keep provider rows steady under the pointer; the Favorites group stays live.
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
  }
  const orderedProviderGroups = [...providerGroups];
  const leadingProvider = leadingModelOption && groupProvider(leadingModelOption);
  const activeProvider = activeModelOption && groupProvider(activeModelOption);
  let openingProvider = activeProvider;

  if (favoriteOptions.length && orderedProviderGroups.length > 1) {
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
  // Every row shows its provider's mark; names compact against everything the panel can show.
  const rows = orderedProviderGroups.flatMap(([provider, group]) =>
    [...group.lead, ...group.more].map((option) => ({
      key: modelRowKey(option, provider),
      option,
    })),
  );
  const compact = compactModelNames(
    rows.map(({ option }) => ({
      name: option.label,
      modelId: option.value,
      maker: modelMaker(option),
    })),
  );
  const compactLabels = new Map(
    rows.flatMap(({ key, option }, index) =>
      compact[index] === option.label.trim() ? [] : [[key, compact[index]!] as const],
    ),
  );
  const targetGroups = params.targetGroups ?? [];
  const targetOptionCount = targetGroups.reduce((count, group) => count + group.options.length, 0);
  const hasOptions = params.modelOptions.length > 0 || targetGroups.length > 0;
  const hasSelectableModelOptions = params.modelOptions.some((option) => !option.disabled);
  return {
    orderedProviderGroups,
    compactLabels,
    activeProvider: activeProvider ?? leadingProvider ?? orderedProviderGroups[0]?.[0],
    openingProvider: openingProvider ?? leadingProvider ?? orderedProviderGroups[0]?.[0],
    orderedOptions,
    optionIndex,
    targetGroups,
    targetOptionCount,
    hasOptions,
    hasSelectableModelOptions,
  };
}
