import type { GatewaySessionRow } from "../../api/types.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { readChatSessionActionAccess } from "./chat-session-action-access.ts";

export function readSubagentStop(snapshot: ApplicationGatewaySnapshot, session: GatewaySessionRow) {
  const client = snapshot.client;
  const runId =
    isSessionRunStateActive(session) && session.activeRunIds?.length === 1
      ? session.activeRunIds[0]
      : undefined;
  const access = readChatSessionActionAccess(snapshot, true, {
    session,
    sessionAbortable: true,
  }).abort;
  const stop =
    client && runId && access.allowed
      ? async (refresh: () => void, stops: Map<string, string>) => {
          stops.set(runId, session.key);
          const result = await requestChatAbort(client, {
            sessionKey: session.key,
            agentId: session.agentId,
            runId,
            sessionAbortable: true,
          });
          if (!result.ok || result.noActiveRun) {
            stops.delete(runId);
          }
          if (result.ok) {
            refresh();
          }
          return result;
        }
      : undefined;
  return { access, runId, stop };
}
