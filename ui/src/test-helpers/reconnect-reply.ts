import { onTestFinished } from "vitest";
import { createConnectionBootstrapCoordinator } from "../app/connection-bootstrap.ts";

export function holdReconnectReply(
  client: object,
  coordinator = createConnectionBootstrapCoordinator(),
) {
  const sessionKey = "agent:main:active";
  const pane = {};
  let runId: string | undefined = "active";
  coordinator.synchronize({ client, connected: true });
  coordinator.setForegroundRoute(sessionKey);
  coordinator.setForegroundPane(pane, { client, sessionKey, ready: true, replyRunId: () => runId });
  coordinator.prioritizeReconnect(client);
  onTestFinished(() => coordinator.reset());
  return () => {
    runId = undefined;
    coordinator.reconcileReply(pane);
  };
}
