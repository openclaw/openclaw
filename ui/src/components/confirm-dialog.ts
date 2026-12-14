import { presentConfirmDialog } from "./confirm-dialog-loading.tsx";
import type {
  ConfirmDialogChoice,
  ConfirmDialogChoiceOptions,
  ConfirmDialogOptions,
} from "./confirm-dialog-types.ts";

export type {
  ConfirmDialogChoice,
  ConfirmDialogChoiceOptions,
  ConfirmDialogOptions,
  ConfirmDialogSkipPreference,
} from "./confirm-dialog-types.ts";

export function showConfirmChoiceDialog(
  options: ConfirmDialogChoiceOptions,
): Promise<ConfirmDialogChoice> {
  return presentConfirmDialog(options);
}

export function showConfirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  if (
    options.skipPreference?.skipped &&
    !options.requiredAcknowledgement &&
    options.canConfirm?.() !== false
  ) {
    return Promise.resolve(true);
  }
  return presentConfirmDialog(options).then((result) => result === "confirm");
}
