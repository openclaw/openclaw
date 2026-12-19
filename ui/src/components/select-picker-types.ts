import type { JSX } from "@solidjs/web";
import type { IconName } from "./icon-data.ts";

export type PickerOption = {
  value: string;
  label: string;
  labelSuffix?: string;
  badgeText?: string;
  description?: string;
  labelStyle?: string;
  disabled?: boolean;
};

export type PickerGroup = { id: string; label: string; leading?: JSX.Element };
export type PickerInteractionHandle = {
  trigger: HTMLButtonElement;
  surface: HTMLDivElement;
  open: () => boolean;
  toggle: () => void;
};
export type PickerFocusHandle = {
  trigger: HTMLButtonElement;
  elements(): readonly HTMLElement[];
};
export type PickerParams<Option extends PickerOption> = {
  id?: string;
  label: string;
  value: string | null;
  options: readonly Option[];
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  className?: string;
  title?: string;
  placement?: "top" | "bottom";
  variant?: "submenu";
  sheet?: boolean;
  phoneSheet?: boolean;
  searchable?: boolean | "always";
  windowed?: (visibleOptions: readonly Option[]) => JSX.Element;
  searchPlaceholder?: string;
  groupBy?: (option: Option) => PickerGroup | undefined;
  showOptionTooltips?: boolean;
  triggerIcon?: IconName;
  showSelectedDescription?: boolean;
  onOpen?: () => void;
  focusRef?: (handle: PickerFocusHandle) => void;
  interactionRef?: (handle: PickerInteractionHandle | undefined) => void;
  onChange: (value: string) => void;
  onChangeTarget?: (value: string, select: HTMLElement) => void;
  renderLeading?: (option: Option) => JSX.Element;
};
