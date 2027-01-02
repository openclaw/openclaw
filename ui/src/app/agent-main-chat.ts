import { sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import {
  buildAgentMainSessionKey,
  resolveUiConfiguredMainKey,
  resolveUiDefaultAgentId,
} from "../lib/sessions/session-key.ts";
import { selectApplicationSession } from "./agent-selection.ts";
import type { ApplicationContext } from "./context.ts";

export function openAgentMainChat(context: ApplicationContext, agentId: string) {
  const mainKey =
    resolveUiConfiguredMainKey({
      agentsList: context.agents.state.agentsList,
      hello: context.gateway.snapshot.hello,
    }) ?? "main";
  const sessionKey = buildAgentMainSessionKey({ agentId, mainKey });
  const target = sessionNavigationTarget({
    context,
    face: "chat",
    sessionKey,
    agentId,
  });
  selectApplicationSession({
    selection: context.agentSelection,
    gateway: context.gateway,
    sessionKey,
    agentId,
  });
  context.navigate("chat", target.options);
}

export function openDefaultAgentMainChat(context: ApplicationContext) {
  openAgentMainChat(
    context,
    resolveUiDefaultAgentId({
      agentsList: context.agents.state.agentsList,
      hello: context.gateway.snapshot.hello,
    }),
  );
}
