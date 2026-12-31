import type { JSX } from "@solidjs/web";
import { createContext } from "solid-js";
import type { GatewaySessionRow } from "../api/types.ts";
import { sessionQuestions } from "../app/session-questions.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useOptionalApplication } from "../lib/reactive/context.ts";
import { projectAgents } from "../lib/reactive/domain-capabilities.ts";
import { projectOwner } from "../lib/reactive/projection.ts";
import { uiConversationMatches } from "../lib/sessions/session-key.ts";

export const HasPendingQuestion = createContext<(row: GatewaySessionRow) => boolean>(() => false);

function useQuestionMatcher() {
  const context = useOptionalApplication();
  if (!context) {
    return () => false;
  }
  const gateway = projectGateway(context.gateway);
  const agents = projectAgents(context.agents);
  const pending = projectOwner(sessionQuestions(context.gateway), (state) => state.pending);
  return (row: GatewaySessionRow) =>
    pending
      .read()
      .some((prompt) =>
        uiConversationMatches(
          { hello: gateway.read().snapshot.hello, agentsList: agents.read().agentsList },
          row.key,
          prompt.sessionKey,
          prompt.agentId,
          row.agentId,
        ),
      );
}

export function SessionQuestions(props: { children: JSX.Element }) {
  const matches = useQuestionMatcher();
  return <HasPendingQuestion value={matches}>{props.children}</HasPendingQuestion>;
}
