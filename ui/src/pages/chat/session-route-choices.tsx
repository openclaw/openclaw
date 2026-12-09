import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { createMemo, For, onSettled } from "solid-js";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { shouldHandleNavigationClick } from "../../lib/navigation-click.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectAgents } from "../../lib/reactive/domain-capabilities.ts";
import type { SessionRouteCandidate } from "./session-route-data.ts";

export function SessionRouteChoices(props: {
  candidates: SessionRouteCandidate[];
  focusDocument?: boolean;
}) {
  const app = useApplication();
  const agents = projectAgents(app.agents);
  // A focus document has no shell roster lifecycle. Never start one just for attribution.
  const roster = () =>
    props.focusDocument && !app.agents.state.agentsList
      ? undefined
      : agents.read().agentsList?.agents;
  const returnThreadId = asOptionalRecord(window.history.state)?.openclawCatalogChoiceThreadId;
  return (
    <For each={props.candidates}>
      {(candidate) => {
        const catalogThreadId = "catalogLabel" in candidate ? candidate.idPrefix : undefined;
        let link: HTMLAnchorElement | undefined;
        if (catalogThreadId && catalogThreadId === returnThreadId) {
          onSettled(() => {
            const [navigation] = window.performance.getEntriesByType("navigation");
            if (
              navigation &&
              "type" in navigation &&
              navigation.type === "back_forward" &&
              link?.isConnected &&
              link.ownerDocument.activeElement === link.ownerDocument.body
            ) {
              link.focus({ preventScroll: true });
            }
          });
        }
        const label = createMemo(() => {
          if ("catalogLabel" in candidate) {
            return candidate.catalogLabel;
          }
          const rows = roster();
          const agent = rows?.find((row) => row.id === candidate.agentId);
          if (!agent) {
            return candidate.agentId;
          }
          const name = normalizeAgentLabel(agent);
          return name !== agent.id &&
            rows?.some((row) => row.id !== agent.id && normalizeAgentLabel(row) === name)
            ? `${name} (${agent.id})`
            : name;
        });
        return (
          <p class={props.focusDocument ? "board-document__choice" : undefined}>
            <a
              ref={(element) => {
                link = element;
              }}
              href={candidate.href}
              onClick={
                catalogThreadId
                  ? (event) => {
                      if (shouldHandleNavigationClick(event)) {
                        window.history.replaceState(
                          {
                            ...asOptionalRecord(window.history.state),
                            openclawCatalogChoiceThreadId: catalogThreadId,
                          },
                          "",
                        );
                      }
                    }
                  : undefined
              }
              title={props.focusDocument ? candidate.displayName : undefined}
              aria-label={
                "catalogLabel" in candidate
                  ? `${candidate.displayName} · ${candidate.catalogLabel} · ${candidate.idPrefix}`
                  : undefined
              }
            >
              {candidate.displayName}
            </a>
            {!props.focusDocument && <br />}
            <small>
              <span title={"agentId" in candidate ? candidate.agentId : label()}>{label()}</span>
              <span aria-hidden="true"> · </span>
              <span>{candidate.idPrefix}</span>
            </small>
          </p>
        );
      }}
    </For>
  );
}
