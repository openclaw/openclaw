import type { JSX } from "@solidjs/web";

export type ConfirmDialogSkipPreference = {
  label?: string;
  skipped: boolean;
  remember: () => void;
};

export type ConfirmDialogOptions = {
  title: string;
  message: string;
  details?: string | (() => JSX.Element);
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  compact?: boolean;
  signal?: AbortSignal;
  skipPreference?: ConfirmDialogSkipPreference;
  requiredAcknowledgement?: string;
  canConfirm?: () => boolean;
};

export type ConfirmDialogChoiceOptions = ConfirmDialogOptions & {
  alternativeLabel: string;
  groupChoicesOnMobile?: boolean;
};
export type ConfirmDialogChoice = "confirm" | "alternative" | null;
