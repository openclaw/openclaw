import { t } from "./i18n/index.js";
import { el } from "./page-dom.js";
import {
  suppliedDefaults,
  type ScribeDefinition,
  type SuppliedOptions,
} from "./scribes-catalog.js";

export function suppliedFields(
  scribe: ScribeDefinition,
  changed: () => void,
  initial = suppliedDefaults(scribe.supplied),
  schedule = "",
) {
  const choices = { ...initial.choices };
  const nodes: HTMLElement[] = [];
  if (scribe.supplied) {
    const from = el("div", undefined, "knowledge-field");
    from.append(
      el("span", t("knowledge.scribes.facts.follows")),
      el(
        "span",
        t("knowledge.scribes.suppliedSkill", {
          skill: scribe.skill,
          plugin: scribe.supplied.plugin,
        }),
      ),
    );
    const extra = scribe.supplied.tools.slice(3);
    const tools = el("div", undefined, "knowledge-field");
    tools.append(
      el("span", t("knowledge.scribes.facts.tools")),
      el(
        "span",
        extra.length
          ? t("knowledge.scribes.suppliedTools", {
              plugin: scribe.supplied.plugin,
              tools: extra.join(", "),
            })
          : t("knowledge.scribes.suppliedToolsOnly", { plugin: scribe.supplied.plugin }),
      ),
    );
    nodes.push(from, tools);
  }
  if (schedule) {
    const often = el("div", undefined, "knowledge-field");
    often.append(el("span", t("knowledge.scribeDialog.howOften")), el("span", schedule));
    nodes.push(often);
  }
  const which = el("div");
  for (const setting of scribe.supplied?.settings ?? []) {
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
    mode: () => "ongoing" as const,
    valid: () => true,
    options: (): SuppliedOptions => ({
      choices: { ...choices },
      ...(initial.schedule && { schedule: initial.schedule }),
    }),
  };
}
