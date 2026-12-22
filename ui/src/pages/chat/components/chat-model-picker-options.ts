import type { ModelCatalogEntry } from "../../../api/types.ts";
import type { ProviderPresentation } from "../../../components/provider-icon-data.ts";
import { compactModelName } from "../../../lib/model-compact-name.ts";
import type { ChatContextWindowControlParams } from "./chat-context-window-control.tsx";

export type ChatModelPickerOption = {
  catalogBacked?: true;
  catalogName?: string;
  presentation?: ProviderPresentation;
  /** The model's maker (modelMakerIconHint), for its icon when the provider has none. Presentation only. */
  family?: string;
  agentRuntimeId?: string;
  agentRuntime?: string | null;
  runtimeOverride?: string;
  commitValue: string;
  contextTokens?: number;
  contextWindow?: number;
  disabled?: boolean;
  unavailableReason?: ModelCatalogEntry["unavailableReason"];
  unavailableUntil?: number;
  isDefault: boolean;
  resetsHiddenModel?: boolean;
  label: string;
  provider: string;
  recommended?: boolean;
  supportsAudio?: boolean;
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

export type ChatModelPickerTargetGroup = {
  errorLabel: string;
  id: string;
  label: string;
  options: readonly { label: string; value: string }[];
  completion: { promise: Promise<ChatModelPickerTargetGroup["options"]> };
};

export function hasModelPickerOptions(params: {
  modelOptions: readonly ChatModelPickerOption[];
  targetGroups?: readonly ChatModelPickerTargetGroup[];
}): boolean {
  return params.modelOptions.length > 0 || Boolean(params.targetGroups?.length);
}

export type ChatModelPickerOptionProps = {
  rowKey?: string;
  groupLabel?: string;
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

const modelMaker = (option: ChatModelPickerOption) =>
  option.presentation?.providerIcon ? undefined : modelProviderId(option);

export function compactModelOptionName(option: ChatModelPickerOption, label: string) {
  return compactModelName(label, option.value, modelMaker(option));
}
