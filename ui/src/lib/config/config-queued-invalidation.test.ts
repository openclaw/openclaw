// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  createConnectionBootstrapCoordinator,
  releasePendingReconnectReply,
} from "../../app/connection-bootstrap.ts";
import { createGatewayHarness } from "./config-test-harness.ts";
import { makeSnapshot } from "./config-write.test-support.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

function createHarness(options?: {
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
  const auth = { role: "operator", scopes: ["operator.read"] };
  const client = { request, auth } as unknown as GatewayBrowserClient;
  const { gateway, publish } = createGatewayHarness(client);
  const tasks: Array<() => Promise<void>> = [];
  const runtimeConfig = createRuntimeConfigCapability(gateway, {
    current: () => null,
    subscribe: () => () => undefined,
    scheduleBackground:
      options?.scheduleBackground ??
      ((task) =>
        new Promise<void>((resolve, reject) => {
          tasks.push(() => task().then(resolve, reject));
        })),
  });
  const count = (method: string) => request.mock.calls.filter(([m]) => m === method).length;
  return { auth, client, publish, runtimeConfig, request, tasks, count };
}

function foregroundHold(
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

it.each(["during", "after"] as const)(
  "keeps a plugin invalidation arriving %s an explicit read ahead of a deferred reconnect",
  async (phase) => {
    const coordinator = createConnectionBootstrapCoordinator();
    const h = createHarness({
      scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
    });
    const response = createDeferred<ReturnType<typeof makeSnapshot>>();
    try {
      await h.runtimeConfig.ensureLoaded();
      await h.runtimeConfig.ensureSchemaLoaded();
      h.publish(false);
      coordinator.synchronize({ client: h.client, connected: false });
      const release = foregroundHold(coordinator, h.client);
      h.publish(true);
      await h.runtimeConfig.refreshSchema();
      h.request.mockImplementationOnce(() => response.promise);
      const explicit = h.runtimeConfig.refresh();
      expect(h.count("config.get")).toBe(2);
      const invalidate = () => h.publish(true, h.client, undefined, { generation: 1 });
      if (phase === "during") {
        invalidate();
      }
      response.resolve(makeSnapshot({ raw: '{"count":2}' }));
      await explicit;
      if (phase === "after") {
        invalidate();
      }
      expect(coordinator.foregroundReady).toBe(false);
      expect(h.count("config.get")).toBe(2);
      expect(h.count("config.schema")).toBe(2);
      release();
      await vi.waitFor(() => {
        expect(h.count("config.get")).toBe(3);
        expect(h.count("config.schema")).toBe(3);
      });
    } finally {
      response.resolve(makeSnapshot());
      coordinator.reset();
      h.runtimeConfig.dispose();
    }
  },
);

it.each(["before release", "during release"] as const)(
  "retries a failed explicit display read %s of the foreground hold",
  async (timing) => {
    const coordinator = createConnectionBootstrapCoordinator();
    const h = createHarness({
      scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
    });
    const response = createDeferred<ReturnType<typeof makeSnapshot>>();
    try {
      await h.runtimeConfig.ensureDisplayLoaded();
      h.publish(false);
      coordinator.synchronize({ client: h.client, connected: false });
      const release = foregroundHold(coordinator, h.client);
      h.publish(true);
      h.request.mockImplementationOnce(() => response.promise);
      const explicit = h.runtimeConfig.refreshDisplay();
      expect(h.count("config.get")).toBe(2);
      if (timing === "during release") {
        release();
      }
      response.reject(new Error("temporarily unavailable"));
      await explicit;
      if (timing === "before release") {
        expect(h.count("config.get")).toBe(2);
        release();
      }
      await vi.waitFor(() => {
        expect(h.count("config.get")).toBe(3);
        expect(h.runtimeConfig.state.configSnapshot?.hash).toBe("hash-1");
        expect(h.runtimeConfig.state.configReadFailed).toBe(false);
      });
    } finally {
      response.resolve(makeSnapshot());
      coordinator.reset();
      h.runtimeConfig.dispose();
    }
  },
);

it.each(["editor", "invalidated editor", "invalidated display"] as const)(
  "re-admits the %s after an overlapping read and a second foreground hold",
  async (mode) => {
    const coordinator = createConnectionBootstrapCoordinator();
    const h = createHarness({
      scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
    });
    const display = mode === "invalidated display";
    const response = createDeferred<ReturnType<typeof makeSnapshot>>();
    try {
      if (display) {
        await h.runtimeConfig.ensureDisplayLoaded();
      } else {
        await h.runtimeConfig.ensureLoaded();
      }
      h.publish(false);
      coordinator.synchronize({ client: h.client, connected: false });
      const releaseFirst = foregroundHold(coordinator, h.client);
      h.publish(true);
      h.request.mockImplementationOnce(() => response.promise);
      const explicit = display ? h.runtimeConfig.refreshDisplay() : h.runtimeConfig.refresh();
      expect(h.count("config.get")).toBe(2);
      if (mode !== "editor") {
        h.publish(true, h.client, undefined, { generation: 1 });
      }
      releaseFirst();
      const releaseSecond = foregroundHold(coordinator, h.client);
      response.reject(new Error("temporarily unavailable"));
      await explicit;
      await vi.dynamicImportSettled();
      expect(coordinator.foregroundReady).toBe(false);
      expect(h.count("config.get")).toBe(2);
      releaseSecond();
      await vi.waitFor(() => {
        expect(h.count("config.get")).toBe(3);
        expect(h.runtimeConfig.state.configReadFailed).toBe(false);
      });
    } finally {
      response.resolve(makeSnapshot());
      coordinator.reset();
      h.runtimeConfig.dispose();
    }
  },
);

it("re-admits the reconnect display read when editor activation crosses a newer hold", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const h = createHarness({
    scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
  });
  try {
    await h.runtimeConfig.ensureDisplayLoaded();
    expect(h.count("config.get")).toBe(1);
    h.publish(false);
    coordinator.synchronize({ client: h.client, connected: false });
    const releaseFirst = foregroundHold(coordinator, h.client);
    h.publish(true);
    const schema = h.runtimeConfig.ensureSchemaLoaded();
    releaseFirst();
    const releaseSecond = foregroundHold(coordinator, h.client);
    await schema;
    await vi.dynamicImportSettled();
    expect(h.count("config.schema")).toBe(1);
    expect(coordinator.foregroundReady).toBe(false);
    expect(h.count("config.get")).toBe(1);
    releaseSecond();
    await vi.waitFor(() => expect(h.count("config.get")).toBe(2));
  } finally {
    coordinator.reset();
    h.runtimeConfig.dispose();
  }
});

it("keeps the failed-read retry behind a subsequent foreground hold", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const h = createHarness({
    scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
  });
  const response = createDeferred<ReturnType<typeof makeSnapshot>>();
  try {
    await h.runtimeConfig.ensureDisplayLoaded();
    h.publish(false);
    coordinator.synchronize({ client: h.client, connected: false });
    const releaseFirst = foregroundHold(coordinator, h.client);
    h.publish(true);
    h.request.mockImplementationOnce(() => response.promise);
    const explicit = h.runtimeConfig.refreshDisplay();
    releaseFirst();
    const releaseSecond = foregroundHold(coordinator, h.client);
    response.reject(new Error("temporarily unavailable"));
    await explicit;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(coordinator.foregroundReady).toBe(false);
    expect(h.count("config.get")).toBe(2);
    releaseSecond();
    await vi.waitFor(() => expect(h.count("config.get")).toBe(3));
  } finally {
    response.resolve(makeSnapshot());
    coordinator.reset();
    h.runtimeConfig.dispose();
  }
});

