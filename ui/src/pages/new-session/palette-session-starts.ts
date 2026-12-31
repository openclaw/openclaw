import { t } from "../../i18n/index.ts";
import { registerCommandPaletteEnglish } from "../../i18n/locales/en-command-palette.ts";
import { showToast } from "../../lib/toast.ts";
import type { NewSessionDraft } from "./draft.ts";
import type { NewSessionRouteData } from "./location.ts";

registerCommandPaletteEnglish();

const MAX_FAILED_STARTS = 8;

export class PaletteDraftSlot {
  readonly draft: NewSessionDraft;
  accepted = false;
  running = false;
  scope: unknown;

  constructor(
    public data: NewSessionRouteData,
    createDraft: (slot: PaletteDraftSlot) => NewSessionDraft,
  ) {
    this.draft = createDraft(this);
  }
}

export class PaletteReleasedStarts {
  private readonly starts = new Set<PaletteDraftSlot>();

  constructor(private readonly readScope: () => unknown) {}

  adopt(slot: PaletteDraftSlot) {
    slot.running = true;
    slot.scope = this.readScope();
    this.starts.add(slot);
  }

  observe(slot: PaletteDraftSlot) {
    if (!this.starts.has(slot)) {
      return;
    }
    const { submission } = slot.draft;
    if (submission.submitting) {
      slot.running = true;
      return;
    }
    if (!slot.running) {
      return;
    }
    slot.running = false;
    if (slot.scope !== this.readScope()) {
      this.retire(slot);
      return;
    }
    const error =
      submission.error ??
      (submission.submissionOutcomeUnknown ? submission.submitDisabledReason() : undefined);
    if (slot.accepted || !error) {
      this.retire(slot);
      return;
    }
    const failed = [...this.starts].filter((start) => start !== slot && !start.running);
    failed
      .slice(0, Math.max(0, failed.length + 1 - MAX_FAILED_STARTS))
      .forEach((start) => this.retire(start));
    showToast({
      placement: "top-right",
      severity: "error",
      message: t("palette.startFailed", { error }),
      actionLabel: t("palette.tryAgain"),
      actionPrimary: true,
      onAction: () => this.retry(slot),
    });
  }

  retry(slot: PaletteDraftSlot) {
    if (
      this.starts.has(slot) &&
      slot.scope === this.readScope() &&
      !slot.draft.submission.submitting
    ) {
      void slot.draft.submission.submit(undefined, true);
    }
  }

  synchronize() {
    this.starts.forEach((slot) => slot.draft.synchronize());
  }

  settled() {
    this.starts.forEach((slot) => slot.draft.submission.synchronizeSubmission());
  }

  discard() {
    [...this.starts].forEach((slot) => this.retire(slot));
  }

  private retire(slot: PaletteDraftSlot) {
    this.starts.delete(slot);
    queueMicrotask(() => slot.draft.disconnect());
  }
}
