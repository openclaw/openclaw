import { vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  type createConnectionBootstrapCoordinator,
  releasePendingReconnectReply,
} from "../../app/connection-bootstrap.ts";
import { createGatewayHarness, type createConfigCapabilityHarness } from "./config-test-harness.ts";
import { makeSnapshot } from "./config-write.test-support.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

type ConfigRequest = Parameters<typeof createConfigCapabilityHarness>[0];

function backgroundGateway(request: ConfigRequest) {
  const auth = { role: "operator", scopes: ["operator.read"] };
  const client = { request, auth } as unknown as GatewayBrowserClient;
  const { gateway, publish } = createGatewayHarness(client);
  const tasks: Array<() => Promise<void>> = [];
  const enqueue = (task: () => Promise<void>) =>
    new Promise<void>((resolve, reject) => {
      tasks.push(() => task().then(resolve, reject));
    });
  return { auth, client, gateway, publish, tasks, enqueue };
}

export function createQueuedConfig<Request extends ConfigRequest>(
  request: Request,
  current: () => Record<string, unknown> | null = () => null,
) {
  const { auth, client, gateway, publish, tasks, enqueue } = backgroundGateway(request);
  const scheduleBackground = vi.fn(enqueue);
  const runtimeConfig = createRuntimeConfigCapability(gateway, {
    current,
    subscribe: () => () => undefined,
    scheduleBackground,
  });
  return { auth, client, publish, request, runtimeConfig, scheduleBackground, tasks };
}

export function createEditorHarness(options?: {
  needsApply?: boolean;
  scheduleBackground?: (task: () => Promise<void>) => Promise<void>;
}) {
  const snapshot = makeSnapshot({
    raw: '{"count":1}',
    configRevisionHash: "hash-1",
    appliedConfigHash: options?.needsApply ? "old" : "hash-1",
  });
  const request = vi.fn(async (method: string): Promise<unknown> => {
    if (method === "config.get") {
      return snapshot;
    }
    if (method === "config.schema") {
      return { schema: { type: "object" }, uiHints: {}, version: "schema-1" };
    }
    return {};
  });
  const { auth, client, gateway, publish, tasks, enqueue } = backgroundGateway(request);
  const runtimeConfig = createRuntimeConfigCapability(gateway, {
    current: () => null,
    subscribe: () => () => undefined,
    scheduleBackground: options?.scheduleBackground ?? enqueue,
  });
  const count = (method: string) => request.mock.calls.filter(([m]) => m === method).length;
  return { auth, client, publish, runtimeConfig, request, tasks, count };
}

export function foregroundHold(
  coordinator: ReturnType<typeof createConnectionBootstrapCoordinator>,
  client: GatewayBrowserClient,
) {
  const sessionKey = "agent:main:current";
  const owner = {};
  const host = {};
  const runId = "foreground-run";
  coordinator.setForegroundRoute(sessionKey);
  coordinator.setForegroundPane(owner, {
    sessionKey,
    client,
    ready: true,
    replyHost: host,
    replyRunId: () => runId,
  });
  coordinator.prioritizeReconnect(client);
  coordinator.synchronize({ client, connected: true });
  return () => releasePendingReconnectReply(client, host, runId);
}

export function reconnectWithForegroundHold(
  coordinator: ReturnType<typeof createConnectionBootstrapCoordinator>,
  h: ReturnType<typeof createEditorHarness>,
) {
  h.publish(false);
  coordinator.synchronize({ client: h.client, connected: false });
  const release = foregroundHold(coordinator, h.client);
  h.publish(true);
  return release;
}

export function reconnectConfig(h: Pick<ReturnType<typeof createGatewayHarness>, "publish">) {
  h.publish(false);
  h.publish(true);
}
