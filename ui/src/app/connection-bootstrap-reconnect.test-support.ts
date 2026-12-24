import { onTestFinished, vi } from "vitest";
import {
  type ConnectionBootstrapCoordinator,
  createConnectionBootstrapCoordinator,
} from "./connection-bootstrap.ts";

type ForegroundPane = NonNullable<
  Parameters<ConnectionBootstrapCoordinator["setForegroundPane"]>[1]
>;

export function prioritizeChatReconnect(
  host: { sessionKey: string },
  client: object,
  reply: Pick<ForegroundPane, "replyRunId" | "replyScope" | "unattemptedSend"> & {
    sessionKey?: string;
  },
) {
  const coordinator = createConnectionBootstrapCoordinator();
  onTestFinished(() => coordinator.reset());
  const { sessionKey, ...callbacks } = reply;
  coordinator.setForegroundRoute(sessionKey ?? host.sessionKey);
  coordinator.setForegroundPane(host, {
    sessionKey: sessionKey ?? host.sessionKey,
    client,
    ready: true,
    replyHost: host,
    ...callbacks,
  });
  coordinator.prioritizeReconnect(client);
  return coordinator;
}

export function queueBackgroundRead(coordinator: ConnectionBootstrapCoordinator, key: string) {
  const read = vi.fn(async () => {});
  const background = coordinator.run(key, read, { background: true });
  return { read, background };
}
