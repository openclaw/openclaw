import { openClawIdUiError, type OpenClawIdErrorContext } from "../../lib/openclaw-id/ui-error.ts";
import { showToast } from "../../lib/toast.ts";

export function openDialog(open: () => Promise<unknown>, context: OpenClawIdErrorContext = "open") {
  open().catch((error: unknown) =>
    showToast({
      severity: "error",
      message: openClawIdUiError(error, context).message,
      durationMs: 12_000,
    }),
  );
}
