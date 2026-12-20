import { readSessionMethodAccess } from "../lib/session-method-access.ts";
import { resolveSessionNavigationAgentId } from "../lib/sessions/route-navigation.ts";
import { completeInitialSessionTurn } from "../pages/new-session/initial-session-turn-handoff.ts";
import { StartedSessionNavigation } from "../pages/new-session/started-session-navigation.ts";
import type { ApplicationContext } from "./context.ts";

/**
 * Ask OpenClaw: starts an ordinary session on the current agent with the question already sent,
 * then opens it. The session has the same tools, approvals and transcript as any other chat.
 */
export async function askOpenClaw(
  context: ApplicationContext,
  question: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const client = context.gateway.snapshot.client;
  if (!client || !isCurrent()) {
    return;
  }
  const agentId = resolveSessionNavigationAgentId(context);
  const access = readSessionMethodAccess(context.gateway.snapshot, {
    method: "sessions.create",
    params: { agentId },
    sessionScope: true,
  });
  if (!access.allowed) {
    throw new Error(access.reason);
  }
  const result = await context.sessions.createResult({ agentId, message: question });
  if (!result) {
    return;
  }
  const current = () => isCurrent() && context.gateway.snapshot.client === client;
  await completeInitialSessionTurn({
    context,
    client,
    agentId,
    result,
    turn: { text: question, attachments: [], createdAt: Date.now() },
    navigation: new StartedSessionNavigation(),
    instant: undefined,
    isCurrent: current,
    clearDraft: async () => {},
    completeInBackground: () => false,
    finishNavigation: () => {},
  });
}
