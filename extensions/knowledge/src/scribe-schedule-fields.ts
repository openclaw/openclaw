/** Shared "How often" radio group, "Starting from" selector, and state updater for scribe dialogs. */
import { t } from "./i18n/index.js";
import { choice, el } from "./page-dom.js";
import type { ScribeMode } from "./scribes-catalog.js";

export function statePatcher<T extends object>(state: T, changed: () => void) {
  return (patch: Partial<T>) => () => {
    Object.assign(state, patch);
    changed();
  };
}

export function renderScheduleFields<T extends string>(opts: {
  localized?: boolean;
  group: string;
  ongoingId: string;
  onceId: string;
  ongoingHint: string;
  onceHint: string;
  onMode: (mode: ScribeMode) => void;
  sinceValues: readonly T[];
  sinceLabel: (value: T) => string;
  sinceSelected: T;
  sinceFallback: T;
  sinceNote: string;
  onSince: (value: T) => void;
}) {
  const often = el("fieldset", undefined, "knowledge-choices");
  often.append(
    el("legend", opts.localized ? t("knowledge.scribeDialog.howOften") : "How often"),
    choice(
      "radio",
      opts.ongoingId,
      opts.localized ? t("knowledge.scribeDialog.keepLearning") : "Keep learning",
      opts.ongoingHint,
      false,
      () => opts.onMode("ongoing"),
      true,
      opts.group,
    ),
    choice(
      "radio",
      opts.onceId,
      opts.localized ? t("knowledge.scribeDialog.once") : "Once",
      opts.onceHint,
      false,
      () => opts.onMode("once"),
      false,
      opts.group,
    ),
  );
  const since = el("label", undefined, "knowledge-field");
  const select = el("select", undefined, "scribe-select");
  for (const value of opts.sinceValues) {
    const option = el("option", opts.sinceLabel(value));
    option.value = value;
    option.selected = value === opts.sinceSelected;
    select.append(option);
  }
  select.addEventListener("change", () => {
    opts.onSince(opts.sinceValues.find((value) => value === select.value) ?? opts.sinceFallback);
  });
  since.append(
    el("span", opts.localized ? t("knowledge.scribeDialog.startingFrom") : "Starting from"),
    select,
    el("small", opts.sinceNote),
  );
  return { often, since };
}
