import { createEffect, createMemo, lazy, Loading, Show } from "solid-js";
import { createApplicationAgent } from "../../app/create-agent.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { createAgentsPageState } from "./agents-page-state.ts";
import type { AgentsRouteData } from "./route.ts";
import { Agents } from "./view.tsx";

const AgentCreateDialog = lazy(() => import("../../components/agent-create-dialog.tsx"), {
  export: "AgentCreateDialog",
});

export function AgentsPage(props: { routeData?: AgentsRouteData }) {
  const context = useApplication();
  const state = createAgentsPageState(context);
  // Route receipts retarget requests before the owner starts at settle.
  createEffect(
    () => props.routeData,
    (routeData) => state.setRouteData(routeData),
  );
  const viewProps = createMemo(() => ({
    ...state.read(),
  }));
  return (
    <openclaw-agents-page>
      <Agents {...viewProps()} />
      <Show when={state.creating() && viewProps().access.canCreateAgent}>
        <Loading>
          <AgentCreateDialog
            context={context}
            onCancel={state.closeCreateDialog}
            onCreate={(identity) => {
              state.closeCreateDialog();
              void createApplicationAgent(context, identity);
            }}
          />
        </Loading>
      </Show>
    </openclaw-agents-page>
  );
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-agents-page": HTMLAttributes<HTMLElement>;
    }
  }
}
