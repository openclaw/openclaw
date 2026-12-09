/** The start dialog choices of a scribe another plugin supplies: how often, and each of its settings. */
import { t } from "./i18n/index.js";
import { choice, el } from "./page-dom.js";
import {
  suppliedDefaults,
  type ScribeDefinition,
  type ScribeMode,
  type SuppliedOptions,
} from "./scribes-catalog.js";

/**
 * "How often" when the scribe runs both once and ongoing, then one list per setting, from
 * `initial` options when given. Labels come from the plugin; the page only lays them out.
 */
export function suppliedFields(
  scribe: ScribeDefinition,
  changed: () => void,
  initial = suppliedDefaults(scribe.supplied),
) {
  const supplied = scribe.supplied;
  let mode: ScribeMode = scribe.modes[0]!;
  const choices = { ...initial.choices };
  const nodes: HTMLElement[] = [];
  const which = el("div");
  if (scribe.modes.length > 1) {
    const often = el("fieldset", undefined, "knowledge-choices");
    often.append(el("legend", t("knowledge.scribeDialog.howOften")));
    for (const value of scribe.modes) {
      often.append(
        choice(
          "radio",
          `scribe-supplied-${value}`,
          t(
            value === "ongoing"
              ? "knowledge.scribeDialog.keepLearning"
              : "knowledge.scribeDialog.once",
          ),
          value === "ongoing"
            ? t("knowledge.scribeDialog.supplied.ongoingHint", {
                schedule: supplied?.schedule?.words ?? "",
              })
            : t("knowledge.scribeDialog.supplied.onceHint"),
          false,
          () => {
            mode = value;
            changed();
          },
          value === mode,
          "scribe-supplied-often",
        ),
      );
    }
    nodes.push(often);
  }
  for (const setting of supplied?.settings ?? []) {
    const field = el("label", undefined, "knowledge-field");
    const select = el("select", undefined, "scribe-select");
    for (const option of setting.choices) {
      const node = el("option", option.label);
      node.value = option.value;
      node.selected = option.value === (choices[setting.id] ?? setting.default);
      select.append(node);
    }
    select.addEventListener("change", () => {
      choices[setting.id] = select.value;
      changed();
    });
    field.append(el("span", setting.label), select);
    which.append(field);
  }
  nodes.push(which);
  return {
    nodes,
    which,
    mode: () => mode,
    valid: () => true,
    options: (): SuppliedOptions => ({
      choices: { ...choices },
      ...(initial.schedule && { schedule: initial.schedule }),
    }),
  };
}
