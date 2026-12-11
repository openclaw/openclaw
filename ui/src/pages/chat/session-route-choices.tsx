import { parseControlUiFocusLocation } from "@openclaw/session-url-contract";
import { createMemo, For, onSettled } from "solid-js";
import { sessionRefFromPath } from "../../app-session-route-paths.ts";
import { normalizeAgentLabel } from "../../lib/agents/display.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { projectAgents } from "../../lib/reactive/domain-capabilities.ts";
import { listen } from "../../lib/reactive/listener.ts";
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
  const focusLinks = new Map<string, HTMLAnchorElement>();
  onSettled(() => {
    if (!props.focusDocument || !window.navigation) {
      return undefined;
    }
    const restoreChoice = () => {
      const activation = window.navigation.activation;
      if (
        activation?.navigationType !== "traverse" ||
        activation.from?.index !== activation.entry.index + 1 ||
        !activation.from.url ||
        document.activeElement !== document.body
      ) {
        return;
      }
      const choice: unknown = activation.entry.getState();
      const source = parseControlUiFocusLocation(new URL(activation.from.url), app.basePath);
      if (source?.status !== "valid" || source.target.kind !== "dashboard") {
        return;
      }
      const session = sessionRefFromPath(source.target.route.pathname, app.basePath);
      if (session?.kind === "short" && choice === `${session.agentId}/${session.shortId}`) {
        focusLinks.get(choice)?.focus();
      }
    };
    restoreChoice();
    return listen(window, "pageshow", (event) => {
      if (event.persisted) {
        restoreChoice();
      }
    });
  });
  return (
    <For each={props.candidates}>
      {(candidate) => {
        const focusChoice =
          "agentId" in candidate ? `${candidate.agentId}/${candidate.idPrefix}` : undefined;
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
          <p
            class={props.focusDocument ? "board-document__choice" : undefined}
            role={props.focusDocument ? "listitem" : undefined}
          >
            <a
              href={candidate.href}
              ref={(link) => {
                if (props.focusDocument && focusChoice) {
                  focusLinks.set(focusChoice, link);
                }
              }}
              onClick={(event) => {
                if (
                  props.focusDocument &&
                  focusChoice &&
                  event.button === 0 &&
                  !event.defaultPrevented &&
                  !event.altKey &&
                  !event.ctrlKey &&
                  !event.metaKey &&
                  !event.shiftKey
                ) {
                  window.navigation?.updateCurrentEntry({ state: focusChoice });
                }
              }}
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
