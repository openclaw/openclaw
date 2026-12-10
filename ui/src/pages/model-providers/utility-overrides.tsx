import { createMemo, For } from "solid-js";
import { pathForAgentPanel } from "../../app-route-paths.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { modelCatalogRef, type AgentUtilityOverride, type ModelPickerEntry } from "./data.ts";

/** Names the agents whose own utility settings win over the default, linking to each Overview. */
export function UtilityOverrides(props: {
  overrides: AgentUtilityOverride[];
  models: ModelPickerEntry[];
  basePath: string;
  onOpen: (agentId: string) => void;
}) {
  const modelLabels = createMemo(() => {
    // A saved picker alias or account pin is not a catalog name for another agent's selection.
    const catalog = props.models.filter((model) => model.selectionRef === undefined);
    const labels = new Map<string, string>();
    for (const group of Map.groupBy(catalog, (model) => model.name.trim().toLowerCase()).values()) {
      for (const model of group) {
        const ref = modelCatalogRef(model);
        const name = model.name.trim();
        if (name && name !== ref) {
          labels.set(ref, group.length > 1 ? `${name} (${ref})` : name);
        }
      }
    }
    return labels;
  });
  const modelLabel = (ref: string) => modelLabels().get(ref) ?? ref;
  const selection = (entry: AgentUtilityOverride) =>
    [
      entry.model === undefined
        ? t("modelProviders.defaults.utilityOverrideDefaultModel")
        : modelLabel(entry.model) || t("modelProviders.defaults.disabled"),
      ...(entry.fallbacks.length
        ? [
            t("modelProviders.defaults.utilityOverrideFallbacks", {
              models: entry.fallbacks.map(modelLabel).join(", "),
            }),
          ]
        : []),
    ].join(" · ");
  return (
    <span>
      {t("modelProviders.defaults.utilityOverridesTitle")}
      <For each={props.overrides}>
        {(entry) => (
          <span data-agent-id={entry.agentId}>
            <br />
            <a
              class="model-providers__agent-link"
              href={pathForAgentPanel(entry.agentId, null, props.basePath)}
              onClick={(event) => handleNavigationClick(event, () => props.onOpen(entry.agentId))}
            >
              {entry.label}
            </a>
            {`: ${selection(entry)}`}
          </span>
        )}
      </For>
      <br />
      {t("modelProviders.defaults.utilityOverridesOthers")}
    </span>
  );
}