it.each(["access loss", "denied response"] as const)(
  "does not retry a failed display read after %s",
  async (change) => {
    const coordinator = createConnectionBootstrapCoordinator();
    const h = createHarness({
      scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
    });
    const response = createDeferred<ReturnType<typeof makeSnapshot>>();
    try {
      await h.runtimeConfig.ensureDisplayLoaded();
      h.publish(false);
      coordinator.synchronize({ client: h.client, connected: false });
      const release = foregroundHold(coordinator, h.client);
      h.publish(true);
      h.request.mockImplementationOnce(() => response.promise);
      const explicit = h.runtimeConfig.refreshDisplay();
      release();
      if (change === "access loss") {
        h.auth.scopes = ["operator.sessions.read"];
      }
      response.reject(
        change === "denied response"
          ? new GatewayRequestError({ code: "FORBIDDEN", message: "access denied" })
          : new Error("temporarily unavailable"),
      );
      await explicit;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(h.count("config.get")).toBe(2);
    } finally {
      response.resolve(makeSnapshot());
      coordinator.reset();
      h.runtimeConfig.dispose();
    }
  },
);

it("refreshes after a plugin change when the earlier explicit read is still in flight", async () => {
  const coordinator = createConnectionBootstrapCoordinator();
  const h = createHarness({
    scheduleBackground: (task) => coordinator.run(task, task, { background: true }),
  });
  const response = createDeferred<ReturnType<typeof makeSnapshot>>();
  try {
    await h.runtimeConfig.ensureLoaded();
    await h.runtimeConfig.ensureSchemaLoaded();
    h.publish(false);
    coordinator.synchronize({ client: h.client, connected: false });
    const release = foregroundHold(coordinator, h.client);
    h.publish(true);
    await h.runtimeConfig.refreshSchema();
    h.request.mockImplementationOnce(() => response.promise);
    const explicit = h.runtimeConfig.refresh();
    h.publish(true, h.client, undefined, { generation: 1 });
    release();
    expect(h.count("config.get")).toBe(2);
    response.resolve(makeSnapshot({ raw: '{"count":2}' }));
    await explicit;
    await vi.waitFor(() => {
      expect(h.count("config.get")).toBe(3);
      expect(h.count("config.schema")).toBe(3);
    });
  } finally {
    response.resolve(makeSnapshot());
    coordinator.reset();
    h.runtimeConfig.dispose();
  }
});
