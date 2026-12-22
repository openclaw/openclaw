import type { ProviderAuthFailureReason } from "../plugins/provider-auth-failure.js";

export type WizardSelectOption<T = string> = {
  value: T;
  label: string;
  hint?: string;
};

export type WizardPromptNavigation = {
  canGoBack?: boolean;
  canGoForward?: boolean;
};

export type WizardSelectParams<T = string> = {
  message: string;
  options: Array<WizardSelectOption<T>>;
  initialValue?: T;
  searchable?: boolean;
  navigation?: WizardPromptNavigation;
};

export type WizardMultiSelectParams<T = string> = {
  message: string;
  options: Array<WizardSelectOption<T>>;
  initialValues?: T[];
  searchable?: boolean;
  navigation?: WizardPromptNavigation;
};

type WizardTextParams = {
  message: string;
  initialValue?: string;
  placeholder?: string;
  validate?: (value: string) => string | undefined;
  signal?: AbortSignal;
  sensitive?: boolean;
  navigation?: WizardPromptNavigation;
};

type WizardConfirmParams = {
  message: string;
  initialValue?: boolean;
  layout?: "inline" | "vertical";
  navigation?: WizardPromptNavigation;
};

export type WizardProgress = {
  update: (message: string, reason?: ProviderAuthFailureReason) => void;
  stop: (message?: string) => void;
};

export const DEVICE_CODE_PHISHING_WARNING =
  "Continue only if you started this sign-in yourself. If a website or another person gave you this code, cancel.";

type WizardDeviceCodeParams = {
  title: string;
  code: string;
  expiresInMinutes?: number;
  message?: string;
};

export type WizardPrompter = {
  cancel?: (message: string) => never;
  intro: (title: string) => Promise<void>;
  outro: (message: string) => Promise<void>;
  note: (message: string, title?: string) => Promise<void>;
  deviceCode?: (params: WizardDeviceCodeParams) => Promise<void>;
  /** Present plain text; optional notices can be dismissed without cancelling the operation. */
  plain?: (message: string, options?: { optional?: boolean }) => Promise<void>;
  select: <T>(params: WizardSelectParams<T>) => Promise<T>;
  multiselect: <T>(params: WizardMultiSelectParams<T>) => Promise<T[]>;
  text: (params: WizardTextParams) => Promise<string>;
  /** Present nonessential text input without requiring it to complete the operation. */
  optionalText?: (params: WizardTextParams) => Promise<string>;
  confirm: (params: WizardConfirmParams) => Promise<boolean>;
  progress: (label: string) => WizardProgress;
  openUrl?: (url: string) => Promise<void>;
  disableBackNavigation?: () => void;
};

export class WizardCancelledError extends Error {
  constructor(message = "wizard cancelled") {
    super(message);
    this.name = "WizardCancelledError";
  }
}

export class WizardNavigationError extends Error {
  constructor(readonly direction: "back" | "forward") {
    super(`wizard navigate ${direction}`);
    this.name = "WizardNavigationError";
  }
}
